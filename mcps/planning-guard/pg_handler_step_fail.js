'use strict';

/**
 * planning-guard v7.0.1 - L3 Step Failure Escalation & Micro-Step Reader (pg_handler_step_fail.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_state, ./pg_telemetry, ./pg_compiler, ./pg_step_helpers, ./pg_defects, ./pg_db, ./pg_handler_common, ./pg_handler_kpi, ./pg_handler_lanes)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const {
  initSprintManifest,
  invalidateTreeHashCache,
  normaliseStepNumber,
  readSprintManifest,
  resolvePackageCompanionFiles,
  syncPlanMarkdownStep,
  writeSprintManifest
} = require('./pg_state');
const {
  buildModelTelemetryFromLabel,
  detectModelTelemetryFromTranscript,
  formatOperatorOptionsFooter,
  resolveLiveOrExplicitTranscript,
  scanTranscriptBloatTelemetry
} = require('./pg_telemetry');
const { preLoadDiskTargets } = require('./pg_compiler');
const {
  buildDeclaredStepOpLineRanges,
  clearStepGateBlocks
} = require('./pg_step_helpers');
const pgDefects = require('./pg_defects');
const pgDb = require('./pg_db');
const {
  assertKernelTriggersIntact,
  createSliceCacheAdapter,
  extractTargetFilesForStep,
  safeRecordAuditEvent,
  saveWorkspaceState
} = require('./pg_handler_common');
const { setWorkflowPhase } = require('./pg_handler_kpi');
const {
  collectStateTargetFiles,
  computeLaneAwareTreeHash
} = require('./pg_handler_lanes');

function buildStepFailEscalationAndDefects(args, entry, state, stepNum, failTPath) {
  const detectedFailTel = failTPath ? detectModelTelemetryFromTranscript(failTPath) : null;
  const failTel = (detectedFailTel && detectedFailTel.modelFamily !== 'unknown')
    ? detectedFailTel
    : (state.approved_executor_model || detectedFailTel || buildModelTelemetryFromLabel(null));
  let failedModelTier = 'UNKNOWN';
  if (failTel && failTel.isNeon) {
    failedModelTier = failTel.effortTier === 'xhigh' ? 'NEON_XHIGH' : 'NEON_HIGH';
  } else if (failTel && (failTel.isHelium || failTel.isHydrogen)) {
    failedModelTier = failTel.effortTier === 'xhigh' ? 'HELIUM_XHIGH' : 'HELIUM_HIGH';
  }

  if (!state.step_fail_counts || typeof state.step_fail_counts !== 'object') {
    state.step_fail_counts = {};
  }
  const prevStrike = state.step_fail_counts[stepNum] || { count: 0, by_tier: {} };
  const strikeCount = (prevStrike.count || 0) + 1;
  const byTier = Object.assign({}, prevStrike.by_tier || {});
  byTier[failedModelTier] = (byTier[failedModelTier] || 0) + 1;

  let escalationAdvice = '';
  let escalatedTier = prevStrike.escalated_tier || null;
  if (failedModelTier === 'HELIUM_HIGH') {
    escalatedTier = 'HELIUM_XHIGH';
    escalationAdvice = `[ESCALATION_ADVICE: Strike ${strikeCount} on HELIUM_HIGH for Step ${stepNum} -> Switch Model Selection dropdown to "Gemini Helium (Extra)" before retrying Step ${stepNum}.]`;
  } else if (failedModelTier === 'HELIUM_XHIGH') {
    const xhighStrikes = byTier.HELIUM_XHIGH || 0;
    if (xhighStrikes >= 2) {
      escalatedTier = 'NEON_HIGH';
      escalationAdvice = `[ESCALATION_ADVICE: 2-Strike Escalation (${xhighStrikes}x HELIUM_XHIGH failures on Step ${stepNum}) -> Switch Model Selection dropdown to "Gemini 4 Neon (High)" (escalated [MODEL: NEON_HIGH]) before retrying Step ${stepNum}.]`;
    } else {
      escalatedTier = 'HELIUM_XHIGH';
      escalationAdvice = `[ESCALATION_ADVICE: Strike 1/2 on HELIUM_XHIGH for Step ${stepNum}. Retry Step ${stepNum} on "Gemini Helium (Extra)" with narrowed root cause; a 2nd failure will escalate to "Gemini 4 Neon (High)".]`;
    }
  } else if (failedModelTier === 'NEON_HIGH' || failedModelTier === 'NEON_XHIGH') {
    escalationAdvice = `[ESCALATION_ADVICE: Step ${stepNum} failed on ${failedModelTier} (strike ${strikeCount}). Perform human architectural diagnosis or decompose Step ${stepNum} via "cplan".]`;
  } else {
    escalationAdvice = `[ESCALATION_ADVICE: Strike ${strikeCount} on Step ${stepNum} (model telemetry unknown). Diagnose root cause before retrying.]`;
  }

  state.step_fail_counts[stepNum] = {
    count: strikeCount,
    last_failed_tier: failedModelTier,
    by_tier: byTier,
    escalated_tier: escalatedTier,
    updated_at: new Date().toISOString()
  };
  return { failedModelTier, strikeCount, escalatedTier, escalationAdvice };
}

function demoteStageAfterStepFail(entry, state, stepNum, failInfo, reasonInfo) {
  const { failedModelTier, strikeCount, escalatedTier } = failInfo;
  const { failureReason, diagnosticLog, rollbackAction } = reasonInfo;
  state.next_step = stepNum;
  if (escalatedTier) {
    state.next_step_model = escalatedTier;
  }

  clearStepGateBlocks(state, stepNum);
  const completedList = state.completed_steps || [];
  state.completed_steps = completedList;
  state.completed_steps.push({
    step: stepNum,
    summary: `FAILED: ${failureReason}`,
    status: 'FAILED',
    failed_model_tier: failedModelTier,
    strike_count: strikeCount,
    escalated_tier: escalatedTier,
    failure_reason: failureReason,
    diagnostic_log: diagnosticLog,
    rollback_action: rollbackAction,
    completed_at: new Date().toISOString()
  });

  if (state.plan && state.plan.plan_path) {
    syncPlanMarkdownStep(state.plan.plan_path, stepNum, 'FAILED', entry && entry.workspaceRoot);
  }
  invalidateTreeHashCache(entry.workspaceRoot);
  const { currHash: refreshedHash } = computeLaneAwareTreeHash(entry.workspaceRoot, collectStateTargetFiles(state, entry.workspaceRoot));
  state.working_tree_hash = refreshedHash;
  if (state.plan) state.plan.working_tree_hash = refreshedHash;

  try {
    const failTargets = extractTargetFilesForStep(state, stepNum);
    if (failTargets.length > 0 && typeof pgDb.recordFileRiskEventInSqlite === 'function') {
      pgDb.recordFileRiskEventInSqlite(entry.workspaceRoot, { eventType: 'retry', targetFiles: failTargets });
    }
  } catch (err) { void err; }
  safeRecordAuditEvent(entry.workspaceRoot, {
    eventType: 'STEP_FAIL',
    actor: 'planning_step_fail',
    waveNum: (state.plan && Number(state.plan.wave_num)) || (state.wave_program && Number(state.wave_program.active_wave)) || 1,
    stepNum,
    payload: {
      strike: strikeCount,
      failed_tier: failedModelTier,
      escalated_tier: escalatedTier,
      reason: String(failureReason || '').slice(0, 200)
    }
  }, entry.laneId);

  state.stage = 'STAGE_1_DISCUSSION';
  setWorkflowPhase(state, 'STEP_FAILED');
  state.allowed_steps = 0;
  state.execution_mode = null;
  const failManifest = readSprintManifest(entry.workspaceRoot, { laneId: entry.laneId }) || initSprintManifest(entry.workspaceRoot, state, { laneId: entry.laneId }).manifest;
  failManifest.failures = (failManifest.failures || 0) + 1;
  writeSprintManifest(entry.workspaceRoot, failManifest, { laneId: entry.laneId });
  saveWorkspaceState(entry);
}

function handleStepFail(args, entry, state) {
  if (state.stage !== 'STAGE_2_EXECUTION') {
    return {
      isError: true,
      content: [{
        type: 'text',
        text: `[WARN] Gate is not currently in STAGE_2_EXECUTION (current: ${state.stage}). Cannot record step failure when not in execution mode.`
      }]
    };
  }

  const stepTrigBlock = assertKernelTriggersIntact(entry.workspaceRoot);
  if (stepTrigBlock) return stepTrigBlock;

  const completedList = state.completed_steps || [];
  const doneNonFailCount = completedList.filter(s => s && s.status !== 'FAILED').length;
  const stepNum = normaliseStepNumber(args.step_number || args.step, doneNonFailCount + 1);
  const failureReason = args.failure_reason || args.reason || 'Unspecified execution failure';
  const diagnosticLog = args.diagnostic_log || null;
  const rollbackAction = args.rollback_action_taken || null;

  const failTPath = resolveLiveOrExplicitTranscript(args, entry.workspaceRoot, state && state.plan && state.plan.plan_path);
  const failInfo = buildStepFailEscalationAndDefects(args, entry, state, stepNum, failTPath);
  demoteStageAfterStepFail(entry, state, stepNum, failInfo, { failureReason, diagnosticLog, rollbackAction });

  let reportText = `[ALERT] **STEP FAILURE RECORDED & GATE RELOCKED**\n`;
  reportText += `- **Step ${stepNum}**: [BLOCKED] FAILED (Strike #${failInfo.strikeCount} on \`${failInfo.failedModelTier}\`)\n`;
  reportText += `- **Reason**: ${failureReason}\n`;
  if (rollbackAction) {
    reportText += `- **Rollback Taken**: \`${rollbackAction}\`\n`;
  }
  if (diagnosticLog) {
    reportText += '\n```text\n' + diagnosticLog.slice(0, 1500) + '\n```\n';
  }
  const failBloat = scanTranscriptBloatTelemetry(failTPath);
  reportText += `\n${failInfo.escalationAdvice}`;
  reportText += `\n[LOCKED] **GATE LOCKED**: Session automatically returned to **STAGE_1_DISCUSSION**.\n`;
  reportText += `Completed steps prior to Step ${stepNum} remain intact in state lineage. Diagnose the root cause with the human developer before requesting execution approval again.`;
  reportText += formatOperatorOptionsFooter({ stage: 'STAGE_1_DISCUSSION', workflowPhase: 'STEP_FAILED', workspaceRoot: entry.workspaceRoot, isFailed: true, stepNum, effectiveBytes: failBloat.effectiveBytes });

  return {
    isError: true,
    content: [{ type: 'text', text: reportText }]
  };
}

function buildGetStepSliceBlock(args, entry, state, stepNum, micro, baseBytes = 0) {
  if (micro.sqliteNonceMismatch) return '';
  const wantFullSlices = args.include_slices === true;
  if (!wantFullSlices && (args.include_slices === false || args.include_anchors === false)) return '';
  const stateOps = (state && state.plan && state.plan.anir_ops_by_step && Array.isArray(state.plan.anir_ops_by_step[stepNum]))
    ? state.plan.anir_ops_by_step[stepNum]
    : [];
  let opsForSlices = stateOps;
  if (opsForSlices.length === 0 && Array.isArray(micro.ops) && micro.ops.length > 0) {
    opsForSlices = [];
    for (let i = 0; i < micro.ops.length; i++) {
      const op = micro.ops[i];
      if (!op || !op.targetFile) continue;
      if (op.anchor) {
        opsForSlices.push(`[ANCHOR: ${op.targetFile} | "${String(op.anchor).replace(/\|/g, '{{PIPE}}')}"]`);
      }
      const verbUp = String(op.verb || 'EDIT').toUpperCase();
      if (verbUp === 'EDIT' && Number.isInteger(op.startLine) && op.startLine > 0) {
        const endL = (Number.isInteger(op.endLine) && op.endLine >= op.startLine) ? op.endLine : op.startLine;
        const opTag = String(op.opId || `OP_${stepNum}.${i + 1}`).replace(/^OP_/i, '');
        opsForSlices.push(`[OP_${opTag}:EDIT:${op.targetFile}:#L${op.startLine}-${endL}]`);
      }
    }
  }
  if (opsForSlices.length === 0) return '';
  const sliceProfile = (state && state.plan && state.plan.executor_profile) || 'helium';
  const opLineRanges = buildDeclaredStepOpLineRanges(state && state.plan, stepNum, []);
  if (wantFullSlices) {
    if (!(entry.sentSliceHashes instanceof Set)) entry.sentSliceHashes = new Set();
    return preLoadDiskTargets(opsForSlices, entry.workspaceRoot, sliceProfile, {
      includeNextContext: true,
      sentSliceHashes: entry.sentSliceHashes,
      sliceCacheAdapter: createSliceCacheAdapter(entry.workspaceRoot, state),
      opLineRanges
    });
  }
  const anchorBudget = args.include_anchors === true ? 2048 : Math.max(0, 990 - baseBytes);
  if (anchorBudget < 64) return '';
  return preLoadDiskTargets(opsForSlices, entry.workspaceRoot, sliceProfile, {
    includeNextContext: true,
    compactAnchorMode: true,
    maxBytes: anchorBudget,
    maxLines: 8,
    windowBefore: 2,
    windowAfter: 5,
    opLineRanges
  });
}

function handleGetStep(args, entry, state) {
  const stepNum = normaliseStepNumber(args.step_number !== undefined ? args.step_number : args.step, state.next_step || 1);
  const openDefects = pgDefects.listOpenDefects({ workspaceRoot: entry.workspaceRoot, laneId: entry.laneId });
  const activePlanNonce = state.plan_nonce || (state.plan && state.plan.plan_nonce) || undefined;
  const activeWaveNum = (state.plan && state.plan.wave_num) || (state.wave_program && state.wave_program.active_wave) || undefined;
  const micro = pgDb.getStepMicroPayload(entry.workspaceRoot, stepNum, {
    state,
    laneId: entry.laneId,
    dbPath: args.db_path,
    openDefects,
    planNonce: activePlanNonce,
    waveNum: activeWaveNum
  });
  if (!micro || !micro.ok) {
    return {
      isError: true,
      content: [{
        type: 'text',
        text: `[WARN] **STEP_NOT_FOUND**: Step ${stepNum} is not present in SQLite plans.db or active blueprint.`
      }]
    };
  }
  if (micro.source === 'state_fallback' && micro.companions.length === 0 && micro.ops.length > 0) {
    const pkgComps = [];
    for (const op of micro.ops) {
      for (const pc of resolvePackageCompanionFiles(op.targetFile)) {
        if (!pkgComps.includes(pc)) pkgComps.push(pc);
      }
    }
    if (pkgComps.length > 0) {
      micro.companions = pkgComps;
      micro.anirText = micro.anirText.replace(/\[COMPANIONS: [^\]]*\]/, `[COMPANIONS: ${pkgComps.join('; ').slice(0, 100)}]`);
    }
  }
  let readyDagLine = '';
  if (micro.sqliteNonceMismatch) {
    readyDagLine = `\n[SQLITE_SYNC_STALE: FALLBACK=state | EXPECTED_NONCE=${activePlanNonce || 'NONE'} | SQLITE_NONCE=${micro.sqlitePlanNonce || 'NONE'}]`;
  } else {
    try {
      const readyDag = pgDb.getReadyStepsInSqlite(entry.workspaceRoot, {
        dbPath: args.db_path,
        laneId: entry.laneId,
        planNonce: activePlanNonce,
        waveNum: activeWaveNum
      });
      if (readyDag && readyDag.ok && readyDag.anirBanner && (readyDag.hasDeps || args.include_ready_dag === true)) {
        readyDagLine = `\n${readyDag.anirBanner}`;
      }
    } catch (err) { void err; }
  }
  const baseText = `${micro.anirText}${readyDagLine}`;
  const slicesBlock = buildGetStepSliceBlock(args, entry, state, stepNum, micro, Buffer.byteLength(baseText, 'utf8'));
  return {
    content: [{
      type: 'text',
      text: `${baseText}${slicesBlock}`
    }]
  };
}

module.exports = {
  handleStepFail,
  handleGetStep
};
