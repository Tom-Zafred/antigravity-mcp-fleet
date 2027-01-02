'use strict';

/**
 * planning-guard v7.0.1 - Step Output Formatting, Trimming, Syntax & Bloat Checks (pg_step_output.js)
 * Architecture: Flat 185-File Acyclic DAG (zero local imports)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { STEP_RECEIPT_MAX_LINES } = require('./pg_state_constants');

function toDiagString(val) {
  if (val === null || val === undefined) return '';
  if (Buffer.isBuffer(val)) return val.toString('utf8');
  return String(val);
}

function formatAutoVerifyTimeoutDiagnostic(vErr, lines, cap) {
  const tMeta = [];
  if (Number.isFinite(Number(vErr.elapsedMs))) tMeta.push(`elapsedMs=${Math.round(Number(vErr.elapsedMs))}`);
  if (Number.isFinite(Number(vErr.timeoutMs))) tMeta.push(`timeoutMs=${Math.round(Number(vErr.timeoutMs))}`);
  const failedSub = vErr.failedSubCmd || vErr.cmd || '';
  if (failedSub) tMeta.push(`failedSubCmd=${String(failedSub).trim().slice(0, 180)}`);
  const timeoutHeader = `AUTO_VERIFY_TIMEOUT${tMeta.length > 0 ? ` (${tMeta.join(' | ')})` : ''}`;
  const tailLines = lines.filter(l => l.trim().length > 0).slice(-5);
  const timeoutMsg = tailLines.length > 0 ? `${timeoutHeader}\n${tailLines.join('\n')}` : timeoutHeader;
  if (timeoutMsg.length <= cap) return timeoutMsg;
  if (timeoutHeader.length >= cap) return timeoutHeader.slice(0, cap);
  const tailBudget = cap - timeoutHeader.length - 5;
  return tailBudget > 0 ? `${timeoutHeader}\n...\n${tailLines.join('\n').slice(-tailBudget)}` : timeoutHeader.slice(0, cap);
}

function extractErrorSignalHunks(lines, trimmed, cap) {
  const signalRx = /\b(?:AssertionError|SyntaxError|TypeError|ReferenceError|RangeError|ERR_ASSERTION|FAIL(?:ED)?)\b|\[(?:FAIL|ERR)(?:\s|\])|(?:Error|Expected|Actual):/;
  const hitIndices = [];
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (signalRx.test(ln) && !/\bFAILED:\s*0\b|\b0\s+fail/i.test(ln) && !/\bTOTAL\s+GATES\b|\bSponsored\b/i.test(ln)) {
      hitIndices.push(i);
    }
  }
  if (hitIndices.length === 0) {
    if (trimmed.length <= cap) return trimmed;
    return cap > 4 ? `...\n${trimmed.slice(-(cap - 4))}` : trimmed.slice(-cap);
  }
  const intervals = [];
  for (const idx of hitIndices) {
    const s = Math.max(0, idx - 1);
    const e = Math.min(lines.length - 1, idx + 6);
    if (intervals.length > 0 && s <= intervals[intervals.length - 1].e + 1) {
      intervals[intervals.length - 1].e = Math.max(intervals[intervals.length - 1].e, e);
    } else {
      intervals.push({ s, e });
    }
  }
  let out = intervals.map(iv => lines.slice(iv.s, iv.e + 1).join('\n')).join('\n...\n');
  const lastCovered = intervals[intervals.length - 1].e;
  if (lastCovered < lines.length - 1 && out.length + 12 < cap) {
    const tailStart = Math.max(lastCovered + 1, lines.length - 4);
    const tailStr = lines.slice(tailStart).join('\n').trim();
    if (tailStr && out.length + tailStr.length + 5 <= cap) {
      out += `\n...\n${tailStr}`;
    }
  }
  if (out.length <= cap) return out;
  return cap > 4 ? `${out.slice(0, cap - 4)}\n...` : out.slice(0, cap);
}

function formatAutoVerifyFailureDiagnostic(vErr, maxChars = 2000) {
  const cap = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : 2000;
  const isTimeout = Boolean(vErr && typeof vErr === 'object' && (vErr.code === 'ETIMEDOUT' || vErr.killed === true));
  const stdoutStr = vErr && typeof vErr === 'object' ? toDiagString(vErr.stdout) : '';
  const stderrStr = vErr && typeof vErr === 'object' ? toDiagString(vErr.stderr) : '';
  const msgStr = vErr && typeof vErr === 'object' ? toDiagString(vErr.message) : toDiagString(vErr);
  const combined = [stdoutStr, stderrStr].filter(s => s.trim().length > 0).join('\n') || msgStr;
  const trimmed = combined.trim();
  const lines = trimmed ? trimmed.replace(/\r\n/g, '\n').split('\n') : [];
  if (isTimeout) return formatAutoVerifyTimeoutDiagnostic(vErr, lines, cap);
  if (!trimmed) return '';
  return extractErrorSignalHunks(lines, trimmed, cap);
}

function formatCompactVerifySummary(rawStdout, passedCount = 0, maxChars = 160) {
  const cap = Number.isInteger(maxChars) && maxChars >= 24 ? maxChars : 160;
  const raw = Buffer.isBuffer(rawStdout) ? rawStdout.toString('utf8') : String(rawStdout || '');
  const clean = raw.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
  const lines = clean
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(l => l.replace(/\|/g, '/').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (lines.length === 0) {
    const fb = `${Math.max(0, Number(passedCount) || 0)} passed`;
    return fb.length <= cap ? fb : `${fb.slice(0, Math.max(1, cap - 3))}...`;
  }
  const summaryRx = /\b(?:TOTAL\s+GATES|PASSED|FAIL(?:ED)?|ALL\s+\d+|VERIFIED|SUMMARY|CHECKS?\s+OK)\b|\d+\s*\/\s*\d+/i;
  const summaryHits = lines.filter(l => summaryRx.test(l));
  const chosen = summaryHits.length > 0 ? summaryHits.slice(-2) : lines.slice(-2);
  let joined = chosen.join('; ');
  if (joined.length > cap && chosen.length > 1) {
    joined = chosen[chosen.length - 1];
  }
  if (joined.length <= cap) return joined;
  return `${joined.slice(0, Math.max(1, cap - 3))}...`;
}

function formatBoundedStepReceipt(input, maxLines = STEP_RECEIPT_MAX_LINES) {
  if (input === null || input === undefined) return '';
  const hardMax = Number.isInteger(STEP_RECEIPT_MAX_LINES) && STEP_RECEIPT_MAX_LINES > 0 ? STEP_RECEIPT_MAX_LINES : 5;
  const req = Math.floor(Number(maxLines));
  const limit = Number.isFinite(req) && req >= 1 ? Math.min(req, hardMax) : hardMax;
  const rawLines = Array.isArray(input) ? input : String(input).replace(/\r\n/g, '\n').split('\n');
  const cleaned = rawLines
    .map(l => String(l === null || l === undefined ? '' : l).replace(/[\u001b]\[[0-9;]*[A-Za-z]/g, '').replace(/[^\x20-\x7E]/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (cleaned.length === 0) return '';
  if (cleaned.length <= limit) return cleaned.join('\n');
  const keep = Math.max(0, limit - 1);
  return cleaned.slice(0, keep).concat(`[TRUNCATED:${cleaned.length - keep}_LINES]`).join('\n');
}

function truncateUtf8ToBytes(str, maxBytes) {
  const s = String(str || '');
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    let candidate = s.slice(0, mid);
    const lastCode = candidate.charCodeAt(candidate.length - 1);
    if (lastCode >= 0xD800 && lastCode <= 0xDBFF) candidate = candidate.slice(0, -1);
    if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  let out = s.slice(0, lo);
  if (out.length > 0) {
    const lc = out.charCodeAt(out.length - 1);
    if (lc >= 0xD800 && lc <= 0xDBFF) out = out.slice(0, -1);
  }
  return out;
}

const CONTEXT_BLOCK_END_RX = /\n(?=\[(?:STEP_MICRO\s|CONTRACT:|ASSERT:|HYGIENE:|SWEEP:|NO_COLLISION:|PROBE:|FAST_VERIFY:|VERIFY:|COMPLETE:|CONTEXT_RADAR:|TOK_HUD:|API_EOF_STORM:|OPERATOR_OPTIONS|NEXT_STEP_GUIDE|LOOP\]|LOCKED\]|GOAL ACHIEVED\]|XPLAN_GATE:))/;
const PROTECTED_CONTROL_LINE_RX = /^(?:\[(?:LOOP\]|LOCKED\]|GOAL ACHIEVED\]|XPLAN_GATE:|POST_UAT:|CONTEXT_RADAR:|TOK_HUD:|API_EOF_STORM:|OPERATOR_OPTIONS|NEXT_STEP_GUIDE|POST_SPRINT_|WAVE_ARCHIVED:|ENCYCLOPEDIA_COMPOUND_CHECK:|PHASE_MODEL_SWITCH_DIRECTIVE:|NEXT_STEP_MODEL:)|-\s+(?:RECOMMENDED|ALTERNATIVES|DO_NOT_RUN):|To execute the next step|To continue, developer|Switch Model Selection)/;

function trimNextStepContextSlices(inputText, limit) {
  let text = inputText;
  const ctxStart = text.indexOf('[NEXT_STEP_CONTEXT');
  const sliceFallbackStart = ctxStart === -1 ? text.indexOf('[TARGET_SLICE:') : -1;
  const blockStart = ctxStart !== -1 ? ctxStart : sliceFallbackStart;
  if (blockStart === -1) return text;

  const blockEndMatch = text.slice(blockStart).match(CONTEXT_BLOCK_END_RX);
  const blockEnd = blockEndMatch ? blockStart + blockEndMatch.index : text.length;
  const blockBody = text.slice(blockStart, blockEnd);
  const sliceHeaders = (blockBody.match(/\[TARGET_SLICE:[^\n\]]+\]/g) || []);
  if (sliceHeaders.length > 2) {
    const firstSliceIdx = blockBody.indexOf('[TARGET_SLICE:');
    const secondSliceIdx = blockBody.indexOf('[TARGET_SLICE:', firstSliceIdx + 14);
    const lastSliceIdx = blockBody.lastIndexOf('[TARGET_SLICE:');
    const lastSliceEndMatch = blockBody.slice(lastSliceIdx + 14).indexOf('\n[TARGET_SLICE:');
    const prefixPart = secondSliceIdx !== -1 ? blockBody.slice(0, secondSliceIdx) : blockBody.slice(0, firstSliceIdx);
    const tailSlice = lastSliceEndMatch === -1 ? blockBody.slice(lastSliceIdx) : '';
    const omittedCount = secondSliceIdx !== -1
      ? sliceHeaders.length - (tailSlice ? 2 : 1)
      : sliceHeaders.length - (tailSlice ? 1 : 0);
    const midPointer = `[TARGET_SLICES_TRIMMED: ${omittedCount} middle slice(s) omitted for 10KB cap; use planning_get_step(include_slices=true) or read_file]\n`;
    const candidate = text.slice(0, blockStart) + prefixPart + midPointer + tailSlice + text.slice(blockEnd);
    if (Buffer.byteLength(candidate, 'utf8') <= limit) return candidate;
    text = candidate;
  }

  const curCtxStart = text.indexOf('[NEXT_STEP_CONTEXT');
  const curStart = curCtxStart !== -1 ? curCtxStart : text.indexOf('[TARGET_SLICE:');
  if (curStart !== -1 && Buffer.byteLength(text, 'utf8') > limit) {
    const curEndM = text.slice(curStart).match(CONTEXT_BLOCK_END_RX);
    const curEnd = curEndM ? curStart + curEndM.index : text.length;
    const headersSummary = sliceHeaders.length > 0 ? ` (${sliceHeaders.slice(0, 6).join('; ')})` : '';
    const compactMarker = `[NEXT_STEP_CONTEXT_TRIMMED: omitted for 10KB cap${headersSummary}; use planning_get_step(include_slices=true) or read_file]`;
    text = text.slice(0, curStart) + compactMarker + text.slice(curEnd);
  }
  return text;
}

function trimMiddleOutputToLimit(text, limit) {
  const lines = text.split('\n');
  let headEnd = 0;
  for (let i = 0; i < Math.min(lines.length, 6); i++) {
    const ln = lines[i];
    if (i === 0 || /^\[(?:TRUTH_ATTESTATION:|VERIFY:|DB_HOTFIX)/.test(ln) || ln.trim() === '') {
      headEnd = i + 1;
    } else {
      break;
    }
  }
  if (headEnd === 0 && lines.length > 0) headEnd = 1;

  const headLines = lines.slice(0, headEnd);
  const middleLines = [];
  const footerLines = [];
  for (let i = headEnd; i < lines.length; i++) {
    if (PROTECTED_CONTROL_LINE_RX.test(lines[i])) footerLines.push(lines[i]);
    else middleLines.push(lines[i]);
  }
  const headStr = headLines.join('\n');
  const footerStr = footerLines.length > 0 ? '\n' + footerLines.join('\n') : '';
  const marker = '\n[OUTPUT_TRIMMED_TO_10KB_CAP: middle body omitted; see plan.md or planning_get_step]';
  const fixedBytes = Buffer.byteLength(headStr, 'utf8') + Buffer.byteLength(footerStr, 'utf8') + Buffer.byteLength(marker, 'utf8');
  if (fixedBytes < limit) {
    const midBudget = limit - fixedBytes - 1;
    const keptMid = [];
    let used = 0;
    for (const ml of middleLines) {
      const b = Buffer.byteLength(ml, 'utf8') + 1;
      if (used + b > midBudget) break;
      keptMid.push(ml);
      used += b;
    }
    const midPart = keptMid.length > 0 ? '\n' + keptMid.join('\n') : '';
    const finalOut = `${headStr}${midPart}${marker}${footerStr}`;
    if (Buffer.byteLength(finalOut, 'utf8') <= limit) return finalOut;
  }
  const headBudget = Math.max(0, limit - Buffer.byteLength(footerStr, 'utf8') - Buffer.byteLength(marker, 'utf8'));
  const fallbackOut = `${truncateUtf8ToBytes(headStr, headBudget)}${marker}${footerStr}`;
  if (Buffer.byteLength(fallbackOut, 'utf8') <= limit) return fallbackOut;
  return truncateUtf8ToBytes(fallbackOut, limit);
}

function capStepCompleteOutput(outputText, maxBytes = 10240) {
  let text = String(outputText || '');
  const limit = Number.isInteger(maxBytes) && maxBytes > 256 ? maxBytes : 10240;
  if (Buffer.byteLength(text, 'utf8') <= limit) return text;
  text = trimNextStepContextSlices(text, limit);
  if (Buffer.byteLength(text, 'utf8') <= limit) return text;
  return trimMiddleOutputToLimit(text, limit);
}

function normaliseTargetKey(absPath) {
  const resolved = path.resolve(String(absPath || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function formatVmSyntaxError(vmErr, jsSrc, fullTarget, relTarget) {
  const stackLines = String((vmErr && vmErr.stack) || '').replace(/\r\n/g, '\n').split('\n');
  let errLine = null;
  for (const sl of stackLines) {
    if (/^\s*at\s+/.test(sl)) break;
    if (sl.includes(fullTarget) || sl.includes(path.basename(fullTarget)) || sl.includes('evalmachine')) {
      const lm = sl.match(/:(\d+)(?::\d+)?\s*$/);
      if (lm) { errLine = parseInt(lm[1], 10); break; }
    }
  }
  if (!errLine && stackLines[0] && !/^\s*at\s+/.test(stackLines[0])) {
    const lm0 = stackLines[0].match(/:(\d+)(?::\d+)?\s*$/);
    if (lm0) errLine = parseInt(lm0[1], 10);
  }
  const errName = (vmErr && vmErr.name) || 'SyntaxError';
  const errMsg = (vmErr && vmErr.message) || String(vmErr);
  const loc = errLine ? `${relTarget}:${errLine}` : relTarget;
  const srcLines = jsSrc.replace(/\r\n/g, '\n').split('\n');
  const snippet = (errLine && errLine >= 1 && errLine <= srcLines.length) ? srcLines[errLine - 1].slice(0, 200) : '';
  const syntaxErr = new Error(`${loc}: ${errName}: ${errMsg}${snippet ? `\n  ${snippet}` : ''}`);
  syntaxErr.stderr = syntaxErr.message;
  return syntaxErr;
}

function validateStepTargetSyntax(stepRelTargets, verifyCwd) {
  const checkedJsTargets = new Set();
  for (const relTarget of stepRelTargets) {
    if (!/\.(?:js|mjs|cjs)$/i.test(relTarget)) continue;
    const fullTarget = path.isAbsolute(relTarget) ? path.resolve(relTarget) : path.resolve(verifyCwd, relTarget);
    if (!fs.existsSync(fullTarget) || !fs.statSync(fullTarget).isFile()) continue;
    const jsSrc = fs.readFileSync(fullTarget, 'utf8').replace(/^\uFEFF/, '').replace(/^#![^\r\n]*/, '');
    try {
      new vm.Script(jsSrc, { filename: fullTarget });
      checkedJsTargets.add(normaliseTargetKey(fullTarget));
    } catch (vmErr) {
      if (/Cannot use (?:import|export) statement outside a module|Unexpected token 'export'/.test(String((vmErr && vmErr.message) || ''))) {
        execFileSync(process.execPath, ['--check', fullTarget], { cwd: verifyCwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000, windowsHide: true });
        checkedJsTargets.add(normaliseTargetKey(fullTarget));
      } else {
        throw formatVmSyntaxError(vmErr, jsSrc, fullTarget, relTarget);
      }
    }
  }
  for (const relTarget of stepRelTargets) {
    if (!/\.json$/i.test(relTarget)) continue;
    const fullTarget = path.isAbsolute(relTarget) ? path.resolve(relTarget) : path.resolve(verifyCwd, relTarget);
    if (!fs.existsSync(fullTarget) || !fs.statSync(fullTarget).isFile()) continue;
    try {
      JSON.parse(fs.readFileSync(fullTarget, 'utf8').replace(/^\uFEFF/, ''));
    } catch (jsonErr) {
      const syntaxErr = new Error(`${relTarget}: JSON SyntaxError: ${(jsonErr && jsonErr.message) || String(jsonErr)}`);
      syntaxErr.stderr = syntaxErr.message;
      throw syntaxErr;
    }
  }
  return checkedJsTargets;
}

