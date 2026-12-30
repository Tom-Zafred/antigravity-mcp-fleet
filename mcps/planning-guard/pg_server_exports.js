'use strict';

/**
 * planning-guard v7.0.1 - L0 Server Public & Legacy Exports Factory (pg_server_exports.js)
 * Architecture: Flat 185-File Acyclic DAG (L0: zero local imports)
 * Author: Tom Zafred (Biomed Systems Limited)
 * Pure 7-bit ASCII, LF line endings, no BOM.
 */

const PUBLIC_API_EXPORTS = Object.freeze([
  'PUBLIC_API_EXPORTS',
  'RUNTIME_MODULE_FILES',
  'SERVER_VERSION',
  'TOOLS',
  'handleToolCall'
]);

function buildCoreLegacyGetters(ctx) {
  const getPgState = typeof ctx.getPgState === 'function' ? ctx.getPgState : () => ctx.pgState;
  const getPgTelemetry = typeof ctx.getPgTelemetry === 'function' ? ctx.getPgTelemetry : () => ctx.pgTelemetry;
  const getPgCompiler = typeof ctx.getPgCompiler === 'function' ? ctx.getPgCompiler : () => ctx.pgCompiler;
  return {
    ANIR_PLAN_VERSION: () => getPgState().ANIR_PLAN_VERSION,
    BLOAT_THRESHOLD_BYTES: () => getPgState().BLOAT_THRESHOLD_BYTES,
    HEAVY_HELIUM_UPSHIFT_BYTES: () => getPgState().HEAVY_HELIUM_UPSHIFT_BYTES,
    HEAVY_HYDROGEN_UPSHIFT_BYTES: () => getPgState().HEAVY_HYDROGEN_UPSHIFT_BYTES,
    normaliseConfirmationCommand: () => getPgState().normaliseConfirmationCommand,
    normaliseStepNumber: () => getPgState().normaliseStepNumber,
    normaliseStepsArray: () => getPgState().normaliseStepsArray,
    normalisePlanBritishEnglish: () => getPgCompiler().normalisePlanBritishEnglish,
    compilePlanToAnir: () => getPgCompiler().compilePlanToAnir,
    auditBlueprintPreflight: () => getPgCompiler().auditBlueprintPreflight,
    auditTestDiffIntegrity: () => getPgState().auditTestDiffIntegrity,
    snapshotRootEntries: () => getPgState().snapshotRootEntries,
    checkNewRootPollution: () => getPgState().checkNewRootPollution,
    simulateFplanDryRun: () => getPgCompiler().simulateFplanDryRun,
    detectProfileFromPlanContent: () => getPgCompiler().detectProfileFromPlanContent,
    extractStepsFromAnirContent: () => getPgCompiler().extractStepsFromAnirContent,
    detectActiveModelFromTranscript: () => getPgTelemetry().detectActiveModelFromTranscript,
    detectModelTelemetryFromTranscript: () => getPgTelemetry().detectModelTelemetryFromTranscript,
    detectStage1PlannerResearchClone: () => getPgTelemetry().detectStage1PlannerResearchClone,
    detectStage1CarbonResearchClone: () => getPgTelemetry().detectStage1PlannerResearchClone,
    scanTranscriptBloatTelemetry: () => getPgTelemetry().scanTranscriptBloatTelemetry,
    classifyStepModelTier: () => getPgTelemetry().classifyStepModelTier,
    buildModelPhases: () => getPgTelemetry().buildModelPhases,
    evaluatePlannerComplexityRubric: () => getPgTelemetry().evaluatePlannerComplexityRubric,
    evaluatePlannerModelCompatibility: () => getPgTelemetry().evaluatePlannerModelCompatibility,
    evaluateStepModelCompatibility: () => getPgTelemetry().evaluateStepModelCompatibility,
    verifyTranscriptDbErrorSignature: () => getPgTelemetry().verifyTranscriptDbErrorSignature,
    verifyExplicitNeonProfileIntent: () => getPgTelemetry().verifyExplicitNeonProfileIntent,
    verifyQuickFixOperatorIntent: () => getPgTelemetry().verifyQuickFixOperatorIntent,
    auditQuickFixDestructiveGuardrails: () => getPgTelemetry().auditQuickFixDestructiveGuardrails,
    formatOperatorOptionsFooter: () => getPgTelemetry().formatOperatorOptionsFooter,
    normalizeVerifyCmd: () => getPgCompiler().normalizeVerifyCmd,
    EXPLICIT_NEON_PROFILE_REGEX: () => getPgState().EXPLICIT_NEON_PROFILE_REGEX,
    auditDbHotfixDiffGuardrails: () => getPgTelemetry().auditDbHotfixDiffGuardrails,
    formatFlightDeckHud: () => getPgTelemetry().formatFlightDeckHud,
    isSyntheticTestWorkspace: () => getPgState().isSyntheticTestWorkspace,
    resolveLiveOrExplicitTranscript: () => getPgTelemetry().resolveLiveOrExplicitTranscript,
    extractConversationIdFromBrainPath: () => getPgTelemetry().extractConversationIdFromBrainPath,
    resolveIncomingConversationId: () => getPgTelemetry().resolveIncomingConversationId,
    isConversationLineageHandoff: () => getPgTelemetry().isConversationLineageHandoff,
    AWAITING_APPROVAL_GUARD_TTL_MS: () => getPgState().AWAITING_APPROVAL_GUARD_TTL_MS,
    extractModifiedTestFilesFromStatus: () => getPgState().extractModifiedTestFilesFromStatus,
    buildStage1TelemetryAlerts: () => getPgTelemetry().buildStage1TelemetryAlerts,
    isSvnOnlyWorkspace: () => getPgTelemetry().isSvnOnlyWorkspace,
    hasDisallowedSvnSwarmOrWorktreeCall: () => getPgTelemetry().hasDisallowedSvnSwarmOrWorktreeCall,
    preLoadDiskTargets: () => getPgCompiler().preLoadDiskTargets,
    applyCompiledPatches: () => getPgCompiler().applyCompiledPatches,
    deduplicateStepOpsWithAutoApplied: () => getPgCompiler().deduplicateStepOpsWithAutoApplied,
    getStepBackupDir: () => getPgState().getStepBackupDir,
    backupStepTargetFiles: () => getPgState().backupStepTargetFiles,
    restoreStepTargetFiles: () => getPgState().restoreStepTargetFiles,
    clearWorkspaceBackups: () => getPgState().clearWorkspaceBackups,
    resolveSymbolOrTextAnchor: () => getPgCompiler().resolveSymbolOrTextAnchor,
    resolveSymbolAnchor: () => getPgCompiler().resolveSymbolAnchor,
    formatStepDirectiveBlock: () => getPgCompiler().formatStepDirectiveBlock,
    parseMachineAssertionsFromLine: () => getPgCompiler().parseMachineAssertionsFromLine
  };
}

