'use strict';

/**
 * planning-guard v7.0.1 - L2 Structured Plan Dry-Run Verifier (pg_structured_plan_dryrun.js)
 * Architecture: Flat 185-File Acyclic DAG (L2: node builtins + ./pg_state + ./code_hygiene + ./pg_structured_plan_norm)
 * Standard: British English (en-GB) | Pure 7-Bit ASCII | LF | No BOM | Zero Empty Catch
 */

const fs = require('node:fs');
const vm = require('node:vm');
const {
  QUICK_FIX_DESTRUCTIVE_REGEX,
  QUICK_FIX_MINIFIED_FILE_REGEX
} = require('./pg_state');
const {
  detectUtf8BomState,
  scanEmDashPositions,
  scanNonAsciiPositions
} = require('./code_hygiene');
const {
  DEFAULT_MAX_STEPS,
  MAX_CODE_FILES_PER_STEP,
  CODE_FILE_EXT_RX,
  JS_SYNTAX_EXT_RX,
  PRIVATE_ASSET_VERIFY_RX,
  countExactOccurrences,
  normaliseRelPath,
  resolveContainedPath,
  normaliseStructuredStepsInput
} = require('./pg_structured_plan_norm');

function checkSyntaxInMemory(relPath, content) {
  if (JS_SYNTAX_EXT_RX.test(relPath)) {
    const src = String(content || '').replace(/^#![^\r\n]*\r?\n/, '');
    try {
      new vm.Script(src, { filename: relPath });
      return null;
    } catch (err) {
      return `JS syntax error in '${relPath}': ${err && err.message ? err.message : String(err)}`;
    }
  }
  if (/\.json$/i.test(relPath)) {
    try {
      JSON.parse(String(content || ''));
      return null;
    } catch (err) {
      return `JSON syntax error in '${relPath}': ${err && err.message ? err.message : String(err)}`;
    }
  }
  return null;
}

function detectDependencyCycles(steps) {
  const blockers = [];
  const stepIds = new Set(steps.map((s) => s.step));
  const inDegree = new Map();
  const adj = new Map();
  for (const s of steps) {
    inDegree.set(s.step, 0);
    adj.set(s.step, []);
  }
  for (const s of steps) {
    for (const dep of (s.deps || [])) {
      if (dep === s.step) {
        blockers.push(`Step ${s.step}: self-dependency detected in deps.`);
        continue;
      }
      if (!stepIds.has(dep)) {
        blockers.push(`Step ${s.step}: dependency S${dep} does not exist.`);
        continue;
      }
      adj.get(dep).push(s.step);
      inDegree.set(s.step, (inDegree.get(s.step) || 0) + 1);
    }
  }
  const queue = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }
  let visited = 0;
  while (queue.length > 0) {
    const cur = queue.shift();
    visited++;
    for (const nxt of (adj.get(cur) || [])) {
      const nextDeg = (inDegree.get(nxt) || 0) - 1;
      inDegree.set(nxt, nextDeg);
      if (nextDeg === 0) queue.push(nxt);
    }
  }
  if (visited < inDegree.size) {
    blockers.push('Step dependency DAG contains a cycle (Kahn check failed).');
  }
  return blockers;
}

function validateBufferHygieneAndSyntax(stepNum, op, relPath, text, buf, blockers) {
  const syntaxErr = checkSyntaxInMemory(relPath, text);
  if (syntaxErr) blockers.push(`Step ${stepNum} (${op.id}): ${syntaxErr}`);
  const bom = detectUtf8BomState(buf);
  if (op.bom !== 1 && bom.hasBom) blockers.push(`Step ${stepNum} (${op.id}): unexpected UTF-8 BOM in '${relPath}'.`);
  if (!op.allowEmdash && scanEmDashPositions(text, 1).total > 0) {
    blockers.push(`Step ${stepNum} (${op.id}): forbidden U+2014 em-dash in '${relPath}'.`);
  }
  if (!op.allowNonAscii && op.bom !== 1 && scanNonAsciiPositions(text, 1).total > 0) {
    blockers.push(`Step ${stepNum} (${op.id}): forbidden non-ASCII character in '${relPath}'.`);
  }
}

function validateStepDryRunMetadata(st, seenSteps, maxFilesPerStep, blockers) {
  if (!Number.isInteger(st.step) || st.step < 1) {
    blockers.push(`Invalid step number: ${st.step}.`);
    return false;
  }
  if (seenSteps.has(st.step)) blockers.push(`Duplicate step number detected: S${st.step}.`);
  seenSteps.add(st.step);
  const codeFiles = new Set();
  for (const f of (st.files || [])) {
    const nf = normaliseRelPath(f);
    if (nf && CODE_FILE_EXT_RX.test(nf) && !QUICK_FIX_MINIFIED_FILE_REGEX.test(nf)) {
      codeFiles.add(nf.toLowerCase());
    }
  }
  if (codeFiles.size > maxFilesPerStep) {
    blockers.push(`Step ${st.step}: touches ${codeFiles.size} non-companion code files (max ${maxFilesPerStep}).`);
  }
  if (st.verify) {
    if (QUICK_FIX_DESTRUCTIVE_REGEX.test(st.verify)) {
      blockers.push(`Step ${st.step}: verify command rejected by destructive firewall.`);
    }
    if (PRIVATE_ASSET_VERIFY_RX.test(st.verify)) {
      blockers.push(`Step ${st.step}: verify command references private/sensitive asset.`);
    }
  }
  return true;
}

