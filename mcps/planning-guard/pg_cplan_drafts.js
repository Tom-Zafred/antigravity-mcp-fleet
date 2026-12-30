'use strict';

/**
 * planning-guard v7.0.1 - CPLAN SQLite Draft Staging & Commit (pg_cplan_drafts.js)
 * Architecture: Flat 185-File Acyclic DAG (imports strictly ./pg_state, ./pg_telemetry, ./pg_compiler, ./pg_db, ./pg_cplan_norm, ./pg_cplan_patch_validate, ./pg_cplan_locked_patch)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const { normaliseStepNumber } = require('./pg_state');
const { resolveLiveOrExplicitTranscript, verifyExplicitNeonProfileIntent } = require('./pg_telemetry');
const { normalisePlanBritishEnglish, validateIrOpsDryRunInMemory } = require('./pg_compiler');
const pgDb = require('./pg_db');
const {
  normaliseStructuredStepItem,
  normaliseIrOpsBritishEnglish,
  mergeStepDepsPayload,
  mergeWorkspaceDefaultsPayload,
  mergeStepListPreservingIndices,
  extractOpPatchFields
} = require('./pg_cplan_norm');
const { validatePatchOpEagerly } = require('./pg_cplan_patch_validate');
const { patchLockedPlanOpInPlace, patchLockedPlanStepInPlace } = require('./pg_cplan_locked_patch');

function runDraftChunkDryRunGuard(cplanMode, draftIrOps, args, entry, hasActiveDraftForPatch, existingDraftCheck) {
  if ((cplanMode === 'draft_append' || cplanMode === 'patch_step') &&
      Array.isArray(draftIrOps) && draftIrOps.length > 0 &&
      args.validate !== false && args.skip_preflight_audit !== true &&
      typeof validateIrOpsDryRunInMemory === 'function') {
    let dryRunOpts = undefined;
    try {
      const existingDraft = (typeof pgDb.loadPlanDraftFromSqlite === 'function')
        ? pgDb.loadPlanDraftFromSqlite(entry.workspaceRoot, { laneId: entry.laneId })
        : null;
      if (existingDraft && existingDraft.found && existingDraft.draft &&
          Array.isArray(existingDraft.draft.ir_ops) && existingDraft.draft.ir_ops.length > 0) {
        const priorOps = existingDraft.draft.ir_ops;
        if (cplanMode === 'patch_step') {
          const targetStep = normaliseStepNumber(args.step_number ?? args.step, 1);
          const kept = priorOps.filter(op => normaliseStepNumber(op && (op.step ?? op.stepNum ?? op.step_num), 1) !== targetStep);
          if (kept.length > 0) dryRunOpts = { contextOps: kept };
        } else {
          dryRunOpts = { contextOps: priorOps };
        }
      }
    } catch (draftLoadErr) { void draftLoadErr; }
    const chunkDryRun = validateIrOpsDryRunInMemory(draftIrOps, entry.workspaceRoot, dryRunOpts);
    if (!chunkDryRun.ok) {
      const errLines = chunkDryRun.blockers
        .slice(0, 12)
        .map(b => `- [${b.code} | S${b.step} | ${b.op}] ${b.detail}`)
        .join('\n');
      return {
        ok: false,
        errorResult: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_DRY_RUN_VALIDATOR**: Eager ${cplanMode} IR dry-run validation failed with ${chunkDryRun.blockers.length} blocker(s) (draft unchanged):\n${errLines}\n\n*Remediation*: Fix target paths, @sym/text anchors, or inline patch syntax and re-run \`planning_cplan(mode: "${cplanMode}")\`, or pass \`validate: false\` to defer validation until \`draft_commit\`.`
          }]
        }
      };
    }
  }
  if (cplanMode === 'patch_op' &&
      args.validate !== false && args.skip_preflight_audit !== true &&
      typeof validateIrOpsDryRunInMemory === 'function' &&
      hasActiveDraftForPatch && Array.isArray(existingDraftCheck.draft.ir_ops)) {
    const draftObj = existingDraftCheck.draft;
    return validatePatchOpEagerly(draftObj.ir_ops, args, entry.workspaceRoot, {
      isLockedPlan: false,
      feature: draftObj.feature || args.feature || 'Structured ANIR-ISA v5.0 Blueprint',
      steps: draftObj.steps,
      step_deps: draftObj.step_deps,
      blind_spots: Array.isArray(args.blind_spots) ? args.blind_spots : draftObj.blind_spots,
      workspace_defaults: args.workspace_defaults !== undefined ? args.workspace_defaults : draftObj.workspace_defaults,
      executor_profile: args.executor_profile !== undefined ? args.executor_profile : draftObj.executor_profile,
      wave_queue: draftObj.wave_program,
      xplan_remediation: args.xplan_remediation === true
    });
  }
  return { ok: true };
}

function resolveDraftNeonAuthorised(cplanMode, args, entry, state) {
  if (cplanMode !== 'draft_start' || String(args.executor_profile || '').trim().toLowerCase() !== 'neon_high') {
    return undefined;
  }
  const draftTPath = resolveLiveOrExplicitTranscript(args, entry.workspaceRoot, args.plan_path);
  const draftPriorNeon = Boolean(
    (state.plan && state.plan.executor_profile === 'neon_high') ||
    state.last_authorised_profile === 'neon_high'
  );
  const draftNeonIntent = verifyExplicitNeonProfileIntent(draftTPath, {
    allowStateCarryOver: Boolean(draftPriorNeon && (args.preserve_progress === true || args.xplan_remediation === true || state.stage === 'AWAITING_APPROVAL' || state.workflow_phase === 'XPLAN_REMEDIATE')),
    lastAuthorisedProfile: state.last_authorised_profile,
    isReplan: Boolean(args.preserve_progress === true || state.stage === 'AWAITING_APPROVAL'),
    xplanRemediation: Boolean(args.xplan_remediation === true || state.workflow_phase === 'XPLAN_REMEDIATE')
  });
  return (draftNeonIntent && draftNeonIntent.ok) ? true : undefined;
}

function buildDraftChunkPayload(cplanMode, args, entry, state, draftSteps, draftIrOps, draftOp) {
  const draftBlindSpots = Array.isArray(args.blind_spots)
    ? args.blind_spots.map(b => normalisePlanBritishEnglish(String(b || '').trim())).filter(Boolean)
    : undefined;
  const draftNeonAuthorised = resolveDraftNeonAuthorised(cplanMode, args, entry, state);
  const draftMeta = Object.fromEntries(Object.entries({
    collection: args.collection,
    preserve_progress: args.preserve_progress,
    xplan_remediation: args.xplan_remediation,
    require_grounding: args.require_grounding,
    render_view: args.render_view,
    reset_waves: args.reset_waves,
    neon_authorised: draftNeonAuthorised
  }).filter(([, v]) => v !== undefined));
  const draftPayload = {
    feature: args.feature ? normalisePlanBritishEnglish(args.feature) : undefined,
    wave_num: args.wave_num, executor_profile: args.executor_profile,
    wave_queue: args.wave_queue, blind_spots: draftBlindSpots,
    workspace_defaults: args.workspace_defaults, step_deps: args.step_deps,
    steps: draftSteps, ir_ops: draftIrOps, op: draftOp, meta: draftMeta
  };
  if (cplanMode === 'patch_op') {
    Object.assign(draftPayload, extractOpPatchFields(args));
    if (args.op_id !== undefined || args.opId !== undefined || args.seq !== undefined) {
      draftPayload.op_id = args.op_id ?? args.opId ?? args.seq;
    }
  }
  return draftPayload;
}

function stageDraftChunkInSqlite(cplanMode, args, entry, state, ctx) {
  const { hasActiveDraftForPatch, existingDraftCheck, incomingConvId, concurrentTakeoverBanner, formatLaneSummaryLine } = ctx;
  const draftSteps = Array.isArray(args.steps)
    ? args.steps.map(st => (st === null || st === undefined ? null : normaliseStructuredStepItem(st)))
    : undefined;
  const draftIrOps = Array.isArray(args.ir_ops) ? normaliseIrOpsBritishEnglish(args.ir_ops) : undefined;
  const draftOp = (args.op && typeof args.op === 'object' && !Array.isArray(args.op))
    ? normaliseIrOpsBritishEnglish([args.op])[0]
    : undefined;
  const dryRunGuard = runDraftChunkDryRunGuard(cplanMode, draftIrOps, args, entry, hasActiveDraftForPatch, existingDraftCheck);
  if (!dryRunGuard.ok) return dryRunGuard.errorResult;

  const draftPayload = buildDraftChunkPayload(cplanMode, args, entry, state, draftSteps, draftIrOps, draftOp);
  const draftRes = pgDb.savePlanDraftInSqlite(entry.workspaceRoot, draftPayload, {
    mode: cplanMode, laneId: entry.laneId,
    stepNumber: args.step_number ?? args.step, opId: args.op_id ?? args.opId ?? args.seq
  });
  if (!draftRes || !draftRes.ok) {
    return {
      isError: true,
      content: [{
        type: 'text',
        text: `[BLOCKED] **SQLITE_DRAFT_ERROR** (${(draftRes && draftRes.code) || 'DRAFT_FAILED'}): ${(draftRes && draftRes.error) || 'Failed to persist SQLite plan draft.'}`
      }]
    };
  }
  if (incomingConvId && pgDb && typeof pgDb.bindConversationToLaneInSqlite === 'function') {
    try { pgDb.bindConversationToLaneInSqlite(incomingConvId, entry.workspaceRoot, entry.laneId); } catch (err) { void err; }
  }
  if (pgDb && typeof pgDb.upsertWorkspaceLaneInSqlite === 'function') {
    try {
      pgDb.upsertWorkspaceLaneInSqlite(entry.workspaceRoot, {
        ...state, lane_id: entry.laneId, feature: draftPayload.feature || state.active_feature || null,
        owner_conversation_id: incomingConvId || state.owner_conversation_id || null
      }, { laneId: entry.laneId, partitionKey: entry.partitionKey });
    } catch (err) { void err; }
  }
  const draftLaneBanner = `\n${formatLaneSummaryLine(entry.workspaceRoot, entry.laneId).line}${concurrentTakeoverBanner}`;
  const opFirstForTag = (draftIrOps && draftIrOps[0]) || draftOp;
  const opTag = cplanMode === 'patch_op'
    ? ` | OP=${String(args.op_id ?? args.opId ?? args.seq ?? (opFirstForTag && (opFirstForTag.seq ?? opFirstForTag.op_id ?? opFirstForTag.opId ?? opFirstForTag.opCode ?? opFirstForTag.op_code)) ?? '').replace(/^OP_/i, '').trim()}`
    : '';
  const nextModeHint = cplanMode === 'patch_op'
    ? 'call planning_cplan with mode="draft_commit", mode="patch_op", or mode="patch_step".'
    : 'call planning_cplan with mode="draft_append", mode="patch_step", mode="patch_op", or mode="draft_commit".';
  return {
    content: [{
      type: 'text',
      text: `[SQLITE_DRAFT: ${cplanMode.toUpperCase()} | ID=${draftRes.draftId}${opTag} | CHUNKS=${draftRes.chunkCount} | STEPS=${draftRes.stepCount} | OPS=${draftRes.opCount} | DISK_MD=0]\nDraft staged in SQLite plans.db (STAGE_1_DISCUSSION remains LOCKED; zero disk .md files written). Next: ${nextModeHint}${draftLaneBanner}`
    }]
  };
}

function commitStagedDraftFromSqlite(args, entry) {
  const loadedDraftRes = (typeof pgDb.loadPlanDraftFromSqlite === 'function')
    ? pgDb.loadPlanDraftFromSqlite(entry.workspaceRoot, { laneId: entry.laneId })
    : { ok: false, found: false };
  if (!loadedDraftRes || !loadedDraftRes.found || !loadedDraftRes.draft) {
    return {
      ok: false,
      errorResult: {
        isError: true,
        content: [{
          type: 'text',
          text: '[BLOCKED] **DRAFT_NOT_FOUND**: No active SQLite plan draft found for this workspace. Stage chunks with mode="draft_start" before calling mode="draft_commit".'
        }]
      }
    };
  }
  const draft = loadedDraftRes.draft;
  const draftMeta = (draft.meta && typeof draft.meta === 'object') ? draft.meta : {};
  const mergedSteps = mergeStepListPreservingIndices(draft.steps, args.steps);
  const mergedIrOps = Array.isArray(draft.ir_ops) ? draft.ir_ops.slice() : [];
  if (Array.isArray(args.ir_ops) && args.ir_ops.length > 0) {
    for (const op of args.ir_ops) mergedIrOps.push(op);
  }
  const mergedBlindSpots = Array.isArray(draft.blind_spots) ? draft.blind_spots.slice() : [];
  if (Array.isArray(args.blind_spots) && args.blind_spots.length > 0) {
    for (const b of args.blind_spots) {
      const s = String(b || '').trim();
      if (s && !mergedBlindSpots.includes(s)) mergedBlindSpots.push(s);
    }
  }
  const mergedWsDef = mergeWorkspaceDefaultsPayload(draft.workspace_defaults, args.workspace_defaults) || undefined;
  const effectiveArgs = {
    ...args,
    feature: (args.feature && String(args.feature).trim() && String(args.feature).trim().toLowerCase() !== 'draft_commit')
      ? args.feature
      : draft.feature,
    steps: mergedSteps,
    ir_ops: mergedIrOps,
    step_deps: mergeStepDepsPayload(draft.step_deps, args.step_deps),
    blind_spots: mergedBlindSpots,
    workspace_defaults: mergedWsDef,
    wave_queue: args.wave_queue !== undefined ? args.wave_queue : draft.wave_program,
    wave_num: args.wave_num !== undefined ? args.wave_num : draft.wave_num,
    executor_profile: args.executor_profile !== undefined ? args.executor_profile : draft.executor_profile,
    collection: args.collection !== undefined ? args.collection : draftMeta.collection,
    preserve_progress: args.preserve_progress !== undefined ? args.preserve_progress : draftMeta.preserve_progress,
    xplan_remediation: args.xplan_remediation !== undefined ? args.xplan_remediation : draftMeta.xplan_remediation,
    require_grounding: args.require_grounding !== undefined ? args.require_grounding : draftMeta.require_grounding,
    render_view: args.render_view !== undefined ? args.render_view : draftMeta.render_view,
    reset_waves: args.reset_waves !== undefined ? args.reset_waves : draftMeta.reset_waves
  };
  if (mergedWsDef && typeof pgDb.upsertWorkspaceDefaultsInSqlite === 'function') {
    pgDb.upsertWorkspaceDefaultsInSqlite(entry.workspaceRoot, mergedWsDef);
  }
  return {
    ok: true,
    effectiveArgs,
    committedFromDraft: true,
    committedDraftMeta: {
      draftId: draft.draft_id,
      chunkCount: draft.chunk_count,
      neonAuthorised: draftMeta.neon_authorised === true
    },
    patchedLockedPlan: false
  };
}

function handleCplanDraftMode(cplanMode, args, entry, state, ctx) {
  if (cplanMode === 'draft_start' || cplanMode === 'draft_append' || cplanMode === 'patch_step' || cplanMode === 'patch_op') {
    const existingDraftCheck = ((cplanMode === 'patch_step' || cplanMode === 'patch_op') && typeof pgDb.loadPlanDraftFromSqlite === 'function')
      ? pgDb.loadPlanDraftFromSqlite(entry.workspaceRoot, { laneId: entry.laneId })
      : null;
    const hasActiveDraftForPatch = Boolean(existingDraftCheck && existingDraftCheck.found && existingDraftCheck.draft);
    const hasLockedSqlitePlanForPatch = Boolean(
      (cplanMode === 'patch_step' || cplanMode === 'patch_op') &&
      !hasActiveDraftForPatch &&
      state.stage === 'AWAITING_APPROVAL' &&
      state.plan &&
      (/^sqlite:\/\//i.test(String(state.plan.plan_path || '')) || Boolean(state.plan.compiled_anir_md) || Array.isArray(state.plan.ir_ops))
    );
    if (cplanMode === 'patch_op' && hasLockedSqlitePlanForPatch) {
      const opRes = patchLockedPlanOpInPlace(args, entry, state);
      if (!opRes.ok) return { done: true, result: opRes.errorResult };
      return { done: false, ...opRes };
    }
    if (hasLockedSqlitePlanForPatch) {
      const stepRes = patchLockedPlanStepInPlace(args, entry, state);
      if (!stepRes.ok) return { done: true, result: stepRes.errorResult };
      return { done: false, ...stepRes };
    }
    const stagedResult = stageDraftChunkInSqlite(cplanMode, args, entry, state, {
      ...ctx,
      hasActiveDraftForPatch,
      existingDraftCheck
    });
    return { done: true, result: stagedResult };
  }
  if (cplanMode === 'draft_commit') {
    const commitRes = commitStagedDraftFromSqlite(args, entry);
    if (!commitRes.ok) return { done: true, result: commitRes.errorResult };
    return { done: false, ...commitRes };
  }
  return {
    done: false,
    effectiveArgs: { ...args },
    committedFromDraft: false,
    committedDraftMeta: null,
    patchedLockedPlan: false
  };
}

module.exports = {
  handleCplanDraftMode
};