function buildExtendedLegacyGetters(ctx) {
  const getPgState = typeof ctx.getPgState === 'function' ? ctx.getPgState : () => ctx.pgState;
  const getPgTelemetry = typeof ctx.getPgTelemetry === 'function' ? ctx.getPgTelemetry : () => ctx.pgTelemetry;
  const getPgDefects = typeof ctx.getPgDefects === 'function' ? ctx.getPgDefects : () => ctx.pgDefects;
  const getPgVerifier = typeof ctx.getPgVerifier === 'function' ? ctx.getPgVerifier : () => ctx.pgVerifier;
  const getPgDb = typeof ctx.getPgDb === 'function' ? ctx.getPgDb : () => ctx.pgDb;
  const getPgCompiler = typeof ctx.getPgCompiler === 'function' ? ctx.getPgCompiler : () => ctx.pgCompiler;
  const getPgHandlers = typeof ctx.getPgHandlers === 'function' ? ctx.getPgHandlers : () => ctx.pgHandlers;
  return {
    evaluateStepMachineAsserts: () => getPgCompiler().evaluateStepMachineAsserts,
    parseHygieneDirective: () => getPgCompiler().parseHygieneDirective,
    splitAnirSegments: () => getPgCompiler().splitAnirSegments,
    parseSweepDirective: () => getPgCompiler().parseSweepDirective,
    parseNoCollisionDirective: () => getPgCompiler().parseNoCollisionDirective,
    evaluateStepHygieneChecks: () => getPgCompiler().evaluateStepHygieneChecks,
    evaluateStepSweepChecks: () => getPgCompiler().evaluateStepSweepChecks,
    getSprintManifestPath: () => getPgState().getSprintManifestPath,
    readSprintManifest: () => getPgState().readSprintManifest,
    evaluateXplanGate: () => getPgState().evaluateXplanGate,
    queryEncyclopediaKnownTraps: () => getPgCompiler().queryEncyclopediaKnownTraps,
    snapshotWorkspaceCodeStatus: () => getPgState().snapshotWorkspaceCodeStatus,
    checkStepScopeBoundaryFence: () => getPgState().checkStepScopeBoundaryFence,
    detectUnversionedRootFiles: () => getPgState().detectUnversionedRootFiles,
    runAnirV4CcplanLinter: () => getPgCompiler().runAnirV4CcplanLinter,
    stripBlindspotSections: () => getPgCompiler().stripBlindspotSections,
    getSanitisedTreeHash: () => getPgState().getSanitisedTreeHash,
    invalidateTreeHashCache: () => getPgState().invalidateTreeHashCache,
    fileSha256Cache: () => getPgState().fileSha256Cache,
    verifyReceiptSignature: () => getPgState().verifyReceiptSignature,
    snapshotStepTargetFiles: () => getPgState().snapshotStepTargetFiles,
    verifyStepTargetDeltas: () => getPgState().verifyStepTargetDeltas,
    RECEIPTS_FILE: () => getPgState().RECEIPTS_FILE,
    recordDefects: () => getPgDefects().recordDefects,
    listOpenDefects: () => getPgDefects().listOpenDefects,
    resolveDefect: () => getPgDefects().resolveDefect,
    checkMcpProcessStaleness: () => getPgDefects().checkMcpProcessStaleness,
    validatePatchedBuffersSyntax: () => getPgVerifier().validatePatchedBuffersSyntax,
    validateHygieneDirectiveStrict: () => getPgVerifier().validateHygieneDirectiveStrict,
    validateSweepDirectiveStrict: () => getPgVerifier().validateSweepDirectiveStrict,
    verifyBlueprintDeterministic: () => getPgVerifier().verifyBlueprintDeterministic,
    RUNNERS_DIR: () => getPgState().RUNNERS_DIR,
    WAVE_MANIFESTS_DIR: () => getPgState().WAVE_MANIFESTS_DIR,
    QUICK_FIX_NATURAL_FIX_REGEX: () => getPgState().QUICK_FIX_NATURAL_FIX_REGEX,
    CROSS_MODEL_HANDOFF_BYTES: () => getPgTelemetry().CROSS_MODEL_HANDOFF_BYTES,
    resolveCompanionBundleSiblings: () => getPgState().resolveCompanionBundleSiblings,
    detectNewShellDebrisRootFiles: () => getPgState().detectNewShellDebrisRootFiles,
    getWorkspaceRunnerDir: () => getPgState().getWorkspaceRunnerDir,
    listWorkspaceRunners: () => getPgState().listWorkspaceRunners,
    getWaveManifestDir: () => getPgState().getWaveManifestDir,
    archiveWaveManifest: () => getPgState().archiveWaveManifest,
    listWaveManifests: () => getPgState().listWaveManifests,
    syncWaveProgramState: () => getPgState().syncWaveProgramState,
    formatWaveQueueAnir: () => getPgState().formatWaveQueueAnir,
    normalizeVerifyCmdForShell: () => getPgCompiler().normalizeVerifyCmdForShell,
    PLANS_DB_FILE: () => getPgState().PLANS_DB_FILE,
    resolvePackageCompanionFiles: () => getPgState().resolvePackageCompanionFiles,
    openPlansDb: () => getPgDb().openPlansDb,
    syncPlanToSqlite: () => getPgDb().syncPlanToSqlite,
    renderPlanViewMarkdown: () => getPgDb().renderPlanViewMarkdown,
    getStepMicroPayload: () => getPgDb().getStepMicroPayload,
    cleanupCompletedJob: () => getPgDb().cleanupCompletedJob,
    countOpenDefectsInSqlite: () => getPgDb().countOpenDefectsInSqlite,
    handleGetStep: () => getPgHandlers().handleGetStep
  };
}

function buildServerExports(ctx) {
  const { SERVER_VERSION, RUNTIME_MODULE_FILES, TOOLS, handleToolCall } = ctx;
  const legacyGetters = {
    ...buildCoreLegacyGetters(ctx),
    ...buildExtendedLegacyGetters(ctx)
  };
  const internalDescriptors = {};
  const publicLegacyDescriptors = {};
  for (const [key, getterFn] of Object.entries(legacyGetters)) {
    internalDescriptors[key] = { get: getterFn, enumerable: true, configurable: false };
    publicLegacyDescriptors[key] = { get: getterFn, enumerable: false, configurable: false };
  }
  const frozenInternalMap = {};
  Object.defineProperties(frozenInternalMap, internalDescriptors);
  Object.freeze(frozenInternalMap);
  const publicExports = {
    PUBLIC_API_EXPORTS,
    RUNTIME_MODULE_FILES,
    SERVER_VERSION,
    TOOLS,
    handleToolCall
  };
  Object.defineProperties(publicExports, {
    _internal: { value: frozenInternalMap, enumerable: false, writable: false, configurable: false },
    ...publicLegacyDescriptors
  });
  return publicExports;
}

module.exports = { PUBLIC_API_EXPORTS, buildServerExports };
