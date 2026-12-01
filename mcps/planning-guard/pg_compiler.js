/**
 * planning-guard v3.10.0 - L2 ANIR-Plan v4.1/v4.2 Compiler, Linter & Auto-Patcher Layer (pg_compiler.js)
 * Architecture: Flat 7-File Acyclic DAG (L2: imports strictly from ./pg_state, ./pg_telemetry, ./pg_verifier)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  NEXT_STEP_CONTEXT_MAX_BYTES,
  NEXT_STEP_CONTEXT_MAX_LINES,
  PATCH_SLICE_MAX_LINES,
  USER_HOME,
  extractStepTargetRelPaths,
  findVcsRootUpwards,
  isSyntheticTestWorkspace,
  readVcsStatusRaw,
  resolvePlanDiskPath
} = require('./pg_state');
const {
  buildModelPhases,
  classifyStepModelTier
} = require('./pg_telemetry');
const pgVerifier = require('./pg_verifier');

function preLoadDiskTargets(stepOps, workspaceRoot, profile = 'hydrogen', opts = {}) {
  if (opts && opts.includeNextContext === false) return '';
  if (!Array.isArray(stepOps) || stepOps.length === 0) return '';
  const MAX_SLICE_BYTES = NEXT_STEP_CONTEXT_MAX_BYTES;
  const MAX_LINES_PER_OP = NEXT_STEP_CONTEXT_MAX_LINES;
  const seenSlices = new Set();
  const outLines = [];
  let usedBytes = 0;
  let truncated = false;

  for (const item of stepOps) {
    const ancM = String(item || '').match(/^\[ANCHOR:\s*([^|]+)\|\s*"(.+)"\]$/);
    if (!ancM) continue;
    const relFile = ancM[1].trim(), anchorStr = ancM[2];
    const fullPath = workspaceRoot ? path.resolve(workspaceRoot, relFile) : path.resolve(relFile);
    if (!fs.existsSync(fullPath)) continue;
    try {
      const content = fs.readFileSync(fullPath, 'utf8');
      const resolvedAnchor = resolveSymbolOrTextAnchor(content, anchorStr);
      if (!resolvedAnchor.found) continue;
      const pos = resolvedAnchor.pos;
      const lines = content.split(/\r?\n/);
      const isSym = anchorStr.startsWith('@sym:');
      const lineIdx = Number.isInteger(resolvedAnchor.line) && resolvedAnchor.line > 0
        ? (resolvedAnchor.line - 1)
        : (content.slice(0, pos).split(/\r?\n/).length - 1);
      let sLine, eLine;
      if (isSym && Number.isInteger(resolvedAnchor.endLine) && resolvedAnchor.endLine >= lineIdx + 1) {
        sLine = Math.max(0, lineIdx);
        eLine = Math.min(lines.length - 1, resolvedAnchor.endLine - 1, sLine + MAX_LINES_PER_OP - 1);
      } else {
        const radius = profile === 'flash_handoff' ? 4 : 8;
        sLine = Math.max(0, lineIdx - 2);
        eLine = Math.min(lines.length - 1, lineIdx + radius, sLine + MAX_LINES_PER_OP - 1);
      }
      const dedupeKey = `${relFile.replace(/\\/g, '/').toLowerCase()}:${sLine}:${eLine}`;
      if (seenSlices.has(dedupeKey)) continue;
      seenSlices.add(dedupeKey);

      const headerLine = isSym
        ? `[TARGET_SLICE: ${relFile} #L${sLine + 1}-L${eLine + 1} | ${anchorStr}]`
        : `[TARGET_SLICE: ${relFile} #L${sLine + 1}-L${eLine + 1}]`;
      const sliceLines = [headerLine, ...lines.slice(sLine, eLine + 1)];
      for (const sl of sliceLines) {
        const lineBytes = Buffer.byteLength(sl, 'utf8') + (outLines.length > 0 ? 1 : 0);
        if (usedBytes + lineBytes > MAX_SLICE_BYTES) {
          truncated = true;
          break;
        }
        outLines.push(sl);
        usedBytes += lineBytes;
      }
      if (truncated) break;
    } catch (readErr) {
      void readErr;
    }
  }
  if (outLines.length === 0) return '';
  const suffix = truncated ? `\n[TARGET_SLICES_TRUNCATED: <= ${(MAX_SLICE_BYTES / 1024).toFixed(1)} KB budget reached]` : '';
  return `\n[NEXT_STEP_CONTEXT | MAX<=3.5KB | <=${MAX_LINES_PER_OP}L/OP]\n[PRE_CACHED_DISK_TARGETS]:\n` + outLines.join('\n') + suffix;
}

function getPatchSignatureKey(p, idx) {
  return `${p.stepNum}:${p.opId || 'NOP'}:${p.relFile}:${idx}`;
}

function resolveCanonicalWithExistingAncestor(targetPath) {
  let cur = path.resolve(targetPath);
  const suffixParts = [];
  for (let depth = 0; depth < 32; depth++) {
    try {
      const real = fs.realpathSync(cur);
      return suffixParts.length > 0 ? path.join(real, ...suffixParts) : real;
    } catch {
      try {
        const lst = fs.lstatSync(cur);
        if (lst.isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(cur);
          cur = path.resolve(path.dirname(cur), linkTarget);
          continue;
        }
      } catch {
        // Entry does not exist; walk up to nearest existing ancestor
      }
      const parent = path.dirname(cur);
      if (parent === cur) return path.join(cur, ...suffixParts);
      suffixParts.unshift(path.basename(cur));
      cur = parent;
    }
  }
  return path.resolve(targetPath);
}

function assertPatchInsideWorkspace(fullPath, workspaceRoot) {
  if (!workspaceRoot) return { ok: true, canonicalPath: path.resolve(fullPath) };
  const resolvedRoot = path.resolve(workspaceRoot);
  let canonRoot = resolvedRoot;
  try {
    if (fs.existsSync(resolvedRoot)) canonRoot = fs.realpathSync(resolvedRoot);
  } catch (err) {
    return {
      ok: false,
      error: `BLOCKED_BY_PATCH_PATH_TRAVERSAL: Cannot resolve workspace root (${err.message})`
    };
  }
  const canonTarget = resolveCanonicalWithExistingAncestor(fullPath);
  const cmpRoot = process.platform === 'win32' ? canonRoot.toLowerCase() : canonRoot;
  const cmpTarget = process.platform === 'win32' ? canonTarget.toLowerCase() : canonTarget;
  const rel = path.relative(cmpRoot, cmpTarget);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || rel.startsWith('../') || path.isAbsolute(rel)) {
    return {
      ok: false,
      error: `BLOCKED_BY_PATCH_PATH_TRAVERSAL: Patch target escapes workspace boundary (${fullPath})`
    };
  }
  return { ok: true, canonicalPath: canonTarget };
}

function applyCompiledPatches(patches, workspaceRoot, stepNumFilter = null, options = {}) {
  const indexed = (Array.isArray(patches) ? patches : []).map((p, idx) => ({ p, idx }));
  const filtered = Number.isInteger(stepNumFilter)
    ? indexed.filter(x => x.p.stepNum === stepNumFilter)
    : indexed;
  const skipKeys = new Set(Array.isArray(options.alreadyAppliedKeys) ? options.alreadyAppliedKeys : (options.alreadyAppliedKeys instanceof Set ? Array.from(options.alreadyAppliedKeys) : []));
  const activeItems = filtered.filter(({ p, idx }) => !skipKeys.has(getPatchSignatureKey(p, idx)));
  if (activeItems.length === 0) {
    return { ok: true, applied: 0, files: [], appliedOpIds: [], appliedKeys: [] };
  }
  const preImages = new Map(), stagedWrites = new Map();
  const appliedOpIds = new Set(), appliedKeys = [];
  for (const { p, idx } of activeItems) {
    const rawFull = p.fullPath ? path.resolve(p.fullPath) : (workspaceRoot ? path.resolve(workspaceRoot, p.relFile) : path.resolve(p.relFile));
    const containment = assertPatchInsideWorkspace(rawFull, workspaceRoot);
    if (!containment.ok) return { ok: false, error: containment.error };
    const full = containment.canonicalPath;
    if (!fs.existsSync(full)) return { ok: false, error: `Patch target missing: ${p.relFile}` };
    const raw = stagedWrites.has(full) ? stagedWrites.get(full) : fs.readFileSync(full, 'utf8');
    if (!preImages.has(full)) preImages.set(full, raw);
    const hasBom = raw.charCodeAt(0) === 0xFEFF, eol = raw.includes('\r\n') ? '\r\n' : '\n';
    const norm = (hasBom ? raw.slice(1) : raw).replace(/\r\n/g, '\n');
    const targetNorm = String(p.targetSlice || '').replace(/\r\n/g, '\n');
    const count = norm.split(targetNorm).length - 1;
    if (count !== 1) return { ok: false, error: `Patch target slice in ${p.relFile} is not unique (count=${count})` };
    const sIdx = norm.indexOf(targetNorm);
    const nextNorm = norm.slice(0, sIdx) + String(p.replacement || '').replace(/\r\n/g, '\n') + norm.slice(sIdx + targetNorm.length);
    stagedWrites.set(full, (hasBom ? '\uFEFF' : '') + (eol === '\r\n' ? nextNorm.replace(/\n/g, '\r\n') : nextNorm));
    if (p.opId) appliedOpIds.add(p.opId);
    appliedKeys.push(getPatchSignatureKey(p, idx));
  }
  try {
    for (const [full, nextContent] of stagedWrites.entries()) fs.writeFileSync(full, nextContent, 'utf8');
    return {
      ok: true,
      applied: activeItems.length,
      files: Array.from(stagedWrites.keys()),
      appliedOpIds: Array.from(appliedOpIds),
      appliedKeys
    };
  } catch (err) {
    for (const [full, orig] of preImages.entries()) { try { fs.writeFileSync(full, orig, 'utf8'); } catch (rbErr) { void rbErr; } }
    return { ok: false, error: `Atomic patch write failed (rolled back): ${err.message}` };
  }
}

function deduplicateStepOpsWithAutoApplied(stepOps = [], appliedOpIds = [], appliedPatchesMeta = []) {
  const opsList = Array.isArray(stepOps) ? stepOps : [];
  const appliedSet = new Set((Array.isArray(appliedOpIds) ? appliedOpIds : []).map(x => String(x).toUpperCase()));
  if (appliedSet.size === 0) {
    return { remainingOps: opsList, dedupBanner: '' };
  }
  const remainingOps = [];
  const remainingFiles = new Set();
  for (const item of opsList) {
    const s = String(item || '');
    const opM = s.match(/^\[(OP_[0-9.]+):(?:EDIT|WRITE):([^:\]]+)/i);
    if (opM) {
      const idUpper = opM[1].toUpperCase();
      if (appliedSet.has(idUpper)) continue;
      remainingFiles.add(opM[2].trim().toLowerCase());
    }
    remainingOps.push(item);
  }
  const filteredOps = remainingOps.filter(item => {
    const ancM = String(item || '').match(/^\[ANCHOR:\s*([^|]+)\|/i);
    if (!ancM) return true;
    return remainingFiles.has(ancM[1].trim().toLowerCase());
  });
  const detailParts = [];
  for (const opId of appliedSet) {
    const matching = (Array.isArray(appliedPatchesMeta) ? appliedPatchesMeta : []).filter(p => String(p.opId || '').toUpperCase() === opId);
    if (matching.length > 0) {
      const files = Array.from(new Set(matching.map(m => m.relFile))).join(', ');
      detailParts.push(`${opId} (${matching.length} slice(s) on ${files})`);
    } else {
      detailParts.push(opId);
    }
  }
  const dedupBanner = `[AUTO_APPLIED_PATCHES | DO_NOT_REAPPLY: ${detailParts.join('; ')}]`;
  return { remainingOps: filteredOps, dedupBanner };
}

const DELEGATION_PATTERNS = [
  {
    regex: /\b(?:please\s+run|now\s+execute|you\s+should\s+run|you\s+can\s+run|you\s+need\s+to\s+run|run\s+the\s+command|run\s+the\s+following|go\s+ahead\s+and\s+run|try\s+running|execute\s+the\s+following|feel\s+free\s+to\s+run|make\s+sure\s+to\s+run|kindly\s+run|simply\s+run|please\s+execute)\b[:\s]*(?:`([^`\n\r]+)`|"([^"\n\r]+)"|'([^'\n\r]+)'|([a-z0-9_.\-\/\\]+(?:\s+[^\n\r`"']+)?))?/gi,
    category: 'DIRECT_USER_INSTRUCTION'
  },
  {
    regex: /\b(?:in\s+(?:powershell|terminal|cmd|pwsh|bash|your\s+shell)[,\s]+(?:run|execute)|run\s+in\s+(?:powershell|terminal|cmd|pwsh|bash))\b[:\s]*(?:`([^`\n\r]+)`|"([^"\n\r]+)"|'([^'\n\r]+)'|([a-z0-9_.\-\/\\]+(?:\s+[^\n\r`"']+)?))?/gi,
    category: 'SHELL_DELEGATION'
  },
  {
    regex: /\b(?:please\s+(?:verify|test|check|build|commit)|you\s+can\s+(?:verify|test|check|build|commit))\s+(?:by\s+running|with)\b[:\s]*(?:`([^`\n\r]+)`|"([^"\n\r]+)"|'([^'\n\r]+)'|([a-z0-9_.\-\/\\]+(?:\s+[^\n\r`"']+)?))?/gi,
    category: 'VERIFICATION_DELEGATION'
  },
  {
    regex: /(?:^|[\n\r])\s*(?:[-*]\s+|\d+\.\s+)?(?:Run|Execute)\s+(?:`([^`\n]+`)|"([^"\n\r]+)"|'([^'\n\r]+)'|([a-z0-9_.\-\/\\]+(?:\s+[^\n\r`"']+)?))/gi,
    category: 'IMPERATIVE_COMMAND_DIRECTIVE'
  }
];

const AUTOMATABLE_BINARIES = new Set([
  'node', 'npm', 'npx', 'svn', 'git', 'curl', 'msbuild', 'dotnet', 'python', 'python3', 'py',
  'pwsh', 'powershell', 'cmd', 'bash', 'sh', '7z', 'terser', 'rg', 'fd', 'cat', 'dir', 'ls',
  'grep', 'eslint', 'pytest', 'jest', 'mocha', 'cargo', 'go', 'make'
]);

function extractCandidateCommand(match) {
  return match[1] || match[2] || match[3] || match[4] || null;
}

function lintStepsAgainstDelegation(stepList) {
  if (!Array.isArray(stepList) || stepList.length === 0) return null;
  const violations = [];
  stepList.forEach((stepItem, idx) => {
    const text = typeof stepItem === 'string' ? stepItem : (stepItem?.summary || stepItem?.description || JSON.stringify(stepItem));
    for (const pat of DELEGATION_PATTERNS) {
      pat.regex.lastIndex = 0;
      let m;
      while ((m = pat.regex.exec(text)) !== null) {
        const cmd = extractCandidateCommand(m);
        const isBackticked = m[1] !== undefined;
        const firstToken = (cmd || '').split(/\s+/)[0].toLowerCase().replace(/^[.\\\/]+/, '');
        const isKnownBinary = AUTOMATABLE_BINARIES.has(firstToken);

        // For IMPERATIVE_COMMAND_DIRECTIVE, only flag if it targets a backticked command or known automatable CLI binary
        if (pat.category === 'IMPERATIVE_COMMAND_DIRECTIVE' && !isBackticked && !isKnownBinary) {
          continue;
        }

        violations.push({
          stepIndex: idx + 1,
          phrase: m[0].trim(),
          command: cmd,
          text: text
        });
      }
    }
  });
  return violations.length > 0 ? violations : null;
}

function formatStepDirectiveBlock(plan, stepNum) {
  if (!plan || !stepNum) return '';
  const parts = [];
  const c = plan.step_contracts && plan.step_contracts[stepNum];
  const a = plan.step_asserts && plan.step_asserts[stepNum];
  const v = plan.verify_cmd_by_step && plan.verify_cmd_by_step[stepNum];
  const cmds = (plan.step_cmds && Array.isArray(plan.step_cmds[stepNum])) ? plan.step_cmds[stepNum] : [];
  const dupVerify = Boolean(v && cmds.some(item => String((item && item.cmd) || item || '').trim() === String(v).trim()));
  if (c) parts.push(`[CONTRACT_${stepNum}: ${c}]`);
  // Forward prior active [CONTRACT_*] signatures onto test/verify/integration steps (capped at 1200 chars)
  if (stepNum > 1 && plan.step_contracts && typeof plan.step_contracts === 'object') {
    const stepText = String((Array.isArray(plan.steps) && plan.steps[stepNum - 1]) || '');
    const stepOpsArr = (plan.anir_ops_by_step && Array.isArray(plan.anir_ops_by_step[stepNum])) ? plan.anir_ops_by_step[stepNum] : [];
    const isTestOrIntegStep = /\b(?:test|tests|verify|verification|integration|regression|e2e|spec)\b/i.test(stepText) ||
      stepOpsArr.some(op => /(?:^|[\\/:])(?:tests?|__tests__|spec)[\\/]|(?:verify|test_[^\\/:\]]*|[^\\/:\]]*[._-](?:test|spec))\.(?:js|ts|py|cs)/i.test(String(op || '')));
    if (isTestOrIntegStep) {
      const priorEntries = Object.keys(plan.step_contracts)
        .map(k => parseInt(k, 10))
        .filter(k => Number.isInteger(k) && k > 0 && k < stepNum && plan.step_contracts[k])
        .sort((x, y) => x - y)
        .map(k => `[CONTRACT_${k}: ${plan.step_contracts[k]}]`);
      if (priorEntries.length > 0) {
        let joined = priorEntries.join(' | ');
        if (joined.length > 1200) joined = joined.slice(0, 1197) + '...';
        parts.push(`[PRIOR_CONTRACTS: ${joined}]`);
      }
    }
  }
  if (a) parts.push(`[ASSERT_${stepNum}: ${a}]`);
  if (v) parts.push(dupVerify ? `[VERIFY_${stepNum}: ${v} | AUTO_VERIFY_DEDUP_WITH_CMD]` : `[VERIFY_${stepNum}: ${v}]`);
  return parts.length > 0 ? '\n' + parts.join('\n') : '';
}

function detectProfileFromPlanContent(mdText, explicitProfile) {
  const raw = String(explicitProfile || '').trim().toLowerCase();
  if (raw === 'neon_high' || raw === 'neon' || raw === 'nplan') return 'neon_high';
  if (raw === 'hydrogen' || raw === 'cplan') return 'hydrogen';
  if (raw === 'argon' || raw === 'aplan') return 'argon';
  if (raw === 'flash_handoff' || raw === 'fplan') return 'flash_handoff';
  if (raw === 'flash_classic') return 'flash_classic';
  const m = String(mdText || '').match(/\[ANIR_PLAN(?:\s+v(?:2\.[012]|3\.0|4\.[01]))?[^\]]*\bPROFILE:\s*(NEON_HIGH|NEON|NPLAN|HYDROGEN|ARGON|FLASH_HANDOFF|FLASH_CLASSIC|FPLAN)\b/i);
  if (m) {
    const pUp = m[1].toUpperCase();
    if (pUp === 'FPLAN') return 'flash_handoff';
    if (pUp === 'NEON_HIGH' || pUp === 'NEON' || pUp === 'NPLAN') return 'neon_high';
    return m[1].toLowerCase();
  }
  return null;
}

function extractStepsFromAnirContent(mdText) {
  const out = [];
  for (const line of String(mdText || '').split(/\r?\n/)) {
    const am = line.match(/^\s*\[STEP_(\d+)\s*\|([^\]]+)\]/i);
    if (am) {
      const num = am[1];
      const body = am[2];
      const fileM = body.match(/\bFILES?:\s*`?([^|`\]\n]+)`?/i);
      const sumM = body.match(/\bSUMMARY:\s*([^|\]\n]+)/i);
      const modM = body.match(/\bMODEL:\s*([A-Z_]+)/i);
      const summary = sumM ? sumM[1].trim() : body.trim();
      const fileTag = (fileM && !summary.includes(fileM[1].trim())) ? ` (${fileM[1].trim()})` : '';
      const modTag = (modM && !/\bMODEL:\s*[A-Z_]+/i.test(summary)) ? ` [MODEL: ${modM[1].toUpperCase()}]` : '';
      out.push(`Step ${num}: ${summary}${fileTag}${modTag} [WAITING APPROVAL]`);
      continue;
    }
    const sm = line.match(/^\s*(?:[-*+]|\d+\.|#{1,6})\s*(?:\*\*)?(Step\s+\d+\b[^\n]*)/i);
    if (sm) out.push(sm[1].replace(/\*\*/g, '').trim());
  }
  return out;
}