function measureBraceBlockLines(clean, openIdx) {
  let depth = 0;
  let lineSpan = 1;
  for (let i = openIdx; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '\n') lineSpan++;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return lineSpan;
    }
  }
  return lineSpan;
}

function collectStepFunctionBloatWarnings(stepRelTargets, verifyCwd, maxFnLoc = 80, scanHelpers = {}) {
  const warnings = [];
  const isSkipped = typeof scanHelpers.isSkippedAuditJsTarget === 'function' ? scanHelpers.isSkippedAuditJsTarget : (() => false);
  const sanitise = typeof scanHelpers.sanitiseJsForScan === 'function' ? scanHelpers.sanitiseJsForScan : ((s) => String(s || ''));
  const fnRx = /(?:^|[\s;])(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^)]*\)\s*\{|(?:^|[\s;])(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?(?:function\s*\([^)]*\)|\([^)]*\)\s*=>|[A-Za-z_$][A-Za-z0-9_$]*\s*=>)\s*\{/g;
  for (const rel of (stepRelTargets || [])) {
    if (isSkipped(rel)) continue;
    const abs = path.resolve(verifyCwd, rel);
    if (!fs.existsSync(abs)) continue;
    let src = '';
    try { src = fs.readFileSync(abs, 'utf8'); } catch (rdErr) { void rdErr; continue; }
    const clean = sanitise(src, false);
    let m;
    while ((m = fnRx.exec(clean)) !== null) {
      const name = m[1] || m[2];
      const loc = measureBraceBlockLines(clean, m.index + m[0].length - 1);
      if (loc > maxFnLoc) warnings.push({ file: rel, name, loc, max_fn_loc: maxFnLoc });
    }
  }
  return warnings;
}

module.exports = {
  formatAutoVerifyFailureDiagnostic,
  formatCompactVerifySummary,
  formatBoundedStepReceipt,
  truncateUtf8ToBytes,
  capStepCompleteOutput,
  validateStepTargetSyntax,
  collectStepFunctionBloatWarnings
};
