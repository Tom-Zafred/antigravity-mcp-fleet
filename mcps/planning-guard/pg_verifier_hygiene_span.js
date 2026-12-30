/**
 * planning-guard v7.0.1 - Verifier Hygiene Preflight & Op Span Coverage (pg_verifier_hygiene_span.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node builtins, pg_state, and pg_verifier leaf helpers)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const pgState = require('./pg_state');
const { isLineCoveredBySpans } = require('./pg_verifier_tokens');
const { validateHygieneDirectiveStrict } = require('./pg_verifier_directives');
const { parseHygieneExemptions } = require('./pg_verifier_postcheck');
const { parsePlanStructure } = require('./pg_verifier_plan_parse');
const { estimateSymbolEndLine, findSymbolLineInFile } = require('./pg_verifier_symbols');

function collectBom1DeclaredFiles(steps) {
  const bom1DeclaredFiles = new Set();
  for (const [stepNum, bucket] of steps.entries()) {
    const stepOpTargets = bucket.ops.filter(op => op.verb !== 'DELETE').map(op => op.file);
    for (const h of bucket.hygiene) {
      const check = validateHygieneDirectiveStrict(h.raw, stepNum);
      if (!check.ok || check.parsed.bom !== 1) continue;
      const targets = check.parsed.file ? [check.parsed.file] : stepOpTargets;
      for (const t of targets) bom1DeclaredFiles.add(String(t || '').replace(/\\/g, '/').toLowerCase());
    }
  }
  return bom1DeclaredFiles;
}

function collectStepNonDeleteOps(bucket) {
  const stepDeletedSet = new Set(
    bucket.ops.filter(op => op.verb === 'DELETE')
      .map(op => String(op.file || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase())
  );
  const opsByFile = new Map();
  const nonDeleteFiles = [];
  const seenFiles = new Set();
  for (const op of bucket.ops) {
    if (op.verb === 'DELETE') continue;
    const list = opsByFile.get(op.file) || [];
    list.push(op);
    opsByFile.set(op.file, list);
    if (!seenFiles.has(op.file)) {
      seenFiles.add(op.file);
      nonDeleteFiles.push(op.file);
    }
  }
  return { stepDeletedSet, opsByFile, nonDeleteFiles };
}

function resolvePlannedSpans(fileOps, lines) {
  const spans = [];
  for (const op of fileOps) {
    if (op.verb === 'WRITE' || op.verb === 'CREATE') {
      spans.push({ start: null, end: null, wholeFile: true });
    } else if (op.startLine !== null && op.endLine !== null) {
      spans.push({ start: op.startLine, end: op.endLine });
    } else if (op.anchor) {
      const symM = String(op.anchor).trim().match(/^@sym:([A-Za-z0-9_$]+)$/);
      if (symM) {
        for (const ln of findSymbolLineInFile(lines, symM[1])) {
          spans.push({ start: ln, end: estimateSymbolEndLine(lines, ln - 1) });
        }
      } else {
        const foundIdx = lines.findIndex(l => l.includes(op.anchor));
        if (foundIdx >= 0) spans.push({ start: foundIdx + 1, end: foundIdx + 1 });
      }
    }
  }
  return spans;
}

function inspectFileHygieneRule(stepNum, relFile, rule, ctx) {
  const normRelLower = String(relFile || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  if (ctx.stepDeletedSet.has(normRelLower)) return;
  if (ctx.exemptions.all || ctx.exemptions.files.has(normRelLower) || ctx.exemptions.files.has(path.basename(normRelLower))) {
    return;
  }
  const absFile = path.isAbsolute(relFile) ? relFile : path.resolve(ctx.workspaceRoot, relFile);
  if (!fs.existsSync(absFile)) return;
  let buf;
  try {
    buf = fs.readFileSync(absFile);
  } catch (_) {
    return;
  }
  const hasBom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
  const txt = buf.toString('utf8');
  const hasCrlf = /\r\n/.test(txt);
  const lines = txt.replace(/^\uFEFF/, '').split(/\r?\n/);
  const spans = resolvePlannedSpans(ctx.opsByFile.get(relFile) || [], lines);

  if (rule.bom === 0 && !ctx.exemptions.bom && hasBom && !isLineCoveredBySpans(1, spans)) {
    ctx.pushIssue(`PREFLIGHT_HYGIENE [Step ${stepNum} | ${relFile}]: Pre-existing UTF-8 BOM outside planned spans.`);
  }
  if (rule.eol === 'LF' && hasCrlf) {
    const coversWhole = spans.some(sp => sp.wholeFile === true || (sp.start === 1 && sp.end >= lines.length));
    if (!coversWhole) {
      ctx.pushIssue(`PREFLIGHT_HYGIENE [Step ${stepNum} | ${relFile}]: Pre-existing CRLF line endings outside planned spans.`);
    }
  }
  if (rule.noEmdash && !ctx.exemptions.emdash) {
    const uncoveredEm = [];
    for (let li = 0; li < lines.length; li++) {
      if (lines[li].includes('\u2014') && !isLineCoveredBySpans(li + 1, spans)) uncoveredEm.push(li + 1);
    }
    if (uncoveredEm.length > 0) {
      ctx.pushIssue(`PREFLIGHT_HYGIENE [Step ${stepNum} | ${relFile}]: Pre-existing U+2014 em-dash(es) outside planned spans at line(s) ${uncoveredEm.slice(0, 8).join(', ')}.`);
    }
  }
  if (rule.noNonAscii) {
    const uncoveredNonAscii = [];
    for (let li = 0; li < lines.length; li++) {
      if (/[^\x00-\x7F]/.test(lines[li]) && !isLineCoveredBySpans(li + 1, spans)) uncoveredNonAscii.push(li + 1);
    }
    if (uncoveredNonAscii.length > 0) {
      ctx.pushIssue(`PREFLIGHT_HYGIENE [Step ${stepNum} | ${relFile}]: Pre-existing non-ASCII char(s) outside planned spans at line(s) ${uncoveredNonAscii.slice(0, 8).join(', ')}.`);
    }
  }
}

function checkTargetFileHygienePreflight(mdText, workspaceRoot = '') {
  const issues = [];
  if (!workspaceRoot) return { ok: true, issues };
  const steps = parsePlanStructure(mdText);
  const exemptions = parseHygieneExemptions(mdText);
  const defaultHygieneExtRx = /\.(?:js|mjs|cjs|ts|cs|py|json|md)$/i;
  const bom1DeclaredFiles = collectBom1DeclaredFiles(steps);
  const seenIssues = new Set();
  const pushIssue = (msg) => {
    if (!seenIssues.has(msg)) { seenIssues.add(msg); issues.push(msg); }
  };
  for (const [stepNum, bucket] of steps.entries()) {
    const { stepDeletedSet, opsByFile, nonDeleteFiles } = collectStepNonDeleteOps(bucket);
    const ctx = { workspaceRoot, exemptions, stepDeletedSet, opsByFile, pushIssue };
    const explicitRuleFiles = new Set();
    for (const h of bucket.hygiene) {
      const check = validateHygieneDirectiveStrict(h.raw, stepNum);
      if (!check.ok) continue;
      const rule = check.parsed;
      const targetFiles = rule.file ? [rule.file] : Array.from(opsByFile.keys());
      for (const relFile of targetFiles) {
        explicitRuleFiles.add(relFile);
        inspectFileHygieneRule(stepNum, relFile, rule, ctx);
      }
    }
    for (const relFile of nonDeleteFiles) {
      if (!defaultHygieneExtRx.test(relFile) || explicitRuleFiles.has(relFile)) continue;
      const isBom1 = bom1DeclaredFiles.has(String(relFile || '').replace(/\\/g, '/').toLowerCase());
      inspectFileHygieneRule(stepNum, relFile, { stepNum, file: relFile, bom: isBom1 ? 1 : 0, eol: null, noEmdash: true, noNonAscii: false }, ctx);
    }
  }
  return { ok: issues.length === 0, issues };
}

function countLiteralOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += Math.max(1, needle.length);
  }
  return count;
}

function checkOpAnchorWithBounds(op, fileLines, issues) {
  const winStart = Math.max(1, op.startLine - 15);
  const winEnd = Math.min(fileLines.length, op.endLine + 15);
  const symM = op.anchor.match(/^@sym:([A-Za-z0-9_$]+)$/);
  if (symM) {
    const symName = symM[1];
    const symLines = findSymbolLineInFile(fileLines, symName);
    const inRange = symLines.some(ln => {
      if (ln >= winStart && ln <= winEnd) return true;
      const symEnd = estimateSymbolEndLine(fileLines, ln - 1);
      return op.startLine >= ln && op.startLine <= symEnd + 15;
    });
    if (!inRange) {
      issues.push(`${op.opId}: Symbol anchor "@sym:${symName}" not found within #L${op.startLine}-L${op.endLine} (+/-15L) of ${op.file}${symLines.length ? ` (found at L${symLines.join(',L')})` : ' (not found)'}.`);
    }
    return;
  }
  const occCount = countLiteralOccurrences(fileLines.slice(winStart - 1, winEnd).join('\n'), op.anchor);
  if (occCount === 0) {
    const foundIdx = fileLines.findIndex(l => l.includes(op.anchor));
    issues.push(`${op.opId}: Anchor not found within #L${op.startLine}-L${op.endLine} (+/-15L) of ${op.file} (found at ${foundIdx >= 0 ? 'L' + (foundIdx + 1) : 'NONE'}).`);
  } else if (occCount > 1 && !op.occurrenceAll) {
    issues.push(`${op.opId}: Ambiguous anchor "${op.anchor.slice(0, 60)}" matched ${occCount} times within #L${op.startLine}-L${op.endLine} (+/-15L) of ${op.file}; narrow the anchor/span or add OCCURRENCE: ALL.`);
  }
}

function checkOpAnchorUnbounded(op, fileLines, issues) {
  const symM = op.anchor.match(/^@sym:([A-Za-z0-9_$]+)$/);
  if (symM) {
    const symName = symM[1];
    if (findSymbolLineInFile(fileLines, symName).length === 0) {
      issues.push(`${op.opId}: Symbol anchor "@sym:${symName}" not found in ${op.file}.`);
    }
    return;
  }
  const occCount = countLiteralOccurrences(fileLines.join('\n'), op.anchor);
  if (occCount === 0) {
    issues.push(`${op.opId}: Anchor not found in ${op.file}.`);
  } else if (occCount > 1 && !op.occurrenceAll) {
    issues.push(`${op.opId}: Ambiguous anchor "${op.anchor.slice(0, 60)}" matched ${occCount} times in ${op.file}; narrow the anchor, add #Lstart-Lend, or add OCCURRENCE: ALL.`);
  }
}

function checkOpSpecLineRefs(op, issues) {
  if (!op.spec || op.startLine === null || op.endLine === null) return;
  const refRx = /(?:\(\s*lines?\s+(\d+)(?:\s*-\s*(\d+))?\s*\)|\bat\s+lines?\s+(\d+)(?:\s*-\s*(\d+))?)/gi;
  let rm;
  while ((rm = refRx.exec(op.spec)) !== null) {
    const rStart = Number(rm[1] || rm[3]);
    const rEnd = Number(rm[2] || rm[4] || rStart);
    if (rStart < op.startLine || rEnd > op.endLine) {
      issues.push(`${op.opId}: SPEC references line(s) ${rStart}${rEnd !== rStart ? '-' + rEnd : ''} outside declared span #L${op.startLine}-L${op.endLine} (${op.file}).`);
    }
  }
}

function evaluateSingleOpCoverage(op, workspaceRoot, createdFiles, issues) {
  if (op.verb === 'WRITE') { createdFiles.add(op.file); return; }
  if (op.verb === 'DELETE') {
    if (createdFiles.has(op.file)) { createdFiles.delete(op.file); return; }
    const absDel = path.isAbsolute(op.file) ? op.file : path.resolve(workspaceRoot, op.file);
    if (!fs.existsSync(absDel)) issues.push(`${op.opId}: DELETE target file does not exist on disk: ${op.file}`);
    return;
  }
  if (op.verb !== 'EDIT') return;
  if (op.startLine !== null && op.endLine !== null) {
    const span = op.endLine - op.startLine + 1;
    if (span <= 0) issues.push(`${op.opId}: Invalid line range #L${op.startLine}-L${op.endLine}.`);
    else if (span > pgState.PATCH_SLICE_MAX_LINES && !op.allowLargeRefactor) {
      issues.push(`${op.opId}: Span ${span} lines exceeds max ${pgState.PATCH_SLICE_MAX_LINES} lines.`);
    }
  }
  if (createdFiles.has(op.file)) return;
  const absFile = path.isAbsolute(op.file) ? op.file : path.resolve(workspaceRoot, op.file);
  if (!fs.existsSync(absFile)) {
    issues.push(`${op.opId}: Target file does not exist on disk: ${op.file}`);
    return;
  }
  const fileLines = fs.readFileSync(absFile, 'utf8').split(/\r?\n/);
  if (op.endLine !== null && op.endLine > fileLines.length) {
    issues.push(`${op.opId}: Declared end line L${op.endLine} exceeds file length ${fileLines.length} (${op.file}).`);
  }
  if (!op.anchor) {
    if (!op.allowLargeRefactor) {
      issues.push(`${op.opId}: Anchorless EDIT op on existing file ${op.file} requires ANCHOR or ALLOW_LARGE_REFACTOR.`);
    }
  } else if (op.startLine !== null && op.endLine !== null) {
    checkOpAnchorWithBounds(op, fileLines, issues);
  } else {
    checkOpAnchorUnbounded(op, fileLines, issues);
  }
  checkOpSpecLineRefs(op, issues);
}

function verifyOpSpanCoverage(mdText, workspaceRoot = '') {
  const issues = [];
  let checkedOps = 0;
  const steps = parsePlanStructure(mdText);
  if (!workspaceRoot) {
    for (const bucket of steps.values()) checkedOps += bucket.ops.length;
    return { ok: true, issues, checkedOps };
  }
  const createdFiles = new Set();
  for (const [, bucket] of steps.entries()) {
    for (const op of bucket.ops) {
      checkedOps++;
      evaluateSingleOpCoverage(op, workspaceRoot, createdFiles, issues);
    }
  }
  return { ok: issues.length === 0, issues, checkedOps };
}

module.exports = {
  checkTargetFileHygienePreflight,
  verifyOpSpanCoverage
};
