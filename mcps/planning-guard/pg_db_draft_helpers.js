/**
 * planning-guard v7.0.1 - Plan Draft Merge & Normalisation Helpers (pg_db_draft_helpers.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_db_core, ./pg_db_plan_norm)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const pgDbCore = require('./pg_db_core');
const pgDbPlanNorm = require('./pg_db_plan_norm');

const { sanitiseAscii } = pgDbCore;
const { normaliseStepDepsInput, mergeStepDepsObjects } = pgDbPlanNorm;

const DIRECT_OP_PATCH_KEYS = [
  'step', 'seq', 'verb', 'file', 'targetFile', 'target_file',
  'locator', 'anchor', 'anchorText', 'anchor_text',
  'lines', 'startLine', 'start_line', 'endLine', 'end_line',
  'sha', 'expectedSha256', 'expected_sha256',
  'spec', 'specText', 'spec_text',
  'title', 'target', 'old_text', 'replacement', 'new_text', 'patch', 'content'
];

function normProfile(raw, fallback) {
  if (!raw) return fallback || 'helium';
  const lower = String(raw).toLowerCase();
  return lower === 'neon_high' ? 'neon_high' : (lower === 'hydrogen' ? 'hydrogen' : 'helium');
}

function stripUndefined(obj) {
  const out = {};
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj)) {
      if (v !== undefined) out[k] = v;
    }
  }
  return out;
}

function mergeDraftBlindSpots(prevBs, payload) {
  const merged = Array.isArray(prevBs) ? prevBs.slice() : [];
  const inc = Array.isArray(payload.blind_spots || payload.blindSpots)
    ? (payload.blind_spots || payload.blindSpots)
    : [];
  for (const b of inc) {
    const s = String(b || '').trim();
    if (s && !merged.includes(s)) merged.push(s);
  }
  return merged;
}

function mergeDraftWorkspaceDefaults(prevWsDef, payload) {
  const incWsDef = payload.workspace_defaults || payload.workspaceDefaults || null;
  if (!incWsDef) return prevWsDef;
  return { ...(prevWsDef && typeof prevWsDef === 'object' ? prevWsDef : {}), ...incWsDef };
}

function buildDraftStartObject(wsHash, wsNorm, payload, nowIso) {
  const stepsIn = Array.isArray(payload.steps) ? payload.steps.slice() : [];
  const opsIn = Array.isArray(payload.ir_ops || payload.irOps) ? (payload.ir_ops || payload.irOps).slice() : [];
  const bsIn = Array.isArray(payload.blind_spots || payload.blindSpots)
    ? (payload.blind_spots || payload.blindSpots).slice()
    : [];
  const patchesIn = Array.isArray(payload.compiled_patches || payload.compiledPatches)
    ? (payload.compiled_patches || payload.compiledPatches).slice()
    : [];
  return {
    draft_id: `DRF-${wsHash}-${Date.now().toString(36)}`,
    workspace_hash: wsHash,
    workspace_root: wsNorm,
    feature: sanitiseAscii(String(payload.feature || 'Untitled SQLite Blueprint').trim()).slice(0, 240),
    wave_num: Math.max(1, parseInt(payload.wave_num ?? payload.waveNum ?? 1, 10) || 1),
    executor_profile: normProfile(payload.executor_profile || payload.executorProfile, 'helium'),
    wave_program: payload.wave_queue || payload.wave_program || payload.waveProgram || null,
    blind_spots: bsIn,
    workspace_defaults: payload.workspace_defaults || payload.workspaceDefaults || null,
    step_deps: mergeStepDepsObjects(null, payload.step_deps || payload.stepDeps || null),
    steps: stepsIn,
    ir_ops: opsIn,
    compiled_patches: patchesIn,
    meta: stripUndefined(payload.meta),
    chunk_count: 1,
    created_at: nowIso,
    updated_at: nowIso
  };
}

function buildDraftAppendObject(prev, payload, nowIso) {
  const mergedSteps = Array.isArray(prev.steps) ? prev.steps.slice() : [];
  const incSteps = Array.isArray(payload.steps) ? payload.steps : [];
  for (const st of incSteps) {
    const explicitStepNum = (st && typeof st === 'object')
      ? parseInt(st.step ?? st.step_num ?? st.stepNum, 10)
      : NaN;
    if (Number.isFinite(explicitStepNum) && explicitStepNum >= 1) {
      while (mergedSteps.length < explicitStepNum - 1) mergedSteps.push(null);
      mergedSteps[explicitStepNum - 1] = st;
    } else {
      mergedSteps.push(st);
    }
  }
  const mergedOps = Array.isArray(prev.ir_ops) ? prev.ir_ops.slice() : [];
  const incOps = Array.isArray(payload.ir_ops || payload.irOps) ? (payload.ir_ops || payload.irOps) : [];
  for (const op of incOps) {
    if (op && typeof op === 'object') mergedOps.push(op);
  }
  const mergedPatches = Array.isArray(prev.compiled_patches) ? prev.compiled_patches.slice() : [];
  const incPatches = Array.isArray(payload.compiled_patches || payload.compiledPatches)
    ? (payload.compiled_patches || payload.compiledPatches)
    : [];
  for (const p of incPatches) {
    if (p && typeof p === 'object') mergedPatches.push(p);
  }
  return {
    ...prev,
    feature: (payload.feature && String(payload.feature).trim())
      ? sanitiseAscii(String(payload.feature).trim()).slice(0, 240)
      : prev.feature,
    wave_num: (payload.wave_num !== undefined || payload.waveNum !== undefined)
      ? Math.max(1, parseInt(payload.wave_num ?? payload.waveNum, 10) || prev.wave_num)
      : prev.wave_num,
    executor_profile: (payload.executor_profile || payload.executorProfile)
      ? normProfile(payload.executor_profile || payload.executorProfile, prev.executor_profile)
      : prev.executor_profile,
    wave_program: (payload.wave_queue || payload.wave_program || payload.waveProgram) || prev.wave_program,
    blind_spots: mergeDraftBlindSpots(prev.blind_spots, payload),
    workspace_defaults: mergeDraftWorkspaceDefaults(prev.workspace_defaults, payload),
    step_deps: mergeStepDepsObjects(prev.step_deps, payload.step_deps || payload.stepDeps || null),
    steps: mergedSteps,
    ir_ops: mergedOps,
    compiled_patches: mergedPatches,
    meta: { ...stripUndefined(prev.meta), ...stripUndefined(payload.meta) },
    chunk_count: (Number(prev.chunk_count) || 1) + 1,
    updated_at: nowIso
  };
}

function buildDraftPatchStepObject(prev, payload, opts, nowIso) {
  const targetStepNum = parseInt(opts.stepNumber ?? payload.step_number ?? payload.step, 10);
  if (!Number.isFinite(targetStepNum) || targetStepNum < 1) {
    return {
      errorResult: {
        ok: false, available: true, code: 'INVALID_STEP_NUMBER',
        error: 'mode="patch_step" requires a positive integer step_number.'
      }
    };
  }
  const mergedSteps = Array.isArray(prev.steps) ? prev.steps.slice() : [];
  const incSteps = Array.isArray(payload.steps) ? payload.steps : [];
  if (incSteps.length > 0) {
    const replacementStep = incSteps.find(st => st && typeof st === 'object' && parseInt(st.step ?? st.step_num ?? st.stepNum, 10) === targetStepNum)
      || incSteps[0];
    while (mergedSteps.length < targetStepNum - 1) mergedSteps.push(null);
    mergedSteps[targetStepNum - 1] = replacementStep;
  }
  let mergedOps = Array.isArray(prev.ir_ops) ? prev.ir_ops.slice() : [];
  if (Array.isArray(payload.ir_ops || payload.irOps)) {
    const incOps = (payload.ir_ops || payload.irOps).map(op => {
      if (!op || typeof op !== 'object') return null;
      const opStep = parseInt(String(op.step ?? op.stepNum ?? op.step_num ?? targetStepNum).replace(/^S/i, ''), 10) || targetStepNum;
      return { ...op, step: opStep };
    }).filter(Boolean);
    mergedOps = mergedOps.filter(op => {
      if (!op || typeof op !== 'object') return false;
      const opStep = parseInt(String(op.step ?? op.stepNum ?? op.step_num ?? 1).replace(/^S/i, ''), 10) || 1;
      return opStep !== targetStepNum;
    }).concat(incOps);
  }
  const mergedDeps = { ...(prev.step_deps || {}) };
  if (payload.step_deps || payload.stepDeps) {
    const incDepsMap = normaliseStepDepsInput(payload.step_deps || payload.stepDeps);
    if (incDepsMap.has(targetStepNum)) {
      mergedDeps[String(targetStepNum)] = incDepsMap.get(targetStepNum);
    } else {
      for (const [sNum, arr] of incDepsMap.entries()) mergedDeps[String(sNum)] = arr;
    }
  }
  return {
    nextDraft: {
      ...prev,
      blind_spots: mergeDraftBlindSpots(prev.blind_spots, payload),
      workspace_defaults: mergeDraftWorkspaceDefaults(prev.workspace_defaults, payload),
      step_deps: mergedDeps,
      steps: mergedSteps,
      ir_ops: mergedOps,
      meta: { ...stripUndefined(prev.meta), ...stripUndefined(payload.meta) },
      chunk_count: (Number(prev.chunk_count) || 1) + 1,
      updated_at: nowIso
    }
  };
}

function indexPrevDraftOps(prevOps) {
  const stepSeqCounter = new Map();
  const seqToIdx = new Map();
  const idxToCanonical = new Map();
  for (let idx = 0; idx < prevOps.length; idx++) {
    const cur = prevOps[idx];
    if (!cur || typeof cur !== 'object') continue;
    const curStep = Math.max(1, parseInt(String(cur.step ?? cur.stepNum ?? cur.step_num ?? 1).replace(/^S/i, ''), 10) || 1);
    const nextCount = (stepSeqCounter.get(curStep) || 0) + 1;
    stepSeqCounter.set(curStep, nextCount);
    const rawCurSeq = cur.seq ?? cur.opId ?? cur.op_id ?? cur.opCode ?? cur.op_code;
    let canonicalSeq = rawCurSeq !== undefined && rawCurSeq !== null && String(rawCurSeq).trim()
      ? String(rawCurSeq).replace(/^OP_/i, '').trim()
      : `${curStep}.${nextCount}`;
    if (!canonicalSeq.includes('.')) canonicalSeq = `${curStep}.${canonicalSeq}`;
    const key = canonicalSeq.toLowerCase();
    if (!seqToIdx.has(key)) seqToIdx.set(key, idx);
    idxToCanonical.set(idx, canonicalSeq);
  }
  return { seqToIdx, idxToCanonical };
}

function collectOpPatchItems(payload, opts, incOps) {
  if (incOps.length > 1) {
    const items = [];
    for (const incItem of incOps) {
      const rawTargetOpId = incItem.seq ?? incItem.opId ?? incItem.op_id ?? incItem.opCode ?? incItem.op_code ?? '';
      const normTargetOpId = String(rawTargetOpId).replace(/^OP_/i, '').trim().toLowerCase();
      if (!normTargetOpId) {
        return {
          errorResult: {
            ok: false, available: true, code: 'INVALID_OP_ID',
            error: 'Batched mode="patch_op" requires every entry in ir_ops to specify seq or op_id (e.g. "1.4").'
          }
        };
      }
      items.push({ rawTargetOpId, normTargetOpId, opPatch: incItem });
    }
    return { items };
  }
  const directPatch = {};
  for (const k of DIRECT_OP_PATCH_KEYS) {
    if (payload[k] !== undefined) directPatch[k] = payload[k];
  }
  const singleIncOp = incOps[0] || (payload.op && typeof payload.op === 'object' ? payload.op : null);
  const opPatch = { ...(singleIncOp || {}), ...directPatch };
  const rawTargetOpId = opts.opId ?? opts.op_id ?? payload.op_id ?? payload.opId ?? opPatch.seq ?? opPatch.opId ?? opPatch.op_id ?? opPatch.opCode ?? opPatch.op_code ?? '';
  const normTargetOpId = String(rawTargetOpId).replace(/^OP_/i, '').trim().toLowerCase();
  if (!normTargetOpId) {
    return {
      errorResult: {
        ok: false, available: true, code: 'INVALID_OP_ID',
        error: 'mode="patch_op" requires a valid op_id (e.g. "1.4" or "OP_1.4").'
      }
    };
  }
  return { items: [{ rawTargetOpId, normTargetOpId, opPatch }] };
}

function applySingleOpPatch(prevOp, canonicalSeq, opPatch) {
  const patchedOp = { ...prevOp };
  if (opPatch.locator !== undefined) {
    delete patchedOp.anchor; delete patchedOp.anchorText; delete patchedOp.anchor_text;
  } else if (opPatch.anchor !== undefined || opPatch.anchorText !== undefined || opPatch.anchor_text !== undefined) {
    delete patchedOp.locator; delete patchedOp.anchor; delete patchedOp.anchorText; delete patchedOp.anchor_text;
  }
  if (opPatch.lines !== undefined) {
    delete patchedOp.startLine; delete patchedOp.start_line; delete patchedOp.endLine; delete patchedOp.end_line;
  } else if (opPatch.startLine !== undefined || opPatch.start_line !== undefined || opPatch.endLine !== undefined || opPatch.end_line !== undefined) {
    delete patchedOp.lines;
    if (opPatch.startLine !== undefined || opPatch.start_line !== undefined) {
      delete patchedOp.startLine; delete patchedOp.start_line;
    }
    if (opPatch.endLine !== undefined || opPatch.end_line !== undefined) {
      delete patchedOp.endLine; delete patchedOp.end_line;
    }
  }
  if (opPatch.sha !== undefined || opPatch.expectedSha256 !== undefined || opPatch.expected_sha256 !== undefined) {
    delete patchedOp.sha; delete patchedOp.expectedSha256; delete patchedOp.expected_sha256;
  }
  if (opPatch.spec !== undefined || opPatch.specText !== undefined || opPatch.spec_text !== undefined) {
    delete patchedOp.spec; delete patchedOp.specText; delete patchedOp.spec_text;
  }
  if (opPatch.file !== undefined || opPatch.targetFile !== undefined || opPatch.target_file !== undefined) {
    delete patchedOp.file; delete patchedOp.targetFile; delete patchedOp.target_file;
  }
  if (opPatch.target !== undefined || opPatch.old_text !== undefined) {
    delete patchedOp.target; delete patchedOp.old_text; delete patchedOp.patch;
  }
  if (opPatch.replacement !== undefined || opPatch.new_text !== undefined) {
    delete patchedOp.replacement; delete patchedOp.new_text; delete patchedOp.patch;
  }
  if (opPatch.patch !== undefined) {
    delete patchedOp.target; delete patchedOp.old_text; delete patchedOp.replacement; delete patchedOp.new_text;
  }
  for (const [k, v] of Object.entries(opPatch)) {
    if (v !== undefined) patchedOp[k] = v;
  }
  if (!patchedOp.seq && !patchedOp.opCode && !patchedOp.op_code) {
    patchedOp.seq = canonicalSeq;
  }
  return patchedOp;
}

function buildDraftPatchOpObject(prev, payload, opts, nowIso) {
  const incOps = Array.isArray(payload.ir_ops || payload.irOps)
    ? (payload.ir_ops || payload.irOps).filter(op => op && typeof op === 'object')
    : [];
  const prevOps = Array.isArray(prev.ir_ops) ? prev.ir_ops.slice() : [];
  const { seqToIdx, idxToCanonical } = indexPrevDraftOps(prevOps);
  const collected = collectOpPatchItems(payload, opts, incOps);
  if (collected.errorResult) return collected;
  const resolvedMatches = [];
  for (const item of collected.items) {
    if (!seqToIdx.has(item.normTargetOpId)) {
      return {
        errorResult: {
          ok: false, available: true, code: 'OP_NOT_FOUND',
          error: `Op "${String(item.rawTargetOpId).trim()}" not found in active plan draft.`
        }
      };
    }
    const matchIdx = seqToIdx.get(item.normTargetOpId);
    resolvedMatches.push({ matchIdx, canonicalSeq: idxToCanonical.get(matchIdx), opPatch: item.opPatch });
  }
  for (const { matchIdx, canonicalSeq, opPatch } of resolvedMatches) {
    prevOps[matchIdx] = applySingleOpPatch(prevOps[matchIdx], canonicalSeq, opPatch);
  }
  return {
    nextDraft: {
      ...prev,
      blind_spots: mergeDraftBlindSpots(prev.blind_spots, payload),
      workspace_defaults: mergeDraftWorkspaceDefaults(prev.workspace_defaults, payload),
      ir_ops: prevOps,
      meta: { ...stripUndefined(prev.meta), ...stripUndefined(payload.meta) },
      chunk_count: (Number(prev.chunk_count) || 1) + 1,
      updated_at: nowIso
    }
  };
}

module.exports = {
  normProfile,
  stripUndefined,
  mergeDraftBlindSpots,
  mergeDraftWorkspaceDefaults,
  buildDraftStartObject,
  buildDraftAppendObject,
  buildDraftPatchStepObject,
  buildDraftPatchOpObject
};
