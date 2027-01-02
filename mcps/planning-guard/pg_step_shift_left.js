'use strict';

/**
 * planning-guard v7.0.1 - Shift-Left Quality Gate (pg_step_shift_left.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:fs, node:path, node:child_process, pg_state, pg_db, pg_step_helpers, pg_step_catch_py)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { resolveCompanionBundleSiblings } = require('./pg_state');
const pgDb = require('./pg_db');
const {
  extractAddedLineNumbersFromBaseline,
  extractAddedLinesFromBaseline,
  findStepBaselineEntry
} = require('./pg_step_helpers');
const {
  stripJsCommentsAndStringsForCatchScan,
  findEmptyCatchViolations,
  runPythonUnusedImportCheck
} = require('./pg_step_catch_py');

const SHIFT_LEFT_MOD_TEST_RX = /(?:^|[\\/])(?:tests?|__tests__|spec)[\\/]|(?:^|[\\/])(?:verify|test_[^\\/]*|[^\\/]*[._-](?:test|spec))\.(?:js|mjs|cjs)$/i;

function countShiftLeftLines(text) {
  const norm = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n$/, '');
  return norm ? norm.split('\n').length : 0;
}

function findBalancedClose(text, startIdx, openCh, closeCh) {
  let depth = 1;
  for (let i = startIdx + 1; i < text.length; i++) {
    if (text[i] === openCh) depth++;
    else if (text[i] === closeCh && --depth === 0) return i;
  }
  return -1;
}

function findShiftLeftModularityViolations(rel, content, opts = {}) {
  const relStr = String(rel || '');
  if (!/\.(?:js|mjs|cjs)$/i.test(relStr) || isShiftLeftMinBundleFile(relStr) || SHIFT_LEFT_MOD_TEST_RX.test(relStr)) {
    return [];
  }
  const isNewFile = opts.isNewFile === true;
  const baseLines = typeof opts.baselineText === 'string' ? countShiftLeftLines(opts.baselineText) : null;
  const addedSet = opts.addedLineNumbers instanceof Set ? opts.addedLineNumbers : null;
  const totalLines = countShiftLeftLines(content);
  const out = [];
  if (totalLines > 400 && (isNewFile || (baseLines !== null && baseLines <= 400))) {
    out.push(`${relStr}: file has ${totalLines} lines (>400L limit${baseLines !== null ? `; crossed from ${baseLines}L` : ''})`);
  }
  if (!isNewFile && (!addedSet || addedSet.size === 0)) return out;
  const masked = stripJsCommentsAndStringsForCatchScan(String(content || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n'));
  const newlineOffsets = [];
  for (let k = 0; k < masked.length; k++) if (masked.charCodeAt(k) === 10) newlineOffsets.push(k);
  const lineAt = (idx) => {
    let lo = 0, hi = newlineOffsets.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (newlineOffsets[mid] < idx) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };
  const METHOD_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'else', 'return']);
  const fnRx = /(?:async\s+)?function(?:\s*\*\s*|\s+)([A-Za-z_$][A-Za-z0-9_$]*)?\s*\(|(?:async\s+)?function\s*\(|=>\s*\{|^[ \t]+(?:static\s+)?(?:async\s+)?(?:\*\s*)?(?:get\s+|set\s+)?(#?[A-Za-z_$][A-Za-z0-9_$]*)\s*\(/gm;
  let m;
  while ((m = fnRx.exec(masked)) !== null) {
    if (m[2] && METHOD_KEYWORDS.has(m[2])) continue;
    const isArrow = m[0].startsWith('=>');
    if (!isArrow && !m[2] && m.index > 0 && /[A-Za-z0-9_$.]/.test(masked[m.index - 1])) continue;
    let openBrace = -1;
    if (isArrow) {
      openBrace = m.index + m[0].length - 1;
    } else {
      const closeParen = findBalancedClose(masked, m.index + m[0].length - 1, '(', ')');
      if (closeParen === -1) continue;
      let p = closeParen + 1;
      while (p < masked.length && /\s/.test(masked[p])) p++;
      if (masked[p] === '{') openBrace = p;
    }
    const closeBrace = openBrace === -1 ? -1 : findBalancedClose(masked, openBrace, '{', '}');
    if (closeBrace === -1) continue;
    const fnStartLine = lineAt(m.index);
    const openLine = lineAt(openBrace);
    const fnLines = lineAt(closeBrace) - fnStartLine + 1;
    if (fnLines <= 80) continue;
    let headerAdded = isNewFile;
    for (let ln = fnStartLine; !headerAdded && ln <= openLine; ln++) headerAdded = addedSet.has(ln);
    if (!headerAdded) continue;
    let fnName = m[1] || (m[2] && m[2] !== 'function' ? m[2] : '') || '';
    if (isArrow && !fnName) {
      const am = masked.slice(Math.max(0, m.index - 80), m.index).match(/([A-Za-z_$][A-Za-z0-9_$]*)\s*[:=]\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*$/);
      fnName = (am && am[1]) || '<arrow>';
    }
    out.push(`${relStr}@L${fnStartLine}: function ${fnName || '<anonymous>'} spans ${fnLines} lines (>80L limit)`);
  }
  return out;
}

function isShiftLeftNonAsciiCodeFile(relPath) {
  return /\.(?:js|mjs|cjs|ts|tsx|jsx|py|css|ps1|sh)$/i.test(String(relPath || ''));
}

function isShiftLeftMinBundleFile(relPath) {
  return /(?:\.min|-mini)\.(?:js|css)$/i.test(String(relPath || ''));
}

function collectShiftLeftTargets(entry, defaultRelFiles, modifiedFiles, stepBaselinesMap, shiftLeftMode) {
  const shiftLeftTargetSet = new Set([
    ...defaultRelFiles,
    ...((Array.isArray(modifiedFiles) ? modifiedFiles : []).map(f => String(f || '').trim()).filter(Boolean))
  ]);
  if (stepBaselinesMap && typeof stepBaselinesMap === 'object') {
    for (const bRel of Object.keys(stepBaselinesMap)) {
      if (!isShiftLeftMinBundleFile(bRel)) continue;
      const bFull = path.isAbsolute(bRel) ? path.resolve(bRel) : path.resolve(entry.workspaceRoot, bRel);
      const bEntry = stepBaselinesMap[bRel];
      if (bEntry && typeof bEntry.baselineText === 'string' && fs.existsSync(bFull)) {
        try {
          if (fs.readFileSync(bFull, 'utf8') !== bEntry.baselineText) shiftLeftTargetSet.add(bRel);
        } catch (cmReadErr) { void cmReadErr; }
      }
    }
  }
  for (const rel of defaultRelFiles) {
    const srcFull = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(entry.workspaceRoot, rel);
    let srcMtimeMs = 0;
    try {
      if (fs.existsSync(srcFull) && fs.statSync(srcFull).isFile()) srcMtimeMs = fs.statSync(srcFull).mtimeMs || 0;
    } catch (srcStatErr) { void srcStatErr; }
    for (const sib of resolveCompanionBundleSiblings(rel)) {
      const cleanSib = String(sib || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
      if (!cleanSib || !isShiftLeftMinBundleFile(cleanSib) || shiftLeftTargetSet.has(cleanSib)) continue;
      const sibFull = path.isAbsolute(cleanSib) ? path.resolve(cleanSib) : path.resolve(entry.workspaceRoot, cleanSib);
      if (!fs.existsSync(sibFull)) continue;
      try {
        const sibStat = fs.statSync(sibFull);
        if (!sibStat.isFile()) continue;
        const sibBase = findStepBaselineEntry(stepBaselinesMap, entry.workspaceRoot, cleanSib);
        if (sibBase && typeof sibBase.baselineText === 'string') continue;
        if (shiftLeftMode === 'full_file' || srcMtimeMs === 0 || (sibStat.mtimeMs || 0) >= srcMtimeMs - 2000) {
          shiftLeftTargetSet.add(cleanSib);
        }
      } catch (sibStatErr) { void sibStatErr; }
    }
  }
  return Array.from(shiftLeftTargetSet);
}

function collectSvnDiffAddedLineSet(fullTarget, sharedVcsRoot) {
  const vcsDiffRaw = execFileSync('svn', ['diff', '--', fullTarget], {
    cwd: sharedVcsRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5000,
    windowsHide: true
  });
  const vcsAddedLineSet = new Set();
  let curNewLine = 0;
  let inHunk = false;
  for (const dLine of String(vcsDiffRaw || '').split(/\r?\n/)) {
    const hunkM = dLine.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunkM) {
      curNewLine = parseInt(hunkM[1], 10);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (dLine.startsWith('+') && !dLine.startsWith('+++')) {
      vcsAddedLineSet.add(curNewLine);
      curNewLine++;
    } else if (dLine.startsWith(' ')) {
      curNewLine++;
    }
  }
  return vcsAddedLineSet;
}

function scanSingleShiftLeftTarget(rel, entry, ctx, deps) {
  const quality = [];
  const emptyCatch = [];
  let pyTarget = null;
  if (deps.isShiftLeftExemptFile(rel, ctx.shiftLeftExempt)) return { quality, emptyCatch, pyTarget };
  const isCode = deps.isShiftLeftCodeFile(rel);
  const isMinBundle = isShiftLeftMinBundleFile(rel);
  const isNonAsciiTarget = !ctx.wsAllowsBomStep && (isShiftLeftNonAsciiCodeFile(rel) || isMinBundle);
  if (!isCode && !isNonAsciiTarget) return { quality, emptyCatch, pyTarget };
  const fullTarget = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(entry.workspaceRoot, rel);
  if (!fs.existsSync(fullTarget) || !fs.statSync(fullTarget).isFile()) return { quality, emptyCatch, pyTarget };
  try {
    const content = fs.readFileSync(fullTarget, 'utf8');
    let scanText = content;
    let isTrackedMod = false;
    let addedLineNumbers = [];
    const baseEntry = findStepBaselineEntry(ctx.stepBaselinesMap, entry.workspaceRoot, rel);
    if (ctx.shiftLeftMode !== 'full_file' && baseEntry && baseEntry.existed && typeof baseEntry.baselineText === 'string') {
      scanText = extractAddedLinesFromBaseline(baseEntry.baselineText, content);
      isTrackedMod = true;
      addedLineNumbers = extractAddedLineNumbersFromBaseline(baseEntry.baselineText, content);
    }
    if (isCode && scanText) {
      quality.push(...deps.findShiftLeftQualityViolations(rel, scanText, { addedLineNumbers: isTrackedMod ? addedLineNumbers : null }));
      quality.push(...findShiftLeftModularityViolations(rel, content, {
        isNewFile: Boolean(baseEntry && baseEntry.existed === false),
        baselineText: isTrackedMod ? baseEntry.baselineText : null,
        addedLineNumbers: isTrackedMod ? new Set(addedLineNumbers) : null
      }));
      if (ctx.shiftLeftMode === 'full_file' || (baseEntry && baseEntry.existed === false)) {
        emptyCatch.push(...findEmptyCatchViolations(rel, content));
      } else if (isTrackedMod) {
        if (addedLineNumbers.length > 0) emptyCatch.push(...findEmptyCatchViolations(rel, content, new Set(addedLineNumbers)));
      } else if (!ctx.isMockWs) {
        try {
          const vcsAddedLineSet = collectSvnDiffAddedLineSet(fullTarget, ctx.sharedVcsRoot);
          if (vcsAddedLineSet.size > 0) emptyCatch.push(...findEmptyCatchViolations(rel, content, vcsAddedLineSet));
        } catch (diffErr) { void diffErr; }
      }
    }
    if (isNonAsciiTarget && scanText) {
      const nonAsciiSrc = scanText.replace(/^\uFEFF/, '');
      const naMatch = isCode ? nonAsciiSrc.match(/[^\x00-\x7F\u2014]/) : nonAsciiSrc.match(/[^\x00-\x7F]/);
      if (naMatch) {
        const hex = naMatch[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, '0');
        const naIdx = typeof naMatch.index === 'number' ? naMatch.index : 0;
        const naLineIdx = nonAsciiSrc.slice(0, naIdx).split(/\r?\n/).length - 1;
        const naScanLineCount = nonAsciiSrc.split(/\r?\n/).length;
        const naLineNo = (isTrackedMod && Array.isArray(addedLineNumbers) && addedLineNumbers.length === naScanLineCount && addedLineNumbers[naLineIdx] !== undefined)
          ? addedLineNumbers[naLineIdx]
          : (naLineIdx + 1);
        quality.push(`${rel}@L${naLineNo}: contains non-ASCII character U+${hex} (7-bit ASCII required on non-BOM workspaces)`);
      }
    }
    if (/\.py$/i.test(rel) && path.basename(rel).toLowerCase() !== '__init__.py' && (!isTrackedMod || addedLineNumbers.length > 0)) {
      pyTarget = { file: fullTarget, rel, is_tracked_modified: isTrackedMod, added_line_numbers: addedLineNumbers };
    }
  } catch (slReadErr) { void slReadErr; }
  return { quality, emptyCatch, pyTarget };
}

function buildShiftLeftRemediationText(violations) {
  const joinedViolations = violations.join('\n');
  const remediationHints = [];
  if (/em-?dash|U\+2014/i.test(joinedViolations)) {
    remediationHints.push('replace U+2014 em-dashes with ASCII hyphens');
  }
  if (/non-ASCII/i.test(joinedViolations)) {
    remediationHints.push('escape non-ASCII chars in code/minified bundles on non-BOM workspaces');
  }
  if (/>80L\s+limit|\bspans\s+\d+\s+lines\b/i.test(joinedViolations)) {
    remediationHints.push('extract cohesive helper functions to keep functions <=80 lines');
  }
  if (/>400L\s+limit/i.test(joinedViolations)) {
    remediationHints.push('split large modules into cohesive helper files to stay <=400 lines');
  }
  if (/unused\s+(?:python\s+)?import|python.*import|\bimported\b.*unused/i.test(joinedViolations)) {
    remediationHints.push('remove unused Python imports (or add `# noqa` / `__all__` for intentional re-exports)');
  }
  if (/jquery|\$\(/i.test(joinedViolations)) {
    remediationHints.push('remove jQuery / $(...) calls in favour of Pure Vanilla JS');
  }
  return remediationHints.length > 0
    ? remediationHints.join('; ')
    : 'resolve the reported shift-left quality findings above before completing this step';
}

function runShiftLeftQualityGate(args, entry, state, stepNum, ctx, deps) {
  const wsDefForStep = (pgDb && typeof pgDb.getWorkspaceDefaultsInSqlite === 'function')
    ? (pgDb.getWorkspaceDefaultsInSqlite(entry.workspaceRoot).defaults || null)
    : null;
  const planWsDef = (state.plan && state.plan.workspace_defaults) || null;
  const wsBomOptStep = deps.readWsDefaultOpt(wsDefForStep, planWsDef, ['bom', 'BOM']);
  const wsAllowsBomStep = wsBomOptStep === true || /^(?:1|keep|required|preserve|true)$/i.test(String(wsBomOptStep || '').trim());
  const shiftLeftMode = String(deps.readWsDefaultOpt(wsDefForStep, planWsDef, ['shift_left_mode', 'shiftLeftMode']) || 'diff_only').trim().toLowerCase();
  const shiftLeftExempt = deps.normaliseShiftLeftExemptList(deps.readWsDefaultOpt(wsDefForStep, planWsDef, ['shift_left_exempt', 'shiftLeftExempt']));
  const postEditMinifyCmd = String(deps.readWsDefaultOpt(wsDefForStep, planWsDef, ['post_edit_minify_cmd', 'postEditMinifyCmd']) || '').trim();
  const stepBaselinesMap = Object.keys(ctx.batchedBaselinesMap).length > 0 ? ctx.batchedBaselinesMap : null;

  const shiftLeftTargets = collectShiftLeftTargets(entry, ctx.defaultRelFiles, args.modified_files, stepBaselinesMap, shiftLeftMode);
  const shiftLeftQualityViolations = [];
  const shiftLeftEmptyCatchViolations = [];
  const pyUnusedTargets = [];
  const scanCtx = {
    wsAllowsBomStep,
    shiftLeftMode,
    shiftLeftExempt,
    stepBaselinesMap,
    isMockWs: ctx.isMockWs,
    sharedVcsRoot: ctx.sharedVcsRoot
  };
  for (const rel of shiftLeftTargets) {
    const res = scanSingleShiftLeftTarget(rel, entry, scanCtx, deps);
    shiftLeftQualityViolations.push(...res.quality);
    shiftLeftEmptyCatchViolations.push(...res.emptyCatch);
    if (res.pyTarget) pyUnusedTargets.push(res.pyTarget);
  }
  if (pyUnusedTargets.length > 0) {
    shiftLeftQualityViolations.push(...runPythonUnusedImportCheck(pyUnusedTargets));
  }
  if (shiftLeftEmptyCatchViolations.length > 0) {
    const coOccurringQuality = shiftLeftQualityViolations.length > 0
      ? `\n\nCo-occurring shift-left quality issue(s) (BLOCKED_BY_SHIFT_LEFT_QUALITY_GATE):\n- ${shiftLeftQualityViolations.join('\n- ')}`
      : '';
    return {
      block: {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_SHIFT_LEFT_EMPTY_CATCH**: Step ${stepNum} introduced empty catch block(s):\n- ${shiftLeftEmptyCatchViolations.join('\n- ')}${coOccurringQuality}\n\n*Remediation*: Handle or explicitly acknowledge the caught error (e.g. \`catch (err) { void err; }\`) and resolve any co-occurring quality findings before completing Step ${stepNum}.`
        }]
      }
    };
  }
  if (shiftLeftQualityViolations.length > 0) {
    const remediationText = buildShiftLeftRemediationText(shiftLeftQualityViolations);
    return {
      block: {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_SHIFT_LEFT_QUALITY_GATE**: Step ${stepNum} failed shift-left quality check(s):\n- ${shiftLeftQualityViolations.join('\n- ')}\n\n*Remediation*: ${remediationText}.`
        }]
      }
    };
  }
  return { block: null, shiftLeftTargets, postEditMinifyCmd, wsDefForStep, planWsDef, shiftLeftCleanPass: true };
}

module.exports = {
  runShiftLeftQualityGate,
  findShiftLeftModularityViolations
};
