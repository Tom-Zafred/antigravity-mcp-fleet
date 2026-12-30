'use strict';

/**
 * planning-guard v7.0.1 - Step Handler Helpers (pg_step_helpers.js)
 * Architecture: Flat 185-File Acyclic DAG (imports only node:path and ./pg_db)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const path = require('node:path');
const pgDb = require('./pg_db');

const MAX_AUTO_VERIFY_TIMEOUT_MS = 240000;

const STEP_GATE_BLOCK_HINTS = {
  BLOCKED_BY_SHIFT_LEFT_QUALITY_GATE: 'Use Pure Vanilla JS (no jQuery/$(...)), replace U+2014 em-dashes with ASCII hyphens, or configure workspace_defaults.shift_left_mode="diff_only" / shift_left_exempt.',
  BLOCKED_BY_STALE_MINIFIED_BUNDLE: 'Rebuild companion .min.*/-mini.* bundle(s) or configure workspace_defaults.post_edit_minify_cmd / downstream [CMD].',
  BLOCKED_BY_AUTO_VERIFY_HYGIENE: 'Remove newly introduced UTF-8 BOM, U+2014 em-dash, or disallowed non-ASCII bytes, or configure workspace_defaults.bom="1" / BOM=1.',
  BLOCKED_BY_HYGIENE_GATE: 'Fix the reported hygiene violation on disk or amend [HYGIENE_k] via planning_amend_step(replace_hygiene).',
  BLOCKED_BY_GHOST_EDIT_GATE: 'Ensure declared [OP_k.m] target files have disk edits since step start, or prune unused targets via planning_amend_step.',
  BLOCKED_BY_UNDECLARED_FILE_MUTATION: 'Revert undeclared tracked edits or add the file via planning_amend_step(add_target_files).',
  BLOCKED_BY_ASSERTION_GATE: 'Update disk target to match [ASSERT_k] or amend assertions via planning_amend_step(replace_asserts).',
  BLOCKED_BY_SWEEP_GATE: 'Fix matching pattern(s) on disk or adjust [SWEEP_k] via planning_amend_step(replace_sweeps).',
  BLOCKED_BY_POST_CHECK_GATE: 'Fix the failed [POST_CHECK_k] disk target/condition or update [POST_CHECK_k] in the blueprint.',
  BLOCKED_BY_AUTO_VERIFY_SWEEP: 'Fix the workspace-default sweep match on disk before retrying step completion.',
  BLOCKED_BY_AUTO_VERIFY_FAILURE: 'Fix the failing verify command or syntax error reported above, or update via planning_amend_step(replace_verify_cmd).',
  BLOCKED_BY_STALE_RECEIPT_GATE: 'Re-run workbench_run_tests (or pass auto_verify: true) on the current working tree to mint a fresh receipt.',
  BLOCKED_BY_MISSING_FINAL_CODE_RECEIPT: 'Run workbench_run_tests or pass auto_verify: true so a VERIFIED_PASS receipt exists for the final code step.',
  BLOCKED_BY_UNBACKED_VERIFICATION_CLAIM: 'Run workbench_run_tests or pass auto_verify: true before claiming test verification in summary.',
  BLOCKED_BY_STEP_MODEL_SENTRY: 'Switch the model dropdown to the step required tier before calling planning_step_complete.',
  BLOCKED_BY_PLANNER_IN_EXECUTION_SENTRY: 'Switch from Neon to Helium (or the step required tier) before completing Stage 2 execution.',
  BLOCKED_BY_SHIFT_LEFT_EMPTY_CATCH: 'Handle or explicitly acknowledge the caught error (e.g. catch (err) { void err; }) instead of leaving an empty catch {} block.',
  BLOCKED_BY_CARBON_IN_EXECUTION_SENTRY: 'Carbon is strictly a Stage 1 Architect model and is hard-blocked in Stage 2 execution. Switch to "Gemini Helium (High)", "Gemini Helium (Extra)", or "Gemini 4 Neon (High)" before completing the step.',
  BLOCKED_BY_RETIRED_OR_WEAK_MODEL: 'Switch to "Gemini Helium (High)", "Gemini Helium (Extra)", or "Gemini 4 Neon (High)" before completing the step.'
};

