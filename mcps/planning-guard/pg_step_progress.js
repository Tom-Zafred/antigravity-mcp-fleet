'use strict';

/**
 * planning-guard v7.0.1 - Step Progress, Transition & Context HUD Banners (pg_step_progress.js)
 * Architecture: Flat 185-File Acyclic DAG (imports only ./pg_state, ./pg_telemetry, ./pg_step_helpers)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const {
  CONTEXT_RADAR_PAUSE_BYTES,
  CONTEXT_RADAR_WARN_BYTES,
  HEAVY_HELIUM_UPSHIFT_BYTES,
  HEAVY_HYDROGEN_UPSHIFT_BYTES,
  MODEL_TIER_DROPDOWN_MAP,
  NEON_CONTEXT_RADAR_WARN_BYTES,
  snapshotStepTargetFiles,
  snapshotWorkspaceCodeStatus,
  syncPlanMarkdownStep,
  verifyReceiptSignature
} = require('./pg_state');
const {
  classifyStepModelTier,
  detectModelTelemetryFromTranscript,
  resolveLiveOrExplicitTranscript,
  scanTranscriptBloatTelemetry
} = require('./pg_telemetry');
const { clearStepGateBlocks } = require('./pg_step_helpers');

function applyBatchStepCompletions(state, batchSteps, ctx) {
  const completedList = state.completed_steps || [];
  let isDuplicateCompletion = false;
  for (const sNum of batchSteps) {
    const existingIdx = completedList.findIndex(s => s.step === sNum);
    if (existingIdx !== -1) {
      if (completedList[existingIdx].status === 'COMPLETED') {
        isDuplicateCompletion = true;
        completedList[existingIdx].summary = ctx.summary;
        if (ctx.verificationProof) completedList[existingIdx].verification_proof = ctx.verificationProof;
        completedList[existingIdx].completed_at = new Date().toISOString();
      } else {
        completedList[existingIdx] = {
          step: sNum,
          summary: ctx.summary,
          status: 'COMPLETED',
          verification_proof: ctx.verificationProof,
          previous_failures: (completedList[existingIdx].previous_failures || 0) + 1,
          completed_at: new Date().toISOString()
        };
        state.executed_steps = (state.executed_steps || 0) + 1;
      }
    } else {
      state.executed_steps = (state.executed_steps || 0) + 1;
      completedList.push({
        step: sNum,
        summary: ctx.summary,
        status: 'COMPLETED',
        verification_proof: ctx.verificationProof,
        completed_at: new Date().toISOString()
      });
    }
    if (state.plan && state.plan.plan_path) syncPlanMarkdownStep(state.plan.plan_path, sNum, 'EXECUTED');
  }
  for (const sNum of batchSteps) clearStepGateBlocks(state, sNum);
  state.completed_steps = completedList;
  return { completedList, isDuplicateCompletion };
}

function recordCompletedStepsAndSnapshots(args, entry, state, batchSteps, stepNum, ctx, deps) {
  const { completedList, isDuplicateCompletion } = applyBatchStepCompletions(state, batchSteps, ctx);
  const plannedSteps = (state.plan && Array.isArray(state.plan.steps)) ? state.plan.steps : [];
  const completedCount = completedList.filter(s => s.status !== 'FAILED').length;
  const allPlannedStepsDone = plannedSteps.length > 0 && completedCount >= plannedSteps.length;
  const stepLabel = batchSteps.length > 1 ? `Steps ${batchSteps.join(', ')}` : `Step ${stepNum}`;
  let receiptBadge = 'NONE';
  if (ctx.activeReceipt) {
    const sigOk = verifyReceiptSignature(ctx.receiptKey, ctx.activeReceipt);
    const treeOk = !ctx.activeReceipt.working_tree_hash || ctx.currHash === 'untracked' || ctx.acceptedReceiptHashes.has(ctx.activeReceipt.working_tree_hash);
    if (!sigOk) receiptBadge = `INVALID_SIG:${ctx.activeReceipt.receipt_sig || 'none'}`;
    else if (!treeOk) receiptBadge = `STALE(${ctx.activeReceipt.working_tree_hash}):${ctx.activeReceipt.receipt_sig || 'v1'}`;
    else receiptBadge = `${ctx.activeReceipt.status}:${ctx.activeReceipt.receipt_sig || 'v1'}`;
  }
  const outputText = `[OK] **${stepLabel} Completed**${isDuplicateCompletion ? ' [IDEMPOTENT UPDATE]' : ''}: ${ctx.summary}\n[TRUTH_ATTESTATION: tree=${ctx.currHash} | modified_targets=${ctx.modifiedTargetCount} | receipt=${receiptBadge}]${ctx.verifyReceiptLine}${ctx.dbHotfixNotice}\n`;
  if (ctx.currHash && ctx.currHash !== 'untracked') {
    state.working_tree_hash = ctx.currHash;
    if (state.plan) state.plan.working_tree_hash = ctx.currHash;
  }
  const stepTPath = ctx.subagentTPath || resolveLiveOrExplicitTranscript(args, entry.workspaceRoot, state && state.plan && state.plan.plan_path);
  const detectedStepTel = (stepTPath && stepTPath === ctx.subagentTPath && ctx.detectedSubTel)
    ? ctx.detectedSubTel
    : detectModelTelemetryFromTranscript(stepTPath);
  const stepTelemetry = (detectedStepTel && detectedStepTel.modelFamily !== 'unknown')
    ? detectedStepTel
    : (state.approved_executor_model || detectedStepTel);
  const stepBloat = scanTranscriptBloatTelemetry(stepTPath);
  if (state.step_fail_counts && state.step_fail_counts[stepNum]) delete state.step_fail_counts[stepNum];

  const activeProfile = (state.plan && state.plan.executor_profile) || 'helium';
  const remainingCount = plannedSteps.length > completedCount ? (plannedSteps.length - completedCount) : 0;
  if (allPlannedStepsDone) {
    state.next_step = null;
    state.next_step_model = null;
  } else if (remainingCount > 0) {
    const upcomingStepNum = Math.min(plannedSteps.length, deps.findLowestUncompletedStepNum(plannedSteps, completedList));
    const upcomingOps = (state.plan && state.plan.anir_ops_by_step && state.plan.anir_ops_by_step[upcomingStepNum]) || [];
    const refreshedBaseline = snapshotStepTargetFiles(entry.workspaceRoot, upcomingOps);
    const refreshedScopeBaseline = snapshotWorkspaceCodeStatus(entry.workspaceRoot);
    if (!state.step_file_baselines) state.step_file_baselines = {};
    state.step_file_baselines[upcomingStepNum] = refreshedBaseline;
    if (!state.step_scope_baselines) state.step_scope_baselines = {};
    state.step_scope_baselines[upcomingStepNum] = refreshedScopeBaseline;
    if (state.cplan_file_baselines) state.cplan_file_baselines[upcomingStepNum] = refreshedBaseline;
    const upcomingEscalated = state.step_fail_counts && state.step_fail_counts[upcomingStepNum];
    state.next_step = upcomingStepNum;
    state.next_step_model = (upcomingEscalated && upcomingEscalated.escalated_tier) || classifyStepModelTier(plannedSteps[upcomingStepNum - 1] || '', activeProfile);
  }
  const currentTier = classifyStepModelTier(plannedSteps[stepNum - 1] || '', activeProfile);
  return { completedList, plannedSteps, allPlannedStepsDone, outputText, stepTPath, stepTelemetry, stepBloat, activeProfile, currentTier };
}

function buildStepTransitionBanners(state, stepNum, plannedSteps, allPlannedStepsDone, stepTelemetry, stepBloat, activeProfile, currentTier) {
  const postSprintResetBanner = (allPlannedStepsDone && (stepTelemetry.isHelium || stepTelemetry.isHydrogen || stepTelemetry.isNeon || stepTelemetry.isRetiredModel))
    ? (stepBloat.effectiveBytes >= (HEAVY_HELIUM_UPSHIFT_BYTES || HEAVY_HYDROGEN_UPSHIFT_BYTES)
      ? `\n[POST_SPRINT_DROPDOWN_RESET | UP:MIGRATE]: Blueprint finished on "${stepTelemetry.rawLabel}" at ${Math.round(stepBloat.effectiveBytes / 1024)} KB (>= 160 KB upshift shield). Start a fresh chat or run "/migrate" BEFORE switching back to "Gemini 4 Neon (High)".\n[SWITCH TO: Gemini 4 Neon (High)]`
      : (stepTelemetry.isNeon && stepTelemetry.effortTier !== 'xhigh'
        ? `\n[POST_SPRINT_STATUS: READY]: Blueprint finished on "${stepTelemetry.rawLabel}" (${Math.round(stepBloat.effectiveBytes / 1024)} KB < 160 KB). STAY on "Gemini 4 Neon (High)" (zero dropdown reset needed before the next Stage 1 task).`
        : `\n[POST_SPRINT_DROPDOWN_RESET]: Blueprint finished on "${stepTelemetry.rawLabel}". Reset model dropdown to "Gemini 4 Neon (High)" before the next Stage 1 task.\n[SWITCH TO: Gemini 4 Neon (High)]`))
    : '';
  const nextStepNumVal = state.next_step || (stepNum + 1);
  const nextStepText = (!allPlannedStepsDone && nextStepNumVal <= plannedSteps.length) ? (plannedSteps[nextStepNumVal - 1] || '') : '';
  const nextTier = (!allPlannedStepsDone && nextStepText) ? (state.next_step_model || classifyStepModelTier(nextStepText, activeProfile)) : null;
  const hasPhaseTransition = Boolean(!allPlannedStepsDone && nextTier && currentTier !== nextTier);
  const isCrossFamilyTransition = Boolean(hasPhaseTransition && ((currentTier === 'NEON_HIGH') !== (nextTier === 'NEON_HIGH')));
  const nextTierMeta = nextTier ? (MODEL_TIER_DROPDOWN_MAP[nextTier] || MODEL_TIER_DROPDOWN_MAP.HELIUM_HIGH) : null;
  const phaseSwitchDirective = hasPhaseTransition && nextTierMeta
    ? `\n[PHASE_MODEL_SWITCH_DIRECTIVE: REQUIRED | Step ${nextStepNumVal} transitions ${currentTier} -> ${nextTier}. Switch model dropdown to "${nextTierMeta.primaryDropdown}" before executing Step ${nextStepNumVal}.]`
    : '';
  return { postSprintResetBanner, phaseSwitchDirective, nextStepNumVal, nextTier, hasPhaseTransition, isCrossFamilyTransition, nextTierMeta };
}

function resolveStepTokLimits(stepTelemetry, activeProfile, currentTier) {
  const tel = stepTelemetry || {};
  if (tel.isNeon) {
    return tel.effortTier === 'xhigh'
      ? { code: 'N4X', warnTokens: 120000, ceilTokens: 160000, radarWarnPct: 75 }
      : { code: 'N4H', warnTokens: 155000, ceilTokens: 180000, radarWarnPct: 88 };
  }
  if (tel.isCarbon) {
    return tel.effortTier === 'medium'
      ? { code: 'C4M', warnTokens: 130000, ceilTokens: 170000, radarWarnPct: 76 }
      : { code: 'C4H', warnTokens: 130000, ceilTokens: 170000, radarWarnPct: 76 };
  }
  if (tel.isHelium) {
    return tel.effortTier === 'xhigh'
      ? { code: 'HE4X', warnTokens: 180000, ceilTokens: 220000, radarWarnPct: 85 }
      : { code: 'HE4H', warnTokens: 190000, ceilTokens: 230000, radarWarnPct: 85 };
  }
  if (activeProfile === 'neon_high' || currentTier === 'NEON_HIGH') {
    return { code: 'N4H', warnTokens: 155000, ceilTokens: 180000, radarWarnPct: 88 };
  }
  if (activeProfile === 'helium_xhigh' || currentTier === 'HELIUM_XHIGH') {
    return { code: 'HE4X', warnTokens: 180000, ceilTokens: 220000, radarWarnPct: 85 };
  }
  return { code: 'HE4H', warnTokens: 190000, ceilTokens: 230000, radarWarnPct: 85 };
}

function appendStepContextHudBanners(outputText, stepTelemetry, stepBloat, activeProfile, currentTier) {
  let out = String(outputText || '');
  const radarBytes = (stepBloat && typeof stepBloat.effectiveBytes === 'number') ? stepBloat.effectiveBytes : 0;
  const livePromptTokens = Number((stepBloat && stepBloat.livePromptTokens) || 0);
  const tokLimits = resolveStepTokLimits(stepTelemetry, activeProfile, currentTier);
  const isNeonRadarStep = (activeProfile === 'neon_high' || currentTier === 'NEON_HIGH' || tokLimits.code === 'N4H' || tokLimits.code === 'N4X');
  const effectiveWarnBytes = isNeonRadarStep ? NEON_CONTEXT_RADAR_WARN_BYTES : CONTEXT_RADAR_WARN_BYTES;
  const hasLiveTok = (livePromptTokens > 0 && tokLimits.ceilTokens > 0);
  const liveK = Math.round(livePromptTokens / 1000);
  const ceilK = Math.round(tokLimits.ceilTokens / 1000);
  const tokPct = hasLiveTok ? Math.round((livePromptTokens / tokLimits.ceilTokens) * 100) : 0;
  if (livePromptTokens >= tokLimits.warnTokens) {
    const tokState = livePromptTokens >= tokLimits.ceilTokens ? 'PAUSE_NOW' : 'WARN';
    out += `\n[TOK_HUD: ${liveK}K/${ceilK}K (${tokPct}%) | ${tokState}]`;
  }
  if (hasLiveTok) {
    if (livePromptTokens >= tokLimits.ceilTokens) {
      out += `\n[CONTEXT_RADAR: PAUSE_SPRINT_NOW | PCT=${tokPct}%>=100% | TOK=${liveK}K/${ceilK}K | Recommend /migrate -> /resume before continuing next step to prevent context compaction.]`;
    } else if (tokPct >= tokLimits.radarWarnPct) {
      out += `\n[CONTEXT_RADAR: WARN | PCT=${tokPct}%>=${tokLimits.radarWarnPct}% | TOK=${liveK}K/${ceilK}K | Approaching compaction zone; plan /migrate at next clean boundary.]`;
    }
  } else if (radarBytes >= CONTEXT_RADAR_PAUSE_BYTES) {
    out += `\n[CONTEXT_RADAR: PAUSE_SPRINT_NOW | KB=${Math.round(radarBytes / 1024)}>=${Math.round(CONTEXT_RADAR_PAUSE_BYTES / 1024)} | Recommend /migrate -> /resume before continuing next step to prevent context compaction.]`;
  } else if (radarBytes >= effectiveWarnBytes) {
    out += `\n[CONTEXT_RADAR: WARN | KB=${Math.round(radarBytes / 1024)}>=${Math.round(effectiveWarnBytes / 1024)} | Approaching compaction zone; plan /migrate at next clean boundary.]`;
  }
  if (stepBloat && Number(stepBloat.recentEofCount || 0) >= 2) {
    out += `\n[API_EOF_STORM: COUNT=${Number(stepBloat.recentEofCount)} | Split edits to <=2/turn, switch to Helium or /migrate -> /resume]`;
  }
  return out;
}

module.exports = {
  recordCompletedStepsAndSnapshots,
  buildStepTransitionBanners,
  appendStepContextHudBanners
};
