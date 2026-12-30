'use strict';

/**
 * planning-guard v7.0.1 - L3 Status XPLAN PASS Verdict Archiving & Cleanup (pg_handler_status_xplan_pass.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:path, ./pg_state, ./pg_defects, ./pg_db, ./pg_handler_common, ./pg_handler_kpi, ./pg_handler_lanes)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const path = require('node:path');
const {
  archiveWaveManifest,
  computeLanePartitionKey,
  listWorkspaceRunners,
  readSprintManifest,
  syncWaveProgramState
} = require('./pg_state');
const pgDefects = require('./pg_defects');
const pgDb = require('./pg_db');
const { safeRecordAuditEvent } = require('./pg_handler_common');
const { buildWaveKpiMetricsPayload } = require('./pg_handler_kpi');
const { collectStateTargetFiles } = require('./pg_handler_lanes');

function validateXplanPassOpenDefects(entry, state, activeWaveNum) {
  let statusExtras = '';
  const activeWaveObjForPass = (state.wave_program && Array.isArray(state.wave_program.waves))
    ? state.wave_program.waves.find(w => Number(w.wave_num) === activeWaveNum)
    : null;
  let remPassCountForPass = activeWaveObjForPass ? (Number(activeWaveObjForPass.remediation_pass_count) || 0) : 0;
  if (remPassCountForPass < 1 && typeof pgDb.openPlansDb === 'function') {
    let roWaveDb = null;
    try {
      roWaveDb = pgDb.openPlansDb({ readonly: true });
      if (roWaveDb) {
        const wsHashPass = computeLanePartitionKey(entry.workspaceRoot, entry.laneId);
        const wRow = roWaveDb.prepare('SELECT w.remediation_pass_count FROM waves w JOIN programs p ON p.program_id = w.program_id WHERE p.workspace_hash = ? AND w.wave_num = ?').get(wsHashPass, activeWaveNum);
        if (wRow && Number(wRow.remediation_pass_count) > remPassCountForPass) {
          remPassCountForPass = Number(wRow.remediation_pass_count);
        }
      }
    } catch (wReadErr) {
      void wReadErr;
    } finally {
      if (roWaveDb && typeof pgDb.closePlansDb === 'function') pgDb.closePlansDb(roWaveDb);
    }
  }
  // Strict zero-nit xplan: P0=P1=P2=0 required; no deferred P2 backlog pass-through
  const autoRes = pgDefects.resolveDefectsByWorkspace(entry.workspaceRoot, 'XPLAN_PASS', { laneId: entry.laneId });
  if (autoRes.resolvedCount > 0) {
    statusExtras += `\n[DEFECT_LEDGER: AUTO_RESOLVED ${autoRes.resolvedCount} defect(s) on xplan PASS]`;
  }
  try {
    pgDb.syncDefectsToSqlite(entry.workspaceRoot, [], { resolveAll: true, resolution: 'XPLAN_PASS', laneId: entry.laneId });
    pgDb.markWaveStatusInSqlite(entry.workspaceRoot, activeWaveNum, 'XPLAN_PASSED', { laneId: entry.laneId });
  } catch (sqlPassErr) { void sqlPassErr; }
  safeRecordAuditEvent(entry.workspaceRoot, {
    eventType: 'XPLAN_VERDICT',
    actor: 'planning_get_status',
    waveNum: activeWaveNum,
    payload: { verdict: 'PASS', feature: state.active_feature || null, plan_nonce: state.plan_nonce || null }
  }, entry.laneId);
  let sqliteOpenCount = 0;
  try { sqliteOpenCount = pgDb.countOpenDefectsInSqlite(entry.workspaceRoot, { laneId: entry.laneId }); } catch (err) { void err; }
  return { statusExtras, remPassCountForPass, sqliteOpenCount };
}

function recordWavePassCleanupOrMetrics(entry, state, activeWaveNum, passManifest, wpAfterPass, hasAnyPendingWave, remPassCountForPass, sqliteOpenCount, passedStepNums, metricsPayload) {
  let statusExtras = '';
  let xplanArchiveNotice = '';
  let xplanConsequenceHint = '';
  if (!hasAnyPendingWave && sqliteOpenCount === 0) {
    try {
      const activeCollectionForArchive = (state.plan && state.plan.collection) || state.active_collection || null;
      const stateSnapshotForArchive = {
        feature: state.active_feature || passManifest.feature || 'Completed Job',
        plan_path: (state.plan && state.plan.plan_path) || passManifest.plan_path || null,
        collection: activeCollectionForArchive,
        wave_num: activeWaveNum,
        executor_profile: (state.plan && state.plan.executor_profile) || passManifest.executor_profile || 'helium',
        steps: (state.plan && Array.isArray(state.plan.steps)) ? state.plan.steps : [],
        completed_steps: Array.from(passedStepNums),
        target_files: Array.isArray(passManifest.mutated_files)
          ? passManifest.mutated_files
          : ((state.blast_radius && Array.isArray(state.blast_radius.affected_files)) ? state.blast_radius.affected_files : []),
        wave_queue: (wpAfterPass && Array.isArray(wpAfterPass.waves)) ? wpAfterPass.waves : [],
        kpi_metrics: metricsPayload
      };
      const cleanupRes = pgDb.cleanupCompletedJob(entry.workspaceRoot, {
        laneId: entry.laneId,
        metricsPayload,
        collectionName: activeCollectionForArchive,
        stateSnapshot: stateSnapshotForArchive
      });
      if (cleanupRes && cleanupRes.ok && !cleanupRes.skipped) {
        delete state.step_file_baselines;
        delete state.cplan_file_baselines;
        const cleanupTag = cleanupRes.vacuumed ? 'PURGED_AND_VACUUMED' : 'PURGED';
        statusExtras += `\n[SQLITE_CLEANUP: ${cleanupTag} | WAL_TRUNCATED=${Boolean(cleanupRes.walTruncated)} | VACUUM=${Boolean(cleanupRes.vacuumed)} | METRICS_SAVED=${Boolean(cleanupRes.metricsSaved)} | GC_BLOBS=${cleanupRes.gcBlobsDeleted || 0} | ROWS=${cleanupRes.cleanedRows || 0}]`;
        if (cleanupRes.archivedPlan && cleanupRes.archivedPlan.archived) {
          const ap = cleanupRes.archivedPlan;
          const retDetail = ap.collectionName ? `COLLECTION=${ap.collectionName}` : `TTL=${ap.ttlDays || 30}d`;
          statusExtras += `\n[PLAN_ARCHIVED: ${ap.archiveId} | RETENTION=${ap.retentionMode} | ${retDetail} | CODEC=${ap.codec} | BYTES=${ap.storedBytes}/${ap.rawBytes}]`;
          if (ap.collectionName) {
            xplanArchiveNotice = `[ARCHIVE_RETENTION: PINNED ${ap.archiveId} | COL=${ap.collectionName} | ${ap.codec} ${ap.storedBytes}B | !EXPIRES]`;
            xplanConsequenceHint = `[NEXT_CONSEQUENCE: planning_archive(action:"browser_plan",collection:"${ap.collectionName}") | export]`;
          } else {
            xplanArchiveNotice = `[ARCHIVE_RETENTION: ROLLING ${ap.ttlDays || 30}d ${ap.archiveId} | ${ap.codec} ${ap.storedBytes}B | EXP=${ap.expiresAt || '30d'}]`;
            xplanConsequenceHint = `[NEXT_CONSEQUENCE: planning_archive(action:"pin",archive_id:"${ap.archiveId}",collection:"<Name>") | browser_plan]`;
          }
        }
      }
    } catch (err) { void err; }
  } else if (typeof pgDb.recordJobMetricsInSqlite === 'function') {
    const postPassBlockCheck = (typeof pgDb.countBlockingOpenDefectsInSqlite === 'function')
      ? pgDb.countBlockingOpenDefectsInSqlite(entry.workspaceRoot, activeWaveNum, remPassCountForPass, { laneId: entry.laneId })
      : { blockingCount: sqliteOpenCount };
    if (postPassBlockCheck.blockingCount === 0) {
      hydrateAndRecordPassMetrics(entry, metricsPayload);
    }
  }
  return { statusExtras, xplanArchiveNotice, xplanConsequenceHint };
}

function hydrateAndRecordPassMetrics(entry, metricsPayload) {
  try {
    const hydratedMetrics = { ...metricsPayload };
    if (typeof pgDb.openPlansDb === 'function') {
      let roMetDb = null;
      try {
        roMetDb = pgDb.openPlansDb({ readonly: true });
        if (roMetDb) {
          const wsHashMet = computeLanePartitionKey(entry.workspaceRoot, entry.laneId);
          const caughtRow = roMetDb.prepare('SELECT COUNT(*) AS cnt FROM defects d JOIN programs p ON p.program_id = d.program_id WHERE p.workspace_hash = ?').get(wsHashMet);
          const resolvedRow = roMetDb.prepare("SELECT COUNT(*) AS cnt FROM defects d JOIN programs p ON p.program_id = d.program_id WHERE p.workspace_hash = ? AND d.status = 'RESOLVED'").get(wsHashMet);
          const sliceRow = roMetDb.prepare('SELECT COUNT(*) AS cnt FROM slice_cache sc JOIN programs p ON p.program_id = sc.program_id WHERE p.workspace_hash = ?').get(wsHashMet);
          if (hydratedMetrics.defects_caught == null) hydratedMetrics.defects_caught = caughtRow ? Number(caughtRow.cnt) : 0;
          if (hydratedMetrics.defects_resolved == null) hydratedMetrics.defects_resolved = resolvedRow ? Number(resolvedRow.cnt) : 0;
          if (hydratedMetrics.slice_cache_hits == null) hydratedMetrics.slice_cache_hits = sliceRow ? Number(sliceRow.cnt) : 0;
        }
      } catch (hydErr) {
        void hydErr;
      } finally {
        if (roMetDb && typeof pgDb.closePlansDb === 'function') pgDb.closePlansDb(roMetDb);
      }
    }
    pgDb.recordJobMetricsInSqlite(entry.workspaceRoot, hydratedMetrics, { laneId: entry.laneId });
  } catch (metErr) { void metErr; }
}

function archiveWaveAndRecordKpiOnPass(args, entry, state, activeWaveNum, passConvId, remPassCountForPass, sqliteOpenCount) {
  let statusExtras = '';
  let xplanWaveNextBanner = '';
  const passManifest = readSprintManifest(entry.workspaceRoot, { laneId: entry.laneId }) || {};
  const archivedWavePath = archiveWaveManifest(entry.workspaceRoot, {
    wave_num: activeWaveNum,
    lane_id: entry.laneId,
    xplan_verdict: 'PASS',
    conversation_id: passConvId,
    plan_nonce: state.plan_nonce || passManifest.plan_nonce || null,
    feature: state.active_feature || passManifest.feature || undefined,
    plan_path: (state.plan && state.plan.plan_path) || passManifest.plan_path || null,
    manifest: passManifest
  });
  const wpAfterPass = syncWaveProgramState(state, {
    waveNum: activeWaveNum,
    status: 'XPLAN_PASSED',
    planPath: (state.plan && state.plan.plan_path) || undefined,
    planNonce: state.plan_nonce || undefined,
    conversationId: passConvId || undefined,
    mutatedFiles: Array.isArray(passManifest.mutated_files) ? passManifest.mutated_files : undefined
  });
  try {
    if (typeof pgDb.syncWaveProgramToSqlite === 'function') {
      pgDb.syncWaveProgramToSqlite(entry.workspaceRoot, wpAfterPass, {
        feature: state.active_feature,
        laneId: entry.laneId,
        materialiseProgramMd: true
      });
    }
  } catch (wpSyncErr) { void wpSyncErr; }
  if (archivedWavePath) statusExtras += `\n[WAVE_ARCHIVED: W${activeWaveNum} | ${archivedWavePath}]`;
  const nextPendingWave = (wpAfterPass && Array.isArray(wpAfterPass.waves))
    ? wpAfterPass.waves.find(w => Number(w.wave_num) > activeWaveNum && String(w.status || '').toUpperCase() === 'PENDING')
    : null;
  if (nextPendingWave) {
    const nextWaveMdSuffix = nextPendingWave.wave_md_path ? ` | ${nextPendingWave.wave_md_path}` : '';
    xplanWaveNextBanner = `[WAVE_NEXT: W${nextPendingWave.wave_num} | PENDING | ${nextPendingWave.label || `Wave ${nextPendingWave.wave_num}`}${nextWaveMdSuffix}]`;
  }
  const hasAnyPendingWave = Boolean(
    wpAfterPass && Array.isArray(wpAfterPass.waves) &&
    wpAfterPass.waves.some(w => Number(w.wave_num) !== activeWaveNum && String(w.status || '').toUpperCase() === 'PENDING')
  );
  const { passedStepNums, metricsPayload } = buildWaveKpiMetricsPayload(entry, state, activeWaveNum, passManifest, wpAfterPass, 'PASS', args);
  const rec = recordWavePassCleanupOrMetrics(
    entry, state, activeWaveNum, passManifest, wpAfterPass,
    hasAnyPendingWave, remPassCountForPass, sqliteOpenCount, passedStepNums, metricsPayload
  );
  return {
    passManifest,
    hasAnyPendingWave,
    statusExtras: statusExtras + rec.statusExtras,
    xplanWaveNextBanner,
    xplanArchiveNotice: rec.xplanArchiveNotice,
    xplanConsequenceHint: rec.xplanConsequenceHint
  };
}

function buildXplanPassCommitAndLanesFooter(entry, state, passManifest) {
  let footer = '';
  state.lane_status = 'RELEASED';
  state.leased_files = [];
  try {
    if (typeof pgDb.releaseWorkspaceLaneInSqlite === 'function') {
      pgDb.releaseWorkspaceLaneInSqlite(entry.workspaceRoot, entry.laneId, { status: 'RELEASED' });
    }
  } catch (err) { void err; }
  const siblingLanesRes = (typeof pgDb.listWorkspaceLanesInSqlite === 'function')
    ? pgDb.listWorkspaceLanesInSqlite(entry.workspaceRoot, { status: 'ACTIVE' })
    : { lanes: [] };
  const activeSiblings = (siblingLanesRes.lanes || []).filter(l => l.lane_id !== entry.laneId);
  if (activeSiblings.length > 0) {
    const rawCommitFiles = (Array.isArray(passManifest.mutated_files) && passManifest.mutated_files.length > 0)
      ? passManifest.mutated_files
      : collectStateTargetFiles(state, entry.workspaceRoot);
    const wsAbsPass = path.resolve(entry.workspaceRoot);
    const commitScopeFiles = [];
    const seenCommit = new Set();
    for (const rf of rawCommitFiles) {
      const clean = String(rf || '').trim().replace(/\\/g, '/');
      if (!clean) continue;
      const rel = path.isAbsolute(clean)
        ? path.relative(wsAbsPass, path.resolve(clean)).replace(/\\/g, '/').replace(/^\.\//, '')
        : clean.replace(/^\.\//, '');
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      const k = rel.toLowerCase();
      if (!seenCommit.has(k)) {
        seenCommit.add(k);
        commitScopeFiles.push(rel);
      }
    }
    const scopedTargetsStr = commitScopeFiles.length > 0
      ? commitScopeFiles.map(f => (/[\s"']/.test(f) ? `"${f}"` : f)).join(' ')
      : '.';
    const siblingSummary = activeSiblings.map(l => `${l.lane_id}(${l.stage})`).join(', ');
    footer += `\n[SIBLING_LANES_ACTIVE: COUNT=${activeSiblings.length} | LANES=${siblingSummary}]`;
    footer += `\n[NEXT_COMMIT_CMD: svn commit ${scopedTargetsStr} -m "${String(state.active_feature || 'Complete wave').replace(/"/g, "'")}"]`;
  }
  return footer;
}

function applyXplanPassVerdict(args, entry, state, activeWaveNum, passConvId) {
  const defectRes = validateXplanPassOpenDefects(entry, state, activeWaveNum);
  const archRes = archiveWaveAndRecordKpiOnPass(
    args, entry, state, activeWaveNum, passConvId,
    defectRes.remPassCountForPass, defectRes.sqliteOpenCount
  );
  const wsRunners = listWorkspaceRunners(entry.workspaceRoot, entry.laneId);
  const xplanRunnersLine = wsRunners.length > 0
    ? `[RUNNERS: ${wsRunners.map(r => r.name).join(', ')}]`
    : '[RUNNERS: NONE]';
  let statusExtras = defectRes.statusExtras + archRes.statusExtras;
  if (!archRes.hasAnyPendingWave) {
    statusExtras += buildXplanPassCommitAndLanesFooter(entry, state, archRes.passManifest);
  }
  return {
    statusExtras,
    xplanWaveNextBanner: archRes.xplanWaveNextBanner,
    xplanRunnersLine,
    xplanArchiveNotice: archRes.xplanArchiveNotice,
    xplanConsequenceHint: archRes.xplanConsequenceHint
  };
}

module.exports = {
  applyXplanPassVerdict
};
