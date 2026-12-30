'use strict';

/**
 * planning-guard v7.0.1 - L3 Status XPLAN Verdict Validation & FAIL Handler (pg_handler_status_xplan.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:fs, ./pg_state, ./pg_telemetry, ./pg_defects, ./pg_db, ./pg_handler_common, ./pg_handler_kpi, ./pg_handler_status_xplan_pass)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const {
  isSyntheticTestWorkspace,
  listWaveManifests,
  readSprintManifest,
  resolveXplanReceiptPath,
  syncWaveProgramState,
  verifyXplanAuditReceipt
} = require('./pg_state');
const {
  detectModelTelemetryFromTranscript,
  resolveIncomingConversationId,
  resolveLiveOrExplicitTranscript,
  scanTranscriptBloatTelemetry
} = require('./pg_telemetry');
const pgDefects = require('./pg_defects');
const pgDb = require('./pg_db');
const {
  assertKernelTriggersIntact,
  safeRecordAuditEvent,
  saveWorkspaceState
} = require('./pg_handler_common');
const { buildWaveKpiMetricsPayload, setWorkflowPhase } = require('./pg_handler_kpi');
const { applyXplanPassVerdict } = require('./pg_handler_status_xplan_pass');

function verifyXplanPassReceiptGate(args, entry, state, staleBanner) {
  const xplanReceiptPath = resolveXplanReceiptPath(entry.workspaceRoot, entry.laneId);
  const hasExistingXplanReceipt = Boolean(xplanReceiptPath && fs.existsSync(xplanReceiptPath));
  const shouldEnforceXplanReceipt = Boolean(
    args.force !== true &&
    (!isSyntheticTestWorkspace(entry.workspaceRoot) || process.env.PG_ENFORCE_XPLAN_RECEIPT === '1' || hasExistingXplanReceipt)
  );
  if (!shouldEnforceXplanReceipt) return null;
  const xplanActiveWaveNum = (args.wave_num !== undefined && args.wave_num !== null)
    ? Math.max(1, parseInt(args.wave_num, 10) || 1)
    : ((state.wave_program && Number(state.wave_program.active_wave)) || (state.plan && Number(state.plan.wave_num)) || 1);
  let hasPriorArchivedWaves = false;
  try {
    const priorWaves = listWaveManifests(entry.workspaceRoot, { laneId: entry.laneId });
    if (Array.isArray(priorWaves) && priorWaves.some(w => Number(w && w.wave_num) < xplanActiveWaveNum)) {
      hasPriorArchivedWaves = true;
    }
  } catch (lwErr) {
    void lwErr;
  }
  if (!hasPriorArchivedWaves && state.wave_program && Array.isArray(state.wave_program.waves)) {
    hasPriorArchivedWaves = state.wave_program.waves.some(
      w => Number(w && w.wave_num) < xplanActiveWaveNum && String((w && w.status) || '').toUpperCase() === 'XPLAN_PASSED'
    );
  }
  const expectedDiffHunkDigest = String(args.diff_hunk_digest || args.expected_diff_hunk_digest || '').trim();
  const recCheck = verifyXplanAuditReceipt(entry.workspaceRoot, {
    laneId: entry.laneId,
    requireAllWaves: hasPriorArchivedWaves,
    ...(expectedDiffHunkDigest ? { expectedDiffHunkDigest } : {})
  });
  if (!recCheck.ok) {
    return {
      isError: true,
      content: [{
        type: 'text',
        text: `[BLOCKED] **BLOCKED_BY_MISSING_OR_INVALID_XPLAN_RECEIPT** (${recCheck.reason}): Cannot record mark_xplan_verdict="PASS" without a valid signed AGY_RECEIPT_V2 receipt from \`workbench_xplan_audit\` (path: \`${recCheck.path || 'none'}\`).\n\n*Remediation*: Run \`workbench_xplan_audit(workspace_path: "${entry.workspaceRoot}"${hasPriorArchivedWaves ? ', all_waves: true' : ''})\` with NO manual \`files\` override and 0 unversioned debris, then re-call \`planning_get_status(mark_xplan_verdict: "PASS")\` (or pass \`force: true\` to override).${staleBanner}`
      }]
    };
  }
  return null;
}

function validateXplanVerdictPreconditions(args, entry, state, xplanVerdictArg, staleBanner) {
  const xplanTrigBlock = assertKernelTriggersIntact(entry.workspaceRoot);
  if (xplanTrigBlock) return xplanTrigBlock;
  const xplanPlannedSteps = (state.plan && Array.isArray(state.plan.steps)) ? state.plan.steps : [];
  const xplanCompletedSet = new Set(
    (Array.isArray(state.completed_steps) ? state.completed_steps : [])
      .filter(s => s && s.status !== 'FAILED' && s.step != null)
      .map(s => Number(s.step))
  );
  const xplanIncompleteSteps = [];
  for (let i = 0; i < xplanPlannedSteps.length; i++) {
    if (!xplanCompletedSet.has(i + 1)) xplanIncompleteSteps.push(i + 1);
  }
  const isStage2UnlockedForXplan = state.stage === 'STAGE_2_EXECUTION';
  const hasIncompleteStepsForXplan = xplanPlannedSteps.length > 0 && xplanIncompleteSteps.length > 0;
  if (args.force !== true && (isStage2UnlockedForXplan || hasIncompleteStepsForXplan)) {
    const blockReasons = [];
    if (isStage2UnlockedForXplan) blockReasons.push('stage=STAGE_2_EXECUTION (gate must be locked after sprint completion)');
    if (hasIncompleteStepsForXplan) {
      blockReasons.push(`incomplete_steps=[${xplanIncompleteSteps.map(n => `S${n}`).join(',')}] (${xplanCompletedSet.size}/${xplanPlannedSteps.length} completed)`);
    }
    return {
      isError: true,
      content: [{
        type: 'text',
        text: `[BLOCKED] **BLOCKED_BY_INCOMPLETE_SPRINT_XPLAN**: Cannot record mark_xplan_verdict="${xplanVerdictArg}" while ${blockReasons.join(' and ')}.\n\n*Remediation*: Complete all planned steps via \`planning_step_complete\` so the gate auto-locks to STAGE_1_DISCUSSION, or pass \`force: true\` to explicitly override.${staleBanner}`
      }]
    };
  }
  if (xplanVerdictArg === 'FAIL') return null;
  if (xplanVerdictArg === 'PASS') {
    const receiptErr = verifyXplanPassReceiptGate(args, entry, state, staleBanner);
    const openDefects = pgDefects.listOpenDefects({ workspaceRoot: entry.workspaceRoot, laneId: entry.laneId });
    if (!receiptErr && openDefects.length === 0) return null;
    if (args.force !== true && args.bypass_model_gate !== true) {
      const xplanFatigueTPath = resolveLiveOrExplicitTranscript(args, entry.workspaceRoot, state && state.plan && state.plan.plan_path);
      if (xplanFatigueTPath) {
        const xplanTel = detectModelTelemetryFromTranscript(xplanFatigueTPath);
        const xplanBloat = scanTranscriptBloatTelemetry(xplanFatigueTPath);
        if (xplanTel && xplanTel.isNeon && xplanTel.effortTier !== 'xhigh' && Number(xplanBloat && xplanBloat.livePromptTokens) >= 180000) {
          return {
            isError: true,
            content: [{
              type: 'text',
              text: `[BLOCKED] **BLOCKED_BY_XPLAN_CONTEXT_FATIGUE**: Active Neon (High) context has reached ${xplanBloat.livePromptTokens} live prompt tokens (>= 180000 ST:CRIT threshold).\n\n*Remediation*: Run \`/migrate\`, open a fresh chat on "Gemini 4 Neon (High)", run \`/resume\`, and execute \`/xplan\` cleanly (or pass \`force: true\` to override).${staleBanner}`
            }]
          };
        }
      }
    }
    return receiptErr;
  }
  return null;
}

function recordXplanFailDefects(args, entry, activeWaveNum, remPassCount) {
  let extra = '';
  if (args.defects_observed) {
    const recRes = pgDefects.recordDefects(args.defects_observed, {
      workspaceRoot: entry.workspaceRoot,
      laneId: entry.laneId,
      source: 'xplan_fail',
      wave_num: activeWaveNum,
      remediation_pass: remPassCount
    });
    const openAfterFail = pgDefects.listOpenDefects({ workspaceRoot: entry.workspaceRoot, laneId: entry.laneId });
    try { pgDb.syncDefectsToSqlite(entry.workspaceRoot, openAfterFail, { laneId: entry.laneId }); } catch (err) { void err; }
    safeRecordAuditEvent(entry.workspaceRoot, {
      eventType: 'DEFECT_LOG',
      actor: 'xplan_fail',
      waveNum: activeWaveNum,
      payload: {
        source: 'xplan_fail',
        remediation_pass: remPassCount,
        recorded: recRes.recorded,
        ids: Array.isArray(recRes.entries) ? recRes.entries.map(e => e.id || e.defect_id) : []
      }
    }, entry.laneId);
    if (recRes.totalOpen > 0) extra += `\n${pgDefects.formatDefectLedgerAnir(openAfterFail)}`;
  } else {
    const openExisting = pgDefects.listOpenDefects({ workspaceRoot: entry.workspaceRoot, laneId: entry.laneId });
    if (openExisting.length > 0) extra += `\n${pgDefects.formatDefectLedgerAnir(openExisting)}`;
  }
  return extra;
}

function applyXplanFailVerdict(args, entry, state, activeWaveNum, passConvId) {
  const wpAfterFail = syncWaveProgramState(state, {
    waveNum: activeWaveNum,
    status: 'REMEDIATING',
    incrementRemediation: true,
    feature: state.active_feature || undefined,
    planPath: (state.plan && state.plan.plan_path) || undefined,
    planNonce: state.plan_nonce || undefined,
    conversationId: passConvId || undefined
  });
  try {
    pgDb.markWaveStatusInSqlite(entry.workspaceRoot, activeWaveNum, 'REMEDIATING', { incrementRemediation: true, laneId: entry.laneId });
  } catch (sqlFailErr) { void sqlFailErr; }
  try {
    if (wpAfterFail && typeof pgDb.syncWaveProgramToSqlite === 'function') {
      pgDb.syncWaveProgramToSqlite(entry.workspaceRoot, wpAfterFail, {
        feature: state.active_feature,
        laneId: entry.laneId,
        materialiseProgramMd: true
      });
    }
  } catch (syncFailErr) { void syncFailErr; }
  const failedWaveObj = (wpAfterFail && Array.isArray(wpAfterFail.waves))
    ? wpAfterFail.waves.find(w => Number(w.wave_num) === activeWaveNum)
    : null;
  const remPassCount = failedWaveObj ? (Number(failedWaveObj.remediation_pass_count) || 1) : 1;
  let statusExtras = recordXplanFailDefects(args, entry, activeWaveNum, remPassCount);
  safeRecordAuditEvent(entry.workspaceRoot, {
    eventType: 'XPLAN_VERDICT',
    actor: 'planning_get_status',
    waveNum: activeWaveNum,
    payload: { verdict: 'FAIL', remediation_pass: remPassCount, feature: state.active_feature || null, plan_nonce: state.plan_nonce || null }
  }, entry.laneId);
  try {
    if (typeof pgDb.recordJobMetricsInSqlite === 'function') {
      const failManifest = readSprintManifest(entry.workspaceRoot, { laneId: entry.laneId }) || {};
      const { metricsPayload: failMetricsPayload } = buildWaveKpiMetricsPayload(entry, state, activeWaveNum, failManifest, wpAfterFail, 'FAIL', args);
      pgDb.recordJobMetricsInSqlite(entry.workspaceRoot, failMetricsPayload, { laneId: entry.laneId });
    }
  } catch (failMetErr) { void failMetErr; }
  if (remPassCount >= 3) {
    statusExtras += `\n[REMEDIATION_LOOP_ESCALATION: WAVE=W${activeWaveNum} | PASS=${remPassCount} | ACTION=STOP_REMEDIATING_AND_ESCALATE_TO_OPERATOR]`;
  }
  return statusExtras;
}

function handleStatusMarkXplanVerdict(args, entry, state, staleBanner) {
  const xplanVerdictArg = args.mark_xplan_verdict ? String(args.mark_xplan_verdict).trim().toUpperCase() : '';
  if (xplanVerdictArg !== 'PASS' && xplanVerdictArg !== 'FAIL') {
    return { xplanVerdictArg, phaseMarked: false, statusExtras: '' };
  }
  const preErr = validateXplanVerdictPreconditions(args, entry, state, xplanVerdictArg, staleBanner);
  if (preErr) return { errorResult: preErr, xplanVerdictArg };
  state.xplan_verdict = xplanVerdictArg;
  setWorkflowPhase(state, xplanVerdictArg === 'PASS' ? 'XPLAN_PASSED' : 'XPLAN_REMEDIATE');
  if (xplanVerdictArg === 'PASS') {
    state.stage = 'STAGE_1_DISCUSSION';
    state.execution_mode = null;
    state.allowed_steps = 0;
    state.next_step_model = null;
  }
  const activeWaveNum = (args.wave_num !== undefined && args.wave_num !== null)
    ? Math.max(1, parseInt(args.wave_num, 10) || 1)
    : ((state.wave_program && Number(state.wave_program.active_wave)) || (state.plan && Number(state.plan.wave_num)) || 1);
  const passConvId = resolveIncomingConversationId(args, state && state.plan && state.plan.plan_path, null) || state.owner_conversation_id || null;
  let res = { statusExtras: '', xplanWaveNextBanner: '', xplanRunnersLine: '', xplanArchiveNotice: '', xplanConsequenceHint: '' };
  if (xplanVerdictArg === 'PASS') {
    res = applyXplanPassVerdict(args, entry, state, activeWaveNum, passConvId);
  } else {
    res.statusExtras = applyXplanFailVerdict(args, entry, state, activeWaveNum, passConvId);
  }
  saveWorkspaceState(entry);
  return { xplanVerdictArg, phaseMarked: true, ...res };
}

module.exports = {
  handleStatusMarkXplanVerdict
};
