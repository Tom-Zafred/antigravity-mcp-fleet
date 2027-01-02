'use strict';

/**
 * planning-guard v7.0.1 - L3 Step Cascading Rollback Handler (pg_handler_rollback.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_state, ./pg_telemetry, ./pg_step_helpers, ./pg_db, ./pg_handler_common, ./pg_handler_kpi, ./pg_handler_lanes)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const {
  hasStepBackup,
  invalidateTreeHashCache,
  normaliseStepNumber,
  readSprintManifest,
  restoreStepTargetFiles,
  snapshotStepTargetFiles,
  snapshotWorkspaceCodeStatus,
  syncPlanMarkdownStep,
  writeSprintManifest
} = require('./pg_state');
const {
  classifyStepModelTier,
  formatOperatorOptionsFooter
} = require('./pg_telemetry');
const { clearStepGateBlocks } = require('./pg_step_helpers');
const pgDb = require('./pg_db');
const {
  assertKernelTriggersIntact,
  extractTargetFilesForStep,
  safeRecordAuditEvent,
  saveWorkspaceState
} = require('./pg_handler_common');
const { setWorkflowPhase } = require('./pg_handler_kpi');
const {
  collectStateTargetFiles,
  computeLaneAwareTreeHash
} = require('./pg_handler_lanes');

function buildRollbackIntegrityError(rbErr) {
  return {
    isError: true,
    content: [{
      type: 'text',
      text: `[BLOCKED] **BLOCKED_BY_ROLLBACK_INTEGRITY_FAILED** (${(rbErr && rbErr.code) || 'ERR_ROLLBACK'}): ${(rbErr && (rbErr.detail || rbErr.error)) || 'Snapshot integrity verification failed; disk and state left untouched.'}`
    }]
  };
}

function resolveRollbackScopeAndTarget(args, entry, state) {
  const completedList = state.completed_steps || [];
  const targetStep = args.step_number !== undefined ? args.step_number : args.step;
  const targetNum = (targetStep !== undefined && targetStep !== null) ? normaliseStepNumber(targetStep, -1) : null;
  const hasInProgressBackup = Boolean(
    targetNum !== null &&
    targetNum >= 1 &&
    !completedList.some(s => s.step === targetNum) &&
    hasStepBackup(entry.workspaceRoot, targetNum, { laneId: entry.laneId })
  );

  if (completedList.length === 0 && !hasInProgressBackup) {
    return {
      errorResult: {
        isError: true,
        content: [{ type: 'text', text: 'No completed steps found to roll back in this workspace.' }]
      }
    };
  }

  let rolledBackSteps = [];
  let nextCompletedList = completedList;
  if (targetNum !== null) {
    const idx = completedList.findIndex(s => s.step === targetNum);
    if (idx !== -1) {
      const remaining = [];
      for (const s of completedList) {
        if (s.step >= targetNum) rolledBackSteps.push(s);
        else remaining.push(s);
      }
      nextCompletedList = remaining;
    } else if (hasInProgressBackup) {
      rolledBackSteps.push({ step: targetNum, summary: 'In-progress step rollback' });
    } else {
      return {
        errorResult: {
          isError: true,
          content: [{ type: 'text', text: `Step ${targetStep} was not found in completed steps list.` }]
        }
      };
    }
  } else {
    rolledBackSteps.push(completedList[completedList.length - 1]);
    nextCompletedList = completedList.slice(0, -1);
  }

  const rbWaveNum = (state.plan && Number(state.plan.wave_num)) || (state.wave_program && Number(state.wave_program.active_wave)) || 1;
  const orderedRollback = [...rolledBackSteps].sort((a, b) => b.step - a.step);
  const firstRbStep = Math.min(...rolledBackSteps.map(r => r.step));
  return { hasInProgressBackup, rolledBackSteps, nextCompletedList, rbWaveNum, orderedRollback, firstRbStep };
}

function restoreStepBackupsAndResetState(entry, scope) {
  const { rbWaveNum, orderedRollback, firstRbStep } = scope;
  const restoredFiles = [];
  const removedFiles = [];
  const dagInvalidatedSet = new Set();

  let usedAtomicRollback = false;
  if (typeof pgDb.rollbackToStepInSqlite === 'function') {
    const sqlRbAll = pgDb.rollbackToStepInSqlite(entry.workspaceRoot, firstRbStep, {
      waveNum: rbWaveNum,
      laneId: entry.laneId,
      stepNums: orderedRollback.map(r => r.step),
      reason: `Upstream S${firstRbStep} rolled back`
    });
    if (sqlRbAll && sqlRbAll.ok === false && sqlRbAll.available !== false) {
      return { errorResult: buildRollbackIntegrityError(sqlRbAll) };
    }
    if (sqlRbAll && sqlRbAll.ok && sqlRbAll.available) {
      usedAtomicRollback = true;
      if (Array.isArray(sqlRbAll.restored)) restoredFiles.push(...sqlRbAll.restored);
      if (Array.isArray(sqlRbAll.removed)) removedFiles.push(...sqlRbAll.removed);
      if (Array.isArray(sqlRbAll.invalidatedSteps)) {
        for (const ds of sqlRbAll.invalidatedSteps) dagInvalidatedSet.add(Number(ds));
      }
      for (const noSnapStep of (sqlRbAll.stepsWithoutSnapshots || [])) {
        const diskFallback = restoreStepTargetFiles(entry.workspaceRoot, noSnapStep, { laneId: entry.laneId });
        if (diskFallback && diskFallback.ok === false) return { errorResult: buildRollbackIntegrityError(diskFallback) };
        if (diskFallback && Array.isArray(diskFallback.restored)) restoredFiles.push(...diskFallback.restored);
        if (diskFallback && Array.isArray(diskFallback.removed)) removedFiles.push(...diskFallback.removed);
      }
    }
  }

  if (!usedAtomicRollback) {
    for (const rb of orderedRollback) {
      let rRes = null;
      try {
        const sqlRb = pgDb.restoreStepSnapshotsFromSqlite(entry.workspaceRoot, rb.step, { waveNum: rbWaveNum, laneId: entry.laneId });
        if (sqlRb && sqlRb.ok === false && sqlRb.available !== false) return { errorResult: buildRollbackIntegrityError(sqlRb) };
        if (sqlRb && sqlRb.ok && sqlRb.hasSnapshots) rRes = sqlRb;
      } catch (err) { void err; }
      if (!rRes) {
        rRes = restoreStepTargetFiles(entry.workspaceRoot, rb.step, { laneId: entry.laneId });
        try { pgDb.markStepStatusInSqlite(entry.workspaceRoot, rb.step, 'PENDING', { summary: null }, { waveNum: rbWaveNum, laneId: entry.laneId }); } catch (err) { void err; }
      }
      if (rRes && Array.isArray(rRes.restored)) restoredFiles.push(...rRes.restored);
      if (rRes && Array.isArray(rRes.removed)) removedFiles.push(...rRes.removed);
    }
    for (const rb of orderedRollback) {
      try {
        const invRes = pgDb.invalidateDownstreamStepsInSqlite(entry.workspaceRoot, rb.step, {
          waveNum: rbWaveNum,
          laneId: entry.laneId,
          reason: `Upstream S${rb.step} rolled back`
        });
        if (invRes && invRes.ok && Array.isArray(invRes.invalidatedSteps)) {
          for (const ds of invRes.invalidatedSteps) dagInvalidatedSet.add(Number(ds));
        }
      } catch (err) { void err; }
    }
  }
  return { restoredFiles, removedFiles, dagInvalidatedSet };
}

function recordRollbackManifestAndRisk(entry, state, scope, restoreRes) {
  const { hasInProgressBackup, rolledBackSteps, orderedRollback } = scope;
  const { restoredFiles, removedFiles, dagInvalidatedSet } = restoreRes;
  if (!hasInProgressBackup || dagInvalidatedSet.size > 0) {
    state.executed_steps = Array.isArray(state.completed_steps) ? state.completed_steps.length : 0;
  }
  const rbManifest = readSprintManifest(entry.workspaceRoot, { laneId: entry.laneId });
  if (rbManifest) {
    rbManifest.rollbacks = (rbManifest.rollbacks || 0) + rolledBackSteps.length;
    writeSprintManifest(entry.workspaceRoot, rbManifest, { laneId: entry.laneId });
  }
  try {
    const rbRiskTargets = new Set([...restoredFiles, ...removedFiles]);
    if (rbRiskTargets.size === 0) {
      for (const rb of orderedRollback) {
        for (const tf of extractTargetFilesForStep(state, rb.step)) rbRiskTargets.add(tf);
      }
    }
    if (rbRiskTargets.size > 0 && typeof pgDb.recordFileRiskEventInSqlite === 'function') {
      pgDb.recordFileRiskEventInSqlite(entry.workspaceRoot, { eventType: 'rollback', targetFiles: Array.from(rbRiskTargets) });
    }
  } catch (err) { void err; }
  setWorkflowPhase(state, 'ROLLED_BACK');
  saveWorkspaceState(entry);
  try {
    if (state.plan && state.plan.plan_view_path) {
      pgDb.renderPlanViewMarkdown(entry.workspaceRoot, { laneId: entry.laneId, viewPath: state.plan.plan_view_path });
    }
  } catch (err) { void err; }
}

function syncRollbackToSqliteAndAudit(entry, state, scope, restoreRes) {
  const { nextCompletedList, rbWaveNum, orderedRollback, firstRbStep } = scope;
  const { restoredFiles, removedFiles, dagInvalidatedSet } = restoreRes;

  state.completed_steps = nextCompletedList;
  for (const rb of orderedRollback) {
    clearStepGateBlocks(state, rb.step);
    if (state.auto_applied_patches && state.auto_applied_patches[rb.step]) {
      delete state.auto_applied_patches[rb.step];
    }
    if (state.plan && state.plan.plan_path) {
      syncPlanMarkdownStep(state.plan.plan_path, rb.step, 'WAITING APPROVAL', entry && entry.workspaceRoot);
    }
  }
  if (dagInvalidatedSet.size > 0) {
    state.completed_steps = (state.completed_steps || []).filter(s => !dagInvalidatedSet.has(Number(s && s.step)));
    if (state.plan && state.plan.plan_path) {
      for (const invStep of dagInvalidatedSet) {
        syncPlanMarkdownStep(state.plan.plan_path, invStep, 'WAITING APPROVAL', entry && entry.workspaceRoot);
      }
    }
  }
  safeRecordAuditEvent(entry.workspaceRoot, {
    eventType: 'STEP_ROLLBACK',
    actor: 'planning_step_rollback',
    waveNum: rbWaveNum,
    stepNum: firstRbStep,
    payload: {
      rolled_back_steps: orderedRollback.map(r => r.step),
      invalidated_steps: Array.from(dagInvalidatedSet).sort((a, b) => a - b),
      restored_count: restoredFiles.length + removedFiles.length
    }
  }, entry.laneId);
  state.next_step = firstRbStep;
  const activeProfileRb = (state.plan && state.plan.executor_profile) || 'helium';
  const plannedStepsForRb = (state.plan && Array.isArray(state.plan.steps)) ? state.plan.steps : [];
  if (plannedStepsForRb[firstRbStep - 1]) {
    state.next_step_model = classifyStepModelTier(plannedStepsForRb[firstRbStep - 1], activeProfileRb);
  }
  const rbOps = (state.plan && state.plan.anir_ops_by_step && state.plan.anir_ops_by_step[firstRbStep]) || [];
  if (!state.step_file_baselines) state.step_file_baselines = {};
  state.step_file_baselines[firstRbStep] = snapshotStepTargetFiles(entry.workspaceRoot, rbOps);
  if (!state.step_scope_baselines) state.step_scope_baselines = {};
  state.step_scope_baselines[firstRbStep] = snapshotWorkspaceCodeStatus(entry.workspaceRoot);

  invalidateTreeHashCache(entry.workspaceRoot);
  const { currHash: refreshedHash } = computeLaneAwareTreeHash(entry.workspaceRoot, collectStateTargetFiles(state, entry.workspaceRoot));
  state.working_tree_hash = refreshedHash;
  if (state.plan) state.plan.working_tree_hash = refreshedHash;
  recordRollbackManifestAndRisk(entry, state, scope, restoreRes);
}

function handleStepRollback(args, entry, state) {
  const rollbackTrigBlock = assertKernelTriggersIntact(entry.workspaceRoot);
  if (rollbackTrigBlock) return rollbackTrigBlock;

  const scope = resolveRollbackScopeAndTarget(args, entry, state);
  if (scope.errorResult) return scope.errorResult;

  const restoreRes = restoreStepBackupsAndResetState(entry, scope);
  if (restoreRes.errorResult) return restoreRes.errorResult;

  syncRollbackToSqliteAndAudit(entry, state, scope, restoreRes);

  const stepsList = scope.rolledBackSteps.map(s => `Step ${s.step} ("${s.summary}")`).join(', ');
  const { restoredFiles, removedFiles, dagInvalidatedSet } = restoreRes;
  const diskNote = (restoredFiles.length > 0 || removedFiles.length > 0)
    ? ` Disk backups restored: [${Array.from(new Set(restoredFiles)).join(', ') || 'none'}]${removedFiles.length > 0 ? `, removed created file(s): [${removedFiles.join(', ')}]` : ''}.`
    : '';
  const dagBlastBanner = dagInvalidatedSet.size > 0
    ? `\n[DAG_BLAST_RADIUS: Invalidated downstream step(s) ${Array.from(dagInvalidatedSet).sort((a, b) => a - b).map(n => `S${n}`).join(', ')} (is_stale=1, status=PENDING)]`
    : '';
  return {
    content: [{
      type: 'text',
      text: `[ROLLBACK] **Cascading Rollback Completed**: [${stepsList}] reverted in execution lineage.${diskNote} Step ${scope.firstRbStep} and subsequent steps can now be cleanly re-executed.${dagBlastBanner}${formatOperatorOptionsFooter({ stage: 'STAGE_1_DISCUSSION', workflowPhase: 'ROLLED_BACK', workspaceRoot: entry.workspaceRoot, isRolledBack: true, stepNum: scope.firstRbStep })}`
    }]
  };
}

module.exports = {
  handleStepRollback
};
