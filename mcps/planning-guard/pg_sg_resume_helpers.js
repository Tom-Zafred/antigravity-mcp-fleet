/**
 * planning-guard v7.0.1 - Active-Lane Resume Helpers (pg_sg_resume_helpers.js)
 * Architecture: Acyclic L1 helper (zero local requires, MAX_LOC <= 160, MAX_FN_LOC <= 60)
 * Author: Tom Zafred (Biomed Systems Limited)
 */
'use strict';

const STALE_MARKER_RX = /\b(?:XPLAN_PASSED|BOUNDARY_XPLAN_PASSED)\b/i;

function isLaneStateXplanPassed(laneState) {
  if (!laneState || typeof laneState !== 'object') return false;
  const stage = String(laneState.stage || '').toUpperCase();
  const phase = String(laneState.workflow_phase || '').toUpperCase();
  const status = String(laneState.status || '').toUpperCase();
  const verdict = String(laneState.xplan_verdict || '').toUpperCase();
  if (stage === 'XPLAN_PASSED' || stage === 'COMPLETED') return true;
  if (phase === 'XPLAN_PASSED' || status === 'XPLAN_PASSED') return true;
  const total = (laneState.plan && Array.isArray(laneState.plan.steps))
    ? laneState.plan.steps.length
    : (Number.isFinite(Number(laneState.total_steps)) ? Number(laneState.total_steps) : 0);
  const done = Array.isArray(laneState.completed_steps)
    ? laneState.completed_steps.filter((s) => s && s.status !== 'FAILED').length
    : (Number.isFinite(Number(laneState.completed_steps_count)) ? Number(laneState.completed_steps_count) : 0);
  if (total > 0 && done >= total && verdict === 'PASS') return true;
  return false;
}

function isStaleXplanPassedHandoff(handoff, laneState) {
  if (!handoff || typeof handoff !== 'object') return false;
  if (isLaneStateXplanPassed(laneState)) return true;
  if (laneState && typeof laneState === 'object') {
    const laneStage = String(laneState.stage || '').toUpperCase();
    if (laneStage === 'AWAITING_XPLAN' || laneStage === 'STAGE_2_EXECUTION' || laneStage === 'AWAITING_APPROVAL') {
      return false;
    }
  }
  const pkt = (handoff.packet && typeof handoff.packet === 'object') ? handoff.packet : {};
  const haystack = [
    handoff.module_name || '',
    pkt.module_name || '',
    pkt.boundary_event || '',
    pkt.event || '',
    Array.isArray(pkt.milestones) ? pkt.milestones.join(' ') : String(pkt.milestones || '')
  ].join(' ');
  if (STALE_MARKER_RX.test(haystack)) {
    const anir = String(pkt.anir_state || '');
    if (!/\b(?:AWAITING_APPROVAL|STAGE_2_EXECUTION)\b/.test(anir)) return true;
  }
  return false;
}

function selectActivePendingHandoff(handoffs, opts = {}) {
  const list = Array.isArray(handoffs) ? handoffs.filter((h) => h && typeof h === 'object') : [];
  if (list.length === 0) return { handoff: null, skippedStale: [] };
  const getLaneState = typeof opts.getLaneState === 'function' ? opts.getLaneState : null;
  const activeDefault = [];
  const activeOther = [];
  const skippedStale = [];
  for (const h of list) {
    const lane = String(h.lane_id || 'default').trim().toLowerCase() || 'default';
    let laneState = null;
    if (getLaneState) {
      try { laneState = getLaneState(lane); } catch (err) { void err; laneState = null; }
    }
    const isStale = isStaleXplanPassedHandoff(h, laneState);
    if (isStale && lane !== 'default') {
      skippedStale.push({ handoff_id: h.handoff_id, lane_id: lane, module_name: h.module_name || '' });
      continue;
    }
    if (lane === 'default') {
      if (isStale) skippedStale.push({ handoff_id: h.handoff_id, lane_id: lane, module_name: h.module_name || '' });
      else activeDefault.push(h);
    } else {
      activeOther.push(h);
    }
  }
  if (activeDefault.length > 0) return { handoff: activeDefault[0], skippedStale };
  if (activeOther.length > 0) return { handoff: activeOther[0], skippedStale };
  return { handoff: list[0], skippedStale };
}

function readStepCounts(src) {
  if (!src || typeof src !== 'object') return { stage: 'STAGE_1_DISCUSSION', total: 0, done: 0, next: 0, verdict: '' };
  const stage = String(src.stage || 'STAGE_1_DISCUSSION').toUpperCase();
  const total = (src.plan && Array.isArray(src.plan.steps))
    ? src.plan.steps.length
    : (Number.isFinite(Number(src.total_steps)) ? Math.max(0, Number(src.total_steps)) : 0);
  const done = Array.isArray(src.completed_steps)
    ? src.completed_steps.filter((s) => s && s.status !== 'FAILED').length
    : (Number.isFinite(Number(src.completed_steps_count)) ? Math.max(0, Number(src.completed_steps_count)) : 0);
  const next = (total > 0 && done < total)
    ? (Number.isFinite(Number(src.next_step)) && Number(src.next_step) > 0 ? Math.min(total, Number(src.next_step)) : done + 1)
    : 0;
  const verdict = String(src.xplan_verdict || '').toUpperCase();
  return { stage, total, done, next, verdict };
}

function buildResumeMachineDirective(ctx = {}) {
  const src = ctx.pgState || ctx.hud || null;
  const pkt = (ctx.packet && typeof ctx.packet === 'object') ? ctx.packet : {};
  const { stage, total, done, next, verdict } = readStepCounts(src);
  const pending = Array.isArray(pkt.pending_tasks) ? pkt.pending_tasks : [];
  const pendingText = pending.join(' ');
  const modText = String((ctx.handoff && ctx.handoff.module_name) || pkt.module_name || '');
  if (stage === 'STAGE_2_EXECUTION' && total > 0 && done < total) {
    return `[RESUME_DIRECTIVE: EXEC_CMD=EXECUTE_STEP_${next}_OF_${total} | NO_SKILL_READ:1]`;
  }
  if (stage === 'AWAITING_APPROVAL' || pkt.sprint_ready) {
    return '[RESUME_DIRECTIVE: EXEC_CMD=sprint | NO_SKILL_READ:1]';
  }
  if ((total > 0 && done >= total && verdict !== 'PASS') || /\bxplan\b/i.test(pendingText) || /\bxplan\b/i.test(modText)) {
    return '[RESUME_DIRECTIVE: XPLAN_CMD=workbench_xplan_audit | NO_SKILL_READ:1]';
  }
  return '[RESUME_DIRECTIVE: PLAN_CMD=planning_cplan | NO_SKILL_READ:1]';
}

module.exports = {
  isLaneStateXplanPassed,
  isStaleXplanPassedHandoff,
  selectActivePendingHandoff,
  buildResumeMachineDirective
};