function applyDryRunEditOp(stepNum, op, res, state, blockers, warnings) {
  if (!state.exists) {
    blockers.push(`Step ${stepNum} (${op.id}): EDIT target does not exist: '${res.relPath}'.`);
    return;
  }
  if (state.content === null || state.content === undefined) {
    warnings.push(`Step ${stepNum} (${op.id}): EDIT target '${res.relPath}' has no inline content (preceding spec-only WRITE); skipping anchor/patch check.`);
    return;
  }
  let nextContent = state.content;
  if (op.anchor) {
    const hits = countExactOccurrences(nextContent, op.anchor);
    if (hits === 0) blockers.push(`Step ${stepNum} (${op.id}): EDIT anchor not found in '${res.relPath}'.`);
    else if (op.unique !== false && hits > 1) blockers.push(`Step ${stepNum} (${op.id}): EDIT anchor is not unique (${hits} hits) in '${res.relPath}'.`);
  }
  if (op.target !== undefined) {
    const hits = countExactOccurrences(nextContent, op.target);
    if (hits === 0) {
      blockers.push(`Step ${stepNum} (${op.id}): EDIT target snippet not found in '${res.relPath}'.`);
      return;
    }
    if (!op.all && hits > 1) {
      blockers.push(`Step ${stepNum} (${op.id}): EDIT target snippet is not unique (${hits} hits) in '${res.relPath}'.`);
      return;
    }
    if (op.replacement !== undefined) {
      nextContent = op.all ? nextContent.split(op.target).join(op.replacement) : nextContent.replace(op.target, () => op.replacement);
    }
  }
  if (nextContent !== state.content) {
    const buf = Buffer.from(nextContent, 'utf8');
    validateBufferHygieneAndSyntax(stepNum, op, res.relPath, nextContent, buf, blockers);
    state.content = nextContent;
    state.rawBuf = buf;
  }
}

function applyDryRunWriteOrDeleteOp(stepNum, op, res, state, blockers, warnings) {
  if (op.verb === 'WRITE') {
    if (state.exists && !op.overwrite) {
      blockers.push(`Step ${stepNum} (${op.id}): WRITE collision; '${res.relPath}' already exists without overwrite:true.`);
      return;
    }
    if (op.content !== undefined) {
      const buf = Buffer.from(op.content, 'utf8');
      validateBufferHygieneAndSyntax(stepNum, op, res.relPath, op.content, buf, blockers);
      state.exists = true;
      state.content = op.content;
      state.rawBuf = buf;
    } else {
      state.exists = true;
      state.content = null;
      state.rawBuf = null;
    }
    return;
  }
  if (op.verb === 'DELETE') {
    if (!state.exists) {
      blockers.push(`Step ${stepNum} (${op.id}): DELETE target does not exist: '${res.relPath}'.`);
      return;
    }
    state.exists = false;
    state.content = null;
    state.rawBuf = null;
    return;
  }
  warnings.push(`Step ${stepNum} (${op.id}): unrecognised op verb '${op.verb}'.`);
}

function loadDryRunBuffer(fileBuffers, resolved) {
  if (fileBuffers.has(resolved.key)) return fileBuffers.get(resolved.key);
  if (fs.existsSync(resolved.absPath) && fs.statSync(resolved.absPath).isFile()) {
    const rawBuf = fs.readFileSync(resolved.absPath);
    const entry = { exists: true, rel: resolved.relPath, rawBuf, content: rawBuf.toString('utf8') };
    fileBuffers.set(resolved.key, entry);
    return entry;
  }
  const entry = { exists: false, rel: resolved.relPath, rawBuf: null, content: null };
  fileBuffers.set(resolved.key, entry);
  return entry;
}

function verifyStructuredStepsDryRun(structuredSteps, workspaceRoot, opts = {}) {
  const blockers = [];
  const warnings = [];
  const maxSteps = Number.isInteger(opts.maxSteps) && opts.maxSteps > 0 ? opts.maxSteps : DEFAULT_MAX_STEPS;
  const maxFilesPerStep = Number.isInteger(opts.maxFilesPerStep) && opts.maxFilesPerStep > 0
    ? opts.maxFilesPerStep : MAX_CODE_FILES_PER_STEP;
  const normalised = normaliseStructuredStepsInput(structuredSteps).steps;
  if (normalised.length === 0) {
    return { ok: false, blockers: ['No structured steps supplied.'], warnings, filesChecked: 0, opsChecked: 0, stepCount: 0 };
  }
  if (normalised.length > maxSteps) {
    blockers.push(`Step count ${normalised.length} exceeds limit of ${maxSteps}.`);
  }
  const seenSteps = new Set();
  const fileBuffers = new Map();
  let opsChecked = 0;
  for (const st of normalised) {
    if (!validateStepDryRunMetadata(st, seenSteps, maxFilesPerStep, blockers)) continue;
    for (const op of (st.ops || [])) {
      opsChecked++;
      const res = resolveContainedPath(op.file, workspaceRoot);
      if (!res.ok) {
        blockers.push(`Step ${st.step} (${op.id}): ${res.error}`);
        continue;
      }
      const state = loadDryRunBuffer(fileBuffers, res);
      if (op.verb === 'EDIT') applyDryRunEditOp(st.step, op, res, state, blockers, warnings);
      else applyDryRunWriteOrDeleteOp(st.step, op, res, state, blockers, warnings);
    }
  }
  blockers.push(...detectDependencyCycles(normalised));
  return {
    ok: blockers.length === 0, blockers, warnings,
    filesChecked: fileBuffers.size, opsChecked, stepCount: normalised.length
  };
}

module.exports = { verifyStructuredStepsDryRun };
