'use strict';

/**
 * planning-guard v7.0.1 - CPLAN Entry, Lane Ownership, Profile & Grounding Guards (pg_cplan_guards.js)
 * Architecture: Flat 185-File Acyclic DAG (imports strictly Node builtins, ./pg_state, ./pg_telemetry, ./pg_compiler, ./pg_db)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const crypto = require('node:crypto');
const {
  AWAITING_APPROVAL_GUARD_TTL_MS,
  getWorkspaceEntry,
  normalizeLaneId
} = require('./pg_state');
const {
  detectModelTelemetryFromTranscript,
  evaluatePlannerModelCompatibility,
  extractConversationIdFromBrainPath,
  isConversationLineageHandoff,
  isTrustedTranscriptPath,
  resolveIncomingConversationId,
  resolveLiveOrExplicitTranscript
} = require('./pg_telemetry');
const { lintStepsAgainstDelegation } = require('./pg_compiler');
const pgDb = require('./pg_db');

function validateCplanEntryGates(args, entry, assertKernelTriggersIntact) {
  const cplanMode = String(args.mode || 'single').trim().toLowerCase();
  const validModes = new Set(['single', 'draft_start', 'draft_append', 'draft_commit', 'patch_step', 'patch_op']);
  if (!validModes.has(cplanMode)) {
    return {
      ok: false,
      errorResult: {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **INVALID_CPLAN_MODE**: Unsupported planning_cplan mode "${cplanMode}". Expected one of: single, draft_start, draft_append, draft_commit, patch_step, patch_op.`
        }]
      }
    };
  }
  const initialExplicitPath = args.plan_path || args.plan_file || args.artifact_path || args.path;
  if (
    args.bypass_model_gate !== true &&
    args.transcript_path &&
    global.__PLANNING_GUARD_STDIO_ACTIVE__ === true &&
    process.env.AGY_ALLOW_TEST_TRANSCRIPT_PATH !== '1' &&
    !isTrustedTranscriptPath(args.transcript_path)
  ) {
    return {
      ok: false,
      errorResult: {
        isError: true,
        content: [{
          type: 'text',
          text: '[BLOCKED] **TURN0_WRONG_MODEL_HALT** (BLOCKED_BY_UNTRUSTED_TRANSCRIPT_PATH): Explicit `transcript_path` override failed trust verification in live stdio mode.\n*Remediation*: Omit `transcript_path` so the server auto-discovers the active trusted transcript, or pass a path inside the authorised Antigravity brain directory.'
        }]
      }
    };
  }
  const cplanTPath = resolveLiveOrExplicitTranscript(args, entry.workspaceRoot, initialExplicitPath || 'sqlite://plans.db');
  const cplanTelemetry = detectModelTelemetryFromTranscript(cplanTPath);
  if (args.bypass_model_gate !== true) {
    const plannerCheck = evaluatePlannerModelCompatibility(cplanTelemetry);
    if (!plannerCheck.ok) {
      const retiredNote = cplanTelemetry.isRetiredModel
        ? ` (retired model family "${cplanTelemetry.modelFamily}" is decommissioned; BLOCKED_BY_WEAK_PLANNER_MODEL)`
        : '';
      return {
        ok: false,
        errorResult: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **TURN0_WRONG_MODEL_HALT** (${plannerCheck.code}): Active model ("${cplanTelemetry.rawLabel}") is not authorised for Stage 1 \`cplan\` blueprinting${retiredNote}.\n*Remediation*: Authorised Stage 1 planners are **${plannerCheck.expectedPrimary}** (default) and **Gemini 4 Carbon (High/Medium)** (Architect tier for >=2 complexity triggers; or **Gemini 4 Neon (XHigh)**). Switch model selector before calling \`planning_cplan\`.`
          }]
        }
      };
    }
  }
  const cplanTrigBlock = assertKernelTriggersIntact(entry.workspaceRoot);
  if (cplanTrigBlock) return { ok: false, errorResult: cplanTrigBlock };
  return { ok: true, cplanMode, initialExplicitPath, cplanTPath, cplanTelemetry };
}

function tryAutoAllocateCplanLane(args, entry, incomingConvId, occupantLabel) {
  const lanesSnap = (pgDb && typeof pgDb.listWorkspaceLanesInSqlite === 'function')
    ? pgDb.listWorkspaceLanesInSqlite(entry.workspaceRoot, { status: 'ACTIVE' })
    : { activeCount: 0, maxLanes: 12, lanes: [] };
  const maxLanes = Number(lanesSnap && lanesSnap.maxLanes) || 12;
  if (lanesSnap.activeCount >= maxLanes) {
    return {
      ok: false,
      errorResult: {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_LANE_CAP**: Workspace already has ${lanesSnap.activeCount}/${maxLanes} active lanes.\n\n*Remediation*: Release a finished or stale lane via \`planning_archive(action: "release_lane", lane: "<lane_id>")\`, or pass \`lane: "default", force_takeover: true\` to override an existing lane.`
        }]
      }
    };
  }
  let nextLaneId = (pgDb && typeof pgDb.deriveReadableLaneId === 'function')
    ? pgDb.deriveReadableLaneId(args.feature || args.title || args.name, incomingConvId)
    : normalizeLaneId(`lane-${String(incomingConvId || 'chat').slice(0, 4)}`);
  const activeSet = new Set((lanesSnap.lanes || []).map(l => l.lane_id));
  if (nextLaneId === 'default' || activeSet.has(nextLaneId)) {
    const suffix = crypto.createHash('sha1').update(`${incomingConvId || ''}:${Date.now()}:${activeSet.size}`).digest('hex').slice(0, 4);
    nextLaneId = normalizeLaneId(`${nextLaneId}-${suffix}`);
  }
  const nextEntry = getWorkspaceEntry({ ...args, lane: nextLaneId });
  return {
    ok: true,
    entry: nextEntry,
    state: nextEntry.state,
    banner: `\n[AUTO_LANE_DECOUPLED: Default lane occupied by ${occupantLabel}; opened lane "${nextEntry.laneId}"]`
  };
}

function checkStageConflictAndAllocate(args, entry, state, ctx) {
  const { hasExplicitLane, incomingConvId, activeOwnerConvId, activeSprintUpdatedMs, activeSprintIsFresh } = ctx;
  const pausedPhases = ['AWAITING_XPLAN', 'EXECUTING', 'STEP_FAILED', 'ROLLED_BACK', 'CROSS_FAMILY_PAUSE'];
  if (state.stage === 'STAGE_2_EXECUTION' && activeSprintIsFresh) {
    const check = isConversationLineageHandoff(activeOwnerConvId, incomingConvId, entry.workspaceRoot, { stateUpdatedMs: activeSprintUpdatedMs });
    if (!check.ok && args.force_takeover !== true) {
      if (!hasExplicitLane && entry.laneId === 'default') return tryAutoAllocateCplanLane(args, entry, incomingConvId, activeOwnerConvId);
      return {
        ok: false,
        errorResult: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_CONCURRENT_ACTIVE_SPRINT**: Workspace already has an active Stage 2 sprint ("${state.active_feature || 'Unnamed'}") owned by conversation \`${activeOwnerConvId}\` (incoming: \`${incomingConvId}\`).\n\n*Remediation*: Wait for the active sprint to finish or re-lock, hand off via \`/migrate\` -> \`/resume\`, or pass \`force_takeover: true\` if explicitly authorised by the operator.`
          }]
        }
      };
    }
    const banner = check.ok
      ? `\n[SESSION_HANDOFF_TAKEOVER: Inherited STAGE_2_EXECUTION sprint "${state.active_feature || 'Unnamed'}" from predecessor conversation ${activeOwnerConvId} (${check.reason}).]`
      : `\n[CONCURRENT_PLAN_TAKEOVER_ADVISORY: Forced takeover of STAGE_2_EXECUTION sprint "${state.active_feature || 'Unnamed'}" previously owned by conversation ${activeOwnerConvId}.]`;
    return { ok: true, entry, state, banner };
  }
  if (state.stage === 'AWAITING_APPROVAL') {
    const awaitingCreatedMs = (state.plan && state.plan.created_at ? Date.parse(state.plan.created_at) : 0) || activeSprintUpdatedMs;
    const awaitingIsFresh = Number.isFinite(awaitingCreatedMs) && (Date.now() - awaitingCreatedMs) < AWAITING_APPROVAL_GUARD_TTL_MS;
    const handoffCheck = isConversationLineageHandoff(activeOwnerConvId, incomingConvId, entry.workspaceRoot, { stateUpdatedMs: awaitingCreatedMs });
    if (awaitingIsFresh && !handoffCheck.ok && args.force_takeover !== true) {
      if (!hasExplicitLane && entry.laneId === 'default') return tryAutoAllocateCplanLane(args, entry, incomingConvId, activeOwnerConvId);
      return {
        ok: false,
        errorResult: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_CONCURRENT_AWAITING_APPROVAL**: Workspace already has a fresh AWAITING_APPROVAL blueprint ("${state.active_feature || 'Unnamed'}") owned by conversation \`${activeOwnerConvId}\` (incoming: \`${incomingConvId}\`).\n\n*Remediation*: Wait for the sibling blueprint to expire or complete, hand off via \`/migrate\` -> \`/resume\`, or pass \`force_takeover: true\` if explicitly authorised by the operator.`
          }]
        }
      };
    }
    const banner = handoffCheck.ok
      ? `\n[SESSION_HANDOFF_TAKEOVER: Inherited AWAITING_APPROVAL blueprint "${state.active_feature || 'Unnamed'}" from predecessor conversation ${activeOwnerConvId} (${handoffCheck.reason}).]`
      : `\n[CONCURRENT_PLAN_TAKEOVER_ADVISORY: Replaced AWAITING_APPROVAL blueprint "${state.active_feature || 'Unnamed'}" previously owned by conversation ${activeOwnerConvId}.]`;
    return { ok: true, entry, state, banner };
  }
  if (
    !hasExplicitLane && entry.laneId === 'default' && args.force_takeover !== true &&
    state.stage === 'STAGE_1_DISCUSSION' && state.plan &&
    pausedPhases.includes(String(state.workflow_phase || '').toUpperCase()) && activeSprintIsFresh
  ) {
    const pausedCheck = isConversationLineageHandoff(activeOwnerConvId, incomingConvId, entry.workspaceRoot, { stateUpdatedMs: activeSprintUpdatedMs });
    if (!pausedCheck.ok) return tryAutoAllocateCplanLane(args, entry, incomingConvId, activeOwnerConvId);
  }
  return { ok: true, entry, state, banner: '' };
}

function enforceConcurrentLaneOwnership(args, entry, state, initialExplicitPath, cplanTPath) {
  const rawExplicitLane = args.lane || args.lane_id || args.channel_name;
  const hasExplicitLane = typeof rawExplicitLane === 'string' && rawExplicitLane.trim().length > 0;
  const incomingConvId = resolveIncomingConversationId(args, initialExplicitPath || 'sqlite://plans.db', cplanTPath);
  const activeOwnerConvId = state.owner_conversation_id || extractConversationIdFromBrainPath(state.plan && state.plan.plan_path);
  const activeSprintUpdatedMs = state.updated_at ? Date.parse(state.updated_at) : 0;
  const activeSprintIsFresh = Number.isFinite(activeSprintUpdatedMs) && (Date.now() - activeSprintUpdatedMs) < (30 * 60 * 1000);
  let concurrentTakeoverBanner = '';
  if (activeOwnerConvId && incomingConvId && activeOwnerConvId !== incomingConvId) {
    const conflict = checkStageConflictAndAllocate(args, entry, state, {
      hasExplicitLane,
      incomingConvId,
      activeOwnerConvId,
      activeSprintUpdatedMs,
      activeSprintIsFresh
    });
    if (!conflict.ok) return conflict;
    entry = conflict.entry;
    state = conflict.state;
    concurrentTakeoverBanner = conflict.banner || '';
  }
  if (pgDb && typeof pgDb.listWorkspaceLanesInSqlite === 'function' && args.force_takeover !== true) {
    const capSnap = pgDb.listWorkspaceLanesInSqlite(entry.workspaceRoot, { status: 'ACTIVE' });
    const maxLanes = Number(capSnap && capSnap.maxLanes) || 12;
    const laneAlreadyActive = (capSnap.lanes || []).some(l => l.lane_id === entry.laneId);
    if (!laneAlreadyActive && capSnap.activeCount >= maxLanes) {
      return {
        ok: false,
        errorResult: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_LANE_CAP**: Workspace already has ${capSnap.activeCount}/${maxLanes} active lanes.\n\n*Remediation*: Release a finished or stale lane via \`planning_archive(action: "release_lane", lane: "<lane_id>")\`, or pass \`force_takeover: true\` on an existing lane.`
          }]
        }
      };
    }
  }
  if (args.workspace_defaults && typeof args.workspace_defaults === 'object' && typeof pgDb.upsertWorkspaceDefaultsInSqlite === 'function') {
    pgDb.upsertWorkspaceDefaultsInSqlite(entry.workspaceRoot, args.workspace_defaults);
  }
  return { ok: true, entry, state, incomingConvId, activeOwnerConvId, concurrentTakeoverBanner };
}

function validatePlanGroundingAndDelegation(args, featureTitle, planPath, steps) {
  if (args.require_grounding === true) {
    let groundingOk = /\[GROUNDING:\s*(?:VERIFIED|EXEMPT)/i.test(featureTitle);
    if (!groundingOk && planPath && fs.existsSync(planPath.replace(/^file:\/\/\//i, ''))) {
      try {
        const pText = fs.readFileSync(planPath.replace(/^file:\/\/\//i, ''), 'utf-8');
        groundingOk = /\[GROUNDING:\s*(?:VERIFIED|EXEMPT)/i.test(pText);
      } catch (err) { void err; }
    }
    if (!groundingOk) {
      return {
        ok: false,
        errorResult: {
          isError: true,
          content: [{
            type: 'text',
            text: '[BLOCKED] **BLOCKED_BY_GROUNDING_GATE**: Plan requires empirical grounding attestation.\n\n*Remediation*: Embed `[GROUNDING: VERIFIED <hash>]` or `[GROUNDING: EXEMPT]` in the plan markdown before calling `planning_cplan`.'
          }]
        }
      };
    }
  }
  const delegationViolations = lintStepsAgainstDelegation(steps);
  if (delegationViolations) {
    let msg = '[BLOCKED] **BLOCKED_BY_ANTI_DELEGATION_MANDATE**: cplan blueprint contains instructions delegating agent tasks to the human operator:\n\n';
    delegationViolations.forEach(v => {
      msg += `- **Step ${v.stepIndex}**: \`${v.phrase}\` in "${v.text}"\n`;
      msg += '  * *Remediation*: Rewrite step to execute directly via autonomous agent tools (e.g. run_command, test runners).\n';
    });
    return { ok: false, errorResult: { isError: true, content: [{ type: 'text', text: msg }] } };
  }
  if (!Array.isArray(steps) || steps.length === 0) {
    return {
      ok: false,
      errorResult: {
        isError: true,
        content: [{
          type: 'text',
          text: '[BLOCKED] **BLOCKED_BY_EMPTY_PLAN** (`BLUEPRINT_ZERO_STEPS`): `planning_cplan` requires at least 1 planned step (`[STEP_k]`, `steps`, or `action_plan`).\n\n*Remediation*: Declare at least one `[STEP_1 | MODEL: ... | TITLE: ...]` with `[OP_1.1...]` or `[CMD_1.1...]` in the blueprint before calling `planning_cplan`.'
        }]
      }
    };
  }
  return { ok: true, planNonce: crypto.randomBytes(8).toString('hex') };
}

module.exports = {
  validateCplanEntryGates,
  tryAutoAllocateCplanLane,
  enforceConcurrentLaneOwnership,
  validatePlanGroundingAndDelegation
};
