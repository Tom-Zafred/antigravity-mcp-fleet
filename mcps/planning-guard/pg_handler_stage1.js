'use strict';

/**
 * planning-guard v7.0.1 - L3 Stage 1 Trade-offs, Approval Request & Discussion Reset (pg_handler_stage1.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:fs, node:path, ./pg_state, ./pg_telemetry, ./pg_compiler, ./pg_db, ./pg_handler_common, ./pg_handler_kpi)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  clearWorkspaceBackups,
  harvestBlastRadiusFiles,
  normaliseStepsArray
} = require('./pg_state');
const { buildStage1TelemetryAlerts } = require('./pg_telemetry');
const { lintStepsAgainstDelegation } = require('./pg_compiler');
const pgDb = require('./pg_db');
const { saveWorkspaceState } = require('./pg_handler_common');
const { setWorkflowPhase } = require('./pg_handler_kpi');

function handleProposeTradeoffs(args, entry, state) {
  if (state.stage === 'STAGE_2_EXECUTION') {
    return {
      isError: true,
      content: [{
        type: 'text',
        text: `[BLOCKED] **BLOCKED_BY_ACTIVE_SPRINT**: Cannot log Stage 1 trade-offs or reset stage to STAGE_1_DISCUSSION while \`STAGE_2_EXECUTION\` is active.\n\n*Remediation*: Complete the active sprint via \`planning_step_complete\` or explicitly reset via \`planning_reset_discussion\` first.`
      }]
    };
  }
  const rawFeature = args && (args.feature || args.title || args.topic || args.decision);
  const feature = rawFeature ? String(rawFeature).trim() : '';
  const rawApproaches = (args && (args.candidate_approaches || args.approaches || args.tradeoffs || args.options)) || [];
  const approaches = Array.isArray(rawApproaches) ? rawApproaches : [];
  if (!feature || approaches.length === 0) {
    return {
      isError: true,
      content: [{
        type: 'text',
        text: `[BLOCKED] **BLOCKED_BY_EMPTY_TRADEOFFS**: \`planning_propose_tradeoffs\` requires a non-empty \`feature\`/\`topic\` and at least 1 candidate approach in \`candidate_approaches\` (received ${approaches.length}).`
      }]
    };
  }
  state.stage = 'STAGE_1_DISCUSSION';
  const rationale = args.recommendation_rationale || args.rationale || args.recommendation || 'Architectural trade-off assessment completed.';
  state.active_feature = feature;
  state.tradeoffs = { approaches, rationale, logged_at: new Date().toISOString() };
  saveWorkspaceState(entry);

  let matrix = `### Architectural Trade-Off Analysis: ${feature}\n\n`;
  for (const app of approaches) {
    const pros = Array.isArray(app.pros) ? app.pros : (app.pros ? [app.pros] : []);
    const cons = Array.isArray(app.cons) ? app.cons : (app.cons ? [app.cons] : []);
    const isRec = Boolean(app.is_recommended || app.recommended || app.chosen);
    matrix += `#### ${isRec ? '[*] [RECOMMENDED] ' : ''}${app.name || app.title || 'Candidate Approach'}\n`;
    matrix += `**Pros**:\n${pros.map(p => `* + ${p}`).join('\n')}\n\n`;
    matrix += `**Cons**:\n${cons.map(c => `* - ${c}`).join('\n')}\n\n`;
  }
  matrix += `**Senior Rationale**: ${rationale}\n\n`;
  matrix += `*State: Logged in planning-guard. Session remains locked in STAGE_1_DISCUSSION.*`;
  const telemetryAlerts = buildStage1TelemetryAlerts(state, args, entry.workspaceRoot);
  return {
    content: [{
      type: 'text',
      text: `[ANIR_STATE: STAGE_1_DISCUSSION | TRADEOFFS_LOGGED: ${approaches.length}_OPTIONS | FEATURE: ${feature}]\n\n${matrix}${telemetryAlerts}`
    }]
  };
}

function validateApprovalStepsAndBlastRadius(args, entry, planSteps) {
  const rawDelegationViolations = lintStepsAgainstDelegation(planSteps);
  const filteredViolations = Array.isArray(rawDelegationViolations)
    ? rawDelegationViolations.filter(v => {
      const txt = String(v.text || '').trim();
      const isConciseAgentImperative = /^(?:[-*]\s+|\d+\.\s+)?(?:Run|Execute)\s+[^`\r\n]+$/i.test(txt) &&
        !/\b(?:please|you|your|kindly|feel\s+free|don't\s+forget|make\s+sure|manually|user|operator|powershell|terminal|cmd|pwsh|bash)\b/i.test(txt);
      return !isConciseAgentImperative;
    })
    : [];
  if (filteredViolations.length > 0) {
    let msg = `[BLOCKED] **BLOCKED_BY_ANTI_DELEGATION_MANDATE**: Action plan contains instructions delegating agent tasks to the human operator:\n\n`;
    filteredViolations.forEach(v => {
      msg += `- **Step ${v.stepIndex}**: \`${v.phrase}\` in "${v.text}"\n`;
      msg += `  * *Remediation*: Rewrite step to execute directly via autonomous agent tools (e.g. run_command, test runners).\n`;
    });
    return { errorResult: { isError: true, content: [{ type: 'text', text: msg }] } };
  }
  let brSection = '';
  let nextBlastRadius = null;
  if (args.blast_radius) {
    const br = args.blast_radius;
    const harvested = harvestBlastRadiusFiles(planSteps, args.plan_path, br.affected_files, entry.workspaceRoot);
    nextBlastRadius = {
      risk_level: br.risk_level || 'LOW',
      rollback_strategy: br.rollback_strategy || 'svn revert -R .',
      affected_files: harvested.length > 0 ? harvested : (br.affected_files || [])
    };
    brSection += `\n\n#### Blast Radius & Risk Estimation:\n`;
    brSection += `- **Risk Level**: ${br.risk_level || 'LOW'}\n`;
    brSection += `- **Rollback Strategy**: \`${br.rollback_strategy || 'svn revert -R .'}\`\n`;
    const isSvn = fs.existsSync(path.join(entry.workspaceRoot, '.svn'));
    const isGit = fs.existsSync(path.join(entry.workspaceRoot, '.git'));
    if (isSvn && br.rollback_strategy && /\bgit\b/i.test(br.rollback_strategy)) {
      brSection += `> [!WARNING]\n> Active repository is Subversion (SVN), but rollback strategy references Git commands. Recommended: \`svn revert -R .\`\n`;
    } else if (isGit && br.rollback_strategy && /\bsvn\b/i.test(br.rollback_strategy)) {
      brSection += `> [!WARNING]\n> Active repository is Git, but rollback strategy references SVN commands. Recommended: \`git restore .\`\n`;
    }
    if (Array.isArray(br.affected_files) && br.affected_files.length > 0) {
      brSection += `- **Affected Files (${br.affected_files.length})**:\n`;
      for (const f of br.affected_files) brSection += `  * \`${f}\`\n`;
    }
  }
  return { brSection, nextBlastRadius };
}

function handleRequestApproval(args, entry, state) {
  const planSteps = normaliseStepsArray(args.action_plan || args.steps);
  if (planSteps.length === 0) {
    return {
      isError: true,
      content: [{
        type: 'text',
        text: `[BLOCKED] **BLOCKED_BY_EMPTY_PLAN**: \`planning_request_approval\` requires at least 1 planned step in \`action_plan\` or \`steps\` (received 0).\n\n*Remediation*: Author a structured blueprint and call \`planning_cplan\` instead.`
      }]
    };
  }
  const val = validateApprovalStepsAndBlastRadius(args, entry, planSteps);
  if (val.errorResult) return val.errorResult;
  state.stage = 'AWAITING_APPROVAL';
  if (!state.plan || !Array.isArray(state.plan.steps) || state.plan.steps.length === 0) {
    state.plan = { plan_path: args.plan_path || null, steps: planSteps, created_at: new Date().toISOString() };
  }
  if (val.nextBlastRadius) state.blast_radius = val.nextBlastRadius;
  saveWorkspaceState(entry);

  let text = `### Execution Approval Request\n\n`;
  text += `**Consensus Summary**: ${args.summary_of_consensus || args.summary || 'Architectural design aligned.'}\n\n`;
  text += `**Planned Implementation Steps**:\n`;
  text += planSteps.map((s, idx) => `${idx + 1}. ${s}`).join('\n');
  text += val.brSection;
  text += `\n\n**Execution Command Options (Wait for human input)**:\n`;
  text += `- \`"go"\` or \`"proceed"\` -> Execute 1 step, then pause for review\n`;
  text += `- \`"go <N>"\` (e.g. \`"go 3"\`) -> Bounded Sprint: run N steps, then pause\n`;
  text += `- \`"go all"\` or \`"sprint"\` -> Autonomous Goal Mode (with safety circuit-breakers)\n`;
  text += `\n> [!CAUTION]\n> The execution gate is **LOCKED**. Awaiting explicit developer approval to transition to Stage 2 Execution.`;
  return { content: [{ type: 'text', text }] };
}

function handleResetDiscussion(args, entry, state) {
  state.stage = 'STAGE_1_DISCUSSION';
  setWorkflowPhase(state, 'DISCUSSION');
  state.kpi_telemetry = { self_heal_count: 0, phase_transitions: 0, verify_ms_total: 0, plan_bytes: 0, last_phase: 'DISCUSSION' };
  state.ccplan_passed_nonce = null;
  state.auto_ccplan_blockers = [];
  state.xplan_verdict = null;
  state.active_feature = null;
  state.owner_conversation_id = null;
  state.tradeoffs = null;
  state.approval = null;
  state.plan = null;
  state.blast_radius = null;
  state.plan_nonce = null;
  state.working_tree_hash = null;
  state.completed_steps = [];
  state.executed_steps = 0;
  state.allowed_steps = 0;
  state.execution_mode = null;
  state.next_step = null;
  state.next_step_model = null;
  state.last_approval_step_index = -1;
  state.last_approval_byte_offset = 0;
  state.last_approval_transcript_path = null;
  state.last_approval_tail_fingerprint = null;
  state.stage2_unlocked_at = null;
  delete state.lease_expired_at;
  state.bypass_compaction_barrier = false;
  state.approved_executor_model = null;
  state.auto_applied_patches = {};
  state.step_gate_blocks = {};
  state.step_scope_baselines = {};
  state.step_file_baselines = {};
  state.leased_files = [];
  state.lane_status = 'RELEASED';
  state.sprint_amendments = { count: 0, added_files: [], history: [] };
  clearWorkspaceBackups(entry.workspaceRoot, entry.laneId);
  state._skipLaneHeartbeat = true;
  try {
    saveWorkspaceState(entry);
  } finally {
    delete state._skipLaneHeartbeat;
  }
  try {
    if (pgDb && typeof pgDb.releaseWorkspaceLaneInSqlite === 'function') {
      pgDb.releaseWorkspaceLaneInSqlite(entry.workspaceRoot, entry.laneId, { status: 'RELEASED' });
    }
  } catch (err) { void err; }
  return {
    content: [{
      type: 'text',
      text: `[LOOP] **Planning Gate Reset**: Session returned to **STAGE_1_DISCUSSION**. Filesystem mutation is now locked.`
    }]
  };
}

module.exports = {
  handleProposeTradeoffs,
  handleRequestApproval,
  handleResetDiscussion
};
