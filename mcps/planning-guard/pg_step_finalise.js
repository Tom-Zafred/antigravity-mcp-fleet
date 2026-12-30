'use strict';

/**
 * planning-guard v7.0.1 - Step Stage Transition & Next-Step Batch Prep (pg_step_finalise.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_state, ./pg_telemetry, ./pg_compiler, ./pg_db, ./pg_step_helpers)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const {
  MODEL_TIER_DROPDOWN_MAP,
  backupStepTargetFiles,
  extractStepTargetRelPaths,
  invalidateTreeHashCache
} = require('./pg_state');
const {
  evaluatePlannerComplexityRubric,
  formatOperatorOptionsFooter
} = require('./pg_telemetry');
const {
  applyCompiledPatches,
  deduplicateStepOpsWithAutoApplied,
  formatStepDirectiveBlock,
  preLoadDiskTargets
} = require('./pg_compiler');
const pgDb = require('./pg_db');
const {
  buildDeclaredStepOpLineRanges,
  resolveStepMicroBanner
} = require('./pg_step_helpers');

function resolveWsUatProfile(wsDefForStep) {
  try {
    if (!wsDefForStep || typeof wsDefForStep !== 'object') return '';
    return String((wsDefForStep.extras && wsDefForStep.extras.uat_profile) || wsDefForStep.uat_profile || '').trim();
  } catch (err) {
    void err;
    return '';
  }
}

function recordFastPathKpiMetrics(args, entry, state, plannedSteps, completedCount, activeManifest, wasQuickFix, buildWaveKpiMetricsPayload) {
  if (typeof pgDb.recordJobMetricsInSqlite !== 'function') return;
  try {
    const fpWaveNum = (state.wave_program && Number(state.wave_program.active_wave)) || (state.plan && Number(state.plan.wave_num)) || 1;
    let fpPayload = null;
    if (typeof buildWaveKpiMetricsPayload === 'function') {
      const builtFp = buildWaveKpiMetricsPayload(entry, state, fpWaveNum, activeManifest, state.wave_program || null, 'FAST_PATH_COMPLETE', args);
      fpPayload = builtFp && builtFp.metricsPayload ? builtFp.metricsPayload : null;
    }
    if (!fpPayload) {
      const kpiObj = (state.kpi_telemetry && typeof state.kpi_telemetry === 'object') ? state.kpi_telemetry : {};
      fpPayload = {
        feature: state.active_feature || (wasQuickFix ? 'Quick Fix Fast Path' : 'DB Hotfix Fast Path'),
        wave_num: fpWaveNum,
        executor_profile: (state.plan && state.plan.executor_profile) || 'helium',
        steps_total: Math.max(plannedSteps.length, completedCount, 1),
        first_pass_steps: Math.max(0, completedCount),
        verify_ms_total: Math.max(0, Math.trunc(Number(kpiObj.verify_ms_total) || 0)),
        tokens_total: 0,
        turn1_tokens: 0,
        plan_bytes: Math.max(0, Math.trunc(Number((state.plan && state.plan.plan_bytes) || kpiObj.plan_bytes || 0))),
        xplan_verdict: 'FAST_PATH_COMPLETE'
      };
    }
    pgDb.recordJobMetricsInSqlite(entry.workspaceRoot, fpPayload, { laneId: entry.laneId });
  } catch (fpMetErr) { void fpMetErr; }
}

function finaliseStepByStepOrFastPath(args, entry, state, ctx, deps) {
  const wasQuickFix = state.execution_mode === 'QUICK_FIX_FAST_PATH';
  const wasDbHotfix = state.execution_mode === 'DB_HOTFIX_FAST_PATH';
  const completedCount = ctx.completedList.filter(s => s.status !== 'FAILED').length;
  if (wasQuickFix || (wasDbHotfix && ctx.allPlannedStepsDone)) {
    recordFastPathKpiMetrics(args, entry, state, ctx.plannedSteps, completedCount, ctx.activeManifest, wasQuickFix, deps.buildWaveKpiMetricsPayload);
  }
  state.stage = 'STAGE_1_DISCUSSION';
  state.allowed_steps = 0;
  if (wasDbHotfix || wasQuickFix) state.execution_mode = null;
  const openDefectsFallback = ctx.defectFinalLine ? 1 : 0;
  const qfGateDec = ctx.xplanVerdict ? ctx.xplanVerdict.decision : (openDefectsFallback > 0 ? 'RUN_XPLAN' : 'SKIP_SAFE');
  const qfGateReasons = (ctx.xplanVerdict && Array.isArray(ctx.xplanVerdict.reasons) && ctx.xplanVerdict.reasons.length > 0)
    ? ctx.xplanVerdict.reasons.join(',')
    : (openDefectsFallback > 0 ? `OPEN_DEFECTS=${openDefectsFallback}` : 'QUICK_FIX_FAST_PATH');
  const nextPhaseAfterStep = wasQuickFix
    ? (qfGateDec === 'RUN_XPLAN' ? 'AWAITING_XPLAN' : 'XPLAN_PASSED')
    : (ctx.allPlannedStepsDone ? (ctx.xplanVerdict && ctx.xplanVerdict.decision === 'RUN_XPLAN' ? 'AWAITING_XPLAN' : 'XPLAN_PASSED') : 'EXECUTING');
  deps.setWorkflowPhase(state, nextPhaseAfterStep);
  deps.saveWorkspaceState(entry);
  const activeModel = (ctx.stepTelemetry && ctx.stepTelemetry.rawLabel) || 'current';
  const uatProfile = resolveWsUatProfile(ctx.wsDefForStep);
  let out = ctx.outputText;
  if (wasQuickFix) {
    out += `\n[LOCKED] **QUICK_FIX_FAST_PATH COMPLETE** -> STAGE_1_DISCUSSION.${ctx.defectFinalLine}\n[XPLAN_GATE: ${qfGateDec} | REASONS: ${qfGateReasons} | MANIFEST: ${ctx.savedManifestPath || 'none'}]${formatOperatorOptionsFooter({ stage: 'STAGE_1_DISCUSSION', workflowPhase: nextPhaseAfterStep, compact: true, workspaceRoot: entry.workspaceRoot, activeModel, targetModel: 'Gemini 4 Neon (High)', isQuickFix: true, xplanGate: qfGateDec, effectiveBytes: ctx.stepBloat.effectiveBytes, uatProfile })}`;
    return out;
  }
  out += `\n[LOCKED] **AUTOMATIC STEP RATCHET** -> STAGE_1_DISCUSSION | CMD=go/proceed`;
  if (ctx.allPlannedStepsDone) {
    const xGateDec = ctx.xplanVerdict ? ctx.xplanVerdict.decision : 'SKIP_SAFE';
    out += `\n[GOAL ACHIEVED] ${completedCount}/${ctx.plannedSteps.length} steps complete.\n[ENCYCLOPEDIA_COMPOUND: workbench_encyclopedia_learn if reusable pattern.]${ctx.defectFinalLine}${ctx.postSprintResetBanner}${ctx.waveArchiveBanner}${ctx.xplanGateBanner}${formatOperatorOptionsFooter({ stage: 'STAGE_1_DISCUSSION', workflowPhase: xGateDec === 'RUN_XPLAN' ? 'AWAITING_XPLAN' : 'XPLAN_PASSED', compact: true, workspaceRoot: entry.workspaceRoot, activeModel, targetModel: 'Gemini 4 Neon (High)', isPostSprint: true, xplanGate: xGateDec, effectiveBytes: ctx.stepBloat.effectiveBytes, uatProfile })}`;
  } else if (state.next_step && state.next_step_model) {
    const nextMeta = MODEL_TIER_DROPDOWN_MAP[state.next_step_model] || MODEL_TIER_DROPDOWN_MAP.HELIUM_HIGH;
    out += `\n[NEXT_STEP_MODEL: Step ${state.next_step} -> ${state.next_step_model} (${nextMeta.primaryDropdown})]${ctx.phaseSwitchDirective}${formatOperatorOptionsFooter({ stage: 'STAGE_1_DISCUSSION', workflowPhase: 'EXECUTING', compact: true, workspaceRoot: entry.workspaceRoot, activeModel, targetModel: nextMeta.primaryDropdown, hasRemainingSteps: true, effectiveBytes: ctx.stepBloat.effectiveBytes })}`;
  }
  return out;
}

function applyNextStepCompiledPatches(args, entry, state, nextStepNum, nextAutoMeta) {
  let nextPatchNotice = '';
  if (args.apply_compiled_patches === false || !state.plan || !Array.isArray(state.plan.compiled_patches) || state.plan.compiled_patches.length === 0) {
    return { block: null, nextPatchNotice };
  }
  if (!state.plan.compiled_patches.some(p => p.stepNum === nextStepNum)) return { block: null, nextPatchNotice };
  const npRes = applyCompiledPatches(state.plan.compiled_patches, entry.workspaceRoot, nextStepNum, {
    alreadyAppliedKeys: nextAutoMeta.appliedKeys || []
  });
  if (!npRes.ok) {
    return {
      block: { isError: true, content: [{ type: 'text', text: `[BLOCKED] **BLOCKED_BY_PATCH_APPLICATION_FAILURE**: ${npRes.error}\n*Remediation*: Compiled patches are cached immutably in plans.db; do not edit plan.md on Stage-2 model. Switch to Stage-1 planner and re-lock via planning_cplan.` }] },
      nextPatchNotice
    };
  }
  invalidateTreeHashCache(entry.workspaceRoot);
  if (npRes.applied > 0) {
    nextAutoMeta.appliedKeys = Array.from(new Set([...(nextAutoMeta.appliedKeys || []), ...(npRes.appliedKeys || [])]));
    nextAutoMeta.appliedOpIds = Array.from(new Set([...(nextAutoMeta.appliedOpIds || []), ...(npRes.appliedOpIds || [])]));
    state.auto_applied_patches[nextStepNum] = nextAutoMeta;
    nextPatchNotice = `\n- Applied Pre-Compiled Patches (Step ${nextStepNum}): ${npRes.applied} slice(s)`;
  }
  return { block: null, nextPatchNotice };
}

function advanceBatchExecutionNextStep(args, entry, state, stepNum, ctx, deps) {
  const nextStepNum = state.next_step || (stepNum + 1);
  const nextOps = (state.plan && state.plan.anir_ops_by_step && state.plan.anir_ops_by_step[nextStepNum]) || [];
  backupStepTargetFiles(entry.workspaceRoot, nextStepNum, nextOps, state.plan && state.plan.compiled_patches, { laneId: entry.laneId });
  try {
    const nextSnapTargets = extractStepTargetRelPaths(nextOps, state.plan && state.plan.compiled_patches, nextStepNum);
    pgDb.captureStepSnapshotsToSqlite(entry.workspaceRoot, nextStepNum, nextSnapTargets, { preserveExisting: true, waveNum: ctx.activeWaveNum, laneId: entry.laneId });
  } catch (snapErr) { void snapErr; }
  if (!state.auto_applied_patches || typeof state.auto_applied_patches !== 'object') state.auto_applied_patches = {};
  const nextAutoMeta = state.auto_applied_patches[nextStepNum] || { appliedKeys: [], appliedOpIds: [] };
  const patchRes = applyNextStepCompiledPatches(args, entry, state, nextStepNum, nextAutoMeta);
  if (patchRes.block) return { block: patchRes.block };
  deps.saveWorkspaceState(entry);

  const nextPatchesMeta = (state.plan && Array.isArray(state.plan.compiled_patches))
    ? state.plan.compiled_patches.filter(p => p.stepNum === nextStepNum)
    : [];
  const { remainingOps: remNextOps, dedupBanner: nextDedupBanner } = deduplicateStepOpsWithAutoApplied(nextOps, nextAutoMeta.appliedOpIds || [], nextPatchesMeta);
  const nextDedupLine = nextDedupBanner ? `\n${nextDedupBanner}` : '';
  const allNextOpsAutoApplied = Boolean(nextOps.length > 0 && remNextOps.length === 0 && (nextAutoMeta.appliedOpIds || []).length > 0);
  const nextAllOpsLine = allNextOpsAutoApplied ? `\n[ALL_OPS_AUTO_APPLIED | CALL_STEP_COMPLETE_DIRECTLY]` : '';
  const nextOpsBlock = remNextOps.length > 0 ? `\n[NEXT_STEP_${nextStepNum}_OPS]:\n` + remNextOps.join('\n') : '';
  if (!(entry.sentSliceHashes instanceof Set)) entry.sentSliceHashes = new Set();
  const nextOpLineRanges = buildDeclaredStepOpLineRanges(state.plan, nextStepNum, nextAutoMeta.appliedOpIds || []);
  const nextDirectiveBlock = formatStepDirectiveBlock(state.plan, nextStepNum);
  const nextStepMicroBanner = resolveStepMicroBanner(entry.workspaceRoot, nextStepNum, state);
  const badgeMatch = String(ctx.outputText || '').match(/\[TRUTH_ATTESTATION:[^\]]*\breceipt=([^\]\s|]+)/);
  const receiptBadge = badgeMatch ? badgeMatch[1] : 'NONE';
  const sig8 = String((ctx.activeReceipt && ctx.activeReceipt.receipt_sig) || 'none').slice(0, 8);
  const receiptTag = receiptBadge.startsWith('INVALID_SIG:')
    ? `INVALID_SIG:${sig8}`
    : (receiptBadge.startsWith('STALE(') ? `STALE:${sig8}` : (receiptBadge.startsWith('FAIL:') ? `FAIL:${sig8}` : sig8));
  const tree8 = String(ctx.currHash || '').slice(0, 8);
  const head = `[OK: S${stepNum}/${ctx.plannedSteps.length} | tree=${tree8} | receipt=${receiptTag} | next=S${nextStepNum}]\n`;
  const fixedLoopText = `[LOOP] Continuing BATCH_EXECUTION mode.${patchRes.nextPatchNotice}${nextDedupLine}${nextAllOpsLine}${nextOpsBlock}${nextDirectiveBlock}${nextStepMicroBanner}`;
  const stepByteHeadroom = 8192 - Buffer.byteLength(head + fixedLoopText, 'utf8') - 256;
  const nextPreCached = stepByteHeadroom >= 1024
    ? preLoadDiskTargets(remNextOps, entry.workspaceRoot, ctx.activeProfile || 'helium', {
      includeNextContext: args.include_next_context !== false,
      maxBytes: Math.min(7168, stepByteHeadroom),
      sentSliceHashes: entry.sentSliceHashes,
      sliceCacheAdapter: deps.createSliceCacheAdapter(entry.workspaceRoot, state),
      opLineRanges: nextOpLineRanges
    })
    : '';
  const emittedSliceReady = (nextPreCached && !allNextOpsAutoApplied) ? '\n[SLICE_READY: USE_TARGET_SLICE_FIRST]' : '';
  return { block: null, outputText: `${head}[LOOP] Continuing BATCH_EXECUTION mode.${patchRes.nextPatchNotice}${nextDedupLine}${nextAllOpsLine}${nextOpsBlock}${nextPreCached}${emittedSliceReady}${nextDirectiveBlock}${nextStepMicroBanner}` };
}

function resolveXplanTargetModel(state, ctx) {
  const waves = (state && state.wave_program && Array.isArray(state.wave_program.waves))
    ? state.wave_program.waves
    : (Array.isArray(state && state.wave_queue) ? state.wave_queue : []);
  const waveCount = Number.isFinite(Number(ctx && ctx.waveCount))
    ? Number(ctx.waveCount)
    : (waves.length > 0 ? waves.length : (Number(ctx && ctx.activeWaveNum) || 1));
  let layerCount = Number.isFinite(Number(ctx && ctx.layerCount)) ? Number(ctx.layerCount) : 0;
  if (layerCount <= 0) {
    const layers = new Set();
    const opsByStep = (state && state.plan && state.plan.anir_ops_by_step) || {};
    for (const stepOps of Object.values(opsByStep)) {
      for (const rel of extractStepTargetRelPaths(Array.isArray(stepOps) ? stepOps : [], null, 0)) {
        const seg = String(rel || '').replace(/\\/g, '/').split('/')[0];
        if (seg) layers.add(seg.toLowerCase());
      }
    }
    layerCount = layers.size || 1;
  }
  const reasons = (ctx && ctx.xplanVerdict && Array.isArray(ctx.xplanVerdict.reasons)) ? ctx.xplanVerdict.reasons : [];
  const highRiskDomain = Boolean(
    (ctx && ctx.highRiskDomain === true)
    || reasons.some((r) => /HIGH_RISK|SECURITY|AUTH|CRYPTO|LICENSE|SCHEMA|MIGRATION/i.test(String(r)))
  );
  const activeWaveNum = Number(
    (ctx && ctx.activeWaveNum)
    || (state && state.wave_program && state.wave_program.active_wave)
    || (state && state.plan && state.plan.wave_num)
    || 0
  );
  const activeWave = waves.find((w) => w && activeWaveNum > 0 && Number(w.wave_num) === activeWaveNum)
    || waves.find((w) => w && w.status === 'ACTIVE')
    || null;
  const xplanPass = (ctx && ctx.xplanPass !== null && ctx.xplanPass !== undefined && ctx.xplanPass !== '' && Number.isFinite(Number(ctx.xplanPass)))
    ? Number(ctx.xplanPass)
    : Number((activeWave && (activeWave.remediation_pass_count ?? activeWave.pass)) || (state && state.xplan_pass) || 0);
  const rec = evaluatePlannerComplexityRubric({ waveCount, layerCount, highRiskDomain, xplanPass });
  return rec && rec.recommendedModel ? rec.recommendedModel : 'Gemini 4 Neon (High)';
}

function stageBoundaryBannerSafe(deps, entry, state, boundaryCtx) {
  try {
    if (!deps || typeof deps.autoStageBoundaryHandoff !== 'function') return '';
    const res = deps.autoStageBoundaryHandoff(entry, state, boundaryCtx);
    return (res && typeof res.banner === 'string') ? res.banner : '';
  } catch (err) {
    void err;
    return '';
  }
}

function finaliseStepStageTransition(args, entry, state, stepNum, ctx, deps) {
  if (state.execution_mode === 'STEP_BY_STEP' || state.execution_mode === 'DB_HOTFIX_FAST_PATH' || state.execution_mode === 'QUICK_FIX_FAST_PATH') {
    const isFp = state.execution_mode === 'DB_HOTFIX_FAST_PATH' || state.execution_mode === 'QUICK_FIX_FAST_PATH';
    const outFp = finaliseStepByStepOrFastPath(args, entry, state, ctx, deps);
    const bBanner = isFp ? '' : stageBoundaryBannerSafe(deps, entry, state, {
      boundary: ctx.allPlannedStepsDone ? 'GOAL_ACHIEVED' : 'STEP_RATCHET',
      nextStepNum: state.next_step,
      nextTier: state.next_step_model
    });
    return { block: null, outputText: `${outFp}${bBanner}` };
  }
  const activeModel = (ctx.stepTelemetry && ctx.stepTelemetry.rawLabel) || 'current';
  const uatProfile = resolveWsUatProfile(ctx.wsDefForStep);
  const completedCount = ctx.completedList.filter(s => s.status !== 'FAILED').length;
  if (ctx.allPlannedStepsDone) {
    const xGateDec = ctx.xplanVerdict ? ctx.xplanVerdict.decision : 'SKIP_SAFE';
    const xplanTargetModel = resolveXplanTargetModel(state, ctx);
    state.stage = 'STAGE_1_DISCUSSION';
    deps.setWorkflowPhase(state, xGateDec === 'RUN_XPLAN' ? 'AWAITING_XPLAN' : 'XPLAN_PASSED');
    state.allowed_steps = 0;
    state.execution_mode = null;
    deps.saveWorkspaceState(entry);
    const gBanner = stageBoundaryBannerSafe(deps, entry, state, {
      boundary: 'GOAL_ACHIEVED',
      nextTier: xplanTargetModel.includes('Carbon') ? 'CARBON_HIGH' : 'NEON_HIGH',
      targetModel: xplanTargetModel
    });
    const out = `${ctx.outputText}\n[GOAL ACHIEVED] ${completedCount}/${ctx.plannedSteps.length} steps complete -> STAGE_1_DISCUSSION.\n[ENCYCLOPEDIA_COMPOUND: workbench_encyclopedia_learn if reusable pattern.]${ctx.defectFinalLine}${ctx.postSprintResetBanner}${ctx.waveArchiveBanner}${ctx.xplanGateBanner}${gBanner}${formatOperatorOptionsFooter({ stage: 'STAGE_1_DISCUSSION', workflowPhase: state.workflow_phase, compact: true, workspaceRoot: entry.workspaceRoot, activeModel, targetModel: xplanTargetModel, isPostSprint: true, xplanGate: xGateDec, effectiveBytes: ctx.stepBloat.effectiveBytes, uatProfile })}`;
    return { block: null, outputText: out };
  }
  if (state.execution_mode === 'BOUNDED_SPRINT' && state.executed_steps >= state.allowed_steps) {
    state.stage = 'STAGE_1_DISCUSSION';
    deps.setWorkflowPhase(state, 'EXECUTING');
    state.allowed_steps = 0;
    state.execution_mode = null;
    deps.saveWorkspaceState(entry);
    const bBanner = stageBoundaryBannerSafe(deps, entry, state, {
      boundary: 'PAUSE_SPRINT_NOW',
      nextStepNum: state.next_step,
      nextTier: state.next_step_model
    });
    const boundedMeta = MODEL_TIER_DROPDOWN_MAP[state.next_step_model || 'HELIUM_HIGH'] || MODEL_TIER_DROPDOWN_MAP.HELIUM_HIGH;
    const out = `${ctx.outputText}\n[LOCKED] **SPRINT BOUNDARY REACHED** (${state.executed_steps} steps) -> STAGE_1_DISCUSSION | CMD=go/go <N>/go all.${ctx.phaseSwitchDirective}${bBanner}${formatOperatorOptionsFooter({ stage: 'STAGE_1_DISCUSSION', workflowPhase: 'EXECUTING', compact: true, workspaceRoot: entry.workspaceRoot, activeModel, targetModel: boundedMeta.primaryDropdown, hasRemainingSteps: true, effectiveBytes: ctx.stepBloat.effectiveBytes })}`;
    return { block: null, outputText: out };
  }
  if (ctx.hasPhaseTransition) {
    state.stage = 'STAGE_1_DISCUSSION';
    deps.setWorkflowPhase(state, 'CROSS_FAMILY_PAUSE');
    state.allowed_steps = 0;
    deps.saveWorkspaceState(entry);
    const cBanner = stageBoundaryBannerSafe(deps, entry, state, {
      boundary: 'CROSS_FAMILY_PAUSE',
      nextStepNum: ctx.nextStepNumVal,
      nextTier: ctx.nextTier
    });
    const pauseLabel = ctx.isCrossFamilyTransition ? 'CROSS-FAMILY MODEL SWITCH PAUSE' : 'MODEL EFFORT TRANSITION PAUSE';
    const out = `${ctx.outputText}\n[LOCKED] **${pauseLabel}** (${ctx.currentTier} -> ${ctx.nextTier}).${ctx.phaseSwitchDirective}\nSwitch to "${ctx.nextTierMeta.primaryDropdown}", then "sprint"/"go" for S${ctx.nextStepNumVal}.${cBanner}${formatOperatorOptionsFooter({ stage: 'STAGE_1_DISCUSSION', workflowPhase: 'CROSS_FAMILY_PAUSE', compact: true, workspaceRoot: entry.workspaceRoot, activeModel, targetModel: ctx.nextTierMeta.primaryDropdown, isCrossFamilyPause: true, nextDropdown: ctx.nextTierMeta.primaryDropdown, effectiveBytes: ctx.stepBloat.effectiveBytes })}`;
    return { block: null, outputText: out };
  }
  return advanceBatchExecutionNextStep(args, entry, state, stepNum, ctx, deps);
}

module.exports = {
  stageBoundaryBannerSafe,
  finaliseStepStageTransition
};
