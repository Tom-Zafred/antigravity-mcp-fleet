'use strict';

/**
 * planning-guard v7.0.1 - L3 Session, Cockpit & Boundary Handoff Handlers (pg_handler_session.js)
 * Architecture: Flat Acyclic DAG (L3: ./pg_state, ./pg_sg_*)
 * Author: Tom Zafred (Biomed Systems Limited)
 * Pure 7-bit ASCII, LF line endings, no BOM, zero empty catches.
 */

const { MODEL_TIER_DROPDOWN_MAP } = require('./pg_state');
const { resolveNextDropdown } = require('./pg_sg_anir');
const { computeSessionHealth } = require('./pg_sg_health');
const { exportSessionState, inspectSessionLineage } = require('./pg_sg_handoff');
const { resumeSessionState, computeHealthWithResume } = require('./pg_sg_resume');
const { handleReanchorConstraints } = require('./pg_sg_reanchor');
const { handleOpenCockpit, handleRefreshCockpit } = require('./pg_sg_cockpit');

function buildMergedArgs(args, entry) {
  const safeArgs = (args && typeof args === 'object' && !Array.isArray(args)) ? { ...args } : {};
  if (!safeArgs.workspace_path && entry && entry.workspaceRoot) safeArgs.workspace_path = entry.workspaceRoot;
  if (!safeArgs.lane && entry && entry.laneId && (!safeArgs.resume || entry.laneId !== 'default')) safeArgs.lane = entry.laneId;
  return safeArgs;
}

function buildRuntimeOpts(mergedArgs, entry, opts) {
  const safeOpts = (opts && typeof opts === 'object') ? { ...opts } : {};
  if (!safeOpts.workspacePath && mergedArgs.workspace_path) safeOpts.workspacePath = mergedArgs.workspace_path;
  if (!safeOpts.lane) {
    if (mergedArgs.lane) safeOpts.lane = mergedArgs.lane;
    else if (entry && entry.laneId && (!mergedArgs.resume || entry.laneId !== 'default')) safeOpts.lane = entry.laneId;
  }
  return safeOpts;
}

function toTextToolResult(res, fallbackPrefix) {
  if (res && Array.isArray(res.content)) return res;
  const text = (res && typeof res.text === 'string' && res.text.trim())
    ? res.text
    : `${fallbackPrefix}: ${res && res.ok ? 'OK' : 'FAILED'}`;
  const out = { content: [{ type: 'text', text }] };
  if (res && res.isError) out.isError = true;
  else if (res && res.ok === false) out.isError = true;
  return out;
}

function handleSessionGetHealth(args = {}, entry = null, _state = null, opts = {}) {
  try {
    const mergedArgs = buildMergedArgs(args, entry);
    const runOpts = buildRuntimeOpts(mergedArgs, entry, opts);
    const res = mergedArgs.resume === true
      ? computeHealthWithResume(mergedArgs, runOpts)
      : computeSessionHealth(mergedArgs, runOpts);
    return toTextToolResult(res, '[SG2]');
  } catch (err) {
    const msg = err && err.message ? err.message : 'HEALTH_FAILED';
    return { isError: true, content: [{ type: 'text', text: `[SG2|ST:WARN|ERR:${msg}]` }] };
  }
}

function handlePlanningSession(args = {}, entry = null, _state = null, opts = {}) {
  const mergedArgs = buildMergedArgs(args, entry);
  const runOpts = buildRuntimeOpts(mergedArgs, entry, opts);
  const action = String(mergedArgs.action || '').trim().toLowerCase();
  try {
    if (action === 'export') {
      return toTextToolResult(exportSessionState(mergedArgs, runOpts), '[SESSION_EXPORT]');
    }
    if (action === 'resume') {
      return toTextToolResult(resumeSessionState(mergedArgs, runOpts), '[SESSION_RESUME]');
    }
    if (action === 'lineage') {
      return toTextToolResult(inspectSessionLineage(mergedArgs, runOpts), '[SESSION_LINEAGE]');
    }
    if (action === 'reanchor') {
      return toTextToolResult(handleReanchorConstraints(mergedArgs, runOpts), '[SESSION_REANCHOR]');
    }
    return {
      isError: true,
      content: [{
        type: 'text',
        text: `[BLOCKED] Unsupported planning_session action "${action}". Valid actions: export, resume, lineage, reanchor.`
      }]
    };
  } catch (err) {
    const msg = err && err.message ? err.message : 'SESSION_ACTION_FAILED';
    return { isError: true, content: [{ type: 'text', text: `[SESSION_ERROR] ${msg}` }] };
  }
}

function handlePlanningCockpit(args = {}, entry = null, _state = null, opts = {}) {
  const mergedArgs = buildMergedArgs(args, entry);
  const runOpts = buildRuntimeOpts(mergedArgs, entry, opts);
  const action = String(mergedArgs.action || 'open').trim().toLowerCase();
  try {
    if (action === 'refresh') return handleRefreshCockpit(mergedArgs, runOpts);
    if (action === 'open' || action === '') return handleOpenCockpit(mergedArgs, runOpts);
    return {
      isError: true,
      content: [{
        type: 'text',
        text: `[BLOCKED] Unsupported planning_cockpit action "${action}". Valid actions: open, refresh.`
      }]
    };
  } catch (err) {
    const msg = err && err.message ? err.message : 'COCKPIT_ACTION_FAILED';
    return { isError: true, content: [{ type: 'text', text: `[COCKPIT_ERROR] ${msg}` }] };
  }
}

