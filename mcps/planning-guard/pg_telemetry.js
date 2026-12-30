/**
 * planning-guard v7.0.1 - L1 Telemetry, Model Routing & Operator Intent Facade (pg_telemetry.js)
 * Architecture: Flat 185-File Acyclic DAG (pure re-exporting facade + Gate 70 ./context_telemetry contract)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const { normaliseModelTier } = require('./context_telemetry');
if (typeof normaliseModelTier !== 'function') {
  throw new Error('context_telemetry contract violated: normaliseModelTier must be a function');
}

const {
  CROSS_MODEL_HANDOFF_BYTES,
  scanModelSelectionInChunk,
  MODEL_TELEMETRY_CACHE,
  buildModelTelemetryFromLabel,
  detectModelTelemetryFromTranscript,
  detectActiveModelFromTranscript
} = require('./pg_telemetry_model');
const {
  extractConversationIdFromBrainPath,
  resolveIncomingConversationId,
  isConversationLineageHandoff,
  isTrustedTranscriptPath,
  resolveLiveOrExplicitTranscript
} = require('./pg_telemetry_lineage');
const {
  classifyStepModelTier,
  buildModelPhases,
  analyzeModelPhaseTransitions,
  evaluatePlannerComplexityRubric,
  evaluatePlannerModelCompatibility,
  evaluateStepModelCompatibility,
  formatFlightDeckHud
} = require('./pg_telemetry_routing');
const {
  scanTranscriptBloatTelemetry,
  detectStage1PlannerResearchClone,
  buildStage1TelemetryAlerts
} = require('./pg_telemetry_bloat');
const {
  APPROVAL_COMMAND_REGEX,
  REVERSE_SEEK_BUFFER,
  verifyCausalNonceInTranscript,
  verifyTranscriptDbErrorSignature,
  stripTranscriptSettingsAndMetadata,
  preferCompactTranscriptPath
} = require('./pg_telemetry_nonce');
const {
  verifyExplicitNeonProfileIntent,
  verifyQuickFixOperatorIntent
} = require('./pg_telemetry_intent');
const {
  auditQuickFixDestructiveGuardrails,
  getTargetSqlAuditText,
  auditDbHotfixDiffGuardrails,
  hasDisallowedStage2SubagentCall,
  isSvnOnlyWorkspace,
  hasDisallowedSvnSwarmOrWorktreeCall
} = require('./pg_telemetry_guardrails');
const {
  formatOperatorOptionsFooter
} = require('./pg_telemetry_footer');

module.exports = {
  CROSS_MODEL_HANDOFF_BYTES,
  scanModelSelectionInChunk,
  MODEL_TELEMETRY_CACHE,
  buildModelTelemetryFromLabel,
  detectModelTelemetryFromTranscript,
  detectActiveModelFromTranscript,
  extractConversationIdFromBrainPath,
  resolveIncomingConversationId,
  isConversationLineageHandoff,
  isTrustedTranscriptPath,
  resolveLiveOrExplicitTranscript,
  scanTranscriptBloatTelemetry,
  classifyStepModelTier,
  buildModelPhases,
  analyzeModelPhaseTransitions,
  evaluatePlannerComplexityRubric,
  evaluatePlannerModelCompatibility,
  evaluateStepModelCompatibility,
  formatFlightDeckHud,
  APPROVAL_COMMAND_REGEX,
  REVERSE_SEEK_BUFFER,
  verifyCausalNonceInTranscript,
  verifyTranscriptDbErrorSignature,
  stripTranscriptSettingsAndMetadata,
  preferCompactTranscriptPath,
  verifyExplicitNeonProfileIntent,
  verifyQuickFixOperatorIntent,
  auditQuickFixDestructiveGuardrails,
  formatOperatorOptionsFooter,
  getTargetSqlAuditText,
  auditDbHotfixDiffGuardrails,
  detectStage1PlannerResearchClone,
  buildStage1TelemetryAlerts,
  hasDisallowedStage2SubagentCall,
  isSvnOnlyWorkspace,
  hasDisallowedSvnSwarmOrWorktreeCall
};
