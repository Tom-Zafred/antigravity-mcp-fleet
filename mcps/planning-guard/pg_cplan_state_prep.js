'use strict';

/**
 * planning-guard v7.0.1 - CPLAN State Preparation, Baselines & Risk Escalation (pg_cplan_state_prep.js)
 * Architecture: Flat 185-File Acyclic DAG (imports strictly node:path, ./pg_state, ./pg_telemetry, ./pg_db)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const path = require('node:path');
const {
  clearWorkspaceBackups,
  harvestBlastRadiusFiles,
  readSprintManifest,
  snapshotStepTargetFiles,
  snapshotWorkspaceCodeStatus,
  syncPlanMarkdownStep
} = require('./pg_state');
const { buildModelPhases, classifyStepModelTier } = require('./pg_telemetry');
const pgDb = require('./pg_db');

function archiveSupersededActivePlan(args, entry, state, isSameFeatureRefinement, buildWaveKpiMetricsPayload) {
  let supersededArchiveBanner = '';
  if (
    !isSameFeatureRefinement &&
    state.plan &&
    state.active_feature &&
    (state.stage === 'AWAITING_APPROVAL' || state.stage === 'STAGE_2_EXECUTION') &&
    state.workflow_phase !== 'XPLAN_PASSED' &&
    state.workflow_phase !== 'DISCUSSION'
  ) {
    try {
      const priorColl = (state.plan && state.plan.collection) || state.active_collection || null;
      const priorCompleted = (state.completed_steps || [])
        .filter(s => s && s.status !== 'FAILED')
        .map(s => Number(s.step));
      const supManifest = readSprintManifest(entry.workspaceRoot, { laneId: entry.laneId }) || {};
      const { metricsPayload: supKpiMetrics } = buildWaveKpiMetricsPayload(
        entry, state, state.plan.wave_num || 1, supManifest,
        state.wave_program || null, state.xplan_verdict || 'SUPERSEDED', args
      );
      const supRes = pgDb.archiveActivePlanInSqlite(entry.workspaceRoot, {
        laneId: entry.laneId,
        status: 'SUPERSEDED',
        retentionMode: 'rolling',
        ttlDays: 30,
        collectionName: priorColl,
        feature: state.active_feature,
        planPath: state.plan.plan_path || null,
        waveNum: state.plan.wave_num || 1,
        executorProfile: state.plan.executor_profile || 'helium',
        metricsPayload: supKpiMetrics,
        stateSnapshot: {
          feature: state.active_feature,
          plan_path: state.plan.plan_path || null,
          collection: priorColl,
          steps: Array.isArray(state.plan.steps) ? state.plan.steps : [],
          completed_steps: priorCompleted,
          target_files: (state.blast_radius && Array.isArray(state.blast_radius.affected_files)) ? state.blast_radius.affected_files : [],
          kpi_metrics: supKpiMetrics
        }
      });
      if (supRes && supRes.ok && supRes.archived) {
        supersededArchiveBanner = `\n[ARCHIVE_SUPERSEDED: ${supRes.archiveId} | FEATURE=${supRes.feature} | RETENTION=rolling(30d) | CODEC=${supRes.codec}]`;
      }
    } catch (err) { void err; }
  }
  return supersededArchiveBanner;
}

function resetOrPreserveCplanProgress(state, entry, isSameFeatureRefinement, planPath, effectiveAffectedFiles, args) {
  let priorStepFileBaselines = {};
  let priorCplanFileBaselines = {};
  let priorStepScopeBaselines = {};
  if (!isSameFeatureRefinement) {
    state.completed_steps = [];
    state.executed_steps = 0;
    state.allowed_steps = 0;
    state.execution_mode = null;
    state.last_approval_step_index = -1;
    state.stage2_unlocked_at = null;
    state.approved_executor_model = null;
    state.step_fail_counts = {};
    state.step_gate_blocks = {};
    state.auto_applied_patches = {};
    state.step_scope_baselines = {};
    state.step_file_baselines = {};
    state.sprint_amendments = { count: 0, added_files: [], history: [] };
    state.kpi_telemetry = { self_heal_count: 0, phase_transitions: 0, verify_ms_total: 0, plan_bytes: 0, last_phase: null };
    clearWorkspaceBackups(entry.workspaceRoot, entry.laneId);
  } else {
    if (state.step_file_baselines && typeof state.step_file_baselines === 'object') priorStepFileBaselines = { ...state.step_file_baselines };
    if (state.cplan_file_baselines && typeof state.cplan_file_baselines === 'object') priorCplanFileBaselines = { ...state.cplan_file_baselines };
    if (state.step_scope_baselines && typeof state.step_scope_baselines === 'object') priorStepScopeBaselines = { ...state.step_scope_baselines };
    const retainedCompletedSteps = new Set(
      (Array.isArray(state.completed_steps) ? state.completed_steps : [])
        .filter(cs => cs && cs.status !== 'FAILED' && Number.isFinite(Number(cs.step)))
        .map(cs => String(Number(cs.step)))
    );
    if (Array.isArray(state.completed_steps)) {
      for (const cs of state.completed_steps) syncPlanMarkdownStep(planPath, cs.step, cs.status === 'FAILED' ? 'FAILED' : 'EXECUTED', entry && entry.workspaceRoot);
    }
    if (state.step_file_baselines && typeof state.step_file_baselines === 'object') {
      for (const sKey of Object.keys(state.step_file_baselines)) {
        if (!retainedCompletedSteps.has(String(sKey))) delete state.step_file_baselines[sKey];
      }
    }
    if (state.step_scope_baselines && typeof state.step_scope_baselines === 'object') {
      for (const sKey of Object.keys(state.step_scope_baselines)) {
        if (!retainedCompletedSteps.has(String(sKey))) delete state.step_scope_baselines[sKey];
      }
    }
    if (Array.isArray(state.leased_files)) {
      const normLeaseKey = (raw) => String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
      const allowedLeaseKeys = new Set(effectiveAffectedFiles.map(normLeaseKey).filter(Boolean));
      for (const sKey of retainedCompletedSteps) {
        const sb = state.step_file_baselines && state.step_file_baselines[sKey];
        if (sb && typeof sb === 'object') {
          for (const k of Object.keys(sb)) {
            const nk = normLeaseKey(k);
            if (nk) allowedLeaseKeys.add(nk);
          }
        }
      }
      state.leased_files = state.leased_files.filter(f => allowedLeaseKeys.has(normLeaseKey(f)));
    }
  }
  if (effectiveAffectedFiles.length > 0 || (args.blast_radius && Array.isArray(args.blast_radius.affected_files))) {
    state.blast_radius = {
      risk_level: (args.blast_radius && args.blast_radius.risk_level) || args.risk_level || 'LOW',
      rollback_strategy: (args.blast_radius && args.blast_radius.rollback_strategy) || args.rollback_strategy || 'svn revert -R .',
      affected_files: effectiveAffectedFiles
    };
  } else {
    state.blast_radius = null;
  }
  return { priorStepFileBaselines, priorCplanFileBaselines, priorStepScopeBaselines };
}

function snapshotCplanFileBaselines(entry, preflight, isSameFeatureRefinement, priors) {
  const { priorStepFileBaselines, priorCplanFileBaselines, priorStepScopeBaselines } = priors;
  const cplanBaselines = {};
  if (!preflight.anir || !preflight.anir.stepOps) return cplanBaselines;
  let currScopeSnap = null;
  if (isSameFeatureRefinement && Object.keys(priorStepScopeBaselines).length > 0 && typeof snapshotWorkspaceCodeStatus === 'function') {
    try { currScopeSnap = snapshotWorkspaceCodeStatus(entry.workspaceRoot); } catch (_) { currScopeSnap = null; }
  }
  for (const [sIdx, sOps] of Object.entries(preflight.anir.stepOps)) {
    const freshSnap = snapshotStepTargetFiles(entry.workspaceRoot, sOps);
    if (isSameFeatureRefinement) {
      const priorStepMap = priorStepFileBaselines[sIdx];
      const priorCplanMap = priorCplanFileBaselines[sIdx];
      const priorScopeSnap = priorStepScopeBaselines[sIdx];
      for (const [relKey, freshEntry] of Object.entries(freshSnap)) {
        if (!freshEntry || typeof freshEntry !== 'object') continue;
        const priorEntry = (priorStepMap && priorStepMap[relKey]) || (priorCplanMap && priorCplanMap[relKey]) || null;
        if (priorEntry && typeof priorEntry === 'object') {
          const mutatedSincePrior =
            (priorEntry.existed && freshEntry.existed && priorEntry.sha256 && freshEntry.sha256 && priorEntry.sha256 !== freshEntry.sha256) ||
            (!priorEntry.existed && freshEntry.existed);
          if (mutatedSincePrior || priorEntry.pre_replan_mutated === true) {
            freshSnap[relKey] = priorEntry;
            continue;
          }
        }
        if (priorScopeSnap && priorScopeSnap.mode && priorScopeSnap.mode !== 'none' && currScopeSnap && currScopeSnap.mode === priorScopeSnap.mode) {
          const absKey = path.resolve(entry.workspaceRoot, relKey).replace(/\\/g, '/').toLowerCase();
          const currDigest = currScopeSnap.files && currScopeSnap.files[absKey];
          const prevDigest = priorScopeSnap.files && priorScopeSnap.files[absKey];
          if (currDigest && currDigest !== prevDigest) {
            freshSnap[relKey] = { ...freshEntry, sha256: 'pre_replan_mutated', pre_replan_mutated: true };
          }
        }
      }
    }
    cplanBaselines[sIdx] = freshSnap;
  }
  return cplanBaselines;
}

function applyFileHotspotRiskEscalation(steps, profile, args, entry, preflight, effectiveAffectedFiles, extractTargetFilesForStep) {
  const updatedSteps = steps.slice();
  const riskEscalatedSteps = [];
  if (profile === 'neon_high' || typeof pgDb.queryFileHotspotsInSqlite !== 'function' || !Array.isArray(updatedSteps) || updatedSteps.length === 0) {
    return { steps: updatedSteps, riskEscalatedSteps };
  }
  try {
    const allRiskScanTargets = new Set(effectiveAffectedFiles.map(f => String(f || '').trim()).filter(Boolean));
    const stepObjTmp = {
      plan: {
        anir_ops_by_step: (preflight.anir && preflight.anir.stepOps) || {},
        compiled_patches: (preflight.anir && preflight.anir.patches) || [],
        ir_ops: Array.isArray(args.ir_ops) ? args.ir_ops : []
      }
    };
    for (let i = 0; i < updatedSteps.length; i++) {
      for (const tf of extractTargetFilesForStep(stepObjTmp, i + 1)) allRiskScanTargets.add(tf);
    }
    const hotspotScan = pgDb.queryFileHotspotsInSqlite(entry.workspaceRoot, Array.from(allRiskScanTargets), { limit: 50 });
    const scarredMap = new Map();
    for (const h of ((hotspotScan && Array.isArray(hotspotScan.hotspots)) ? hotspotScan.hotspots : [])) {
      const rbCnt = Number(h.rollback_count || 0);
      const defCnt = Number(h.defect_count || 0);
      const sev = h.last_defect_severity ? String(h.last_defect_severity).toUpperCase() : '';
      if (rbCnt > 0 || (defCnt >= 2 && (!sev || sev === 'P0' || sev === 'P1'))) {
        const normKey = String(h.target_file || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
        if (normKey) scarredMap.set(normKey, h);
      }
    }
    if (scarredMap.size > 0) {
      const wsAbsNorm = path.resolve(entry.workspaceRoot || '.');
      for (let i = 0; i < updatedSteps.length; i++) {
        const sNum = i + 1;
        if (classifyStepModelTier(updatedSteps[i], profile) !== 'HELIUM_HIGH') continue;
        const stepFiles = new Set(extractTargetFilesForStep(stepObjTmp, sNum));
        for (const hf of harvestBlastRadiusFiles([updatedSteps[i]], '', [], entry.workspaceRoot)) stepFiles.add(hf);
        const matchedScarred = [];
        for (const rawTf of stepFiles) {
          const cleanTf = String(rawTf || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
          const relTf = path.isAbsolute(cleanTf) ? path.relative(wsAbsNorm, path.resolve(cleanTf)).replace(/\\/g, '/').replace(/^\.\//, '') : cleanTf;
          if (scarredMap.has(relTf.toLowerCase())) matchedScarred.push(relTf);
        }
        if (matchedScarred.length > 0) {
          if (/\bMODEL:\s*HELIUM_HIGH\b/i.test(updatedSteps[i])) updatedSteps[i] = updatedSteps[i].replace(/\bMODEL:\s*HELIUM_HIGH\b/i, 'MODEL: HELIUM_XHIGH');
          else if (/\bMODEL:\s*HYDROGEN_HIGH\b/i.test(updatedSteps[i])) updatedSteps[i] = updatedSteps[i].replace(/\bMODEL:\s*HYDROGEN_HIGH\b/i, 'MODEL: HELIUM_XHIGH');
          else updatedSteps[i] = `${updatedSteps[i]} [MODEL: HELIUM_XHIGH]`;
          riskEscalatedSteps.push({ step: sNum, files: matchedScarred });
        }
      }
    }
  } catch (err) { void err; }
  return { steps: updatedSteps, riskEscalatedSteps };
}

function unifyOrAdviseMixedEffort(steps, profile, riskEscalatedSteps, phaseCtx) {
  const updatedSteps = steps.slice();
  let nextProfile = profile;
  let effortUnifiedBanner = '';
  let mixedEffortAdvisory = '';
  if (nextProfile !== 'neon_high' && updatedSteps.length > 1) {
    const stepTiersBefore = updatedSteps.map(s => classifyStepModelTier(s, nextProfile));
    if (!stepTiersBefore.includes('NEON_HIGH') && stepTiersBefore.includes('HELIUM_HIGH') && stepTiersBefore.includes('HELIUM_XHIGH')) {
      const hasExplicitPin = updatedSteps.some(s => /\[?\bMODEL:\s*HELIUM_HIGH\b\]?/i.test(String(s || '')));
      if (riskEscalatedSteps.length > 0 && (!hasExplicitPin || updatedSteps.length <= 4)) {
        const promotedSteps = [];
        for (let i = 0; i < updatedSteps.length; i++) {
          if (classifyStepModelTier(updatedSteps[i], nextProfile) === 'HELIUM_HIGH') {
            if (/\bMODEL:\s*(?:HELIUM_HIGH|HELIUM|HYDROGEN_HIGH|HYDROGEN)\b/i.test(updatedSteps[i])) {
              updatedSteps[i] = updatedSteps[i].replace(/\bMODEL:\s*(?:HELIUM_HIGH|HELIUM|HYDROGEN_HIGH|HYDROGEN)\b/i, 'MODEL: HELIUM_XHIGH');
            } else {
              updatedSteps[i] = `${updatedSteps[i]} [MODEL: HELIUM_XHIGH]`;
            }
            promotedSteps.push(`S${i + 1}`);
          }
        }
        nextProfile = 'helium_xhigh';
        const unifyReason = !hasExplicitPin ? 'risk escalation with zero explicit HELIUM_HIGH pins' : `risk escalation on ${updatedSteps.length}-step plan`;
        effortUnifiedBanner = `\n[EFFORT_UNIFIED: Auto-promoted ${promotedSteps.join(',')} to HELIUM_XHIGH (${unifyReason}); PROFILE=HELIUM_XHIGH]`;
      } else {
        mixedEffortAdvisory = '\n[MIXED_EFFORT_ADVISORY: Mixed HELIUM_HIGH+HELIUM_XHIGH steps detected; set PROFILE: HELIUM_XHIGH for zero mid-wave model switches]';
      }
    }
  }
  const extra = {};
  if (phaseCtx && phaseCtx.state && phaseCtx.preflight) {
    const pf = phaseCtx.preflight;
    extra.modelPhases = (pf.phases && pf.phases.length > 0 && riskEscalatedSteps.length === 0 && !phaseCtx.isSmallRemediationFastLane && !effortUnifiedBanner)
      ? pf.phases : buildModelPhases(updatedSteps, nextProfile);
    const completedCountNow = (phaseCtx.state.completed_steps || []).filter(s => s.status !== 'FAILED').length;
    extra.nextStepIdx = updatedSteps.length > 0 ? Math.min(updatedSteps.length, completedCountNow + 1) : null;
    extra.nextStepTier = extra.nextStepIdx ? classifyStepModelTier(updatedSteps[extra.nextStepIdx - 1], nextProfile) : null;
  }
  return { steps: updatedSteps, profile: nextProfile, effortUnifiedBanner, mixedEffortAdvisory, ...extra };
}

module.exports = {
  archiveSupersededActivePlan,
  resetOrPreserveCplanProgress,
  snapshotCplanFileBaselines,
  applyFileHotspotRiskEscalation,
  unifyOrAdviseMixedEffort
};