function collectBoundaryMilestones(state, boundary) {
  const out = [`BOUNDARY_${boundary}`];
  const done = state && Array.isArray(state.completed_steps) ? state.completed_steps : [];
  for (const item of done.slice(-4)) {
    if (!item || item.status === 'FAILED') continue;
    const stepNum = item.step_number || item.step || '?';
    const summary = String(item.summary || item.step_summary || 'completed').replace(/\s+/g, ' ').trim().slice(0, 90);
    out.push(`S${stepNum}: ${summary}`);
  }
  return out;
}

function collectBoundaryPendingTasks(state, boundary, boundaryCtx) {
  if (Array.isArray(boundaryCtx.pendingTasks) && boundaryCtx.pendingTasks.length > 0) {
    return boundaryCtx.pendingTasks.map((t) => String(t).slice(0, 140));
  }
  const planned = state && state.plan && Array.isArray(state.plan.steps) ? state.plan.steps : [];
  const nextNum = Number(boundaryCtx.nextStepNum || (state && state.next_step) || 0);
  if (boundary === 'GOAL_ACHIEVED') {
    return ['Run strict post-sprint xplan or advance to next wave'];
  }
  if (nextNum > 0 && planned.length >= nextNum) {
    const tier = boundaryCtx.nextTier || (state && state.next_step_model) || 'HELIUM_HIGH';
    const meta = MODEL_TIER_DROPDOWN_MAP[tier] || MODEL_TIER_DROPDOWN_MAP.HELIUM_HIGH;
    const target = meta ? meta.primaryDropdown : 'Gemini Helium (High)';
    const stepObj = planned[nextNum - 1];
    const title = stepObj && typeof stepObj === 'object' ? (stepObj.title || stepObj.description || '') : String(stepObj || '');
    return [`Execute Step ${nextNum}/${planned.length} on ${target}${title ? `: ${String(title).slice(0, 80)}` : ''}`];
  }
  return [`Resume from boundary ${boundary}`];
}

function autoStageBoundaryHandoff(entry, state, boundaryCtx = {}, opts = {}) {
  const ctx = (boundaryCtx && typeof boundaryCtx === 'object') ? boundaryCtx : {};
  const boundary = String(ctx.boundary || 'STEP_RATCHET').trim().toUpperCase();
  try {
    const wsPath = String((entry && entry.workspaceRoot) || ctx.workspacePath || '').trim();
    if (!wsPath) return { ok: false, staged: false, boundary, handoffId: null, banner: '' };
    const laneId = String((entry && entry.laneId) || ctx.laneId || 'default').trim() || 'default';
    const convId = String(
      ctx.conversationId
      || (state && state.last_conversation_id)
      || (state && state.owner_conversation_id)
      || (state && state.plan && state.plan.conversation_id)
      || `boundary-${boundary.toLowerCase()}`
    ).trim();
    const featureRaw = String(ctx.feature || (state && state.active_feature) || 'ACTIVE_PLAN').trim();
    const moduleName = `${featureRaw} [${boundary}]`.slice(0, 120);
    const pendingTasks = collectBoundaryPendingTasks(state, boundary, ctx);
    const milestones = Array.isArray(ctx.completedMilestones) && ctx.completedMilestones.length > 0
      ? ctx.completedMilestones.map((m) => String(m).slice(0, 140))
      : collectBoundaryMilestones(state, boundary);
    const constraints = Array.isArray(ctx.activeConstraints) && ctx.activeConstraints.length > 0
      ? ctx.activeConstraints.map((c) => String(c).slice(0, 140))
      : ['!EM_DASH', '!GIT_COMMANDS', '!PROPRIETARY_TOKENS'];
    const exportArgs = {
      conversation_id: convId,
      workspace_path: wsPath,
      lane: laneId,
      module_name: moduleName,
      completed_milestones: milestones,
      pending_tasks: pendingTasks,
      active_constraints: constraints,
      format: 'anir',
      force: true
    };
    const exportOpts = {
      ...opts,
      lane: laneId,
      skipVcs: opts.skipVcs !== false,
      activeTier: ctx.nextTier || (state && state.next_step_model) || opts.activeTier
    };
    const res = exportSessionState(exportArgs, exportOpts);
    const ok = Boolean(res && res.ok);
    const handoffId = res && res.handoffId ? String(res.handoffId) : 'none';
    const nextDropdown = (res && res.nextDropdown) || resolveNextDropdown(pendingTasks, { pgState: state });
    const resumeVerb = boundary === 'GOAL_ACHIEVED' ? ' xplan' : ' sprint';
    const banner = ok
      ? (ctx.stayWarm === true
        ? `\n[HANDOFF_BACKED_UP|BOUNDARY=${boundary}|ID=${handoffId}|LANE=${laneId}|STAY_WARM: execute directly here with "sprint"]`
        : `\n[HANDOFF_STAGED|BOUNDARY=${boundary}|ID=${handoffId}|LANE=${laneId}|NEXT=${nextDropdown}|NO_MIGRATE_NEEDED: open new chat & type "resume${resumeVerb}"]`)
      : '';
    return { ok, staged: ok, boundary, handoffId: ok ? handoffId : null, laneId, nextDropdown, banner };
  } catch (err) {
    return {
      ok: false,
      staged: false,
      boundary,
      handoffId: null,
      error: err && err.message ? err.message : 'AUTO_STAGE_FAILED',
      banner: ''
    };
  }
}

module.exports = {
  handleSessionGetHealth,
  handlePlanningSession,
  handlePlanningCockpit,
  autoStageBoundaryHandoff
};
