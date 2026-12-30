'use strict';

/**
 * planning-guard v7.0.1 - CPLAN In-Place Locked SQLite Plan Patching (pg_cplan_locked_patch.js)
 * Architecture: Flat 185-File Acyclic DAG (imports strictly ./pg_compiler, ./pg_db, ./pg_cplan_norm, ./pg_cplan_patch_validate)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const { normalisePlanBritishEnglish } = require('./pg_compiler');
const pgDb = require('./pg_db');
const {
  normaliseStructuredStepItem,
  normaliseIrOpsBritishEnglish,
  mergeStepDepsPayload,
  extractOpPatchFields,
  extractStructuredStepsFromLockedPlan
} = require('./pg_cplan_norm');
const { validatePatchOpEagerly } = require('./pg_cplan_patch_validate');

function buildLockedPatchOpEffectiveArgs(args, prevPlan, state, patchedDraft, baseSteps, lockedIrOps, draftBlindSpots) {
  return {
    ...args,
    feature: (args.feature && String(args.feature).trim() && String(args.feature).trim().toLowerCase() !== 'patch_op')
      ? args.feature
      : (state.active_feature || 'Untitled Blueprint'),
    plan_path: args.plan_path || prevPlan.plan_path || 'sqlite://plans.db',
    steps: patchedDraft ? patchedDraft.steps : baseSteps,
    ir_ops: patchedDraft ? patchedDraft.ir_ops : lockedIrOps,
    step_deps: patchedDraft ? patchedDraft.step_deps : prevPlan.step_deps,
    blind_spots: patchedDraft ? patchedDraft.blind_spots : draftBlindSpots,
    workspace_defaults: args.workspace_defaults !== undefined ? args.workspace_defaults : (patchedDraft && patchedDraft.workspace_defaults),
    wave_num: args.wave_num !== undefined ? args.wave_num : prevPlan.wave_num,
    executor_profile: args.executor_profile !== undefined ? args.executor_profile : prevPlan.executor_profile,
    collection: args.collection !== undefined ? args.collection : prevPlan.collection,
    render_view: args.render_view !== undefined ? args.render_view : Boolean(prevPlan.plan_view_path)
  };
}

function patchLockedPlanOpInPlace(args, entry, state) {
  const prevPlan = state.plan;
  const baseSteps = extractStructuredStepsFromLockedPlan(prevPlan);
  const lockedIrOps = Array.isArray(prevPlan.ir_ops) ? prevPlan.ir_ops.slice() : [];
  const draftBlindSpots = Array.isArray(prevPlan.blind_spots) ? prevPlan.blind_spots.slice() : [];
  const lockedCompletedSet = new Set((state.completed_steps || []).filter(s => s && s.status === 'COMPLETED').map(s => s.step));
  const eagerCheck = validatePatchOpEagerly(lockedIrOps, args, entry.workspaceRoot, {
    isLockedPlan: true,
    feature: state.active_feature || 'Untitled Blueprint',
    steps: baseSteps,
    step_deps: prevPlan.step_deps,
    blind_spots: Array.isArray(args.blind_spots) ? args.blind_spots : draftBlindSpots,
    workspace_defaults: args.workspace_defaults !== undefined ? args.workspace_defaults : prevPlan.workspace_defaults,
    executor_profile: args.executor_profile !== undefined ? args.executor_profile : prevPlan.executor_profile,
    wave_queue: state.wave_program && state.wave_program.waves,
    xplan_remediation: args.xplan_remediation === true,
    completedStepNums: lockedCompletedSet
  });
  if (!eagerCheck.ok) return eagerCheck;

  const seedRes = pgDb.savePlanDraftInSqlite(entry.workspaceRoot, {
    feature: state.active_feature || 'Untitled Blueprint',
    wave_num: prevPlan.wave_num,
    executor_profile: prevPlan.executor_profile,
    wave_queue: state.wave_program && state.wave_program.waves,
    blind_spots: draftBlindSpots,
    workspace_defaults: args.workspace_defaults,
    step_deps: prevPlan.step_deps,
    steps: baseSteps,
    ir_ops: lockedIrOps,
    meta: { collection: prevPlan.collection, render_view: Boolean(prevPlan.plan_view_path) }
  }, { mode: 'draft_start', laneId: entry.laneId });
  const normSingleOp = (args.op && typeof args.op === 'object' && !Array.isArray(args.op))
    ? normaliseIrOpsBritishEnglish([args.op])[0]
    : undefined;
  const patchPayload = {
    op_id: args.op_id ?? args.opId ?? args.seq,
    op: normSingleOp,
    ir_ops: Array.isArray(args.ir_ops) ? normaliseIrOpsBritishEnglish(args.ir_ops) : undefined,
    blind_spots: Array.isArray(args.blind_spots) ? args.blind_spots.map(b => normalisePlanBritishEnglish(String(b || '').trim())).filter(Boolean) : undefined,
    workspace_defaults: args.workspace_defaults,
    ...extractOpPatchFields(args)
  };
  const patchOpRes = (seedRes && seedRes.ok)
    ? pgDb.savePlanDraftInSqlite(entry.workspaceRoot, patchPayload, { mode: 'patch_op', opId: patchPayload.op_id, laneId: entry.laneId })
    : seedRes;
  if (!patchOpRes || !patchOpRes.ok) {
    if (typeof pgDb.deletePlanDraftFromSqlite === 'function') {
      try { pgDb.deletePlanDraftFromSqlite(entry.workspaceRoot, { laneId: entry.laneId }); } catch (delErr) { void delErr; }
    }
    return {
      ok: false,
      errorResult: {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **SQLITE_DRAFT_ERROR** (${(patchOpRes && patchOpRes.code) || 'PATCH_OP_FAILED'}): ${(patchOpRes && patchOpRes.error) || 'Failed to patch op in locked SQLite blueprint.'}`
        }]
      }
    };
  }
  const reloaded = pgDb.loadPlanDraftFromSqlite(entry.workspaceRoot, { laneId: entry.laneId });
  const patchedDraft = reloaded && reloaded.draft;
  return {
    ok: true,
    committedFromDraft: true,
    committedDraftMeta: {
      draftId: patchedDraft ? patchedDraft.draft_id : patchOpRes.draftId,
      chunkCount: patchedDraft ? patchedDraft.chunk_count : patchOpRes.chunkCount,
      neonAuthorised: prevPlan.executor_profile === 'neon_high'
    },
    patchedLockedPlan: true,
    effectiveArgs: buildLockedPatchOpEffectiveArgs(args, prevPlan, state, patchedDraft, baseSteps, lockedIrOps, draftBlindSpots)
  };
}

function mergeLockedPlanStepDeps(prevPlan, baseSteps, targetStepNum, args) {
  const patchedDeps = mergeStepDepsPayload(prevPlan.step_deps, null) || {};
  const targetKey = String(targetStepNum);
  if (args.step_deps !== undefined && args.step_deps !== null) {
    const incDepsObj = mergeStepDepsPayload(null, args.step_deps) || {};
    if (Object.prototype.hasOwnProperty.call(incDepsObj, targetKey)) {
      if (incDepsObj[targetKey].length > 0) patchedDeps[targetKey] = incDepsObj[targetKey];
      else delete patchedDeps[targetKey];
    } else {
      for (const [sKey, arr] of Object.entries(incDepsObj)) {
        if (arr.length > 0) patchedDeps[sKey] = arr;
        else delete patchedDeps[sKey];
      }
    }
    const targetStepObj = baseSteps[targetStepNum - 1];
    if (targetStepObj && typeof targetStepObj === 'object') {
      delete targetStepObj.depends_on;
      delete targetStepObj.dependsOn;
      if (patchedDeps[targetKey] && patchedDeps[targetKey].length > 0) targetStepObj.deps = patchedDeps[targetKey].slice();
      else delete targetStepObj.deps;
    }
  } else if (Array.isArray(args.steps) && args.steps.length > 0) {
    const targetStepObj = baseSteps[targetStepNum - 1];
    if (targetStepObj && typeof targetStepObj === 'object' &&
        (Object.prototype.hasOwnProperty.call(targetStepObj, 'deps') ||
         Object.prototype.hasOwnProperty.call(targetStepObj, 'depends_on') ||
         Object.prototype.hasOwnProperty.call(targetStepObj, 'dependsOn'))) {
      const rawStepDeps = targetStepObj.deps ?? targetStepObj.depends_on ?? targetStepObj.dependsOn;
      const normArr = (mergeStepDepsPayload(null, { [targetKey]: rawStepDeps }) || {})[targetKey] || [];
      if (normArr.length > 0) patchedDeps[targetKey] = normArr;
      else delete patchedDeps[targetKey];
    }
  }
  return Object.keys(patchedDeps).length > 0 ? patchedDeps : undefined;
}

function patchLockedPlanStepInPlace(args, entry, state) {
  const targetStepNum = parseInt(args.step_number ?? args.step, 10);
  if (!Number.isFinite(targetStepNum) || targetStepNum < 1) {
    return {
      ok: false,
      errorResult: {
        isError: true,
        content: [{
          type: 'text',
          text: '[BLOCKED] **SQLITE_DRAFT_ERROR** (INVALID_STEP_NUMBER): mode="patch_step" requires a positive integer step_number.'
        }]
      }
    };
  }
  const prevPlan = state.plan;
  const baseSteps = extractStructuredStepsFromLockedPlan(prevPlan);
  if (Array.isArray(args.steps) && args.steps.length > 0) {
    const incNorm = args.steps.map(st => (st === null || st === undefined ? null : normaliseStructuredStepItem(st)));
    const replacementStep = incNorm.find(st => st && typeof st === 'object' && parseInt(st.step ?? st.step_num ?? st.stepNum, 10) === targetStepNum)
      || incNorm[0];
    while (baseSteps.length < targetStepNum - 1) baseSteps.push(null);
    baseSteps[targetStepNum - 1] = (replacementStep && typeof replacementStep === 'object')
      ? { ...replacementStep, step: targetStepNum }
      : replacementStep;
  }
  let mergedIrOps = Array.isArray(prevPlan.ir_ops) ? prevPlan.ir_ops.slice() : [];
  if (Array.isArray(args.ir_ops)) {
    const incOps = normaliseIrOpsBritishEnglish(args.ir_ops).map(op => {
      if (!op || typeof op !== 'object') return null;
      const opStep = parseInt(String(op.step ?? op.stepNum ?? op.step_num ?? targetStepNum).replace(/^S/i, ''), 10) || targetStepNum;
      return { ...op, step: opStep };
    }).filter(Boolean);
    mergedIrOps = mergedIrOps.filter(op => {
      if (!op || typeof op !== 'object') return false;
      const opStep = parseInt(String(op.step ?? op.stepNum ?? op.step_num ?? 1).replace(/^S/i, ''), 10) || 1;
      return opStep !== targetStepNum;
    }).concat(incOps);
  }
  const stepDeps = mergeLockedPlanStepDeps(prevPlan, baseSteps, targetStepNum, args);
  return {
    ok: true,
    committedFromDraft: false,
    committedDraftMeta: null,
    patchedLockedPlan: true,
    effectiveArgs: {
      ...args,
      feature: (args.feature && String(args.feature).trim() && String(args.feature).trim().toLowerCase() !== 'patch_step')
        ? args.feature
        : (state.active_feature || 'Untitled Blueprint'),
      plan_path: args.plan_path || prevPlan.plan_path || 'sqlite://plans.db',
      steps: baseSteps,
      ir_ops: mergedIrOps,
      step_deps: stepDeps,
      wave_num: args.wave_num !== undefined ? args.wave_num : prevPlan.wave_num,
      executor_profile: args.executor_profile !== undefined ? args.executor_profile : prevPlan.executor_profile,
      collection: args.collection !== undefined ? args.collection : prevPlan.collection,
      render_view: args.render_view !== undefined ? args.render_view : Boolean(prevPlan.plan_view_path)
    }
  };
}

module.exports = {
  patchLockedPlanOpInPlace,
  patchLockedPlanStepInPlace
};