function extractDeletedRelFilesFromOps(opsList = []) {
  const out = new Set();
  for (const opLine of (Array.isArray(opsList) ? opsList : [])) {
    const s = String(opLine || '');
    const mCompact = s.match(/^\[OP_[0-9.]+\s*:\s*DELETE\s*:\s*`?([^\s\]#|`]+)`?/i);
    const m41 = s.match(/^\[OP_[0-9.]+\s*:\s*DELETE\s+`?([^\s\]#|`]+)`?/i);
    const m42 = s.match(/^\[OP_[0-9.]+\|DELETE\|([^|\]]+)/i);
    const raw = (mCompact && mCompact[1]) || (m41 && m41[1]) || (m42 && m42[1]) || '';
    if (!raw) continue;
    for (const part of raw.split(',')) {
      const clean = part
        .trim()
        .replace(/^['"`]+|['"`]+$/g, '')
        .replace(/:(?:#?L\d+(?:-\d+)?)$/i, '')
        .replace(/#L\d+(?:-\d+)?$/i, '')
        .replace(/\\/g, '/')
        .replace(/^\.\//, '');
      if (clean) out.add(clean.toLowerCase());
    }
  }
  return out;
}

function buildDeclaredStepOpLineRanges(plan, stepNum, appliedOpIds = []) {
  if (!plan || !stepNum) return [];
  const appliedSet = new Set((Array.isArray(appliedOpIds) ? appliedOpIds : []).map(x => String(x || '').toUpperCase()));
  const out = [];
  const irOps = Array.isArray(plan.ir_ops) ? plan.ir_ops : [];
  const stepSeqCounter = new Map();
  for (let i = 0; i < irOps.length; i++) {
    const op = irOps[i];
    if (!op || typeof op !== 'object') continue;
    const sNum = Math.max(1, parseInt(String(op.step ?? op.stepNum ?? op.step_num ?? 1).replace(/^S/i, ''), 10) || 1);
    const nextIdx = (stepSeqCounter.get(sNum) || 0) + 1;
    stepSeqCounter.set(sNum, nextIdx);
    if (sNum !== stepNum) continue;
    const verb = String(op.verb || 'EDIT').toUpperCase();
    if (verb === 'DELETE') continue;
    const rawSeq = op.seq ?? op.opId ?? op.op_id ?? op.opCode ?? op.op_code;
    const normSeq = (rawSeq !== undefined && rawSeq !== null && String(rawSeq).trim())
      ? String(rawSeq).replace(/^OP_/i, '').trim()
      : `${sNum}.${nextIdx}`;
    const normId = `OP_${normSeq.includes('.') ? normSeq : `${sNum}.${normSeq}`}`.toUpperCase();
    if (appliedSet.has(normId)) continue;
    const relFile = String(op.file || op.targetFile || op.target_file || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    let startLine = Number.isFinite(Number(op.startLine ?? op.start_line)) ? parseInt(op.startLine ?? op.start_line, 10) : null;
    let endLine = Number.isFinite(Number(op.endLine ?? op.end_line)) ? parseInt(op.endLine ?? op.end_line, 10) : startLine;
    if (!startLine && op.lines) {
      const lm = String(op.lines).trim().match(/^L?(\d+)(?:-L?(\d+))?$/i);
      if (lm) {
        startLine = parseInt(lm[1], 10);
        endLine = lm[2] ? parseInt(lm[2], 10) : startLine;
      }
    }
    if (relFile && Number.isInteger(startLine) && startLine >= 1) {
      out.push({ opId: normId || null, relFile, startLine, endLine: Number.isInteger(endLine) && endLine >= startLine ? endLine : startLine });
    }
  }
  const stepOps = (plan.anir_ops_by_step && Array.isArray(plan.anir_ops_by_step[stepNum])) ? plan.anir_ops_by_step[stepNum] : [];
  for (const rawOp of stepOps) {
    const s = String(rawOp || '');
    const idM = s.match(/^\[(OP_[0-9.]+):/i);
    if (idM && appliedSet.has(idM[1].toUpperCase())) continue;
    if (s.startsWith('[OP_')) out.push(s);
  }
  return out;
}

function resolveStepMicroBanner(workspaceRoot, targetStepNum, state, optsLaneId) {
  try {
    const activePlanNonce = (state && (state.plan_nonce || (state.plan && state.plan.plan_nonce))) || undefined;
    const activeWaveNum = (state && ((state.plan && state.plan.wave_num) || (state.wave_program && state.wave_program.active_wave))) || undefined;
    const micro = pgDb.getStepMicroPayload(workspaceRoot, targetStepNum, {
      state,
      planNonce: activePlanNonce,
      waveNum: activeWaveNum,
      laneId: optsLaneId || (state && state.lane_id) || undefined
    });
    if (micro && micro.ok && micro.source === 'sqlite' && micro.anirText) {
      return `\n${micro.anirText}`;
    }
    if (micro && micro.sqliteNonceMismatch) {
      return `\n[SQLITE_SYNC_STALE: FALLBACK=state | EXPECTED_NONCE=${activePlanNonce || 'NONE'} | SQLITE_NONCE=${micro.sqlitePlanNonce || 'NONE'}]`;
    }
  } catch (microErr) {
    void microErr;
  }
  return '';
}

function recordStepGateBlock(state, stepNum, blockCode, detail = '') {
  if (!state || typeof state !== 'object' || !blockCode) return '';
  if (!state.step_gate_blocks || typeof state.step_gate_blocks !== 'object') {
    state.step_gate_blocks = {};
  }
  const key = String(stepNum || 1);
  const prev = state.step_gate_blocks[key];
  const nextCount = (prev && prev.code === blockCode) ? ((Number(prev.count) || 1) + 1) : 1;
  state.step_gate_blocks[key] = {
    code: blockCode,
    count: nextCount,
    last_detail: String(detail || '').replace(/\s+/g, ' ').trim().slice(0, 240),
    updated_at: new Date().toISOString()
  };
  if (nextCount < 2) return '';
  let hint = STEP_GATE_BLOCK_HINTS[blockCode];
  if (!hint) {
    const remMatch = String(detail || '').match(/\*Remediation\*:\s*([^\n]+)/i);
    hint = remMatch ? remMatch[1].replace(/\s+/g, ' ').trim().slice(0, 180) : 'Resolve the reported gate requirement or use planning_amend_step without inspecting MCP internals.';
  }
  return `[GATE_REPEAT_DIAGNOSTIC: code=${blockCode} | count=${nextCount} | hint=${hint}]`;
}

function clearStepGateBlocks(state, stepNum) {
  if (!state || !state.step_gate_blocks || typeof state.step_gate_blocks !== 'object') return;
  if (stepNum === undefined || stepNum === null) {
    state.step_gate_blocks = {};
    return;
  }
  delete state.step_gate_blocks[String(stepNum)];
}

function findStepBaselineEntry(stepSnap, workspaceRoot, relOrAbs) {
  if (!stepSnap || typeof stepSnap !== 'object' || !relOrAbs) return null;
  if (Object.prototype.hasOwnProperty.call(stepSnap, relOrAbs)) return stepSnap[relOrAbs];
  const normInput = String(relOrAbs).trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  let relFromWsLower = '';
  if (workspaceRoot) {
    const full = path.isAbsolute(relOrAbs) ? path.resolve(relOrAbs) : path.resolve(workspaceRoot, relOrAbs);
    relFromWsLower = path.relative(path.resolve(workspaceRoot), full).replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  }
  for (const [k, v] of Object.entries(stepSnap)) {
    const kn = String(k || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    if (kn === normInput || (relFromWsLower && kn === relFromWsLower)) return v;
  }
  return null;
}

function normaliseBaselineText(s) {
  let out = String(s || '');
  if (out.charCodeAt(0) === 0xFEFF) out = out.slice(1);
  return out.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function collectLcsAddedLines(oldMid, newMid) {
  const m = oldMid.length;
  const n = newMid.length;
  const stride = n + 1;
  const dp = new Int32Array((m + 1) * stride);
  for (let i = m - 1; i >= 0; i--) {
    const rowOff = i * stride;
    const nextRowOff = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j--) {
      if (oldMid[i] === newMid[j]) {
        dp[rowOff + j] = 1 + dp[nextRowOff + j + 1];
      } else {
        const down = dp[nextRowOff + j];
        const right = dp[rowOff + j + 1];
        dp[rowOff + j] = down >= right ? down : right;
      }
    }
  }
  const added = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldMid[i] === newMid[j]) {
      i++;
      j++;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
      i++;
    } else {
      added.push(newMid[j]);
      j++;
    }
  }
  while (j < n) added.push(newMid[j++]);
  return added;
}

function collectMultisetAddedLines(oldMid, newMid) {
  const oldCounts = new Map();
  for (const line of oldMid) oldCounts.set(line, (oldCounts.get(line) || 0) + 1);
  const added = [];
  for (const line of newMid) {
    const rem = oldCounts.get(line) || 0;
    if (rem > 0) oldCounts.set(line, rem - 1);
    else added.push(line);
  }
  return added;
}

function extractAddedLinesFromBaseline(baselineText, currentText) {
  const oldLines = normaliseBaselineText(baselineText).split('\n');
  const newLines = normaliseBaselineText(currentText).split('\n');
  let p = 0;
  while (p < oldLines.length && p < newLines.length && oldLines[p] === newLines[p]) p++;
  let oEnd = oldLines.length - 1;
  let nEnd = newLines.length - 1;
  while (oEnd >= p && nEnd >= p && oldLines[oEnd] === newLines[nEnd]) {
    oEnd--;
    nEnd--;
  }
  const oldMid = oldLines.slice(p, oEnd + 1);
  const newMid = newLines.slice(p, nEnd + 1);
  if (newMid.length === 0) return '';
  if (oldMid.length === 0) return newMid.join('\n');
  const added = (oldMid.length * newMid.length <= 500000)
    ? collectLcsAddedLines(oldMid, newMid)
    : collectMultisetAddedLines(oldMid, newMid);
  return added.join('\n');
}

function extractAddedLineNumbersFromBaseline(baselineText, currentText) {
  const oldLines = normaliseBaselineText(baselineText).split('\n');
  const newLines = normaliseBaselineText(currentText).split('\n');
  let p = 0;
  while (p < oldLines.length && p < newLines.length && oldLines[p] === newLines[p]) p++;
  let oEnd = oldLines.length - 1;
  let nEnd = newLines.length - 1;
  while (oEnd >= p && nEnd >= p && oldLines[oEnd] === newLines[nEnd]) {
    oEnd--;
    nEnd--;
  }
  const oldCounts = new Map();
  for (let i = p; i <= oEnd; i++) oldCounts.set(oldLines[i], (oldCounts.get(oldLines[i]) || 0) + 1);
  const addedNums = [];
  for (let j = p; j <= nEnd; j++) {
    const ln = newLines[j];
    const rem = oldCounts.get(ln) || 0;
    if (rem > 0) oldCounts.set(ln, rem - 1);
    else addedNums.push(j + 1);
  }
  return addedNums;
}

function isMinifyScriptCmd(cmdStr) {
  return /\b(?:minify|minifier|terser|uglifyjs?|esbuild|webpack|rollup|vite\s+build|parcel|gulp|grunt|asset_minimiser)\b|(?:^|[\\/\s"'])(?:minify|build[-_.]?min|pack[-_.]?assets?|asset[-_.]?min)[^\\/\s"']*\.(?:js|mjs|cjs|ps1|sh)\b/i.test(String(cmdStr || ''));
}

module.exports = {
  MAX_AUTO_VERIFY_TIMEOUT_MS,
  STEP_GATE_BLOCK_HINTS,
  extractDeletedRelFilesFromOps,
  buildDeclaredStepOpLineRanges,
  resolveStepMicroBanner,
  recordStepGateBlock,
  clearStepGateBlocks,
  findStepBaselineEntry,
  extractAddedLinesFromBaseline,
  extractAddedLineNumbersFromBaseline,
  isMinifyScriptCmd
};