function stripBlindspotSections(txt) {
  const saved = [];
  const masked = String(txt || '').replace(/<<<REPLACE\r?\n[\s\S]*?\r?\nREPLACE>>>/g, (m) => {
    saved.push(m);
    return `__ANIR_REPLACE_BLOCK_${saved.length - 1}__`;
  });
  const stripped = masked
    .replace(/^\s*\[BLINDSPOT_COUNTERMEASURES\][\s\S]*/im, '')
    .replace(/^\s*#{1,6}\s*(?:Blind[- ]?Spot|Edge[- ]?Case)\b[\s\S]*/im, '')
    .replace(/^\s*\[BLINDSPOT\s*:[^\r\n]*$/gim, '')
    .replace(/^\s*##\s+[\s\S]*/m, '');
  return stripped.replace(/__ANIR_REPLACE_BLOCK_(\d+)__/g, (_, i) => saved[Number(i)] || '');
}

function detectSymbolBlockEndLine(lines, startIdx, langKind = 'brace') {
  if (!Array.isArray(lines) || startIdx < 0 || startIdx >= lines.length) return startIdx + 1;
  const maxIdx = Math.min(lines.length - 1, startIdx + 500);
  if (langKind === 'python') {
    const baseIndent = (lines[startIdx].match(/^[ \t]*/) || [''])[0].replace(/\t/g, '    ').length;
    let lastBodyIdx = startIdx;
    for (let j = startIdx + 1; j <= maxIdx; j++) {
      const ln = lines[j];
      if (/^\s*(?:#.*)?$/.test(ln)) continue;
      const indent = (ln.match(/^[ \t]*/) || [''])[0].replace(/\t/g, '    ').length;
      if (indent <= baseIndent) break;
      lastBodyIdx = j;
    }
    return lastBodyIdx + 1;
  }
  let depth = 0;
  let seenOpen = false;
  let inBlockComment = false;
  for (let j = startIdx; j <= maxIdx; j++) {
    const ln = lines[j];
    let inQuote = null;
    for (let k = 0; k < ln.length; k++) {
      const ch = ln[k];
      const next = k + 1 < ln.length ? ln[k + 1] : '';
      if (inBlockComment) {
        if (ch === '*' && next === '/') { inBlockComment = false; k++; }
        continue;
      }
      if (inQuote) {
        if (ch === '\\') { k++; continue; }
        if (ch === inQuote) inQuote = null;
        continue;
      }
      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') { inBlockComment = true; k++; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { inQuote = ch; continue; }
      if (ch === '{') { depth++; seenOpen = true; }
      else if (ch === '}') {
        depth--;
        if (seenOpen && depth <= 0) return j + 1;
      }
    }
    if (!seenOpen && j > startIdx && /;\s*$/.test(ln)) return j + 1;
  }
  return startIdx + 1;
}

function resolveSymbolOrTextAnchor(fileContent, anchorToken) {
  const fc = String(fileContent || '');
  const tok = String(anchorToken || '');
  if (!tok) return { found: false, pos: -1, line: -1, endLine: -1 };
  if (!tok.startsWith('@sym:')) {
    const pos = fc.indexOf(tok);
    if (pos === -1) return { found: false, pos: -1, line: -1, endLine: -1 };
    const line = fc.slice(0, pos).split(/\r?\n/).length;
    return { found: true, pos, line, endLine: line };
  }
  const symName = tok.slice(5).trim();
  if (!symName) return { found: false, pos: -1, line: -1, endLine: -1 };
  const esc = symName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patternDefs = [
    { rx: new RegExp(`^[ \\t]*(?:async\\s+)?def\\s+${esc}\\s*\\(`, 'm'), lang: 'python' },
    { rx: new RegExp(`^[ \\t]*class\\s+${esc}\\b[^\\r\\n{]*:`, 'm'), lang: 'python' },
    { rx: new RegExp(`^[ \\t]*(?:export\\s+(?:default\\s+)?)?(?:async\\s+)?function\\s*\\*?\\s*(?:global:|script:|local:)?${esc}\\s*(?:\\(|\\{)`, 'im'), lang: 'brace' },
    { rx: new RegExp(`^[ \\t]*(?:export\\s+)?(?:const|let|var)\\s+${esc}\\s*=\\s*(?:async\\s+)?(?:function\\b|\\([^)]*\\)\\s*=>|[A-Za-z_]\\w*\\s*=>)`, 'm'), lang: 'brace' },
    { rx: new RegExp(`^[ \\t]*(?:export\\s+(?:default\\s+)?)?(?:abstract\\s+)?(?:class|interface|enum|struct)\\s+${esc}\\b`, 'm'), lang: 'brace' },
    { rx: new RegExp(`^[ \\t]*(?:(?:public|private|protected|internal|static|async|virtual|override|readonly)\\s+)+[A-Za-z0-9_<>\\[\\],.?\\s]+\\s+${esc}\\s*(?:\\(|=>|\\{)`, 'm'), lang: 'brace' },
    { rx: new RegExp(`CREATE\\s+(?:OR\\s+ALTER\\s+)?(?:PROCEDURE|PROC|FUNCTION|VIEW|TRIGGER|TABLE)\\s+(?:\\[?\\w+\\]?\\.)?\\[?${esc}\\]?\\b`, 'im'), lang: 'brace' },
    { rx: new RegExp(`(?:^\\s*(?:async\\s+)?${esc}\\s*\\([^)]*\\)\\s*\\{|\\bexports\\.${esc}\\s*=|\\b${esc}\\s*:\\s*(?:async\\s+)?function\\b)`, 'm'), lang: 'brace' }
  ];
  const lines = fc.split(/\r?\n/);
  for (const def of patternDefs) {
    const m = def.rx.exec(fc);
    if (m) {
      const startIdx = fc.slice(0, m.index).split(/\r?\n/).length - 1;
      const line = startIdx + 1;
      const endLine = detectSymbolBlockEndLine(lines, startIdx, def.lang);
      return { found: true, pos: m.index, line, endLine };
    }
  }
  return { found: false, pos: -1, line: -1, endLine: -1 };
}

function resolveSymbolAnchor(anchorToken, fileContent) {
  return resolveSymbolOrTextAnchor(fileContent, anchorToken);
}

function unquoteAssertToken(raw) {
  const s = String(raw || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")) || (s.startsWith('`') && s.endsWith('`'))) {
    const inner = s.slice(1, -1);
    return inner.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t').replace(/\\(["'`\\])/g, '$1');
  }
  return s;
}

function parseMachineAssertionsFromLine(assertBody, stepNum = 1) {
  const s = String(assertBody || '');
  const out = [];
  const fnRx = /(!?(?:CONTAINS|REGEX)|LIVE_MATCH)\s*\(/gi;
  let m;
  while ((m = fnRx.exec(s)) !== null) {
    const kind = m[1].toUpperCase();
    const openIdx = m.index + m[0].length - 1;
    let depth = 1, i = openIdx + 1;
    const args = [];
    let argStart = i;
    let expectRegex = true;
    while (i < s.length && depth > 0) {
      const ch = s[i];
      if (ch === '"' || ch === "'" || ch === '`') {
        const q = ch;
        i++;
        while (i < s.length) {
          if (s[i] === '\\') { i += 2; continue; }
          if (s[i] === q) { i++; break; }
          i++;
        }
        expectRegex = false;
        continue;
      }
      if (ch === '/' && expectRegex) {
        let j = i + 1, inClass = false, closed = false;
        while (j < s.length) {
          if (s[j] === '\\') { j += 2; continue; }
          if (s[j] === '[') { inClass = true; j++; continue; }
          if (s[j] === ']' && inClass) { inClass = false; j++; continue; }
          if (s[j] === '/' && !inClass) { closed = true; j++; break; }
          j++;
        }
        if (closed) {
          while (j < s.length && /[gimsuy]/.test(s[j])) j++;
          i = j;
          expectRegex = false;
          continue;
        }
      }
      if (ch === '(') { depth++; expectRegex = true; i++; continue; }
      if (ch === ')') {
        depth--;
        if (depth === 0) {
          const tail = s.slice(argStart, i).trim();
          if (tail) args.push(tail);
          i++;
          break;
        }
        expectRegex = false;
        i++;
        continue;
      }
      if (ch === ',' && depth === 1) {
        args.push(s.slice(argStart, i).trim());
        argStart = i + 1;
        expectRegex = true;
        i++;
        continue;
      }
      if (!/\s/.test(ch)) expectRegex = false;
      i++;
    }
    fnRx.lastIndex = i;
    if (args.length === 0) continue;
    const rawExpr = s.slice(m.index, i);
    if (kind === 'LIVE_MATCH') {
      out.push({
        stepNum,
        kind,
        file: unquoteAssertToken(args[0]),
        targetFile: args[1] ? unquoteAssertToken(args[1]) : null,
        value: '',
        flags: '',
        raw: rawExpr
      });
    } else {
      const fileArg = args.length >= 2 ? unquoteAssertToken(args[0]) : null;
      const patRaw = (args.length >= 2 ? args.slice(1).join(',') : args[0]).trim();
      if (kind === 'REGEX' || kind === '!REGEX') {
        const rxLit = patRaw.match(/^\/((?:\\.|[^\/\\])*)\/([gimsuy]*)$/);
        out.push({
          stepNum,
          kind,
          file: fileArg,
          targetFile: null,
          value: rxLit ? rxLit[1] : unquoteAssertToken(patRaw),
          flags: rxLit ? rxLit[2] : '',
          raw: rawExpr
        });
      } else {
        out.push({
          stepNum,
          kind,
          file: fileArg,
          targetFile: null,
          value: unquoteAssertToken(patRaw),
          flags: '',
          raw: rawExpr
        });
      }
    }
  }
  return out;
}

function resolveAssertPath(fileSpec, workspaceRoot) {
  const s = String(fileSpec || '').trim();
  if (!s) return '';
  if (/^~[\\\/]/.test(s) && USER_HOME) return path.resolve(USER_HOME, s.slice(2));
  return path.isAbsolute(s) ? path.resolve(s) : (workspaceRoot ? path.resolve(workspaceRoot, s) : path.resolve(s));
}

function evaluateStepMachineAsserts(assertList = [], workspaceRoot = '', defaultRelFiles = []) {
  if (!Array.isArray(assertList) || assertList.length === 0) return { ok: true, failures: [] };
  const failures = [];
  for (const item of assertList) {
    if (!item || !item.kind) continue;
    if (item.kind === 'LIVE_MATCH') {
      const srcPath = resolveAssertPath(item.file, workspaceRoot);
      let destSpec = item.targetFile;
      if (!destSpec && USER_HOME) {
        const mcpM = String(item.file || '').replace(/\\/g, '/').match(/^mcps\/([^\/]+)\/(.+)$/i);
        if (mcpM) destSpec = path.join(USER_HOME, '.gemini', 'mcp-servers', mcpM[1], mcpM[2]);
      }
      const destPath = resolveAssertPath(destSpec, workspaceRoot);
      if (!srcPath || !fs.existsSync(srcPath)) {
        failures.push(`${item.raw}: source file missing (${item.file})`);
        continue;
      }
      if (!destPath || !fs.existsSync(destPath)) {
        failures.push(`${item.raw}: live target missing (${destSpec || 'unresolved'})`);
        continue;
      }
      try {
        const b1 = fs.readFileSync(srcPath);
        const b2 = fs.readFileSync(destPath);
        if (Buffer.compare(b1, b2) !== 0) {
          failures.push(`${item.raw}: workspace bytes differ from live target`);
        }
      } catch (cmpErr) {
        failures.push(`${item.raw}: read comparison failed (${cmpErr.message})`);
      }
      continue;
    }

    const candidateFiles = item.file ? [item.file] : (defaultRelFiles.length > 0 ? defaultRelFiles : []);
    if (candidateFiles.length === 0) {
      failures.push(`${item.raw}: no target file specified or inferable from [OP_k.m]`);
      continue;
    }
    const checkSingleFile = (fRel) => {
      const full = resolveAssertPath(fRel, workspaceRoot);
      const exists = Boolean(full && fs.existsSync(full) && fs.statSync(full).isFile());
      if (item.kind === 'CONTAINS' || item.kind === 'REGEX') {
        if (!exists) return `${item.raw}: target file missing (${fRel})`;
      }
      if (!exists) return null;
      const normContent = fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
      if (item.kind === 'CONTAINS') {
        const needle = String(item.value || '').replace(/\r\n/g, '\n');
        if (!normContent.includes(needle)) return `${item.raw}: missing expected text in ${fRel}`;
      } else if (item.kind === '!CONTAINS') {
        const needle = String(item.value || '').replace(/\r\n/g, '\n');
        if (normContent.includes(needle)) return `${item.raw}: forbidden text still present in ${fRel}`;
      } else if (item.kind === 'REGEX') {
        try {
          const rx = new RegExp(item.value, item.flags || '');
          if (!rx.test(normContent)) return `${item.raw}: pattern not matched in ${fRel}`;
        } catch (rxErr) {
          return `${item.raw}: invalid regex (${rxErr.message})`;
        }
      } else if (item.kind === '!REGEX') {
        try {
          const rx = new RegExp(item.value, item.flags || '');
          if (rx.test(normContent)) return `${item.raw}: forbidden pattern matched in ${fRel}`;
        } catch (rxErr) {
          return `${item.raw}: invalid regex (${rxErr.message})`;
        }
      }
      return null;
    };

    for (const fRel of candidateFiles) {
      const failMsg = checkSingleFile(fRel);
      if (failMsg) failures.push(failMsg);
    }
  }
  return { ok: failures.length === 0, failures };
}

function simulateFplanDryRun(mdText, workspaceRoot, profile = 'flash_handoff', executedSteps = new Set()) {
  const errors = [], patches = [];
  const stepBlocks = String(mdText || '').split(/(?=^\s*\[STEP_\d+\b|^\s*(?:[-*+]|\d+\.|#{1,6})\s*(?:\*\*)?Step\s+\d+\b)/m);
  const memFiles = new Map();
  const fileLineEdits = new Map();
  const getPriorLineShift = (fullPathKey, declaredOrigLine) => {
    const edits = fileLineEdits.get(fullPathKey);
    if (!edits || edits.length === 0) return 0;
    let total = 0;
    for (const ed of edits) {
      if (ed.origLine < declaredOrigLine) total += ed.delta;
    }
    return total;
  };
  const mapCurrentToOrigLine = (fullPathKey, currLine) => {
    const edits = fileLineEdits.get(fullPathKey);
    if (!edits || edits.length === 0) return currLine;
    const sorted = edits.slice().sort((a, b) => a.origLine - b.origLine);
    let shift = 0;
    for (const ed of sorted) {
      if (ed.origLine + shift < currLine) shift += ed.delta;
      else break;
    }
    return Math.max(1, currLine - shift);
  };
  const escapeRxLiteral = (s) => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const blk of stepBlocks) {
    const sm = blk.match(/^\s*(?:\[STEP_(\d+)\b|(?:[-*+]|\d+\.|#{1,6})\s*(?:\*\*)?Step\s+(\d+)\b)/i);
    if (!sm) continue;
    const stepNum = parseInt(sm[1] || sm[2], 10);
    const stepExecDone = (executedSteps instanceof Set && executedSteps.has(stepNum)) || /\[\s*(?:EXECUTED|COMPLETED)\s*\]/i.test(blk.split(/\r?\n/)[0]);
    const cleanBlk = stripBlindspotSections(blk);
    const nonReplaceText = cleanBlk
      .replace(/<<<REPLACE\r?\n[\s\S]*?\r?\nREPLACE>>>/g, '')
      .replace(/^\s*\[(?:VERIFY|COMPLETE|CMD|CONTRACT|ASSERT|CALL|PROBE|HYGIENE|SWEEP|FAST_VERIFY|NO_COLLISION)_[^\]]*\]\s*$/gim, '');
    const codeFiles = new Set((nonReplaceText.match(/\b[A-Za-z0-9_.\-\/\\]+\.(?:js|ts|cs|sql|py|json)\b/g) || []).map(x => path.basename(x).toLowerCase()));
    if (profile === 'flash_handoff' && codeFiles.size > 1) {
      errors.push(`Step ${stepNum} (BLOCKED_BY_FPLAN_MULTI_FILE): fplan requires <=1 code file/step (found ${codeFiles.size})`);
    } else if ((profile === 'hydrogen' || profile === 'neon_high') && codeFiles.size > 3) {
      errors.push(`Step ${stepNum} (BLOCKED_BY_STEP_SIZING_GATE): ${profile} requires <=3 code files/step (found ${codeFiles.size})`);
    }

    const defaultFileM = cleanBlk.match(/\bFILE:\s*`?([^\s|\]`]+)`?/i) || cleanBlk.match(/\[OP_[0-9.]+\s*:\s*(?:EDIT|WRITE)\s+`?([^\s\]#|`]+)`?/i);
    const defaultOpM = cleanBlk.match(/\[OP_([0-9.]+)\s*:([^\]]*)\]/i);
    let activeRelFile = defaultFileM ? defaultFileM[1].trim() : null;
    let activeOpId = defaultOpM ? `OP_${defaultOpM[1]}` : null;
    let activeOpStartLine = null;
    let activeOpEndLine = null;
    let activeAllowLargeRefactor = false;
    if (defaultOpM) {
      const defLr = defaultOpM[2].match(/#L(\d+)(?:-L?(\d+))?/i);
      if (defLr) {
        activeOpStartLine = parseInt(defLr[1], 10);
        activeOpEndLine = parseInt(defLr[2] || defLr[1], 10);
      }
      activeAllowLargeRefactor = /\bALLOW_LARGE_REFACTOR\b/i.test(defaultOpM[2]);
    }
    const repRx = /<<<REPLACE\r?\n([\s\S]*?)\r?\nREPLACE>>>/g;
    let repM, lastEndIdx = 0;
    while ((repM = repRx.exec(cleanBlk)) !== null) {
      const seg = cleanBlk.slice(lastEndIdx, repM.index);
      lastEndIdx = repRx.lastIndex;
      const segFileMatches = Array.from(seg.matchAll(/(?:\bFILE:\s*`?([^\s|\]`]+)`?|\[OP_[0-9.]+\s*:\s*(?:EDIT|WRITE)\s+`?([^\s\]#|`]+)`?)/gi));
      if (segFileMatches.length > 0) {
        const lastFM = segFileMatches[segFileMatches.length - 1];
        activeRelFile = (lastFM[1] || lastFM[2]).trim();
      }
      const segOpMatches = Array.from(seg.matchAll(/\[OP_([0-9.]+)\s*:([^\]]*)\]/gi));
      if (segOpMatches.length > 0) {
        const lastOp = segOpMatches[segOpMatches.length - 1];
        activeOpId = `OP_${lastOp[1]}`;
        const opBody = lastOp[2] || '';
        const lrM = opBody.match(/#L(\d+)(?:-L?(\d+))?/i);
        activeOpStartLine = lrM ? parseInt(lrM[1], 10) : null;
        activeOpEndLine = lrM ? parseInt(lrM[2] || lrM[1], 10) : null;
        activeAllowLargeRefactor = /\bALLOW_LARGE_REFACTOR\b/i.test(opBody);
      } else if (segFileMatches.length > 0) {
        activeOpStartLine = null;
        activeOpEndLine = null;
        activeAllowLargeRefactor = false;
      }
      const tsMatches = Array.from(seg.matchAll(/TARGET_START:\s*`?([^\n`]+)`?/gi));
      const teMatches = Array.from(seg.matchAll(/TARGET_END:\s*`?([^\n`]+)`?/gi));
      if (!activeRelFile || tsMatches.length === 0) continue;

      const tStart = tsMatches[tsMatches.length - 1][1].trim();
      const tEnd = teMatches.length > 0 ? teMatches[teMatches.length - 1][1].trim() : tStart;
      const full = workspaceRoot ? path.resolve(workspaceRoot, activeRelFile) : path.resolve(activeRelFile);
      const replacementNorm = repM[1].replace(/\r\n/g, '\n');
      if (stepExecDone) {
        patches.push({ stepNum, opId: activeOpId, relFile: activeRelFile, fullPath: full, targetSlice: tStart, replacement: replacementNorm });
        continue;
      }
      if (!fs.existsSync(full)) { errors.push(`Step ${stepNum}: target file not found (${activeRelFile})`); continue; }
      const raw = memFiles.has(full) ? memFiles.get(full) : fs.readFileSync(full, 'utf8');
      const hasBom = raw.charCodeAt(0) === 0xFEFF, eol = raw.includes('\r\n') ? '\r\n' : '\n';
      const norm = (hasBom ? raw.slice(1) : raw).replace(/\r\n/g, '\n');
      const rawStartIdx = norm.indexOf(tStart);
      if (rawStartIdx === -1) { errors.push(`Step ${stepNum}: TARGET_START "${tStart}" not found in ${activeRelFile}`); continue; }
      const eIdx = tEnd === tStart ? rawStartIdx + tStart.length : norm.indexOf(tEnd, rawStartIdx + tStart.length);
      if (eIdx === -1) { errors.push(`Step ${stepNum}: TARGET_END "${tEnd}" not found in ${activeRelFile}`); continue; }
      let sIdx = rawStartIdx;
      const lineStartPos = norm.lastIndexOf('\n', rawStartIdx) + 1;
      const leadingBeforeStart = norm.slice(lineStartPos, rawStartIdx);
      if (leadingBeforeStart.length > 0 && /^[ \t]+$/.test(leadingBeforeStart) && /^[ \t]/.test(replacementNorm)) {
        sIdx = lineStartPos;
      }
      const sliceEndPos = tEnd === tStart ? eIdx : eIdx + tEnd.length;
      const slice = norm.slice(sIdx, sliceEndPos);
      const count = norm.split(slice).length - 1;
      if (count !== 1) { errors.push(`Step ${stepNum} (BLOCKED_BY_NON_UNIQUE_TARGET): slice count=${count} in ${activeRelFile}`); continue; }

      const sliceStartLine = norm.slice(0, sIdx).split('\n').length;
      const sliceEndLine = norm.slice(0, sliceEndPos).split('\n').length;
      const sliceLineSpan = sliceEndLine - sliceStartLine + 1;
      const opTag = activeOpId || 'PATCH';

      const nextStartIdx = tEnd !== tStart ? norm.indexOf(tStart, sIdx + tStart.length) : -1;
      if (!activeAllowLargeRefactor && nextStartIdx !== -1 && nextStartIdx < eIdx) {
        errors.push(`Step ${stepNum} (${opTag}) (BLOCKED_BY_PATCH_SPAN_COLLISION): TARGET_START "${tStart.slice(0, 80)}" occurs again inside matched slice (#L${sliceStartLine}-L${sliceEndLine}) in ${activeRelFile}; matched an earlier occurrence. Disambiguate TARGET_START.`);
        continue;
      }
      if (!activeAllowLargeRefactor && Number.isInteger(activeOpStartLine) && activeOpStartLine > 0) {
        const expectedStartLine = activeOpStartLine + getPriorLineShift(full, activeOpStartLine);
        const startPositions = [];
        let scanPos = 0;
        while (startPositions.length < 20) {
          const found = norm.indexOf(tStart, scanPos);
          if (found === -1) break;
          startPositions.push(found);
          scanPos = found + Math.max(1, tStart.length);
        }
        if (startPositions.length > 1 && Math.abs(sliceStartLine - expectedStartLine) > 80) {
          const firstDist = Math.abs(sliceStartLine - expectedStartLine);
          const closerPos = startPositions.slice(1).find(p => Math.abs(norm.slice(0, p).split('\n').length - expectedStartLine) < firstDist);
          if (closerPos !== undefined) {
            const closerLine = norm.slice(0, closerPos).split('\n').length;
            errors.push(`Step ${stepNum} (${opTag}) (BLOCKED_BY_PATCH_SPAN_COLLISION): TARGET_START "${tStart.slice(0, 80)}" matched earlier occurrence at #L${sliceStartLine} instead of declared #L${activeOpStartLine} (closer match at #L${closerLine}) in ${activeRelFile}. Disambiguate TARGET_START.`);
            continue;
          }
        }
      }
      if (!activeAllowLargeRefactor && sliceLineSpan > PATCH_SLICE_MAX_LINES) {
        errors.push(`Step ${stepNum} (${opTag}) (BLOCKED_BY_PATCH_SPAN_COLLISION): compiled TARGET_START..TARGET_END slice spans ${sliceLineSpan} lines (#L${sliceStartLine}-L${sliceEndLine}, >${PATCH_SLICE_MAX_LINES} ceiling) in ${activeRelFile}. Narrow TARGET_START..TARGET_END or tag ALLOW_LARGE_REFACTOR.`);
        continue;
      }
      if (!activeAllowLargeRefactor && sliceLineSpan > 1) {
        const interiorLines = slice.split('\n').slice(1);
        const droppedBoundaries = [];
        for (const rawLn of interiorLines) {
          const caseM = rawLn.match(/^\s*case\s+(['"`][^'"`\r\n]+['"`]|\d+)\s*:/);
          if (caseM) {
            const caseRx = new RegExp(`^\\s*case\\s+${escapeRxLiteral(caseM[1])}\\s*:`, 'm');
            if (!caseRx.test(replacementNorm)) droppedBoundaries.push(`case ${caseM[1]}:`);
            continue;
          }
          const symM = rawLn.match(/^(?:export\s+)?(?:async\s+)?(function|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/);
          if (symM) {
            const tok = `${symM[1]} ${symM[2]}`;
            if (!new RegExp(`\\b${symM[1]}\\s+${escapeRxLiteral(symM[2])}\\b`).test(replacementNorm)) droppedBoundaries.push(tok);
          }
        }
        if (droppedBoundaries.length > 0) {
          errors.push(`Step ${stepNum} (${opTag}) (BLOCKED_BY_PATCH_SPAN_COLLISION): compiled slice (#L${sliceStartLine}-L${sliceEndLine}) in ${activeRelFile} drops interior handler/symbol boundary (${droppedBoundaries.slice(0, 3).join(', ')}); verify TARGET_START..TARGET_END or tag ALLOW_LARGE_REFACTOR.`);
          continue;
        }
      }

      const nextNorm = norm.slice(0, sIdx) + replacementNorm + norm.slice(sIdx + slice.length);
      const lineDelta = replacementNorm.split('\n').length - slice.split('\n').length;
      if (lineDelta !== 0) {
        if (!fileLineEdits.has(full)) fileLineEdits.set(full, []);
        fileLineEdits.get(full).push({ origLine: mapCurrentToOrigLine(full, sliceStartLine), delta: lineDelta });
      }
      memFiles.set(full, (hasBom ? '\uFEFF' : '') + (eol === '\r\n' ? nextNorm.replace(/\n/g, '\r\n') : nextNorm));
      patches.push({ stepNum, opId: activeOpId, relFile: activeRelFile, fullPath: full, targetSlice: slice, replacement: replacementNorm, sliceStartLine, sliceEndLine, sliceLineSpan });
    }
  }
  if (memFiles.size > 0) {
    const syntaxCheck = pgVerifier.validatePatchedBuffersSyntax(memFiles, workspaceRoot);
    if (!syntaxCheck.ok) {
      errors.push(...syntaxCheck.errors);
    }
  }
  return { ok: errors.length === 0, errors, patches, memFiles };
}

function normalizeVerifyCmd(raw) {
  if (raw === null || raw === undefined) return null;
  let cleaned = String(raw).trim();
  if (!cleaned) return null;
  cleaned = cleaned.replace(/^\s*VERIFY_CMD\s*[:=]\s*/i, '');
  cleaned = cleaned.replace(/\s*\|\s*EXPECT\s*:[\s\S]*$/i, '');
  cleaned = cleaned.trim().replace(/^`([^`]+)`$/, '$1').trim();
  if (!cleaned || /^(?:none|n\/a|null|noop|skip|-|\u2014)$/i.test(cleaned)) return null;
  return cleaned;
}

function parseHygieneDirective(body, stepNum = 1) {
  const raw = String(body || '').trim();
  const parts = raw.split('|').map(p => p.trim()).filter(Boolean);
  let file = null, bom = null, eol = null, noEmdash = false, noNonAscii = false, freshMini = null;
  const unknownTokens = [];
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    const fileM = seg.match(/^file\s*[:=]\s*["'`]?([^"'`]+)["'`]?$/i);
    if (fileM) { file = fileM[1].trim(); continue; }
    const bomM = seg.match(/^BOM\s*[:=]\s*(0|1|true|false)$/i);
    if (bomM) { bom = (bomM[1] === '1' || bomM[1].toLowerCase() === 'true') ? 1 : 0; continue; }
    const eolM = seg.match(/^EOL\s*[:=]\s*(CRLF|LF)$/i);
    if (eolM) { eol = eolM[1].toUpperCase(); continue; }
    if (/^!EMDASH$/i.test(seg) || /^EMDASH\s*[:=]\s*(?:0|false)$/i.test(seg)) { noEmdash = true; continue; }
    if (/^!NONASCII$/i.test(seg) || /^ASCII\s*[:=]\s*(?:1|true)$/i.test(seg) || /^NONASCII\s*[:=]\s*(?:0|false)$/i.test(seg)) { noNonAscii = true; continue; }
    if (/^ASCII\s*[:=]\s*(?:0|false)$/i.test(seg)) { noNonAscii = false; continue; }
    const fmM = seg.match(/^FRESH_MINI\s*[:=]\s*["'`]?([^"'`]+)["'`]?$/i);
    if (fmM) {
      const val = fmM[1].trim();
      freshMini = val.toLowerCase() === 'true' ? true : (val.toLowerCase() === 'false' ? false : val);
      continue;
    }
    if (i === 0 && !file && !seg.includes('=') && !seg.startsWith('!') && !/\s/.test(seg) && /^[A-Za-z0-9_.\-/\\]+\.[A-Za-z0-9]+$/.test(seg.replace(/^["'`]|["'`]$/g, ''))) {
      file = seg.replace(/^["'`]|["'`]$/g, '').trim();
      continue;
    }
    unknownTokens.push(seg);
  }
  return { stepNum, raw, file, bom, eol, noEmdash, noNonAscii, freshMini, unknownTokens };
}

function splitAnirSegments(raw) {
  const s = String(raw || '');
  const parts = [];
  let buf = '';
  let inQuote = null;
  let inRegex = false;
  let inCharClass = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inRegex) {
      buf += ch;
      if (ch === '\\' && i + 1 < s.length) {
        buf += s[++i];
      } else if (ch === '[') {
        inCharClass = true;
      } else if (ch === ']' && inCharClass) {
        inCharClass = false;
      } else if (ch === '/' && !inCharClass) {
        inRegex = false;
      }
      continue;
    }
    if (inQuote) {
      buf += ch;
      if (ch === '\\' && i + 1 < s.length) {
        buf += s[++i];
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inQuote = ch;
      buf += ch;
      continue;
    }
    if (ch === '/' && (i === 0 || /[\s:=|]/.test(s[i - 1]))) {
      let cc = false;
      let closeIdx = -1;
      for (let j = i + 1; j < s.length; j++) {
        const cj = s[j];
        if (cj === '\\') { j++; continue; }
        if (cj === '[') { cc = true; continue; }
        if (cj === ']' && cc) { cc = false; continue; }
        if (cj === '/' && !cc) { closeIdx = j; break; }
      }
      if (closeIdx > i + 1) {
        const tail = s.slice(closeIdx + 1);
        if (/^[gimsuy]*(?:\s*(?:\||$))/.test(tail)) {
          inRegex = true;
          inCharClass = false;
          buf += ch;
          continue;
        }
      }
    }
    if (ch === '|') {
      const trimmed = buf.trim();
      if (trimmed) parts.push(trimmed);
      buf = '';
      continue;
    }
    buf += ch;
  }
  const tailTrimmed = buf.trim();
  if (tailTrimmed) parts.push(tailTrimmed);
  return parts;
}

function parseSweepDirective(body, stepNum = 1) {
  const raw = String(body || '').trim();
  const parts = splitAnirSegments(raw);
  let dir = '.', pattern = null, flags = '', expectMax = 0, expectMin = null, glob = null;
  let hasExplicitMax = false, hasExplicitMin = false;
  const unknownKeys = [];
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    const dirM = seg.match(/^(?:dir|path|scope)\s*[:=]\s*["'`]?([^"'`]+)["'`]?$/i);
    if (dirM) { dir = dirM[1].trim(); continue; }
    const patM = seg.match(/^(?:pattern|regex|match)\s*[:=]\s*(.+)$/i);
    if (patM) {
      const pRaw = patM[1].trim();
      const rxLit = pRaw.match(/^\/((?:\\.|[^\/\\])*)\/([gimsuy]*)$/);
      if (rxLit) { pattern = rxLit[1]; flags = rxLit[2]; }
      else { pattern = unquoteAssertToken(pRaw); flags = ''; }
      continue;
    }
    const flagsM = seg.match(/^flags\s*[:=]\s*["'`]?([gimsuy]*)["'`]?$/i);
    if (flagsM) { flags = flagsM[1].trim(); continue; }
    const maxM = seg.match(/^(?:expect_max|expect|max)\s*[:=]\s*(\d+)$/i);
    if (maxM) { expectMax = parseInt(maxM[1], 10); hasExplicitMax = true; continue; }
    const minM = seg.match(/^(?:expect_min|min)\s*[:=]\s*(\d+)$/i);
    if (minM) { expectMin = parseInt(minM[1], 10); hasExplicitMin = true; continue; }
    const globM = seg.match(/^(?:glob|ext)\s*[:=]\s*["'`]?([^"'`]+)["'`]?$/i);
    if (globM) { glob = globM[1].trim(); continue; }
    if (i === 0 && !seg.includes('=') && !seg.includes(':')) {
      dir = seg.replace(/^["'`]|["'`]$/g, '').trim();
      continue;
    }
    if (i === 1 && !pattern && !seg.includes('=')) {
      const rxLit = seg.match(/^\/((?:\\.|[^\/\\])*)\/([gimsuy]*)$/);
      if (rxLit) { pattern = rxLit[1]; flags = rxLit[2]; }
      else { pattern = unquoteAssertToken(seg); }
      continue;
    }
    const keyPart = seg.includes('=') ? seg.split('=')[0].trim() : seg;
    unknownKeys.push(keyPart);
  }
  if (hasExplicitMin && !hasExplicitMax) expectMax = null;
  return { stepNum, raw, dir, pattern, flags, expectMax, expectMin, glob, unknownKeys };
}

function parseNoCollisionDirective(body, stepNum = 1) {
  const raw = String(body || '').trim();
  const parts = splitAnirSegments(raw);
  let file = null, token = null, max = 0;
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    const fileM = seg.match(/^(?:file|path)\s*[:=]\s*["'`]?([^"'`]+)["'`]?$/i);
    if (fileM) { file = fileM[1].trim(); continue; }
    const tokM = seg.match(/^(?:token|symbol|pattern|name)\s*[:=]\s*(.+)$/i);
    if (tokM) { token = unquoteAssertToken(tokM[1].trim()); continue; }
    const maxM = seg.match(/^(?:max|expect_max)\s*[:=]\s*(\d+)$/i);
    if (maxM) { max = parseInt(maxM[1], 10); continue; }
    if (!file && i === 0 && !seg.includes('=')) {
      file = seg.replace(/^["'`]|["'`]$/g, '').trim();
    } else if (!token && i <= 1) {
      token = unquoteAssertToken(seg);
    }
  }
  return { stepNum, raw, file, token, max };
}

function evaluateStepHygieneChecks(hygieneList = [], workspaceRoot = '', defaultRelFiles = []) {
  if (!Array.isArray(hygieneList) || hygieneList.length === 0) return { ok: true, checked: 0, failures: [] };
  const failures = [];
  let checked = 0;
  for (const rule of hygieneList) {
    if (!rule) continue;
    const targets = rule.file ? [rule.file] : (defaultRelFiles.length > 0 ? defaultRelFiles : []);
    if (targets.length === 0) {
      failures.push(`[HYGIENE_${rule.stepNum}]: no target file specified or inferable`);
      continue;
    }
    for (const rel of targets) {
      const full = resolveAssertPath(rel, workspaceRoot);
      if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
        failures.push(`${rel}: target file missing for HYGIENE check`);
        continue;
      }
      checked++;
      const buf = fs.readFileSync(full);
      const hasBom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
      const hasDoubleBom = buf.length >= 6 && hasBom && buf[3] === 0xEF && buf[4] === 0xBB && buf[5] === 0xBF;
      if (rule.bom === 1) {
        if (!hasBom) failures.push(`${rel}: missing required UTF-8 BOM (BOM=1)`);
        else if (hasDoubleBom) failures.push(`${rel}: duplicate double UTF-8 BOM detected (BOM=1)`);
      } else if (rule.bom === 0 && hasBom) {
        failures.push(`${rel}: unexpected UTF-8 BOM present (BOM=0)`);
      }
      const txt = buf.toString('utf8');
      if (rule.eol === 'CRLF' && /(?<!\r)\n/.test(txt)) {
        failures.push(`${rel}: LF-only line ending(s) detected (EOL=CRLF required)`);
      } else if (rule.eol === 'LF' && /\r/.test(txt)) {
        failures.push(`${rel}: CR/CRLF line ending(s) detected (EOL=LF required)`);
      }
      if (rule.noEmdash && txt.includes('\u2014')) {
        failures.push(`${rel}: forbidden U+2014 em-dash detected (!EMDASH)`);
      }
      if (rule.noNonAscii && /[^\x00-\x7F]/.test(txt)) {
        failures.push(`${rel}: forbidden non-ASCII character (byte > 127) detected (!NONASCII)`);
      }
      if (rule.freshMini) {
        let derivPath = '';
        if (typeof rule.freshMini === 'string') {
          derivPath = resolveAssertPath(rule.freshMini, workspaceRoot);
        } else {
          const ext = path.extname(full);
          derivPath = ext ? full.slice(0, -ext.length) + '.min' + ext : full + '.min';
        }
        if (!derivPath || !fs.existsSync(derivPath)) {
          failures.push(`${rel}: minified derivative missing (${path.basename(derivPath || 'unknown')})`);
        } else {
          const srcSt = fs.statSync(full);
          const minSt = fs.statSync(derivPath);
          if (minSt.mtimeMs + 5 < srcSt.mtimeMs) {
            failures.push(`${rel}: stale minified derivative (${path.basename(derivPath)} older than source)`);
          }
        }
      }
    }
  }
  return { ok: failures.length === 0, checked, failures };
}

function evaluateStepSweepChecks(sweepList = [], workspaceRoot = '') {
  if (!Array.isArray(sweepList) || sweepList.length === 0) return { ok: true, checked: 0, failures: [] };
  const failures = [];
  let checked = 0;
  const skipDirs = new Set(['node_modules', '.svn', '.git', 'scratch', 'temp', '.gemini']);
  for (const rule of sweepList) {
    if (!rule || !rule.pattern) continue;
    checked++;
    const baseDir = resolveAssertPath(rule.dir || '.', workspaceRoot);
    if (!baseDir || !fs.existsSync(baseDir)) {
      failures.push(`[SWEEP_${rule.stepNum}]: directory not found (${rule.dir})`);
      continue;
    }
    let rx;
    try {
      rx = new RegExp(rule.pattern, rule.flags.includes('g') ? rule.flags : (rule.flags + 'g'));
    } catch (rxErr) {
      failures.push(`[SWEEP_${rule.stepNum}]: invalid pattern (${rxErr.message})`);
      continue;
    }
    let globRx = null;
    if (rule.glob) {
      const esc = rule.glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
      globRx = new RegExp(`^${esc}$`, 'i');
    }
    let totalMatches = 0;
    const hitFiles = [];
    const scanTarget = (curPath, depth) => {
      if (depth > 6) return;
      const st = fs.statSync(curPath);
      if (st.isFile()) {
        const bName = path.basename(curPath);
        if (globRx && !globRx.test(bName)) return;
        if (st.size > 2 * 1024 * 1024) return;
        const content = fs.readFileSync(curPath, 'utf8');
        rx.lastIndex = 0;
        const m = content.match(rx);
        if (m && m.length > 0) {
          totalMatches += m.length;
          if (hitFiles.length < 5) hitFiles.push(`${path.relative(workspaceRoot || baseDir, curPath).replace(/\\/g, '/')}(${m.length})`);
        }
        return;
      }
      if (!st.isDirectory()) return;
      for (const ent of fs.readdirSync(curPath, { withFileTypes: true })) {
        if (ent.isDirectory()) {
          if (skipDirs.has(ent.name.toLowerCase()) || /^__mock/i.test(ent.name)) continue;
          scanTarget(path.join(curPath, ent.name), depth + 1);
        } else if (ent.isFile()) {
          scanTarget(path.join(curPath, ent.name), depth + 1);
        }
      }
    };
    try {
      scanTarget(baseDir, 0);
    } catch (scanErr) {
      failures.push(`[SWEEP_${rule.stepNum}]: scan error (${scanErr.message})`);
      continue;
    }
    if (rule.expectMax !== null && totalMatches > rule.expectMax) {
      failures.push(`[SWEEP_${rule.stepNum}]: pattern "${rule.pattern}" matched ${totalMatches} time(s) in ${rule.dir} (> expect_max=${rule.expectMax}; hits: ${hitFiles.join(', ')})`);
    }
    if (rule.expectMin !== null && totalMatches < rule.expectMin) {
      failures.push(`[SWEEP_${rule.stepNum}]: pattern "${rule.pattern}" matched ${totalMatches} time(s) in ${rule.dir} (< expect_min=${rule.expectMin})`);
    }
  }
  return { ok: failures.length === 0, checked, failures };
}

function queryEncyclopediaKnownTraps(featureTitle, targetFiles = []) {
  try {
    const spineDir = path.join(USER_HOME, '.gemini', 'antigravity', 'spine');
    const dbPath = path.join(spineDir, 'encyclopedia.db');
    if (!fs.existsSync(dbPath)) return '';
    const tokens = new Set();
    const raw = `${featureTitle || ''} ${(Array.isArray(targetFiles) ? targetFiles.join(' ') : '')}`.toLowerCase();
    for (const tok of (raw.match(/[a-z0-9_]{3,}/g) || []).slice(0, 12)) {
      if (!/^(?:the|and|for|with|from|step|edit|file|test|spec|plan|docs|mcps)$/.test(tok)) tokens.add(tok);
    }
    if (tokens.size === 0) return '';
    const ftsQ = `(${Array.from(tokens).slice(0, 8).map(t => `"${t}"*`).join(' OR ')}) AND ("trap"* OR "gotcha"* OR "pitfall"* OR "defect"* OR "regression"* OR "bug"* OR "failure"*)`;
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare(`
        SELECT e.canonical_topic_key, e.title, e.zoom0_gist
        FROM encyclopedia_fts
        JOIN encyclopedia_entries e ON e.entry_id = encyclopedia_fts.entry_id
        WHERE encyclopedia_fts MATCH ?
          AND e.lifecycle_status = 'ACTIVE'
          AND e.trust_tier != 'ARCHIVE_QUARANTINE'
        ORDER BY bm25(encyclopedia_fts, 2.0, 2.5, 3.0, 1.8, 1.0) ASC
        LIMIT 2;
      `).all(ftsQ);
      if (!rows || rows.length === 0) return '';
      return '\n' + rows.map(r => `[KNOWN_TRAP: ${r.canonical_topic_key} | ${String(r.zoom0_gist || r.title).replace(/\s+/g, ' ').slice(0, 130)}]`).join('\n');
    } finally {
      try { db.close(); } catch (_) {}
    }
  } catch (_) {
    return '';
  }
}

function compilePlanToAnir(mdText, workspaceRoot, completedStepNums = new Set(), opts = {}) {
  const ops = [], anchorErrors = [], stepOps = {};
  const stepVerifyCmds = {}, stepContracts = {}, stepAsserts = {}, stepMachineAsserts = {}, stepCompleteFlags = {}, stepCmds = {}, stepCalls = {};
  const stepProbes = {}, stepHygiene = {}, stepSweeps = {}, stepFastVerify = {}, stepNoCollisions = {};
  const opMetaList = [];
  const explicitOpSteps = new Set();
  const createdByStep = new Map();
  let metaBump = null;
  let deferGistSync = false;
  let inFlightModifiedSet = null;
  const isFileInFlightMutated = (relPath) => {
    if (!opts || opts.preserveProgress !== true || !workspaceRoot) return false;
    if (inFlightModifiedSet === null) {
      inFlightModifiedSet = new Set();
      const vcs = readVcsStatusRaw(findVcsRootUpwards(workspaceRoot) || workspaceRoot);
      if (vcs && typeof vcs.rawStatus === 'string') {
        for (const rawLine of vcs.rawStatus.split(/\r?\n/)) {
          if (!rawLine || !rawLine.trim()) continue;
          const rel = vcs.isSvn
            ? rawLine.slice(8).trim()
            : rawLine.slice(3).trim().replace(/^.*->\s*/, '');
          if (rel) inFlightModifiedSet.add(path.resolve(vcs.root, rel).toLowerCase().replace(/\\/g, '/'));
        }
      }
    }
    return inFlightModifiedSet.has(path.resolve(workspaceRoot, relPath).toLowerCase().replace(/\\/g, '/'));
  };
  const verMatch = String(mdText || '').match(/\[ANIR_PLAN(?:\s+v(4\.[012])|[^\]]*\bVER:\s*(4\.[012]))\b/i);
  const planVersion = verMatch ? (verMatch[1] || verMatch[2]) : '4.0';
  const fileCache = new Map();
  const readCachedDiskFile = (fullPath) => {
    if (fileCache.has(fullPath)) return fileCache.get(fullPath);
    if (!fs.existsSync(fullPath)) { fileCache.set(fullPath, null); return null; }
    try {
      const txt = fs.readFileSync(fullPath, 'utf8');
      fileCache.set(fullPath, txt);
      return txt;
    } catch (readErr) {
      void readErr;
      fileCache.set(fullPath, null);
      return null;
    }
  };

  const executedSteps = new Set(completedStepNums);
  const lines = String(mdText || '').split(/\r?\n/);
  const profile = detectProfileFromPlanContent(mdText);
  const hasReplaceBlocks = /<<<REPLACE\r?\n[\s\S]*?\r?\nREPLACE>>>/.test(String(mdText || ''));
  const dryRun = (profile === 'flash_handoff' || (hasReplaceBlocks && (profile === 'hydrogen' || profile === 'neon_high' || profile === 'flash_handoff' || profile === 'argon')))
    ? simulateFplanDryRun(mdText, workspaceRoot, profile || 'hydrogen', executedSteps)
    : { ok: true, errors: [], patches: [], memFiles: new Map() };
  if (!dryRun.ok) anchorErrors.push(...dryRun.errors);

  const getFileContentAtStep = (fullPath, stepNum) => {
    const disk = readCachedDiskFile(fullPath);
    if (disk === null) return null;
    const resolvedFull = path.resolve(fullPath);
    const priorPatches = (dryRun.patches || []).filter(p =>
      !executedSteps.has(p.stepNum) &&
      p.stepNum < stepNum &&
      path.resolve(p.fullPath) === resolvedFull
    );
    if (priorPatches.length === 0) return disk;
    let cur = disk.replace(/\r\n/g, '\n');
    for (const p of priorPatches) {
      const sliceNorm = String(p.targetSlice || '').replace(/\r\n/g, '\n');
      const idx = cur.indexOf(sliceNorm);
      if (idx !== -1) {
        cur = cur.slice(0, idx) + String(p.replacement || '').replace(/\r\n/g, '\n') + cur.slice(idx + sliceNorm.length);
      }
    }
    return cur;
  };

  let currentStepNum = 1, verifyCmd = null, inReplaceBlock = false;
  const vcMatch = String(mdText || '').replace(/<<<REPLACE\r?\n[\s\S]*?\r?\nREPLACE>>>/g, '').match(/\bVERIFY_CMD:\s*([^|\]\r\n]+)/i);
  if (vcMatch) verifyCmd = normalizeVerifyCmd(vcMatch[1]);
  const stepHeaderRx = /^\s*(?:[-*+]|\d+\.|\#{1,6})\s*(?:\*\*)?Step\s+(\d+)\b[^:]*?(?:\[([A-Z_ ]+)\])?/i;
  const anirStepRx = /^\s*\[STEP_(\d+)\s*\|([^\]]+)\]/i;
  const opRx = /^\s*(?:[-*+]\s*)?`?\[OP_([0-9.]+)\s*:\s*(EDIT|WRITE|DELETE)\s+`?([^\s\]#|`]+)`?(?:\s+#L(\d+)(?:-L?(\d+))?)?(?:\s*\|(.*))?\]`?\s*$/i;
  const opPipeRx = /^\s*(?:[-*+]\s*)?`?\[OP_([0-9.]+)\|(EDIT|WRITE|DELETE)\|([^|\]]+)(?:\|([^|\]]*))?(?:\|L(\d+)(?:-L?(\d+))?)?(?:\|SHA:([a-f0-9]{6,64}))?(?:\|([^\]]*))?\]`?\s*$/i;
  const anchorRx = /`?TARGET_ANCHOR`?\s*:\s*`([^`\n]+)`\s*\(?\s*in\s+`([^`\n]+)`\s*\)?/i;
  const metaRx = /^\s*\[META(?:\s*:|\s*\|)\s*(.+)\]\s*$/i;
  const stepTagRx = /^\s*\[(VERIFY|CONTRACT|ASSERT|COMPLETE|CMD|CALL|PROBE|HYGIENE|SWEEP|FAST_VERIFY|NO_COLLISION)_(\d+)(?:\.(\d+))?\s*:\s*(.+)\]\s*$/i;

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (/^\s*<<<REPLACE\s*$/.test(line)) { inReplaceBlock = true; continue; }
    if (/^\s*REPLACE>>>\s*$/.test(line)) { inReplaceBlock = false; continue; }
    if (inReplaceBlock) continue;

    const metaM = line.match(metaRx);
    if (metaM) {
      const mBody = metaM[1];
      if (/\bDEFER_GIST_SYNC\b/i.test(mBody)) deferGistSync = true;
      const bumpM = mBody.match(/\bBUMP\s*(?:=|:|\s)\s*([0-9]+\.[0-9]+\.[0-9]+)\s*->\s*([0-9]+\.[0-9]+\.[0-9]+)/i);
      const modM = mBody.match(/\bMODULE\s*(?:=|:|\s)\s*([^\s|\]]+)/i);
      if (bumpM) {
        metaBump = {
          oldVersion: bumpM[1],
          newVersion: bumpM[2],
          module: modM ? modM[1].trim() : (metaBump && metaBump.module) || null
        };
      } else if (modM && metaBump && !metaBump.module) {
        metaBump.module = modM[1].trim();
      }
      continue;
    }

    const stTagM = line.match(stepTagRx);
    if (stTagM) {
      const tagKind = stTagM[1].toUpperCase();
      const sNum = parseInt(stTagM[2], 10);
      const subId = stTagM[3] ? `${stTagM[2]}.${stTagM[3]}` : stTagM[2];
      const body = stTagM[4].trim();
      if (tagKind === 'VERIFY') stepVerifyCmds[sNum] = normalizeVerifyCmd(body);
      else if (tagKind === 'CONTRACT') stepContracts[sNum] = stepContracts[sNum] ? `${stepContracts[sNum]} | ${body}` : body;
      else if (tagKind === 'ASSERT') {
        stepAsserts[sNum] = stepAsserts[sNum] ? `${stepAsserts[sNum]} | ${body}` : body;
        const parsedAsserts = parseMachineAssertionsFromLine(body, sNum);
        if (parsedAsserts.length > 0) {
          if (!stepMachineAsserts[sNum]) stepMachineAsserts[sNum] = [];
          stepMachineAsserts[sNum].push(...parsedAsserts);
        }
      } else if (tagKind === 'CMD') {
        if (!stepCmds[sNum]) stepCmds[sNum] = [];
        stepCmds[sNum].push({ id: subId, cmd: body });
      } else if (tagKind === 'CALL') {
        if (!stepCalls[sNum]) stepCalls[sNum] = [];
        stepCalls[sNum].push({ id: subId, raw: body });
      } else if (tagKind === 'PROBE') {
        if (!stepProbes[sNum]) stepProbes[sNum] = [];
        stepProbes[sNum].push(body);
      } else if (tagKind === 'HYGIENE') {
        if (!stepHygiene[sNum]) stepHygiene[sNum] = [];
        stepHygiene[sNum].push(parseHygieneDirective(body, sNum));
      } else if (tagKind === 'SWEEP') {
        if (!stepSweeps[sNum]) stepSweeps[sNum] = [];
        stepSweeps[sNum].push(parseSweepDirective(body, sNum));
      } else if (tagKind === 'NO_COLLISION') {
        if (!stepNoCollisions[sNum]) stepNoCollisions[sNum] = [];
        stepNoCollisions[sNum].push(parseNoCollisionDirective(body, sNum));
      } else if (tagKind === 'FAST_VERIFY') {
        stepFastVerify[sNum] = normalizeVerifyCmd(body);
      } else if (tagKind === 'COMPLETE') {
        const vtcM = body.match(/\bverify_tree_change\s*[:=]\s*(true|false)/i);
        const sdcM = body.match(/\bskip_delta_check\s*[:=]\s*(true|false)/i);
        const avM = body.match(/\bauto_verify\s*[:=]\s*(true|false)/i);
        const vcM = body.match(/\bverify_cmd\s*[:=]\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/i);
        const rawCompleteVc = vcM ? (vcM[1] !== undefined ? vcM[1].replace(/\\"/g, '"') : vcM[2]) : undefined;
        stepCompleteFlags[sNum] = {
          raw: body,
          verify_tree_change: vtcM ? vtcM[1].toLowerCase() === 'true' : undefined,
          skip_delta_check: sdcM ? sdcM[1].toLowerCase() === 'true' : undefined,
          auto_verify: avM ? avM[1].toLowerCase() === 'true' : undefined,
          verify_cmd: rawCompleteVc !== undefined ? normalizeVerifyCmd(rawCompleteVc) : undefined
        };
      }
      continue;
    }

    const asm = line.match(anirStepRx);
    if (asm) {
      currentStepNum = parseInt(asm[1], 10);
      const body = asm[2];
      const fM = body.match(/\bFILES?:\s*`?([^|`\]\n]+)`?/i);
      const isSingleFileSpec = /\bFILE:\s*`?([^\s|\]`]+)`?/i.test(body);
      const opM = body.match(/\bOP:\s*(EDIT|WRITE|DELETE)/i);
      const ancM = body.match(/\bANCHOR:\s*(?:"((?:[^"\\]|\\.)+)"|`([^`]+)`)/i);
      const ancToken = ancM ? (ancM[1] ? ancM[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\') : ancM[2]) : null;
      if (isSingleFileSpec && fM) {
        const relFile = fM[1].trim(), verb = opM ? opM[1].toUpperCase() : 'EDIT';
        const fullPath = workspaceRoot ? path.resolve(workspaceRoot, relFile) : path.resolve(relFile);
        if (verb === 'WRITE') {
          const rk = relFile.replace(/\\/g, '/').toLowerCase();
          if (!createdByStep.has(rk) || currentStepNum < createdByStep.get(rk)) createdByStep.set(rk, currentStepNum);
        }
        let lRange = '';
        if (ancToken) {
          const fc = getFileContentAtStep(fullPath, currentStepNum);
          if (fc !== null) {
            const resolved = resolveSymbolOrTextAnchor(fc, ancToken);
            if (!resolved.found && verb === 'EDIT' && !executedSteps.has(currentStepNum)) anchorErrors.push(`ANCHOR "${ancToken}" not found in ${relFile}`);
            else if (resolved.found) { const ln = fc.slice(0, resolved.pos).split(/\r?\n/).length; lRange = `:#L${ln}-${ln + 15}`; }
          }
        }
        const fOp = `[OP_${currentStepNum}.1:${verb}:${relFile}${lRange}]`;
        ops.push(fOp);
        if (!stepOps[currentStepNum]) stepOps[currentStepNum] = [];
        stepOps[currentStepNum].push(fOp);
        if (ancToken) stepOps[currentStepNum].push(`[ANCHOR: ${relFile} | "${ancToken}"]`);
      }
      continue;
    }
    const sm = line.match(stepHeaderRx);
    if (sm) {
      currentStepNum = parseInt(sm[1], 10);
      const tag = sm[2] ? sm[2].toUpperCase().replace(/\s+/g, '_') : '';
      if (tag === 'EXECUTED' || tag === 'COMPLETED') executedSteps.add(currentStepNum);
    }
    const opMatch = line.match(opRx);
    const opPipeMatch = !opMatch ? line.match(opPipeRx) : null;
    if (opMatch || opPipeMatch) {
      let opId, verb, relFile, lStart, lEnd, trailingMeta, inlineAnchor = null, pipeSha = null;
      if (opMatch) {
        [, opId, verb, relFile, lStart, lEnd, trailingMeta] = opMatch;
        const beforeSpec = trailingMeta ? trailingMeta.split(/\|\s*SPEC\s*:/i)[0] : '';
        const inlineAncM = beforeSpec.match(/\bANCHOR:\s*(?:"((?:[^"\\]|\\.)+)"|`([^`]+)`)/i);
        inlineAnchor = inlineAncM ? (inlineAncM[1] ? inlineAncM[1].replace(/\\"/g, '"').replace(/\\\\/g, '\\') : inlineAncM[2]) : null;
      } else {
        [, opId, verb, relFile, inlineAnchor, lStart, lEnd, pipeSha, trailingMeta] = opPipeMatch;
        relFile = relFile.trim();
        inlineAnchor = inlineAnchor && inlineAnchor.trim() ? inlineAnchor.trim() : null;
        pipeSha = pipeSha ? pipeSha.trim().toLowerCase() : null;
      }
      const stepIdx = parseInt(opId.split('.')[0], 10) || currentStepNum;
      explicitOpSteps.add(stepIdx);
      if (verb.toUpperCase() === 'WRITE') {
        const rk = relFile.replace(/\\/g, '/').toLowerCase();
        if (!createdByStep.has(rk) || stepIdx < createdByStep.get(rk)) createdByStep.set(rk, stepIdx);
      }
      const fullPath = workspaceRoot ? path.resolve(workspaceRoot, relFile) : path.resolve(relFile);
      let startNum = lStart ? parseInt(lStart, 10) : null, endNum = lEnd ? parseInt(lEnd, 10) : startNum;
      const fc = getFileContentAtStep(fullPath, stepIdx);
      if (!executedSteps.has(stepIdx) && verb.toUpperCase() === 'EDIT' && fc !== null) {
        const fcLines = fc.split(/\r?\n/);
        if (startNum) {
          const totalLines = fcLines.length;
          if (startNum > totalLines || (endNum && endNum > totalLines + 50)) {
            anchorErrors.push(`OP_${opId} #L${startNum}-${endNum} exceeds ${relFile} (${totalLines} lines)`);
          }
        }
        if (inlineAnchor) {
          const resolved = resolveSymbolOrTextAnchor(fc, inlineAnchor);
          if (!resolved.found) {
            if (!executedSteps.has(currentStepNum) && !isFileInFlightMutated(relFile)) {
              anchorErrors.push(`ANCHOR "${inlineAnchor}" not found in ${relFile}`);
            }
          } else if (!startNum) {
            startNum = fc.slice(0, resolved.pos).split(/\r?\n/).length;
            endNum = startNum + 15;
          }
        }
        if (pipeSha && startNum && endNum && endNum >= startNum && !isFileInFlightMutated(relFile)) {
          const sliceStr = fcLines.slice(startNum - 1, endNum).join('\n');
          const actualSha = crypto.createHash('sha256').update(sliceStr, 'utf8').digest('hex');
          if (!actualSha.startsWith(pipeSha)) {
            anchorErrors.push(`OP_${opId} SHA mismatch in ${relFile} #L${startNum}-${endNum} (expected ${pipeSha}, got ${actualSha.slice(0, pipeSha.length)})`);
          }
        }
      }
      const formattedOp = `[OP_${opId}:${verb.toUpperCase()}:${relFile}${startNum ? `:#L${startNum}-${endNum}` : ''}]`;
      ops.push(formattedOp);
      if (!stepOps[stepIdx]) stepOps[stepIdx] = [];
      stepOps[stepIdx].push(formattedOp);
      if (inlineAnchor) stepOps[stepIdx].push(`[ANCHOR: ${relFile} | "${inlineAnchor}"]`);
      const lineSpan = (startNum && endNum && endNum >= startNum) ? (endNum - startNum + 1) : 0;
      const allowLargeRefactor = /\bALLOW_LARGE_REFACTOR\b/i.test(trailingMeta || '');
      const hasReplace = (dryRun.patches || []).some(p =>
        p.stepNum === stepIdx && (
          String(p.opId || '').toUpperCase() === `OP_${String(opId).toUpperCase()}` ||
          String(p.relFile || '').replace(/\\/g, '/').toLowerCase() === relFile.replace(/\\/g, '/').toLowerCase()
        )
      );
      opMetaList.push({
        opId: `OP_${opId}`,
        stepNum: stepIdx,
        verb: verb.toUpperCase(),
        relFile,
        startNum,
        endNum,
        lineSpan,
        hasAnchor: Boolean(inlineAnchor),
        hasReplace,
        allowLargeRefactor,
        executed: executedSteps.has(stepIdx)
      });
    }
    const ancMatch = line.match(anchorRx);
    if (ancMatch) {
      const [, anchorStr, relFile] = ancMatch;
      const fullPath = workspaceRoot ? path.resolve(workspaceRoot, relFile) : path.resolve(relFile);
      let resolvedRange = '';
      const fc = getFileContentAtStep(fullPath, currentStepNum);
      if (fc !== null) {
        const resolved = resolveSymbolOrTextAnchor(fc, anchorStr);
        if (!resolved.found && !executedSteps.has(currentStepNum)) anchorErrors.push(`TARGET_ANCHOR "${anchorStr}" not found in ${relFile}`);
        else if (resolved.found) { const ln = fc.slice(0, resolved.pos).split(/\r?\n/).length; resolvedRange = `:#L${ln}-${ln + 15}`; }
      }
      if (!stepOps[currentStepNum]) stepOps[currentStepNum] = [];
      if (resolvedRange) {
        const barePrefix = `:${relFile}]`;
        for (let k = 0; k < stepOps[currentStepNum].length; k++) {
          if (stepOps[currentStepNum][k].endsWith(barePrefix)) stepOps[currentStepNum][k] = stepOps[currentStepNum][k].slice(0, -1) + resolvedRange + ']';
        }
        for (let k = 0; k < ops.length; k++) {
          if (ops[k].endsWith(barePrefix)) ops[k] = ops[k].slice(0, -1) + resolvedRange + ']';
        }
      }
      stepOps[currentStepNum].push(`[ANCHOR: ${relFile} | "${anchorStr}"]`);
      for (const om of opMetaList) {
        if (om.stepNum === currentStepNum && om.relFile.replace(/\\/g, '/').toLowerCase() === relFile.replace(/\\/g, '/').toLowerCase()) {
          om.hasAnchor = true;
        }
      }
    }
  }
  const editableUnexecOps = opMetaList.filter(o => o.verb === 'EDIT' && !o.executed);
  const compiledOpsCount = editableUnexecOps.filter(o => o.hasReplace).length;
  const patchCoverage = { compiledOps: compiledOpsCount, totalEditableOps: editableUnexecOps.length };
  return {
    planVersion,
    ops,
    opMetaList,
    patchCoverage,
    stepOps,
    stepVerifyCmds,
    stepContracts,
    stepAsserts,
    stepMachineAsserts,
    stepCompleteFlags,
    stepCmds,
    stepCalls,
    stepProbes,
    stepHygiene,
    stepSweeps,
    stepNoCollisions,
    stepFastVerify,
    metaBump,
    deferGistSync,
    createdByStep: Object.fromEntries(createdByStep),
    explicitOpSteps,
    anchorErrors,
    profile,
    verifyCmd,
    patches: dryRun.patches
  };
}

function extractCallArgKeys(argListStr) {
  const keys = [];
  const s = String(argListStr || '');
  let inQuote = null, depth = 0, i = 0;
  const trimmed = s.trim();
  const baseDepth = trimmed.startsWith('{') ? 1 : 0;
  let tokenStart = 0;
  while (i < s.length) {
    const ch = s[i];
    if (inQuote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === inQuote) inQuote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const restBefore = s.slice(tokenStart, i).trim();
      if (depth === baseDepth && restBefore === '' && baseDepth === 1) {
        const endQ = s.indexOf(ch, i + 1);
        if (endQ !== -1 && /^\s*:/.test(s.slice(endQ + 1))) {
          const qKey = s.slice(i + 1, endQ).trim();
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(qKey)) keys.push(qKey);
          i = endQ + 1;
          continue;
        }
      }
      inQuote = ch;
      i++;
      continue;
    }
    if (ch === '{' || ch === '[' || ch === '(') { depth++; i++; tokenStart = i; continue; }
    if (ch === '}' || ch === ']' || ch === ')') { depth = Math.max(0, depth - 1); i++; tokenStart = i; continue; }
    if (ch === ',' && depth === baseDepth) { tokenStart = i + 1; i++; continue; }
    if ((ch === '=' || ch === ':') && depth === baseDepth && s[i + 1] !== '=') {
      const cand = s.slice(tokenStart, i).trim();
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(cand)) keys.push(cand);
      tokenStart = i + 1;
    }
    i++;
  }
  return keys;
}

function resolveMcpToolSchema(toolName) {
  const mcpDir = USER_HOME ? path.join(USER_HOME, '.gemini', 'antigravity', 'mcp') : '';
  if (!mcpDir || !fs.existsSync(mcpDir)) return null;
  let srvHint = null, baseTool = String(toolName || '').trim();
  const prefM = baseTool.match(/^mcp_([a-z0-9_-]+?)_(.+)$/i);
  if (prefM) {
    srvHint = prefM[1];
    baseTool = prefM[2];
  }
  const candidates = [];
  if (srvHint) candidates.push(path.join(mcpDir, srvHint, `${baseTool}.json`));
  try {
    for (const dir of fs.readdirSync(mcpDir)) {
      const p = path.join(mcpDir, dir, `${baseTool}.json`);
            if (!candidates.includes(p)) candidates.push(p);
    }
  } catch (scanErr) {
    void scanErr;
  }
  for (const fp of candidates) {
    if (fs.existsSync(fp)) {
      try {
        return { server: path.basename(path.dirname(fp)), schema: JSON.parse(fs.readFileSync(fp, 'utf8')) };
      } catch (parseErr) {
        void parseErr;
      }
    }
  }
  return null;
}

function extractNodeScriptTargets(cmdStr) {
  const targets = [];
  const raw = String(cmdStr || '');
  const nodeRx = /\bnode(?:\.exe)?\s+([^\r\n;|&]+)/gi;
  let nm;
  while ((nm = nodeRx.exec(raw)) !== null) {
    const tokens = nm[1].trim().match(/(?:"[^"]*"|'[^']*'|\S+)/g) || [];
    let stopEval = false;
    for (const tok of tokens) {
      const clean = tok.replace(/^['"]|['"]$/g, '');
      if (!clean) continue;
      if (/^(?:-e|--eval|-p|--print|-v|--version|-h|--help)$/i.test(clean)) { stopEval = true; break; }
      if (clean.startsWith('-')) continue;
      if (/\.(?:js|mjs|cjs)$/i.test(clean) && !clean.startsWith('~/')) {
        targets.push(clean);
      }
      break;
    }
    if (stopEval) continue;
  }
  return targets;
}

function runAnirV4CcplanLinter(md, steps, anir, workspaceRoot, effectiveProfile = 'hydrogen', options = {}) {
  const issues = [];
  const advisories = [];
  const rawMd = String(md || '');
  const strippedMd = rawMd.replace(/<<<REPLACE\r?\n[\s\S]*?\r?\nREPLACE>>>/g, '');
  const mdLines = strippedMd.split(/\r?\n/);

  // 1. BLOCKED_BY_PROSE_PLAN_VIOLATION
  const canonicalAnirHint = [
    '\nCanonical ANIR-Plan v4.1 template:',
    '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
    '[META: FEATURE := <Title> | WORKSPACE := <Path> | VCS := SVN]',
    '[BLIND_SPOTS: BS_01: <Countermeasure>]',
    '[STEP_1 | MODEL: HYDROGEN_XHIGH | TITLE: <Action>]',
    '[OP_1.1: EDIT path/file.js #L1-L20 | ANCHOR: "<anchor>" | SPEC: <Change>]',
    '[VERIFY_1: node --check path/file.js] / [COMPLETE_1: auto_verify: true | verify_tree_change: true]'
  ].join('\n');
  let consecutiveProse = 0;
  for (const ln of mdLines) {
    const trimmed = ln.trim();
    if (!trimmed) { consecutiveProse = 0; continue; }
    if (/^\s*#{1,6}\s+(?:Architectural|Overview|Summary)\b/i.test(ln)) {
      issues.push(`- **Prose Plan Forbidden Heading (` + '`BLOCKED_BY_PROSE_PLAN_VIOLATION`' + `)**: Rejecting prose heading \`${trimmed}\`. Use pure ANIR-Plan v4.1 opcode tags.${canonicalAnirHint}`);
      break;
    }
    if (/^\s*(?:\[|TARGET_START:|TARGET_END:|`?TARGET_ANCHOR`?:|<<<REPLACE|REPLACE>>>|```|#{1,6}\s*(?:Blind[- ]?Spot|Edge[- ]?Case)\b)/i.test(ln)) {
      consecutiveProse = 0;
      continue;
    }
    consecutiveProse++;
    if (consecutiveProse > 2) {
      issues.push(`- **Prose Plan Violation (` + '`BLOCKED_BY_PROSE_PLAN_VIOLATION`' + `)**: Detected ${consecutiveProse} consecutive non-tag prose lines outside \`<<<REPLACE\` blocks. Encode all instructions in \`[STEP_k]\`, \`[OP_k.m]\`, \`[CONTRACT_k]\`, \`[VERIFY_k]\`, and \`[COMPLETE_k]\` tags.${canonicalAnirHint}`);
      break;
    }
  }

  // 2. BLOCKED_BY_MISSING_ANIR_OPCODES
  const stepBlocks = strippedMd.split(/(?=^\s*\[STEP_\d+\b|^\s*(?:[-*+]|\d+\.|#{1,6})\s*(?:\*\*)?Step\s+\d+\b)/m);
  const checkedStepNums = new Set();
  for (const blk of stepBlocks) {
    const sm = blk.match(/^\s*(?:\[STEP_(\d+)\b|(?:[-*+]|\d+\.|#{1,6})\s*(?:\*\*)?Step\s+(\d+)\b)/i);
    if (!sm) continue;
    const sNum = parseInt(sm[1] || sm[2], 10);
    checkedStepNums.add(sNum);
    const nonDirectiveBlk = stripBlindspotSections(blk)
      .replace(/^\s*\[(?:VERIFY|COMPLETE|CMD|CONTRACT|ASSERT|CALL|PROBE|HYGIENE|SWEEP|FAST_VERIFY|NO_COLLISION)_[^\]]*\]\s*$/gim, '');
    const filesZero = /\bFILES?\s*:\s*0\b/i.test(blk.split(/\r?\n/)[0]);
    const refsCode = /\b[A-Za-z0-9_.\-\/\\]+\.(?:js|ts|cs|sql|py|json)\b/i.test(nonDirectiveBlk);
    if (!filesZero && refsCode && !(anir.explicitOpSteps && anir.explicitOpSteps.has(sNum))) {
      issues.push(`- **Missing ANIR Opcodes (` + '`BLOCKED_BY_MISSING_ANIR_OPCODES`' + `)**: Step ${sNum} references code files without at least one explicit \`[OP_${sNum}.m: ...]\` line.`);
    }
  }
  for (let i = 0; i < steps.length; i++) {
    const sNum = i + 1;
    if (checkedStepNums.has(sNum)) continue;
    const sTxt = String(steps[i] || '');
    const filesZero = /\bFILES?\s*:\s*0\b/i.test(sTxt);
    if (!filesZero && /\b[A-Za-z0-9_.\-\/\\]+\.(?:js|ts|cs|sql|py|json)\b/i.test(sTxt) && !(anir.explicitOpSteps && anir.explicitOpSteps.has(sNum))) {
      issues.push(`- **Missing ANIR Opcodes (` + '`BLOCKED_BY_MISSING_ANIR_OPCODES`' + `)**: Step ${sNum} references code files without at least one explicit \`[OP_${sNum}.m: ...]\` line.`);
    }
  }

  // 2b. BLOCKED_BY_INVALID_OP_VERB
  const invalidOpVerbRx = /^\s*(?:[-*+]\s*)?`?\[OP_([0-9.]+)\s*:\s*([A-Za-z_][A-Za-z0-9_-]*)\b/gim;
  let iovM;
  while ((iovM = invalidOpVerbRx.exec(strippedMd)) !== null) {
    const opId = iovM[1];
    const verb = String(iovM[2] || '').toUpperCase();
    if (verb !== 'EDIT' && verb !== 'WRITE' && verb !== 'DELETE') {
      issues.push(`- **Invalid ANIR OP Verb (` + '`BLOCKED_BY_INVALID_OP_VERB`' + `)**: \`[OP_${opId}: ${verb} ...]\` uses unsupported verb \`${verb}\`. Only \`EDIT\`, \`WRITE\`, and \`DELETE\` are valid for \`[OP_k.m]\`; use \`[CMD_k.m: ...]\` for shell commands.`);
    }
  }

  // 3. BLOCKED_BY_UNSAFE_PWSH_CMD, 4. BLOCKED_BY_MUTATING_VERIFY_CMD, SLOW_AUTO_VERIFY, MISSING_CMD_TARGET & VERSION_SKEW_VERIFY_CMD
  const cmdEntries = [];
  if (anir.verifyCmd) cmdEntries.push({ tag: 'VERIFY_CMD', stepNum: Infinity, cmd: anir.verifyCmd, isVerify: true, isGlobalVerify: true, isAssert: false });
  for (const [k, v] of Object.entries(anir.stepVerifyCmds || {})) {
    if (v) cmdEntries.push({ tag: `VERIFY_${k}`, stepNum: parseInt(k, 10) || 1, cmd: v, isVerify: true, isGlobalVerify: false, isAssert: false });
  }
  for (const [k, list] of Object.entries(anir.stepCmds || {})) {
    const sNum = parseInt(k, 10) || 1;
    for (const item of list) {
      if (item && item.cmd) cmdEntries.push({ tag: `CMD_${item.id || k}`, stepNum: sNum, cmd: item.cmd, isVerify: false, isGlobalVerify: false, isAssert: false });
    }
  }
  for (const [k, list] of Object.entries(anir.stepProbes || {})) {
    const sNum = parseInt(k, 10) || 1;
    for (const probeCmd of (Array.isArray(list) ? list : [list])) {
      if (probeCmd) cmdEntries.push({ tag: `PROBE_${k}`, stepNum: sNum, cmd: probeCmd, isVerify: false, isGlobalVerify: false, isAssert: false });
    }
  }
  for (const [k, assertStr] of Object.entries(anir.stepAsserts || {})) {
    if (assertStr) cmdEntries.push({ tag: `ASSERT_${k}`, stepNum: parseInt(k, 10) || 1, cmd: assertStr, isVerify: false, isGlobalVerify: false, isAssert: true });
  }
  const syncScriptFull = workspaceRoot ? path.join(workspaceRoot, 'tests', 'sync_all_gists.js') : '';
  const syncIsFailClosed = Boolean(
    syncScriptFull &&
    fs.existsSync(syncScriptFull) &&
    /--apply\b/.test(fs.readFileSync(syncScriptFull, 'utf8'))
  );
  const createdByStep = anir.createdByStep || {};

  for (const entry of cmdEntries) {
    const cmdStr = String(entry.cmd || '');
    const nodeEvalRx = /\bnode\s+(?:-e|--eval)\s+"((?:[^"\\]|\\.)*)"/g;
    let nm;
    let unsafePwshReason = null;
    while ((nm = nodeEvalRx.exec(cmdStr)) !== null) {
      if (/(?:=>|[<>|&]|\\'|\$[A-Za-z_])/.test(nm[1])) {
        unsafePwshReason = 'unsafe operator (=>, <, >, |, &, \\\', or $var interpolation) inside double-quoted node -e';
        break;
      }
    }
    if (!unsafePwshReason) {
      const singleEvalRx = /\bnode\s+(?:-e|--eval)\s+'([^']*)'/g;
      let smEval;
      while ((smEval = singleEvalRx.exec(cmdStr)) !== null) {
        if (/(?:=>|[<>|&]|\\")/.test(smEval[1])) {
          unsafePwshReason = 'fragile inline node -e single-quoted script containing =>, <, >, |, &, or escaped quotes (use a script file or MCP tool)';
          break;
        }
      }
    }
    if (!unsafePwshReason && /\bpowershell(?:\.exe)?\s+(?:-c|-Command)\s+"[^"]*(?:&&|\$[A-Za-z_])/i.test(cmdStr)) {
      unsafePwshReason = 'legacy powershell.exe -Command with && or unescaped $ interpolation';
    }
    if (!unsafePwshReason && /"~\/|(?:\s|^)~\//.test(cmdStr)) {
      unsafePwshReason = 'unexpanded POSIX "~/..." path in Windows PowerShell command';
    }
    if (unsafePwshReason) {
      issues.push(`- **Unsafe PowerShell Command (` + '`BLOCKED_BY_UNSAFE_PWSH_CMD`' + `)**: \`[${entry.tag}]\` contains ${unsafePwshReason}.`);
    }
    const withoutSyntaxCheck = cmdStr.replace(/\bnode(?:\.exe)?\s+(?:-c|--check)\s+[^\s&|;]+/gi, '');
    if (entry.isVerify) {
      const hasSyncGists = /\bsync_all_gists\.js\b/i.test(withoutSyntaxCheck);
      const hasSyncGistsMut = hasSyncGists && (
        /--apply\b/i.test(withoutSyntaxCheck) ||
        (!syncIsFailClosed && !/--check-only\b/i.test(withoutSyntaxCheck))
      );
      const hasInstallMut = /\binstall\.js\b/i.test(withoutSyntaxCheck);
      const hasVcsPush = /\b(?:svn\s+(?:commit|ci)|git\s+push)\b/i.test(cmdStr);
      if (hasSyncGistsMut || hasInstallMut || hasVcsPush) {
        issues.push(`- **Mutating Verification Command (` + '`BLOCKED_BY_MUTATING_VERIFY_CMD`' + `)**: \`[${entry.tag}]\` executes a mutating command (\`${cmdStr}\`). Verification commands must be read-only (use \`--check-only\` or \`node -c\`).`);
      }
      const hasSlowVerifyCmd = /\b(?:sync_all_gists\.js|audit_gists_full\.js|verify_remote_gists\.js)\b/i.test(withoutSyntaxCheck) ||
        /\bgh\s+api\b/i.test(withoutSyntaxCheck);
      if (hasSlowVerifyCmd) {
        issues.push(`- **Slow Network/Suite Auto-Verify Command (` + '`BLOCKED_BY_SLOW_AUTO_VERIFY_CMD`' + `)**: \`[${entry.tag}]\` invokes \`sync_all_gists\`/\`audit_gists_full\`/\`verify_remote_gists\`/\`gh api\` inside a \`[VERIFY_*]\` gate. Move slow or remote parity commands to \`[CMD_k]\` and keep \`[VERIFY_k]\` fast and deterministic.`);
      }
    }
    if (!entry.isAssert && workspaceRoot && fs.existsSync(workspaceRoot)) {
      for (const scriptTarget of extractNodeScriptTargets(cmdStr)) {
        const fullTarget = path.isAbsolute(scriptTarget) ? path.resolve(scriptTarget) : path.resolve(workspaceRoot, scriptTarget);
        const relNorm = scriptTarget.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
        const createdStep = Object.prototype.hasOwnProperty.call(createdByStep, relNorm) ? createdByStep[relNorm] : undefined;
        const createdInPriorOrSameStep = createdStep !== undefined && (entry.stepNum === Infinity || createdStep <= entry.stepNum);
        if (!fs.existsSync(fullTarget) && !createdInPriorOrSameStep) {
          issues.push(`- **Missing Command Target (` + '`BLOCKED_BY_MISSING_CMD_TARGET`' + `)**: \`[${entry.tag}]\` invokes \`node ${scriptTarget}\`, but \`${scriptTarget}\` does not exist on disk and is not created by an earlier \`WRITE\` op.`);
        }
      }
    }
  }

  // BLOCKED_BY_VERSION_SKEW_VERIFY_CMD: global VERIFY_CMD invoking unbumped verify.js on Step 1
  if (anir.metaBump && anir.metaBump.oldVersion !== anir.metaBump.newVersion && anir.verifyCmd) {
    const globalVerifyNoCheck = String(anir.verifyCmd).replace(/\bnode(?:\.exe)?\s+(?:-c|--check)\s+[^\s&|;]+/gi, '');
    if (/(?:^|[\s"'\/\\])verify\.js\b/i.test(globalVerifyNoCheck)) {
      const step1Ops = (anir.stepOps && anir.stepOps[1]) || [];
      const step1EditsVerify = step1Ops.some(op => /^\[OP_[0-9.]+:(?:EDIT|WRITE):[^\]]*verify\.js\b/i.test(op));
      const step1Override = (anir.stepCompleteFlags && anir.stepCompleteFlags[1] && anir.stepCompleteFlags[1].verify_cmd) || (anir.stepVerifyCmds && anir.stepVerifyCmds[1]);
      if (!step1EditsVerify && (!step1Override || /(?:^|[\s"'\/\\])verify\.js\b/i.test(String(step1Override).replace(/\bnode(?:\.exe)?\s+(?:-c|--check)\s+[^\s&|;]+/gi, '')))) {
        issues.push(`- **Version Skew in Global Verify Command (` + '`BLOCKED_BY_VERSION_SKEW_VERIFY_CMD`' + `)**: Global \`VERIFY_CMD\` executes \`verify.js\` on Step 1 before \`verify.js\` is updated to \`${anir.metaBump.newVersion}\`. Use syntax/firewall checks in \`[VERIFY_CMD]\` and move \`verify.js\` execution to Step 2+ \`[VERIFY_k]\`.`);
      }
    }
  }

  // 5. BLOCKED_BY_MCP_DEPLOY_ORDER_HAZARD
  const unguardedSrvInstalls = new Map();
  let envSkipActive = false;
  const detectCallServer = (callRaw) => {
    const fnM = String(callRaw || '').trim().match(/^([A-Za-z0-9_-]+)\s*\(/);
    if (!fnM) return null;
    const toolName = fnM[1];
    const prefM = toolName.match(/^mcp_([a-z0-9_-]+?)_/i);
    if (prefM) return prefM[1].toLowerCase();
    const resolved = resolveMcpToolSchema(toolName);
    if (resolved && resolved.server) return resolved.server.toLowerCase();
    if (/^planning_/i.test(toolName)) return 'planning-guard';
    if (/^session_/i.test(toolName)) return 'session-guard';
    if (/^workbench_/i.test(toolName)) return 'workbench-guard';
    if (/^governance_/i.test(toolName)) return 'governance-guard';
    return null;
  };
  for (let li = 0; li < mdLines.length; li++) {
    const ln = mdLines[li];
    if (/^\s*\[STEP_\d+\b/i.test(ln)) envSkipActive = false;
    const isCompleteOrCall = /^\s*\[(?:CALL|COMPLETE)_/i.test(ln);
    if (isCompleteOrCall) {
      let calledSrv = null;
      const callM = ln.match(/^\s*\[CALL_\d+(?:\.\d+)?\s*:\s*(.+)\]\s*$/i);
      if (callM) calledSrv = detectCallServer(callM[1]);
      else if (/planning_step_complete/i.test(ln)) calledSrv = 'planning-guard';
      if (calledSrv && unguardedSrvInstalls.has(calledSrv)) {
        issues.push(`- **MCP Deploy Order Hazard (` + '`BLOCKED_BY_MCP_DEPLOY_ORDER_HAZARD`' + `)**: \`mcps/${calledSrv}/install.js\` executes before MCP calls to \`${calledSrv}\` without \`AGY_SKIP_MCP_REFRESH=1\`.`);
        unguardedSrvInstalls.delete(calledSrv);
      }
    }
    const isCommandTagLine = /^\s*\[(?:CMD|VERIFY)_(?:\d+(?:\.\d+)?|CMD)\s*:/i.test(ln) || /^\s*(?:[-*+]|\d+\.)?\s*(?:Run|Execute)\s+/i.test(ln);
    if (isCommandTagLine) {
      const lnWithoutSyntaxCheck = ln.replace(/\bnode\s+(?:-c|--check)\s+[^\s&|;]+/gi, '');
      const instMatches = Array.from(lnWithoutSyntaxCheck.matchAll(/\bmcps[\\\/]([a-z0-9_-]+)[\\\/]install\.js\b/gi));
      const hasSkipHere = /AGY_SKIP_MCP_REFRESH\s*=\s*['"]?1['"]?/i.test(ln);
      if (hasSkipHere && !/Remove-Item\s+Env:AGY_SKIP_MCP_REFRESH/i.test(ln)) envSkipActive = true;
      for (const im of instMatches) {
        const srv = im[1].toLowerCase();
        if (!hasSkipHere && !envSkipActive) {
          unguardedSrvInstalls.set(srv, li + 1);
        }
      }
      if (/Remove-Item\s+Env:AGY_SKIP_MCP_REFRESH/i.test(ln)) envSkipActive = false;
    }
  }
  if (unguardedSrvInstalls.has('planning-guard')) {
    issues.push(`- **MCP Deploy Order Hazard (` + '`BLOCKED_BY_MCP_DEPLOY_ORDER_HAZARD`' + `)**: \`mcps/planning-guard/install.js\` runs without \`AGY_SKIP_MCP_REFRESH=1\`, which severs the active \`planning-guard\` stdio pipe before \`planning_step_complete\`.`);
  }

  // 6. BLOCKED_BY_INVALID_MCP_ARG
  for (const [k, calls] of Object.entries(anir.stepCalls || {})) {
    for (const c of calls) {
      const cm = String(c.raw || '').match(/^([A-Za-z0-9_-]+)\s*\(([\s\S]*)\)\s*$/);
      if (!cm) continue;
      const toolName = cm[1], argBody = cm[2];
      const found = resolveMcpToolSchema(toolName);
      if (!found || !found.schema) continue;
      const props = (found.schema.parameters && found.schema.parameters.properties) || (found.schema.inputSchema && found.schema.inputSchema.properties);
      if (!props || typeof props !== 'object') continue;
      const keys = extractCallArgKeys(argBody);
      const badKeys = keys.filter(key => key !== 'toolSummary' && !Object.prototype.hasOwnProperty.call(props, key));
      if (badKeys.length > 0) {
        issues.push(`- **Invalid MCP Tool Argument (` + '`BLOCKED_BY_INVALID_MCP_ARG`' + `)**: \`[CALL_${c.id || k}]\` passes unknown key(s) (${badKeys.join(', ')}) to \`${toolName}\`.`);
      }
    }
  }

  // 7. BLOCKED_BY_INCOMPLETE_VERSION_BUMP_MANIFEST
  if (anir.metaBump && anir.metaBump.module) {
    const modM = String(anir.metaBump.module).match(/^mcps\/([a-z0-9_-]+)/i);
    if (modM) {
      const modPrefix = `mcps/${modM[1].toLowerCase()}`;
      const editedTargets = new Set(
        (anir.ops || []).map(op => {
          const m = op.match(/^\[OP_[0-9.]+:(?:EDIT|WRITE):([^:\]]+)/i);
          return m ? m[1].trim().replace(/\\/g, '/').toLowerCase() : '';
        }).filter(Boolean)
      );
      const requiredFiles = [`${modPrefix}/verify.js`, `${modPrefix}/package.json`, `${modPrefix}/install.js`];
      if (workspaceRoot && fs.existsSync(path.join(workspaceRoot, 'bundle', 'install.js'))) {
        requiredFiles.push('bundle/install.js');
      }
      const missingManifest = requiredFiles.filter(rf => !editedTargets.has(rf));
      if (missingManifest.length > 0) {
        issues.push(`- **Incomplete Version Bump Manifest (` + '`BLOCKED_BY_INCOMPLETE_VERSION_BUMP_MANIFEST`' + `)**: \`[META: BUMP ${anir.metaBump.oldVersion}->${anir.metaBump.newVersion}]\` for \`${modPrefix}\` is missing required manifest/harness target(s): ${missingManifest.join(', ')}.`);
      }
    }
  }

  // 8. BLOCKED_BY_MISSING_ZERO_DELTA_DIRECTIVE
  const zeroFileRx = /^\s*\[STEP_(\d+)\s*\|[^\]]*\bFILES?\s*:\s*0\b/gim;
  let zfM;
  while ((zfM = zeroFileRx.exec(strippedMd)) !== null) {
    const sNum = parseInt(zfM[1], 10);
    const flags = (anir.stepCompleteFlags && anir.stepCompleteFlags[sNum]) || null;
    if (!flags || flags.verify_tree_change !== false || flags.skip_delta_check !== true) {
      issues.push(`- **Missing Zero-Delta Directive (` + '`BLOCKED_BY_MISSING_ZERO_DELTA_DIRECTIVE`' + `)**: Step ${sNum} declares \`FILES: 0\` without \`[COMPLETE_${sNum}: verify_tree_change=false skip_delta_check=true]\`.`);
    }
  }

  // 8b. BLOCKED_BY_ORPHAN_HYGIENE_DIRECTIVE
  for (const [k, hygList] of Object.entries((anir && anir.stepHygiene) || {})) {
    const sNum = parseInt(k, 10) || 1;
    const stepTargets = extractStepTargetRelPaths((anir.stepOps && anir.stepOps[sNum]) || [], anir.patches, sNum);
    if (stepTargets.length > 0) continue;
    for (const h of (Array.isArray(hygList) ? hygList : [])) {
      if (h && !h.file) {
        issues.push(`- **Orphan Hygiene Directive (` + '`BLOCKED_BY_ORPHAN_HYGIENE_DIRECTIVE`' + `)**: \`[HYGIENE_${sNum}: ${h.raw}]\` omits an explicit target file (\`file="..."\`), and Step ${sNum} has no \`[OP_${sNum}.m]\` target files to infer.`);
      }
    }
  }

  // 9. ANIR-Plan v4.1 Precision Gates (hard blocks on VER: 4.1; non-blocking advisories on legacy VER: 4.0)
  const isV41 = Boolean(anir && anir.planVersion === '4.1');
  const isCodeFileOp = (f) => /\.(?:js|mjs|cjs|ts|cs|sql|py|json)$/i.test(String(f || '')) && !/\.min\.(?:js|css)$/i.test(String(f || ''));
  const isTestFileOp = (f) => /(?:^|[\\/])(?:tests?|__tests__|spec)[\\/]|(?:verify|test_[^\\/]*|[^\\/]*[._-](?:test|spec))\.(?:js|ts|py|cs)$/i.test(String(f || ''));
  const testStepNumbers = new Set();

  for (const om of (anir && Array.isArray(anir.opMetaList) ? anir.opMetaList : [])) {
    if (!om || om.executed) continue;
    if (isTestFileOp(om.relFile)) testStepNumbers.add(om.stepNum);
    if (om.verb !== 'EDIT' || !isCodeFileOp(om.relFile) || om.allowLargeRefactor) continue;
    if (om.lineSpan > 200) {
      if (isV41) {
        issues.push(`- **Oversized OP Span (` + '`BLOCKED_BY_OVERSIZED_OP_SPAN`' + `)**: \`${om.opId}\` on \`${om.relFile}\` spans ${om.lineSpan} lines (>200-line precision ceiling). Narrow line coordinates, split into targeted ops, or tag \`ALLOW_LARGE_REFACTOR\`.`);
      } else {
        advisories.push(`[OVERSIZED_OP_SPAN_ADVISORY: ${om.opId} (${om.relFile}) spans ${om.lineSpan} lines (>200)]`);
      }
    } else if (!om.hasAnchor && !om.hasReplace) {
      if (isV41) {
        issues.push(`- **Unanchored Code OP (` + '`BLOCKED_BY_OVERSIZED_OP_SPAN`' + `)**: \`${om.opId}\` on \`${om.relFile}\` lacks both \`ANCHOR:\` and compiled \`<<<REPLACE\` patch block.`);
      } else {
        advisories.push(`[OVERSIZED_OP_SPAN_ADVISORY: ${om.opId} (${om.relFile}) lacks ANCHOR and <<<REPLACE]`);
      }
    }
  }

  for (const sNum of testStepNumbers) {
    const hasProbe = Boolean(anir && anir.stepProbes && Array.isArray(anir.stepProbes[sNum]) && anir.stepProbes[sNum].length > 0);
    if (!hasProbe) {
      if (isV41) {
        issues.push(`- **Ungrounded Test Step (` + '`BLOCKED_BY_UNGROUNDED_TEST_STEP`' + `)**: Step ${sNum} modifies test/verify file(s) without declaring a grounding \`[PROBE_${sNum}: ...]\` directive.`);
      } else {
        advisories.push(`[UNGROUNDED_TEST_STEP_ADVISORY: Step ${sNum} edits test file(s) without [PROBE_${sNum}]]`);
      }
    }
  }

  // 10. Balanced Default cplan Effort Guard (BLOCKED_BY_UNBALANCED_CPLAN_PROFILE) & [EFFORT_MAP]
  const resolvedProfile = String(effectiveProfile || (anir && anir.profile) || 'hydrogen').toLowerCase();
  if (Array.isArray(steps) && steps.length > 0) {
    let neonCount = 0, hXHighCount = 0, hHighCount = 0;
    for (let i = 0; i < steps.length; i++) {
      const tier = classifyStepModelTier(steps[i], resolvedProfile);
      if (tier === 'NEON_HIGH') neonCount++;
      else if (tier === 'HYDROGEN_XHIGH') hXHighCount++;
      else hHighCount++;
    }
    const neonPct = Math.round((neonCount / steps.length) * 100);
    if (anir) {
      anir.effortMapBanner = `[EFFORT_MAP: NEON_HIGH=${neonCount} | HYDROGEN_XHIGH=${hXHighCount} | HYDROGEN_HIGH=${hHighCount} | NEON_SHARE: ${neonPct}%]`;
    }
    if (resolvedProfile === 'hydrogen' && steps.length >= 2 && neonCount === steps.length) {
      issues.push(`- **Unbalanced Default cplan Profile (` + '`BLOCKED_BY_UNBALANCED_CPLAN_PROFILE`' + `)**: Default \`cplan\` (\`PROFILE: HYDROGEN\`) tagged 100% of steps (${neonCount}/${steps.length}) as \`NEON_HIGH\`. Route standard/doc/test steps to \`HYDROGEN_XHIGH\` / \`HYDROGEN_HIGH\`, or wait for explicit operator \`nplan\` for exclusive \`PROFILE: NEON_HIGH\`.`);
    }
  }

  // 11. Step Coalescing Advisory (adjacent single-file steps on identical model tier)
  if (anir && Array.isArray(steps) && steps.length >= 2) {
    const coalescePairs = [];
    for (let i = 1; i < steps.length; i++) {
      const prevFiles = extractStepTargetRelPaths((anir.stepOps && anir.stepOps[i]) || [], anir.patches, i);
      const currFiles = extractStepTargetRelPaths((anir.stepOps && anir.stepOps[i + 1]) || [], anir.patches, i + 1);
      if (prevFiles.length === 1 && currFiles.length === 1 && prevFiles[0].toLowerCase() === currFiles[0].toLowerCase()) {
        const prevTier = classifyStepModelTier(steps[i - 1], resolvedProfile);
        const currTier = classifyStepModelTier(steps[i], resolvedProfile);
        if (prevTier === currTier) {
          coalescePairs.push(`S${i}+S${i + 1}(${path.basename(prevFiles[0])})`);
        }
      }
    }
    if (coalescePairs.length > 0) {
      advisories.push(`[STEP_COALESCING_ADVISORY: Adjacent same-file/same-tier steps can be merged to cut round-trips: ${coalescePairs.join(', ')}]`);
    }
  }

  // 12. Shift-Left Behavioural VERIFY Gate (syntax-only VERIFY on executable code steps without ASSERT/SWEEP)
  if (anir && Array.isArray(anir.opMetaList)) {
    const isExecutableCodeOp = (f) => /\.(?:js|mjs|cjs|ts|cs|py|ps1)$/i.test(String(f || '')) && !/\.min\.(?:js|css)$/i.test(String(f || ''));
    const execCodeSteps = new Set();
    for (const om of anir.opMetaList) {
      if (!om || om.executed) continue;
      if (isExecutableCodeOp(om.relFile)) execCodeSteps.add(om.stepNum);
    }
    const isSyntaxOnlyCommand = (cmdStr) => {
      const parts = String(cmdStr || '').split(/\s*(?:&&|;)\s*/).map(p => p.trim()).filter(Boolean);
      if (parts.length === 0) return false;
      return parts.every(p => /^(?:node\s+(?:--check|-c)\s+|(?:python3?|py)\s+-m\s+py_compile\s+)/i.test(p));
    };
    for (const sNum of execCodeSteps) {
      const vCmd = String((anir.stepVerifyCmds && anir.stepVerifyCmds[sNum]) || '').trim();
      if (!vCmd || !isSyntaxOnlyCommand(vCmd)) continue;
      const hasAssert = Boolean(
        (anir.stepAsserts && anir.stepAsserts[sNum]) ||
        (anir.stepMachineAsserts && Array.isArray(anir.stepMachineAsserts[sNum]) && anir.stepMachineAsserts[sNum].length > 0)
      );
      const hasSweep = Boolean(anir.stepSweeps && Array.isArray(anir.stepSweeps[sNum]) && anir.stepSweeps[sNum].length > 0);
      if (!hasAssert && !hasSweep) {
        if (isV41 && options && options.enforcePreflightAudit === true) {
          issues.push(`- **Syntax-Only Verification Gate (` + '`BLOCKED_BY_SYNTAX_ONLY_VERIFY`' + `)**: Step ${sNum} modifies executable code with syntax-only \`[VERIFY_${sNum}: ${vCmd}]\` and no \`[ASSERT_${sNum}]\` or \`[SWEEP_${sNum}]\`. Add a behavioural assertion, smoke test, or \`[ASSERT_${sNum}]\` / \`[SWEEP_${sNum}]\`.`);
        } else {
          advisories.push(`[SYNTAX_ONLY_VERIFY_ADVISORY: Step ${sNum} uses syntax-only VERIFY (${vCmd}) without [ASSERT_${sNum}] or [SWEEP_${sNum}]; consider adding a behavioural assertion or smoke check.]`);
        }
      }
    }
  }

  if (anir) {
    anir.v41Advisories = advisories;
  }
  issues.advisories = advisories;
  return issues;
}

function auditBlueprintPreflight(steps, planPath, harvestedFiles, workspaceRoot, args = {}, completedStepNums = new Set()) {
  const diskPath = resolvePlanDiskPath(planPath, workspaceRoot);
  const statSize = diskPath ? (() => { try { return fs.statSync(diskPath).size; } catch (_) { return 0; } })() : 0;
  const md = diskPath ? (() => { try { return fs.readFileSync(diskPath, 'utf-8'); } catch (_) { return ''; } })() : String(args.plan_content || '');
  const effectiveProfile = detectProfileFromPlanContent(md, args.executor_profile) || 'hydrogen';
  const phases = buildModelPhases(steps, effectiveProfile);
  const anir = compilePlanToAnir(md, workspaceRoot, completedStepNums, { preserveProgress: args.preserve_progress === true });
  if (args.skip_preflight_audit === true) return { ok: true, scorecard: 'SKIPPED (skip_preflight_audit: true)', anir, phases };
  const issues = [];
  if (effectiveProfile === 'neon_high') {
    const mixedFlagged = new Set();
    for (let i = 0; i < steps.length; i++) {
      const sTier = classifyStepModelTier(steps[i], effectiveProfile);
      if (sTier !== 'NEON_HIGH') {
        mixedFlagged.add(i + 1);
        issues.push(`- **Mixed Model Tag in Exclusive Neon Profile (` + '`BLOCKED_BY_MIXED_NEON_PROFILE`' + `)**: Step ${i + 1} specifies/routes \`${sTier}\` under \`PROFILE: NEON_HIGH\`. Exclusive \`nplan\` / \`cplan neon\` blueprints must route all steps homogeneously to \`NEON_HIGH\`.`);
      }
    }
    if (md) {
      for (const ln of md.replace(/<<<REPLACE\r?\n[\s\S]*?\r?\nREPLACE>>>/g, '').split(/\r?\n/)) {
        const sm = ln.match(/^\s*\[STEP_(\d+)\s*\|([^\]]+)\]/i);
        if (!sm) continue;
        const sNum = parseInt(sm[1], 10);
        if (mixedFlagged.has(sNum)) continue;
        const modM = sm[2].match(/\bMODEL:\s*([A-Z_]+)/i);
        if (modM && modM[1].toUpperCase() !== 'NEON_HIGH') {
          issues.push(`- **Mixed Model Tag in Exclusive Neon Profile (` + '`BLOCKED_BY_MIXED_NEON_PROFILE`' + `)**: Step ${sNum} declares \`MODEL: ${modM[1].toUpperCase()}\` under \`PROFILE: NEON_HIGH\`. Exclusive \`nplan\` / \`cplan neon\` blueprints must route all steps homogeneously to \`NEON_HIGH\`.`);
        }
      }
    }
  }
  for (let i = 0; i < steps.length; i++) {
    const s = String(steps[i] || '');
    const filesInStep = new Set((s.match(/\b[A-Za-z0-9_.\-\/\\]+\.(?:js|ts|cs|sql|py|json)\b/g) || []).map(x => path.basename(x).toLowerCase()));
    if (filesInStep.size > 3) {
      issues.push(`- **Step ${i + 1} (` + '`BLOCKED_BY_STEP_SIZING_GATE`' + `)**: Bundles ${filesInStep.size} distinct code files (${Array.from(filesInStep).join(', ')}). Split into smaller steps (<= 3 code files per step).`);
    }
  }
  if (phases.length > 3) {
    issues.push(`- **Excessive Model Switching (` + '`BLOCKED_BY_KV_CACHE_PING_PONG`' + `)**: Blueprint alternates across ${phases.length} model phases (> 3-phase limit). Group steps into <= 3 contiguous model phases (e.g. NEON_HIGH -> HYDROGEN_XHIGH -> HYDROGEN_HIGH) to preserve KV-cache locality.`);
  }
  // Preflight HYGIENE strict DSL validation (rejects unknown tokens / shell commands)
  for (const [sNumStr, hygArr] of Object.entries(anir.stepHygiene || {})) {
    if (!Array.isArray(hygArr)) continue;
    for (const rule of hygArr) {
      if (!rule) continue;
      const strictH = pgVerifier.validateHygieneDirectiveStrict(rule.raw || '', parseInt(sNumStr, 10));
      if (!strictH.ok) {
        for (const errMsg of strictH.errors) {
          issues.push(`- **Invalid HYGIENE Directive (` + '`BLOCKED_BY_INVALID_HYGIENE_DIRECTIVE`' + `)**: ${errMsg}`);
        }
      }
    }
  }
  // Preflight SWEEP regex compilation, strict key validation & target existence check
  for (const [sNumStr, sweepArr] of Object.entries(anir.stepSweeps || {})) {
    if (!Array.isArray(sweepArr)) continue;
    for (const rule of sweepArr) {
      if (!rule || !rule.pattern) {
        issues.push(`- **Invalid SWEEP Directive (` + '`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE`' + `)**: Step ${sNumStr} \`[SWEEP_${sNumStr}]\` is missing a valid \`pattern\`.`);
        continue;
      }
      if (Array.isArray(rule.unknownKeys) && rule.unknownKeys.length > 0) {
        issues.push(`- **Invalid SWEEP Directive (` + '`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE`' + `)**: Step ${sNumStr} \`[SWEEP_${sNumStr}]\` contains unknown key(s): ${rule.unknownKeys.join(', ')}.`);
      }
      try {
        new RegExp(rule.pattern, rule.flags || '');
      } catch (rxErr) {
        issues.push(`- **Invalid SWEEP Directive (` + '`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE`' + `)**: Step ${sNumStr} \`[SWEEP_${sNumStr}]\` has invalid regex \`${rule.pattern}\` (${rxErr.message}).`);
      }
      if (rule.expectMin !== null && rule.expectMax !== null && rule.expectMin > rule.expectMax) {
        issues.push(`- **Invalid SWEEP Directive (` + '`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE`' + `)**: Step ${sNumStr} \`[SWEEP_${sNumStr}]\` has contradictory bounds (\`expect_min=${rule.expectMin}\` > \`expect_max=${rule.expectMax}\`).`);
      }
      if (workspaceRoot && rule.dir && rule.dir !== '.') {
        const targetAbs = path.isAbsolute(rule.dir) ? rule.dir : path.resolve(workspaceRoot, rule.dir);
        const normRel = String(rule.dir).replace(/\\/g, '/').toLowerCase();
        const createdEarlier = anir.createdByStep && anir.createdByStep[normRel] && anir.createdByStep[normRel] <= parseInt(sNumStr, 10);
        if (!createdEarlier && !fs.existsSync(targetAbs)) {
          issues.push(`- **Invalid SWEEP Directive (` + '`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE`' + `)**: Step ${sNumStr} \`[SWEEP_${sNumStr}]\` target path does not exist on disk: \`${rule.dir}\`.`);
        }
      }
    }
  }
  // Preflight VERIFY command safety check (cmd /c, ~/, shell redirections, bare semicolons)
  for (const [sNumStr, vCmd] of Object.entries(anir.stepVerifyCmds || {})) {
    if (!vCmd) continue;
    const safeV = pgVerifier.validateVerifyCmdSafe(vCmd, parseInt(sNumStr, 10));
    if (!safeV.ok) {
      for (const errMsg of safeV.errors) {
        issues.push(`- **Unsafe Verify Command (` + '`BLOCKED_BY_UNSAFE_VERIFY_CMD`' + `)**: ${errMsg}`);
      }
    }
  }
  // Preflight NO_COLLISION duplicate-definition / token collision gate
  for (const [sNumStr, collArr] of Object.entries(anir.stepNoCollisions || {})) {
    const sNum = parseInt(sNumStr, 10);
    if (completedStepNums instanceof Set && completedStepNums.has(sNum)) continue;
    if (!Array.isArray(collArr)) continue;
    for (const rule of collArr) {
      if (!rule || !rule.file || !rule.token) {
        issues.push(`- **Invalid Collision Directive (` + '`BLOCKED_BY_COLLISION_GATE`' + `)**: Step ${sNumStr} \`[NO_COLLISION_${sNumStr}]\` requires both \`file\` and \`token\`.`);
        continue;
      }
      const fullPath = resolveAssertPath(rule.file, workspaceRoot);
      if (!fullPath || !fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) continue;
      try {
        const content = fs.readFileSync(fullPath, 'utf8');
        let count = 0;
        const rxLit = String(rule.token).match(/^\/((?:\\.|[^\/\\])*)\/([gimsuy]*)$/);
        if (rxLit) {
          const rx = new RegExp(rxLit[1], rxLit[2].includes('g') ? rxLit[2] : (rxLit[2] + 'g'));
          const m = content.match(rx);
          count = m ? m.length : 0;
        } else {
          const esc = String(rule.token).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const m = content.match(new RegExp(esc, 'g'));
          count = m ? m.length : 0;
        }
        const allowedMax = Number.isInteger(rule.max) ? rule.max : 0;
        if (count > allowedMax) {
          issues.push(`- **Symbol/Token Collision Detected (` + '`BLOCKED_BY_COLLISION_GATE`' + `)**: Step ${sNumStr} \`[NO_COLLISION_${sNumStr}]\` found ${count} occurrence(s) of \`${rule.token}\` in \`${rule.file}\` (allowed max=${allowedMax}).`);
        }
      } catch (collErr) {
        issues.push(`- **Collision Check Error (` + '`BLOCKED_BY_COLLISION_GATE`' + `)**: Step ${sNumStr} \`[NO_COLLISION_${sNumStr}]\` failed to inspect \`${rule.file}\` (${collErr.message}).`);
      }
    }
  }
  if ((effectiveProfile === 'hydrogen' || effectiveProfile === 'neon_high' || effectiveProfile === 'argon') && md) {
    const strippedReplace = md.replace(/<<<REPLACE[\s\S]*?REPLACE>>>/g, '');
    const fenceRx = /```[^\r\n]*\r?\n([\s\S]*?)```/g;
    let fm;
    while ((fm = fenceRx.exec(strippedReplace)) !== null) {
      const fenceLineCount = fm[1].replace(/\r?\n$/, '').split(/\r?\n/).length;
      if (fenceLineCount > 60) {
        issues.push(`- **Uncompiled Prose Code Fence (` + '`BLOCKED_BY_PROSE_CODE_DUPLICATION`' + `)**: Blueprint embeds an uncompiled ${fenceLineCount}-line fenced code block (> 60-line limit). Use disk-linked \`[OP_k.m: EDIT file #Lstart-end]\` + \`ANCHOR\` coordinates or compiled \`<<<REPLACE\` blocks.`);
        break;
      }
    }
  }
  const isAnirV4LinterActive = !isSyntheticTestWorkspace(workspaceRoot) || args.enforce_anir_v4 === true || /VER:\s*4\.[012]|ANIR_PLAN\s+v4\.[012]/i.test(md);
  if (isAnirV4LinterActive && md) {
    issues.push(...runAnirV4CcplanLinter(md, steps, anir, workspaceRoot, effectiveProfile, { enforcePreflightAudit: args.enforce_preflight_audit === true }));
  }
  if (args.enforce_preflight_audit === true || statSize >= 400) {
    if (!/\b(?:blind[- _]?spot|edge[- _]?case|countermeasures?|pre[- ]?flight)/i.test(md)) {
      issues.push(`- **Missing Blind-Spot Audit Section**: Plan file (\`${path.basename(diskPath || planPath)}\`) lacks a \`Blind-Spot\` / \`Edge-Case\` countermeasures section.`);
    }
    const allText = md + '\n' + steps.join('\n') + '\n' + (harvestedFiles || []).join('\n');
    if (/mcps[\\\/][^\\\/]+[\\\/]server\.js/i.test(allText) && !/\b(?:install\.js|verify\.js)\b/i.test(allText)) {
      issues.push(`- **Missing Live Workstation Sync**: Plan modifies an MCP \`server.js\` without including \`install.js\` / \`verify.js\` workstation verification.`);
    }
    if ((!isSyntheticTestWorkspace(workspaceRoot) || args.enforce_deployment_gate === true) && steps.length > 0 && /\b(?:mcps[\\\/][a-z0-9_-]+[\\\/]|bundle[\\\/])/i.test(allText)) {
      const lastStepNum = steps.length;
      const mdStepBlocks = String(md || '').split(/(?=^\s*\[STEP_\d+\b|^\s*\[BLINDSPOT_COUNTERMEASURES\]|^\s*##\s+Blind[- ]?Spot\b)/im);
      const lastStepMdBlock = mdStepBlocks.find(b => new RegExp('^\\s*\\[STEP_' + lastStepNum + '\\b', 'i').test(b)) || '';
      const lastStepText = `${String(steps[steps.length - 1] || '')}\n${lastStepMdBlock}`;
      if (!/\b(?:deploy|install\.js|register-mcp|sync_all_gists|verify_all|verify\.js)\b/i.test(lastStepText)) {
        issues.push(`- **Final Step Must Deploy (` + '`BLOCKED_BY_FINAL_STEP_DEPLOYMENT_GATE`' + `)**: Plan modifies deployable module(s) (\`mcps/*\` or \`bundle/*\`), so the final step (Step ${steps.length}) must execute live deployment and parity verification.`);
      }
      const hasRfcInfra = Boolean(workspaceRoot && fs.existsSync(path.join(workspaceRoot, 'rfcs')) && fs.existsSync(path.join(workspaceRoot, 'tests', 'sync_all_gists.js')));
      if (hasRfcInfra && /\b(?:mcps[\\\/](?:planning|session|workbench|governance)-guard[\\\/]|bundle[\\\/])/i.test(allText)) {
        const updatesRfcOrVer = /\.md\b|\bversion\b|\brfc\b/i.test(allText);
        const pushesGistsInLast = /\bsync_all_gists\b/i.test(lastStepText);
        if (!updatesRfcOrVer || (!anir.deferGistSync && !pushesGistsInLast)) {
          issues.push(`- **RFC Lege Artis Sync Required (` + '`BLOCKED_BY_RFC_LEGE_ARTIS_GATE`' + `)**: RFC-governed module changes must elevate RFC/version metadata and run \`sync_all_gists.js\` parity in the final step (Step ${steps.length}).`);
        }
      }
    }
  }
  if (anir.anchorErrors.length > 0) {
    issues.push(`- **Invalid ANIR Anchor (` + '`BLOCKED_BY_INVALID_LINE_ANCHOR`' + `)**: ${anir.anchorErrors.join('; ')}`);
  }
  if (issues.length > 0) {
    return {
      ok: false,
      errorText: `[BLOCKED] **BLOCKED_BY_PREFLIGHT_PLAN_AUDIT**: Blueprint rejected by Autonomous Pre-Flight & Blind-Spot Gate:\n\n${issues.join('\n')}\n\n*Remediation*: Update the plan artefact and step definitions to resolve all pre-flight findings, then re-run \`planning_cplan\`.`,
      anir,
      phases
    };
  }
  return {
    ok: true,
    scorecard: `[PASS] 5/5 Pre-Flight Gates Verified (Step Sizing <=3 files | Zero Delegation | Blind-Spot Section | Live Sync | Rollback)`,
    anir,
    phases
  };
}

function normalisePlanBritishEnglish(text) {
  if (!text || typeof text !== 'string') return text;
  const protectedSpans = [];
  const protect = (match) => {
    const idx = protectedSpans.length;
    protectedSpans.push(match);
    return `\x00PG_SPAN_${idx}\x00`;
  };
  let working = text.replace(
    /<<<REPLACE[\s\S]*?REPLACE>>>|\[PATCH:[\s\S]*?\[\/PATCH\]|\[(?:STEP_\d+|META|ANIR_PLAN|GROUNDING)[^\]]*\]|```[\s\S]*?```|`[^`\r\n]+`|\]\([^)\r\n]+\)|\b(?:https?|file|conversation|artifact__file):\/\/[^\s)\]>]+/g,
    protect
  );
  const exactMap = {
    artifact: 'artefact', artifacts: 'artefacts',
    behavior: 'behaviour', behaviors: 'behaviours', behavioral: 'behavioural',
    color: 'colour', colors: 'colours', colored: 'coloured', coloring: 'colouring',
    normaliz: 'normalis', initializ: 'initialis', synchroniz: 'synchronis',
    optimiz: 'optimis', authoriz: 'authoris', standardiz: 'standardis',
    centraliz: 'centralis', serializ: 'serialis', sanitiz: 'sanitis',
    analyz: 'analys', paralyz: 'paralys',
    fulfill: 'fulfil', fulfillment: 'fulfilment',
    enroll: 'enrol', enrollment: 'enrolment',
    canceled: 'cancelled', canceling: 'cancelling',
    modeled: 'modelled', modeling: 'modelling',
    labeled: 'labelled', labeling: 'labelling',
    signaled: 'signalled', signaling: 'signalling',
    traveled: 'travelled', traveling: 'travelling'
  };
  working = working.replace(
    /\b(artifacts?|behaviors?|behavioral|colors?|colored|coloring|(?:normal|initial|synchron|optim|author|standard|central|serial|sanit)iz(?:e|es|ed|ing|ation|ations|er|ers)|(?:anal|paral)yz(?:e|es|ed|ing|er|ers)|fulfill(?:ment)?|enroll(?:ment)?|cancel(?:ed|ing)|model(?:ed|ing)|label(?:ed|ing)|signal(?:ed|ing)|travel(?:ed|ing))\b/gi,
    (m) => {
      const low = m.toLowerCase();
      let rep = exactMap[low];
      if (!rep) {
        rep = low
          .replace(/iz(e|es|ed|ing|ation|ations|er|ers)$/, 'is$1')
          .replace(/yz(e|es|ed|ing|er|ers)$/, 'ys$1');
      }
      if (m === m.toUpperCase()) return rep.toUpperCase();
      if (m[0] === m[0].toUpperCase()) return rep[0].toUpperCase() + rep.slice(1);
      return rep;
    }
  );
  working = working.replace(/[ \t]*[\u2014\u2013][ \t]*/g, ' - ');
  working = working
    .split('\n')
    .map((ln) => (/^\s*\|/.test(ln) ? ln : ln.replace(/(?<=[ \t])--(?=[ \t])/g, '-')))
    .join('\n');
  return working.replace(/\x00PG_SPAN_(\d+)\x00/g, (_, idx) => protectedSpans[Number(idx)]);
}

function queryEncyclopediaPreFlight(featureTitle, stepsList) {
  try {
    const spineDir = path.join(USER_HOME, '.gemini', 'antigravity', 'spine');
    const dbPath = path.join(spineDir, 'encyclopedia.db');
    if (!fs.existsSync(dbPath)) return '';
    let aliasMap = { deadlock: 'wal', lock: 'wal' };
    try {
      const cfgPath = path.join(spineDir, 'encyclopedia_config.json');
      if (fs.existsSync(cfgPath)) {
        const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if (parsed && parsed.alias_map) aliasMap = parsed.alias_map;
      }
    } catch (_) {}
    const raw = `${featureTitle || ''} ${Array.isArray(stepsList) ? stepsList.join(' ') : ''}`.toLowerCase();
    const stop = new Set(['the', 'and', 'for', 'with', 'from', 'into', 'step', 'waiting', 'approval', 'add', 'update', 'verify']);
    const baseTokens = (raw.match(/[a-z0-9_]{3,}/g) || []).filter(t => !stop.has(t)).slice(0, 10);
    const expanded = [...baseTokens];
    for (const t of baseTokens) {
      const al = aliasMap[t];
      if (Array.isArray(al)) expanded.push(...al);
      else if (typeof al === 'string') expanded.push(al);
    }
    const unique = [...new Set(expanded)].slice(0, 12);
    if (unique.length === 0) return '';
    const ftsQ = unique.map(t => `"${t}"*`).join(' OR ');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      const rows = db.prepare(`
        SELECT e.canonical_topic_key, e.title, e.zoom0_gist
        FROM encyclopedia_fts
        JOIN encyclopedia_entries e ON e.entry_id = encyclopedia_fts.entry_id
        WHERE encyclopedia_fts MATCH ?
          AND e.lifecycle_status = 'ACTIVE'
          AND e.trust_tier != 'ARCHIVE_QUARANTINE'
        ORDER BY bm25(encyclopedia_fts, 2.0, 2.5, 3.0, 1.8, 1.0) ASC
        LIMIT 2;
      `).all(ftsQ);
      if (!rows || rows.length === 0) return '';
      const items = rows.map(r => `\`${r.canonical_topic_key}\` (${String(r.zoom0_gist || r.title).replace(/\s+/g, ' ').slice(0, 140)})`).join(' | ');
      return `\n[ENCYCLOPEDIA_PREFLIGHT_CONTEXT]: ${items}`;
    } finally {
      try { db.close(); } catch (_) {}
    }
  } catch (_) {
    return '';
  }
}

module.exports = {
  preLoadDiskTargets,
  getPatchSignatureKey,
  applyCompiledPatches,
  deduplicateStepOpsWithAutoApplied,
  DELEGATION_PATTERNS,
  AUTOMATABLE_BINARIES,
  extractCandidateCommand,
  lintStepsAgainstDelegation,
  formatStepDirectiveBlock,
  detectProfileFromPlanContent,
  extractStepsFromAnirContent,
  stripBlindspotSections,
  detectSymbolBlockEndLine,
  resolveSymbolOrTextAnchor,
  resolveSymbolAnchor,
  unquoteAssertToken,
  parseMachineAssertionsFromLine,
  resolveAssertPath,
  evaluateStepMachineAsserts,
  simulateFplanDryRun,
  normalizeVerifyCmd,
  parseHygieneDirective,
  splitAnirSegments,
  parseSweepDirective,
  parseNoCollisionDirective,
  evaluateStepHygieneChecks,
  evaluateStepSweepChecks,
  queryEncyclopediaKnownTraps,
  compilePlanToAnir,
  extractCallArgKeys,
  resolveMcpToolSchema,
  extractNodeScriptTargets,
  runAnirV4CcplanLinter,
  auditBlueprintPreflight,
  normalisePlanBritishEnglish,
  queryEncyclopediaPreFlight
};
