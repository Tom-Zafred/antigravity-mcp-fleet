'use strict';

/**
 * planning-guard v7.0.1 - L3 Approval Validation Gates & Mode Parser (pg_handler_approve_gates.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_state, ./pg_telemetry, ./pg_db, ./pg_handler_common, ./pg_handler_lanes)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const {
  BATCH_REGEX,
  BOUNDED_SPRINT_REGEX,
  CPLAN_COMMAND_REGEX,
  SINGLE_STEP_REGEX,
  SYNTHETIC_HOOK_REGEX,
  invalidateTreeHashCache,
  normaliseConfirmationCommand,
  resolveActiveTranscriptPath
} = require('./pg_state');
const {
  classifyStepModelTier,
  detectModelTelemetryFromTranscript,
  evaluateStepModelCompatibility,
  scanTranscriptBloatTelemetry,
  verifyCausalNonceInTranscript
} = require('./pg_telemetry');
const pgDb = require('./pg_db');
const { findLowestUncompletedStepNum } = require('./pg_handler_common');
const {
  collectStateTargetFiles,
  computeLaneAwareTreeHash,
  formatTargetFileConflictError
} = require('./pg_handler_lanes');

function resolveWorkspaceAutonomyTierForGate(state, workspaceRoot) {
  const readTierVal = (obj) => {
    if (!obj || typeof obj !== 'object') return undefined;
    const raw = obj.autonomy_tier !== undefined
      ? obj.autonomy_tier
      : (obj.extras && typeof obj.extras === 'object' ? obj.extras.autonomy_tier : undefined);
    const num = (typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '')) ? Number(raw) : NaN;
    return (Number.isInteger(num) && num >= 0 && num <= 3) ? num : undefined;
  };
  const planTier = readTierVal(state && state.plan && state.plan.workspace_defaults);
  if (planTier !== undefined) return planTier;
  const stateTier = readTierVal(state && state.workspace_defaults);
  if (stateTier !== undefined) return stateTier;
  const wsRoot = workspaceRoot || (state && (state.workspace_root || state.workspaceRoot)) || '';
  if (wsRoot && pgDb && typeof pgDb.getWorkspaceDefaultsInSqlite === 'function') {
    try {
      const res = pgDb.getWorkspaceDefaultsInSqlite(wsRoot);
      const dbTier = readTierVal(res && res.found ? res.defaults : null);
      if (dbTier !== undefined) return dbTier;
    } catch (err) {
      void err;
    }
  }
  return 2;
}

function evaluateXplanAutoRemediateGate(state, activeProfile, plannedSteps, workspaceRoot = '') {
  const wp = state.wave_program;
  const activeWn = wp && Number(wp.active_wave) ? Number(wp.active_wave) : 1;
  const activeWaveObj = wp && Array.isArray(wp.waves) ? wp.waves.find((w) => Number(w.wave_num) === activeWn) : null;
  const rawPass = activeWaveObj
    ? (activeWaveObj.remediation_pass_count ?? activeWaveObj.xplan_pass ?? activeWaveObj.pass ?? 0)
    : 0;
  const wavePass = Number.isFinite(Number(rawPass)) ? Number(rawPass) : 0;
  const autonomyTier = resolveWorkspaceAutonomyTierForGate(state, workspaceRoot);
  const maxRemSteps = autonomyTier >= 3 ? 3 : 2;
  const isRemPlan = Boolean(state.plan && state.plan.xplan_remediation === true);
  const isCcplanOk = state.workflow_phase === 'CCPLAN_PASSED';
  const isBoundedSteps = plannedSteps.length > 0 && plannedSteps.length <= maxRemSteps;
  const isNeonProfile = String(activeProfile || '').toLowerCase() === 'neon_high';
  if (autonomyTier < 2 || !isRemPlan || !isCcplanOk || !isBoundedSteps || !isNeonProfile || wavePass >= 3) {
    return {
      isError: true,
      content: [{
        type: 'text',
        text: `[BLOCKED] **BLOCKED_BY_XPLAN_AUTO_REMEDIATE_SCOPE**: "xplan auto-remediate" is strictly restricted to autonomy_tier>=2 CCPLAN_PASSED NEON_HIGH <=${maxRemSteps}-step pass<3 xplan_remediation blueprints (autonomy_tier=${autonomyTier}, xplan_remediation=${isRemPlan}, phase=${state.workflow_phase}, steps=${plannedSteps.length}, profile=${activeProfile}, pass=${wavePass}).\n*Remediation*: Wait for explicit human approval ("go" / "sprint") or escalate on pass >= 3.`
      }]
    };
  }
  return null;
}

function validateApproveEntryAndTripwire(args, state) {
  const rawConfirmation = String(args.developer_confirmation || args.approval_command || args.user_confirmation || args.approved_by || args.confirmation || args.command || '').trim();
  if (CPLAN_COMMAND_REGEX.test(rawConfirmation)) {
    return {
      errorResult: {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_CPLAN_INVARIANT**: "cplan" is a command to CREATE a plan, NOT to start execution.\n\nAfter "cplan", execution remains physically locked in AWAITING_APPROVAL.\n*Remediation*: Wait for the human developer to type "go" (1 step), "go <N>" (N-step sprint), or "go all" / "sprint" (batch execution).`
        }]
      }
    };
  }
  if (!rawConfirmation || SYNTHETIC_HOOK_REGEX.test(rawConfirmation)) {
    return {
      errorResult: {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_ANTI_SYNTHETIC_TRIPWIRE**: Confirmation was rejected as synthetic or automated ("${rawConfirmation}").\n\nThe Execution Gate CANNOT be unlocked by automated IDE review policies, system messages, or stop hooks.\n*Remediation*: Transitioning to STAGE_2_EXECUTION strictly requires an explicit human command: "go" / "proceed", "go <N>", or "go all" / "sprint".`
        }]
      }
    };
  }
  const activeProfile = (state.plan && state.plan.executor_profile) || 'helium';
  let confirmation = normaliseConfirmationCommand(rawConfirmation);
  const isXplanAutoRem = /^xplan\s+auto[-_ ]?remediate$/i.test(confirmation);
  const plannedSteps = (state.plan && Array.isArray(state.plan.steps)) ? state.plan.steps : [];
  const completedList = state.completed_steps || [];
  const completedCount = completedList.filter(s => s.status !== 'FAILED').length;
  const resumablePhases = new Set(['PLAN_LOCKED', 'CCPLAN_PASSED', 'AWAITING_APPROVAL', 'EXECUTING', 'STEP_FAILED', 'ROLLED_BACK', 'CROSS_FAMILY_PAUSE']);
  const hasActiveLockedPlan = Boolean(state.plan && plannedSteps.length > 0);
  const isResumablePausedPlan = Boolean(
    state.stage === 'STAGE_1_DISCUSSION' && hasActiveLockedPlan && completedCount < plannedSteps.length &&
    resumablePhases.has(String(state.workflow_phase || '').toUpperCase())
  );
  if (!(hasActiveLockedPlan && (state.stage === 'AWAITING_APPROVAL' || state.stage === 'STAGE_2_EXECUTION' || isResumablePausedPlan))) {
    return {
      errorResult: {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_MISSING_PLAN**: Cannot unlock \`STAGE_2_EXECUTION\` in stage \`${state.stage || 'STAGE_1_DISCUSSION'}\` without an active Stage-1 \`cplan\` blueprint (planned steps: ${plannedSteps.length}, phase: ${state.workflow_phase || 'DISCUSSION'}).\n\n*Remediation*: Author and lock a blueprint via \`planning_cplan\` (or use \`fast_path: "db_error_log"\` / \`fast_path: "quick_fix"\` where eligible) before unlocking execution.`
        }]
      }
    };
  }
  if (state.workflow_phase !== 'CCPLAN_PASSED' && Array.isArray(state.auto_ccplan_blockers) && state.auto_ccplan_blockers.length > 0) {
    const blockerList = state.auto_ccplan_blockers.slice(0, 12).map((b, idx) => `- [${idx + 1}] ${String(b || '').replace(/\s+/g, ' ').trim().slice(0, 240)}`).join('\n');
    return {
      errorResult: {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_FAILED_CCPLAN**: Cannot unlock \`STAGE_2_EXECUTION\` while \`auto_ccplan\` deterministic blueprint verification failed with ${state.auto_ccplan_blockers.length} unresolved blocker(s):\n${blockerList}\n\n*Remediation*: Fix the blueprint blocker(s) above and re-run \`planning_cplan\` (or \`planning_get_status(verify_blueprint: true)\`) before unlocking execution.`
        }]
      }
    };
  }
  if (isXplanAutoRem) {
    const remGateErr = evaluateXplanAutoRemediateGate(state, activeProfile, plannedSteps, (args && args.workspace_path) || '');
    if (remGateErr) return { errorResult: remGateErr };
    confirmation = 'sprint';
  }
  const nextStepNum = findLowestUncompletedStepNum(plannedSteps, completedList);
  const hasNextPlannedStep = plannedSteps.length >= nextStepNum;
  const rawStepTier = hasNextPlannedStep ? classifyStepModelTier(plannedSteps[nextStepNum - 1], activeProfile) : null;
  const escalatedStepInfo = state.step_fail_counts && state.step_fail_counts[nextStepNum];
  const nextStepTier = (escalatedStepInfo && escalatedStepInfo.escalated_tier) || rawStepTier;
  return { rawConfirmation, confirmation, activeProfile, plannedSteps, completedList, completedCount, nextStepNum, hasNextPlannedStep, nextStepTier };
}

function validateApproveModelAndLeaseGates(args, entry, state, tPath, ctx) {
  const { confirmation, activeProfile, nextStepNum, nextStepTier } = ctx;
  const detectedTelemetry = detectModelTelemetryFromTranscript(tPath);
  const telemetry = (detectedTelemetry && detectedTelemetry.modelFamily !== 'unknown')
    ? detectedTelemetry
    : (state.approved_executor_model || detectedTelemetry);
  const approveTargetTier = nextStepTier || (activeProfile === 'neon_high' ? 'NEON_HIGH' : 'HELIUM_HIGH');
  const approveBloat = scanTranscriptBloatTelemetry(tPath);
  let eofEscapeHatchAllowed = false;
  if (args.bypass_model_gate !== true && telemetry.modelFamily !== 'unknown') {
    const compat = evaluateStepModelCompatibility(approveTargetTier, telemetry, { recentEofCount: approveBloat.recentEofCount });
    if (compat.eofEscapeHatch) eofEscapeHatchAllowed = true;
    if (!compat.ok) {
      const hint = compat.code === 'BLOCKED_BY_PLANNER_IN_EXECUTION_SENTRY'
        ? (telemetry.isNeon && telemetry.effortTier === 'xhigh'
          ? `Neon (XHigh) ("${compat.actualLabel}") is strictly reserved for Stage 1 planning and \`cplan\`, and is blocked in Stage 2 execution.`
          : `Planner model ("${compat.actualLabel}") cannot execute ${compat.requiredTier} steps in Stage 2 (Neon (High) is permitted strictly on [MODEL: NEON_HIGH] steps).`)
        : (compat.code === 'BLOCKED_BY_STEP_EFFORT_UNDERPROVISION'
          ? `Step ${nextStepNum} requires **${compat.requiredTier}** ("${compat.expectedPrimary}"), but active selector is under-provisioned ("${compat.actualLabel}").`
          : (compat.code === 'BLOCKED_BY_STEP_EFFORT_OVERPROVISION'
            ? `Step ${nextStepNum} requires **${compat.requiredTier}** ("${compat.expectedPrimary}"), but active selector is over-provisioned ("${compat.actualLabel}").`
            : (compat.code === 'BLOCKED_BY_RETIRED_OR_WEAK_MODEL'
              ? `Model ("${compat.actualLabel}") is retired or below the Neon/Helium execution threshold.`
              : `Step ${nextStepNum} requires model tier **${compat.requiredTier}**, but active selector is "${compat.actualLabel}".`)));
      return {
        errorResult: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **TURN0_WRONG_MODEL_HALT** (${compat.code}): ${hint}\n*Remediation*: Switch model dropdown to **${compat.expectedPrimary}**, then re-issue "${confirmation}".`
          }]
        }
      };
    }
  }
  const approveLaneTargets = collectStateTargetFiles(state, entry.workspaceRoot);
  if (approveLaneTargets.length > 0 && pgDb && typeof pgDb.findTargetFileConflictsInSqlite === 'function') {
    const approveConflicts = pgDb.findTargetFileConflictsInSqlite(entry.workspaceRoot, entry.laneId, approveLaneTargets);
    if (approveConflicts && Array.isArray(approveConflicts.hardConflicts) && approveConflicts.hardConflicts.length > 0) {
      return { errorResult: formatTargetFileConflictError(approveConflicts.hardConflicts) };
    }
  }
  const hasActiveLockedPlan = Array.isArray(ctx.plannedSteps) && ctx.plannedSteps.length > 0 &&
    Boolean(state.plan && (state.plan.plan_path || state.plan.feature));
  const isLeaseExpiredRenewal = state.stage === 'STAGE_1_DISCUSSION' && Boolean(state.lease_expired_at) && hasActiveLockedPlan;
  let refreshedStage2TreeHash = null;
  if (state.stage === 'STAGE_2_EXECUTION' || isLeaseExpiredRenewal) {
    invalidateTreeHashCache(entry.workspaceRoot);
    refreshedStage2TreeHash = computeLaneAwareTreeHash(entry.workspaceRoot, approveLaneTargets).currHash;
  } else if (state.working_tree_hash && state.working_tree_hash !== 'untracked') {
    const { fullTreeHash: rawApproveFullHash, currHash: currentTreeHash } = computeLaneAwareTreeHash(entry.workspaceRoot, approveLaneTargets);
    if (currentTreeHash !== state.working_tree_hash && rawApproveFullHash !== state.working_tree_hash && currentTreeHash !== 'untracked') {
      return {
        errorResult: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_WORKING_TREE_MUTATION**: Working tree code files were modified during Stage 1 Planning.\n\nBaseline Hash: \`${state.working_tree_hash}\`\nCurrent Hash:  \`${currentTreeHash}\`\n\n*Remediation*: Revert unapproved code modifications (\`svn revert -R .\`) or re-anchor the plan baseline with \`planning_cplan\` (\`preserve_progress: true\`).`
          }]
        }
      };
    }
  }
  return { telemetry, approveTargetTier, approveBloat, eofEscapeHatchAllowed, approveLaneTargets, refreshedStage2TreeHash, isLeaseExpiredRenewal };
}

function parseApproveExecutionMode(rawConfirmation, confirmation, plannedSteps, completedCount) {
  const sprintMatch = confirmation.match(BOUNDED_SPRINT_REGEX);
  if (BATCH_REGEX.test(confirmation)) {
    return { mode: 'BATCH_EXECUTION', allowedSteps: Infinity };
  }
  if (sprintMatch) {
    const requestedN = parseInt(sprintMatch[1], 10);
    if (!Number.isFinite(requestedN) || requestedN <= 0) {
      return {
        errorResult: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **INVALID_CONFIRMATION**: Sprint step count must be >= 1 (received "${rawConfirmation}").\n\n*Remediation*: Use "go" (1 step), "go <N>" (e.g. "go 3"), or "go all".`
          }]
        }
      };
    }
    const plannedCount = plannedSteps.length;
    const remainingCount = plannedCount > completedCount ? (plannedCount - completedCount) : requestedN;
    const clampedN = Math.min(requestedN, Math.max(1, remainingCount));
    if (clampedN === 1 && requestedN === 1) return { mode: 'STEP_BY_STEP', allowedSteps: 1 };
    return { mode: 'BOUNDED_SPRINT', allowedSteps: clampedN };
  }
  if (SINGLE_STEP_REGEX.test(confirmation)) {
    return { mode: 'STEP_BY_STEP', allowedSteps: 1 };
  }
  return {
    errorResult: {
      isError: true,
      content: [{
        type: 'text',
        text: `[BLOCKED] **INVALID_CONFIRMATION**: "${rawConfirmation}" is not an authorised command.\n\nAuthorised commands are strictly:\n- Single-step execution: "go" or "proceed"\n- Bounded sprint (N steps): "go <N>" or "proceed <N>" (e.g. "go 3")\n- Batch / Goal execution: "go all", "proceed all", or "sprint"\n\nExecution remains locked in STAGE_1_DISCUSSION.`
      }]
    }
  };
}

function validateApproveBatchModelsAndNonce(args, state, tPath, ctx) {
  const { confirmation, activeProfile, plannedSteps, completedList, telemetry, approveBloat, mode, allowedSteps } = ctx;
  let clampedMode = mode;
  let clampedAllowedSteps = allowedSteps;
  let clampedSprintBanner = '';
  if (args.bypass_model_gate !== true && telemetry.modelFamily !== 'unknown' && plannedSteps.length > 0) {
    const completedNumSet = new Set(completedList.filter(s => s && s.status !== 'FAILED' && s.step != null).map(s => Number(s.step)));
    const remainingStepNums = [];
    for (let i = 0; i < plannedSteps.length; i++) {
      if (!completedNumSet.has(i + 1)) remainingStepNums.push(i + 1);
    }
    const batchWindow = mode === 'BATCH_EXECUTION'
      ? remainingStepNums
      : (mode === 'BOUNDED_SPRINT' ? remainingStepNums.slice(0, allowedSteps) : remainingStepNums.slice(0, 1));
    for (let bi = 0; bi < batchWindow.length; bi++) {
      const sn = batchWindow[bi];
      const rawBatchTier = classifyStepModelTier(plannedSteps[sn - 1], activeProfile);
      const escBatchInfo = state.step_fail_counts && state.step_fail_counts[sn];
      const stepReqTier = (escBatchInfo && escBatchInfo.escalated_tier) || rawBatchTier;
      const bCompat = evaluateStepModelCompatibility(stepReqTier, telemetry, { recentEofCount: approveBloat.recentEofCount });
      if (!bCompat.ok) {
        const isEffortOrTierBoundary =
          bCompat.code === 'BLOCKED_BY_STEP_EFFORT_UNDERPROVISION' ||
          bCompat.code === 'BLOCKED_BY_STEP_EFFORT_OVERPROVISION' ||
          bCompat.code === 'BLOCKED_BY_PLANNER_IN_EXECUTION_SENTRY' ||
          bCompat.code === 'BLOCKED_BY_STEP_MODEL_SENTRY';
        if (mode === 'BATCH_EXECUTION' && /^sprint$/i.test(confirmation) && bi > 0 && isEffortOrTierBoundary) {
          clampedMode = 'BOUNDED_SPRINT';
          clampedAllowedSteps = bi;
          clampedSprintBanner = `\n[AUTO_CLAMPED_SPRINT: S${batchWindow[0]}${bi > 1 ? `..S${batchWindow[bi - 1]}` : ''} | pause before S${sn} (${bCompat.expectedPrimary})]`;
          break;
        }
        const prefixHint = bi > 0
          ? `Run \`go ${bi}\` first to execute compatible step(s) [${batchWindow.slice(0, bi).map(n => `S${n}`).join(',')}], then switch model dropdown to **${bCompat.expectedPrimary}** for Step ${sn}.`
          : `Switch model dropdown to **${bCompat.expectedPrimary}**, then re-issue "${confirmation}".`;
        const bReason = bCompat.code === 'BLOCKED_BY_STEP_EFFORT_UNDERPROVISION'
          ? `Step ${sn} requires **${bCompat.requiredTier}** ("${bCompat.expectedPrimary}"), but active selector is under-provisioned ("${bCompat.actualLabel}").`
          : (bCompat.code === 'BLOCKED_BY_STEP_EFFORT_OVERPROVISION'
            ? `Step ${sn} requires **${bCompat.requiredTier}** ("${bCompat.expectedPrimary}"), but active selector is over-provisioned ("${bCompat.actualLabel}").`
            : `Step ${sn} requires model tier **${bCompat.requiredTier}** ("${bCompat.expectedPrimary}"), but active selector is "${bCompat.actualLabel}".`);
        return {
          errorResult: {
            isError: true,
            content: [{
              type: 'text',
              text: `[BLOCKED] **TURN0_WRONG_MODEL_HALT** (${bCompat.code}): Requested batch "${confirmation}" crosses a model/effort boundary at Step ${sn}. ${bReason}\n*Remediation*: ${prefixHint}`
            }]
          }
        };
      }
    }
  }
  let nextApprovalStepIndex = state.last_approval_step_index;
  if (state.plan_nonce) {
    const nonceTPath = args.conversation_id ? resolveActiveTranscriptPath(args.conversation_id) : tPath;
    if (nonceTPath) {
      const planCreatedAtMs = (state.plan && state.plan.created_at) ? new Date(state.plan.created_at).getTime() : 0;
      const verification = verifyCausalNonceInTranscript(nonceTPath, state.plan_nonce, state.last_approval_step_index || 0, planCreatedAtMs);
      if (verification.ok && typeof verification.stepIndex === 'number') {
        nextApprovalStepIndex = verification.stepIndex;
      } else if (!verification.ok && !verification.fastPathSkipped && !args.bypass_nonce_check) {
        console.error('[PlanningGuard] Causal Nonce verification note:', verification.reason);
      }
    }
  }
  if (clampedSprintBanner) {
    return { nextApprovalStepIndex, mode: clampedMode, allowedSteps: clampedAllowedSteps, clampedSprintBanner };
  }
  return { nextApprovalStepIndex };
}

module.exports = {
  validateApproveEntryAndTripwire,
  validateApproveModelAndLeaseGates,
  parseApproveExecutionMode,
  validateApproveBatchModelsAndNonce
};
