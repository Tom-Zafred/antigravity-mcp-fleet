'use strict';

/**
 * planning-guard v7.0.1 - L3 Tool Handlers & Dispatcher Facade (pg_handlers.js)
 * Architecture: Flat 185-File Acyclic DAG (dispatcher facade over 18 pg_handler_* modules)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const { getWorkspaceEntry, resolveDefaultWorkspaceRoot } = require('./pg_state');
const { buildStage1TelemetryAlerts, resolveIncomingConversationId } = require('./pg_telemetry');
const pgDb = require('./pg_db');
const {
  assertKernelTriggersIntact, collectBlueprintTargetFiles, createSliceCacheAdapter,
  extractTargetFilesForStep, findLowestUncompletedStepNum, safeRecordAuditEvent, saveWorkspaceState
} = require('./pg_handler_common');
const {
  buildWaveKpiMetricsPayload, ensureKpiTelemetryState, recordKpiVerifyTiming, setWorkflowPhase
} = require('./pg_handler_kpi');
const {
  collectStateTargetFiles, computeLaneAwareTreeHash, findShiftLeftQualityViolations,
  formatLaneSummaryLine, formatTargetFileConflictError, isShiftLeftCodeFile, isShiftLeftExemptFile,
  tryAutoResolveUniqueActiveLane
} = require('./pg_handler_lanes');
const { executeGetStatus } = require('./pg_handler_status_ops');
const { renderStatusResponse } = require('./pg_handler_status_render');

let _cplanHandler = null;
let _stepHandler = null;
let _statusBlueprint = null;
let _statusXplan = null;
let _stage1 = null;
let _approveCommit = null;
let _stepFail = null;
let _rollback = null;
let _safeWrite = null;
let _amendApply = null;
let _archive = null;
let _sessionHandler = null;

function getStatusBlueprint() { if (!_statusBlueprint) _statusBlueprint = require('./pg_handler_status_blueprint'); return _statusBlueprint; }
function getStatusXplan() { if (!_statusXplan) _statusXplan = require('./pg_handler_status_xplan'); return _statusXplan; }
function getStage1() { if (!_stage1) _stage1 = require('./pg_handler_stage1'); return _stage1; }
function getApproveCommit() { if (!_approveCommit) _approveCommit = require('./pg_handler_approve_commit'); return _approveCommit; }
function getStepFail() { if (!_stepFail) _stepFail = require('./pg_handler_step_fail'); return _stepFail; }
function getRollback() { if (!_rollback) _rollback = require('./pg_handler_rollback'); return _rollback; }
function getSafeWrite() { if (!_safeWrite) _safeWrite = require('./pg_handler_safe_write'); return _safeWrite; }
function getAmendApply() { if (!_amendApply) _amendApply = require('./pg_handler_amend_apply'); return _amendApply; }
function getArchive() { if (!_archive) _archive = require('./pg_handler_archive'); return _archive; }
function getSessionHandler() { if (!_sessionHandler) _sessionHandler = require('./pg_handler_session'); return _sessionHandler; }

function getCplanHandler() {
  if (!_cplanHandler) {
    const { createCplanHandler } = require('./pg_handler_cplan');
    _cplanHandler = createCplanHandler({
      extractTargetFilesForStep,
      collectBlueprintTargetFiles,
      ensureKpiTelemetryState,
      setWorkflowPhase,
      buildWaveKpiMetricsPayload,
      safeRecordAuditEvent,
      assertKernelTriggersIntact,
      saveWorkspaceState,
      collectStateTargetFiles,
      computeLaneAwareTreeHash,
      formatTargetFileConflictError,
      formatLaneSummaryLine,
      isShiftLeftCodeFile,
      isShiftLeftExemptFile,
      findShiftLeftQualityViolations,
      isMinifyScriptCmd: (...args) => getStepHandler().isMinifyScriptCmd(...args),
      autoStageBoundaryHandoff: (...args) => getSessionHandler().autoStageBoundaryHandoff(...args)
    });
  }
  return _cplanHandler;
}

function getStepHandler() {
  if (!_stepHandler) {
    const { createStepCompleteHandler } = require('./pg_handler_step');
    _stepHandler = createStepCompleteHandler({
      assertKernelTriggersIntact,
      findLowestUncompletedStepNum,
      collectStateTargetFiles,
      computeLaneAwareTreeHash,
      readWsDefaultOpt: (...args) => getCplanHandler().readWsDefaultOpt(...args),
      normaliseShiftLeftExemptList: (...args) => getCplanHandler().normaliseShiftLeftExemptList(...args),
      isShiftLeftCodeFile,
      isShiftLeftExemptFile,
      findShiftLeftQualityViolations,
      recordKpiVerifyTiming,
      buildWaveKpiMetricsPayload,
      saveWorkspaceState,
      extractTargetFilesForStep,
      safeRecordAuditEvent,
      setWorkflowPhase,
      createSliceCacheAdapter,
      autoStageBoundaryHandoff: (...args) => getSessionHandler().autoStageBoundaryHandoff(...args)
    });
  }
  return _stepHandler;
}

function handleCplan(...args) { return getCplanHandler().handleCplan(...args); }
function handleStepComplete(...args) { return getStepHandler().handleStepComplete(...args); }
function formatAutoVerifyFailureDiagnostic(...args) { return getStepHandler().formatAutoVerifyFailureDiagnostic(...args); }
function formatCompactVerifySummary(...args) { return getStepHandler().formatCompactVerifySummary(...args); }
function splitSafeVerifyAndChain(...args) { return getStepHandler().splitSafeVerifyAndChain(...args); }
function capStepCompleteOutput(...args) { return getStepHandler().capStepCompleteOutput(...args); }
function handleProposeTradeoffs(...args) { return getStage1().handleProposeTradeoffs(...args); }
function handleRequestApproval(...args) { return getStage1().handleRequestApproval(...args); }
function handleResetDiscussion(...args) { return getStage1().handleResetDiscussion(...args); }
function handleGetStep(...args) { return getStepFail().handleGetStep(...args); }
function handleStepFail(...args) { return getStepFail().handleStepFail(...args); }
function handleStepRollback(...args) { return getRollback().handleStepRollback(...args); }
function handleSafeWriteFile(...args) { return getSafeWrite().handleSafeWriteFile(...args); }
function handleAmendStep(...args) { return getAmendApply().handleAmendStep(...args); }
function handleArchive(...args) { return getArchive().handleArchive(...args); }
function handlePlanningSession(...args) { return getSessionHandler().handlePlanningSession(...args); }
function handlePlanningCockpit(...args) { return getSessionHandler().handlePlanningCockpit(...args); }
function handleSessionGetHealth(...args) { return getSessionHandler().handleSessionGetHealth(...args); }
function handleSessionExport(args, entry, state) { return handlePlanningSession({ ...args, action: 'export' }, entry, state); }
function handleSessionResume(args, entry, state) { return handlePlanningSession({ ...args, action: 'resume' }, entry, state); }
function handleSessionLineage(args, entry, state) { return handlePlanningSession({ ...args, action: 'lineage' }, entry, state); }
function handleSessionReanchor(args, entry, state) { return handlePlanningSession({ ...args, action: 'reanchor' }, entry, state); }
function handleSessionOpenCockpit(args, entry, state) { return handlePlanningCockpit({ ...args, action: 'open' }, entry, state); }
function handleSessionRefreshCockpit(args, entry, state) { return handlePlanningCockpit({ ...args, action: 'refresh' }, entry, state); }

function handleGetStatus(args, entry, state) {
  return executeGetStatus(args, entry, state, {
    getStatusBlueprint,
    getStatusXplan,
    buildStage1TelemetryAlerts,
    renderStatusResponse,
    getSessionHandler
  });
}

function handleApproveExecution(args, entry, state) {
  return getApproveCommit().handleApproveExecution(args, entry, state, {
    validateFastPathModelGate: (...gateArgs) => getCplanHandler().validateFastPathModelGate(...gateArgs)
  });
}

const COMPAT_TOOL_ALIASES = Object.freeze({
  planning_propose_tradeoffs: { target: 'planning_cplan', action: 'propose_tradeoffs' },
  planning_request_approval: { target: 'planning_cplan', action: 'request_approval' },
  planning_step_fail: { target: 'planning_step_control', action: 'fail' },
  planning_step_rollback: { target: 'planning_step_control', action: 'rollback' },
  planning_reset_discussion: { target: 'planning_step_control', action: 'reset' },
  planning_amend_step: { target: 'planning_step_control', action: 'amend' },
  planning_safe_write_file: { target: 'planning_step_control', action: 'safe_write' },
  session_get_health: { target: 'planning_get_status', action: 'health' },
  session_export_state: { target: 'planning_session', action: 'export' },
  session_resume_state: { target: 'planning_session', action: 'resume' },
  session_inspect_lineage: { target: 'planning_session', action: 'lineage' },
  session_reanchor_constraints: { target: 'planning_session', action: 'reanchor' },
  session_open_cockpit: { target: 'planning_cockpit', action: 'open' },
  session_refresh_cockpit: { target: 'planning_cockpit', action: 'refresh' }
});

function handleStepControl(args = {}, entry, state) {
  const action = String(args.action || '').trim().toLowerCase();
  if (action === 'amend') return handleAmendStep(args, entry, state);
  if (action === 'fail') return handleStepFail(args, entry, state);
  if (action === 'rollback') return handleStepRollback(args, entry, state);
  if (action === 'safe_write') return handleSafeWriteFile(args, entry, state);
  if (action === 'reset') return handleResetDiscussion(args, entry, state);
  return { isError: true, content: [{ type: 'text', text: `[BLOCKED] Unsupported planning_step_control action "${action}". Valid actions: amend, fail, rollback, safe_write, reset.` }] };
}

function handleCplanDispatcher(args = {}, entry, state) {
  const action = String(args.action || 'lock').trim().toLowerCase();
  if (action === 'lock' || action === '') return handleCplan(args, entry, state);
  if (action === 'propose_tradeoffs') return handleProposeTradeoffs(args, entry, state);
  if (action === 'request_approval') return handleRequestApproval(args, entry, state);
  if (action === 'reset') return handleResetDiscussion(args, entry, state);
  return { isError: true, content: [{ type: 'text', text: `[BLOCKED] Unsupported planning_cplan action "${action}". Valid actions: lock, propose_tradeoffs, request_approval, reset.` }] };
}

const TOOL_HANDLERS = {
  planning_get_status: handleGetStatus,
  planning_cplan: handleCplanDispatcher,
  planning_approve_execution: handleApproveExecution,
  planning_step_complete: handleStepComplete,
  planning_get_step: handleGetStep,
  planning_step_control: handleStepControl,
  planning_archive: handleArchive,
  planning_propose_tradeoffs: handleProposeTradeoffs,
  planning_request_approval: handleRequestApproval,
  planning_step_fail: handleStepFail,
  planning_step_rollback: handleStepRollback,
  planning_reset_discussion: handleResetDiscussion,
  planning_amend_step: handleAmendStep,
  planning_safe_write_file: handleSafeWriteFile,
  planning_session: handlePlanningSession,
  planning_cockpit: handlePlanningCockpit,
  session_get_health: handleSessionGetHealth,
  session_export_state: handleSessionExport,
  session_resume_state: handleSessionResume,
  session_inspect_lineage: handleSessionLineage,
  session_reanchor_constraints: handleSessionReanchor,
  session_open_cockpit: handleSessionOpenCockpit,
  session_refresh_cockpit: handleSessionRefreshCockpit
};

const HEALTH_BYPASS_BLOCK_KEYS = Object.freeze([
  'mark_ccplan_passed', 'mark_xplan_verdict', 'diff_hunk_digest', 'expected_diff_hunk_digest',
  'verify_blueprint', 'verify_audit_chain', 'probe_baseline', 'list_defects', 'log_defect',
  'resolve_defect', 'resolve_defects', 'defects_observed', 'register_waves', 'wave_num',
  'reset_waves', 'program_slug', 'program_md_path', 'verbose'
]);

function hasPlanningStatusFlag(safeArgs) {
  for (const key of HEALTH_BYPASS_BLOCK_KEYS) {
    const val = safeArgs[key];
    if (Array.isArray(val)) {
      if (val.length > 0) return true;
    } else if (val !== undefined && val !== null && val !== false && val !== '') {
      return true;
    }
  }
  return false;
}

function handleToolCall(name, args = {}) {
  const safeArgs = (args && typeof args === 'object' && !Array.isArray(args)) ? { ...args } : {};
  const explicitLane = safeArgs.lane || safeArgs.lane_id || safeArgs.channel_name;
  const hasExplicitLane = typeof explicitLane === 'string' && explicitLane.trim().length > 0;
  const isResumeFastPath = (name === 'planning_get_status' || name === 'session_get_health') && safeArgs.resume === true;
  const isHealthOnlyFastPath = !isResumeFastPath
    && (name === 'session_get_health' || (name === 'planning_get_status' && safeArgs.health_only === true))
    && !hasPlanningStatusFlag(safeArgs);
  if (isHealthOnlyFastPath) {
    return handleSessionGetHealth(safeArgs, null, null);
  }
  let convId = '';
  if (!hasExplicitLane && !isResumeFastPath) {
    const planHint = safeArgs.plan_path || safeArgs.plan_file || safeArgs.artifact_path || safeArgs.path || '';
    convId = resolveIncomingConversationId(safeArgs, planHint, safeArgs.transcript_path || '');
    if (convId && pgDb && typeof pgDb.resolveConversationLaneInSqlite === 'function') {
      const wsRootHint = resolveDefaultWorkspaceRoot(safeArgs);
      const laneRes = pgDb.resolveConversationLaneInSqlite(convId, wsRootHint);
      if (laneRes && laneRes.found && laneRes.isActive !== false && laneRes.laneId) safeArgs.lane = laneRes.laneId;
    }
  }
  let entry = getWorkspaceEntry(safeArgs);
  if (!hasExplicitLane && !isResumeFastPath) {
    const autoRes = tryAutoResolveUniqueActiveLane(name, safeArgs, entry, convId);
    if (autoRes.blocked) return autoRes.blocked;
    entry = autoRes.entry;
  }
  const handler = Object.prototype.hasOwnProperty.call(TOOL_HANDLERS, name) ? TOOL_HANDLERS[name] : null;
  if (!handler) return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
  return handler(safeArgs, entry, entry.state);
}

const handlerExports = {
  handleToolCall, TOOL_HANDLERS, COMPAT_TOOL_ALIASES, handleStepControl, handleCplanDispatcher,
  handleGetStatus, handleProposeTradeoffs, handleRequestApproval, handleCplan, handleApproveExecution,
  handleStepComplete, handleStepFail, handleStepRollback, handleResetDiscussion, handleAmendStep,
  handleSafeWriteFile, handleGetStep, handleArchive,
  handlePlanningSession, handlePlanningCockpit, handleSessionGetHealth,
  createSliceCacheAdapter,
  formatAutoVerifyFailureDiagnostic, formatCompactVerifySummary, capStepCompleteOutput,
  splitSafeVerifyAndChain
};
Object.defineProperty(handlerExports, 'MAX_AUTO_VERIFY_TIMEOUT_MS', {
  get: () => getStepHandler().MAX_AUTO_VERIFY_TIMEOUT_MS,
  enumerable: true,
  configurable: false
});

module.exports = handlerExports;
