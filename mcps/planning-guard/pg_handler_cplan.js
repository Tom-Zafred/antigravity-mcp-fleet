'use strict';

/**
 * planning-guard v7.0.1 - L3 CPLAN & Draft Staging Facade Module (pg_handler_cplan.js)
 * Architecture: Flat 185-File Acyclic DAG (imports strictly 10 active ./pg_cplan_*.js modules)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const {
  normaliseStructuredStepItem,
  formatStepItemDisplayText,
  normaliseIrOpsBritishEnglish,
  mergeStepDepsPayload,
  mergeWorkspaceDefaultsPayload,
  readWsDefaultOpt,
  normaliseShiftLeftExemptList,
  mergeStepListPreservingIndices,
  extractOpPatchFields,
  mergeOpPatchFields,
  findOpIndexByIdInDraftOps,
  extractStructuredStepsFromLockedPlan
} = require('./pg_cplan_norm');
const {
  validatePatchOpEagerly,
  validateFastPathModelGate,
  validateNeonProfileIntentGate
} = require('./pg_cplan_patch_validate');
const {
  validateCplanEntryGates,
  enforceConcurrentLaneOwnership,
  validatePlanGroundingAndDelegation
} = require('./pg_cplan_guards');
const { handleCplanDraftMode } = require('./pg_cplan_drafts');
const {
  preparePlanContentAndCompile,
  extractPlanStepsAndProfile,
  resolveEffectiveBlastRadiusAndFastLane,
  checkCplanTargetFileConflicts,
  assertPlanArtifactPathAllowed,
  resolveProgramsBaseDir
} = require('./pg_cplan_compile');
const { runCplanPreflightAndAutoVerify } = require('./pg_cplan_preflight');
const {
  archiveSupersededActivePlan,
  resetOrPreserveCplanProgress,
  snapshotCplanFileBaselines,
  applyFileHotspotRiskEscalation,
  unifyOrAdviseMixedEffort
} = require('./pg_cplan_state_prep');
const {
  syncCplanWaveProgram,
  formatAutoCcplanBanner,
  commitLockedCplanState
} = require('./pg_cplan_wave_state');
const { syncCplanToSqliteAndEnrich } = require('./pg_cplan_sqlite_sync');
const { buildCplanResponseText } = require('./pg_cplan_response');

function stageCplanBoundaryHandoff(safeDeps, entry, state, compiled, incomingConvId, nextStepIdx, nextStepTier, stayWarm = false) {
  if (typeof safeDeps.autoStageBoundaryHandoff !== 'function') return '';
  try {
    const hs = safeDeps.autoStageBoundaryHandoff(entry, state, {
      boundary: 'CPLAN_LOCKED',
      feature: compiled.featureTitle,
      conversationId: incomingConvId,
      nextStepNum: nextStepIdx + 1,
      nextTier: nextStepTier,
      stayWarm: stayWarm === true
    });
    return (hs && typeof hs.banner === 'string') ? hs.banner : '';
  } catch (hsErr) { void hsErr; return ''; }
}

function handleCplan(args, entry, state, deps) {
  const safeDeps = (deps && typeof deps === 'object') ? deps : {};
  const gate = validateCplanEntryGates(args, entry, safeDeps.assertKernelTriggersIntact);
  if (!gate.ok) return gate.errorResult;
  const { cplanMode, initialExplicitPath, cplanTPath, cplanTelemetry } = gate;
  const own = enforceConcurrentLaneOwnership(args, entry, state, initialExplicitPath, cplanTPath);
  if (!own.ok) return own.errorResult;
  entry = own.entry; state = own.state;
  const { incomingConvId, activeOwnerConvId, concurrentTakeoverBanner } = own;
  const draftRes = handleCplanDraftMode(cplanMode, args, entry, state, {
    incomingConvId, concurrentTakeoverBanner, formatLaneSummaryLine: safeDeps.formatLaneSummaryLine
  });
  if (draftRes.done) return draftRes.result;
  const { effectiveArgs, committedFromDraft, committedDraftMeta, patchedLockedPlan } = draftRes;
  const compiled = preparePlanContentAndCompile(effectiveArgs, entry, state, { committedFromDraft, patchedLockedPlan });
  if (compiled.pathBlockedError) {
    return { isError: true, content: [{ type: 'text', text: `[BLOCKED] **PATH_TRAVERSAL_BLOCKED**: ${compiled.pathBlockedError}` }] };
  }
  const progBaseDir = resolveProgramsBaseDir({});
  const progOpts = progBaseDir ? { extraRoots: [progBaseDir] } : {};
  if (effectiveArgs.program_md_path !== undefined && effectiveArgs.program_md_path !== null && String(effectiveArgs.program_md_path).trim() !== '') {
    const pmChk = assertPlanArtifactPathAllowed(String(effectiveArgs.program_md_path), entry.workspaceRoot, progOpts);
    if (!pmChk.ok) {
      return { isError: true, content: [{ type: 'text', text: `[BLOCKED] **PATH_TRAVERSAL_BLOCKED**: ${pmChk.error}` }] };
    }
  }
  const extracted = extractPlanStepsAndProfile(compiled.planPath, entry, effectiveArgs, compiled);
  const { diskPlanFile, planDiskText } = extracted;
  const metaProgMdMatch = String(planDiskText || '').match(/\[META:[^\]]*\bPROGRAM_MD\s*:=\s*([^|\]]+)/i);
  if (metaProgMdMatch && metaProgMdMatch[1] && String(metaProgMdMatch[1]).trim()) {
    const mpChk = assertPlanArtifactPathAllowed(String(metaProgMdMatch[1]).trim(), entry.workspaceRoot, progOpts);
    if (!mpChk.ok) {
      return { isError: true, content: [{ type: 'text', text: `[BLOCKED] **PATH_TRAVERSAL_BLOCKED**: ${mpChk.error}` }] };
    }
  }
  const neonGate = validateNeonProfileIntentGate({
    profile: extracted.profile, args: effectiveArgs, state, steps: extracted.steps,
    diskPlanFile, planDiskText, workspaceRoot: entry.workspaceRoot,
    incomingConvId, activeOwnerConvId, committedFromDraft, committedDraftMeta, cplanTPath
  });
  if (!neonGate.ok) return neonGate.errorResult;
  const groundGate = validatePlanGroundingAndDelegation(effectiveArgs, compiled.featureTitle, compiled.planPath, extracted.steps);
  if (!groundGate.ok) return groundGate.errorResult;
  const { planNonce } = groundGate;
  const isSameFeatureRefinement = effectiveArgs.preserve_progress === true;
  const pfRes = runCplanPreflightAndAutoVerify({
    ...compiled, args: effectiveArgs, entry, state, steps: extracted.steps, profile: extracted.profile,
    diskPlanFile, planDiskText, cplanMode, committedFromDraft, committedDraftMeta, deps: safeDeps
  });
  if (!pfRes.ok) return pfRes.errorResult;
  const blastRes = resolveEffectiveBlastRadiusAndFastLane(effectiveArgs, entry, {
    harvestedFiles: pfRes.harvestedFiles, preflight: pfRes.preflight, normalisedIrOpsInput: compiled.normalisedIrOpsInput,
    steps: extracted.steps, profile: extracted.profile, structuredStepsInput: compiled.structuredStepsInput,
    extractTargetFilesForStep: safeDeps.extractTargetFilesForStep
  });
  const conflictRes = checkCplanTargetFileConflicts(entry, blastRes.effectiveAffectedFiles, safeDeps.formatTargetFileConflictError);
  if (!conflictRes.ok) return conflictRes.errorResult;
  const supersededArchiveBanner = archiveSupersededActivePlan(effectiveArgs, entry, state, isSameFeatureRefinement, safeDeps.buildWaveKpiMetricsPayload);
  const priors = resetOrPreserveCplanProgress(state, entry, isSameFeatureRefinement, compiled.planPath, blastRes.effectiveAffectedFiles, effectiveArgs);
  const cplanBaselines = snapshotCplanFileBaselines(entry, pfRes.preflight, isSameFeatureRefinement, priors);
  const riskRes = applyFileHotspotRiskEscalation(blastRes.steps, blastRes.profile, effectiveArgs, entry, pfRes.preflight, blastRes.effectiveAffectedFiles, safeDeps.extractTargetFilesForStep);
  const effortRes = unifyOrAdviseMixedEffort(riskRes.steps, blastRes.profile, riskRes.riskEscalatedSteps, {
    state, preflight: pfRes.preflight, isSmallRemediationFastLane: blastRes.isSmallRemediationFastLane
  });
  const { steps, profile, effortUnifiedBanner, mixedEffortAdvisory, modelPhases, nextStepIdx, nextStepTier } = effortRes;
  const { activeWaveNumForPlan, shouldResetWaves } = syncCplanWaveProgram(state, entry, {
    effectiveAffectedFiles: blastRes.effectiveAffectedFiles, cplanBaselines, setWorkflowPhase: safeDeps.setWorkflowPhase,
    planDiskText, effectiveArgs, featureTitle: compiled.featureTitle, planPath: compiled.planPath, planNonce,
    incomingConvId, harvestedFiles: pfRes.harvestedFiles
  });
  const autoCcplanBanner = formatAutoCcplanBanner(pfRes.autoVer, state, planNonce, safeDeps.setWorkflowPhase);
  const commitRes = commitLockedCplanState({
    ...compiled, entry, state, effectiveArgs, planDiskText, planNonce, profile, steps, modelPhases, nextStepIdx,
    nextStepTier, activeWaveNumForPlan, preflight: pfRes.preflight, incomingConvId, isSameFeatureRefinement, deps: safeDeps
  });
  const sqlitePlanBanner = syncCplanToSqliteAndEnrich({
    ...compiled, ...pfRes, ...commitRes, entry, state, effectiveArgs, args: effectiveArgs, planDiskText, planNonce,
    profile, steps, committedFromDraft, committedDraftMeta, isSmallRemediationFastLane: blastRes.isSmallRemediationFastLane,
    riskEscalatedSteps: riskRes.riskEscalatedSteps, effortUnifiedBanner, activeWaveNumForPlan, shouldResetWaves, deps: safeDeps
  });
  const cplanResponse = buildCplanResponseText({
    ...compiled, ...pfRes, ...commitRes, entry, state, effectiveArgs, modelPhases, nextStepIdx, cplanTelemetry, cplanTPath,
    steps, profile, effectiveAffectedFiles: blastRes.effectiveAffectedFiles, fastLaneBanner: blastRes.fastLaneBanner,
    targetOverlapWarning: conflictRes.targetOverlapWarning, supersededArchiveBanner, autoCcplanBanner, sqlitePlanBanner,
    effortUnifiedBanner, mixedEffortAdvisory, concurrentTakeoverBanner, planNonce, formatLaneSummaryLine: safeDeps.formatLaneSummaryLine
  });
  const stayWarmFlag = Boolean(cplanResponse && cplanResponse._handoffMigrateNeeded === false);
  if (cplanResponse && Object.prototype.hasOwnProperty.call(cplanResponse, '_handoffMigrateNeeded')) {
    delete cplanResponse._handoffMigrateNeeded;
  }
  const handoffBanner = stageCplanBoundaryHandoff(safeDeps, entry, state, compiled, incomingConvId, nextStepIdx, nextStepTier, stayWarmFlag);
  if (handoffBanner && cplanResponse && Array.isArray(cplanResponse.content) && cplanResponse.content[0] && typeof cplanResponse.content[0].text === 'string') {
    cplanResponse.content[0].text += handoffBanner;
  }
  return cplanResponse;
}

function createCplanHandler(deps = {}) {
  const safeDeps = (deps && typeof deps === 'object') ? deps : {};
  return {
    normaliseStructuredStepItem,
    formatStepItemDisplayText,
    normaliseIrOpsBritishEnglish,
    mergeStepDepsPayload,
    mergeWorkspaceDefaultsPayload,
    readWsDefaultOpt,
    normaliseShiftLeftExemptList,
    mergeStepListPreservingIndices,
    extractOpPatchFields,
    mergeOpPatchFields,
    findOpIndexByIdInDraftOps,
    validatePatchOpEagerly,
    extractStructuredStepsFromLockedPlan,
    validateFastPathModelGate,
    handleCplan: (args, entry, state) => handleCplan(args, entry, state, safeDeps)
  };
}

module.exports = {
  createCplanHandler
};
