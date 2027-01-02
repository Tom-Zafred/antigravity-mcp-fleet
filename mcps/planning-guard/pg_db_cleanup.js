/**
 * planning-guard v7.0.1 - Completed Job Cleanup and Retention Maintenance (pg_db_cleanup.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_db_core, ./pg_db_conn, ./pg_db_state_maint, ./pg_db_defects_write, ./pg_db_archive_plan, ./pg_db_metrics + Node builtins)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const pgDbCore = require('./pg_db_core');
const pgDbConn = require('./pg_db_conn');
const pgDbStateMaint = require('./pg_db_state_maint');
const pgDbDefectsWrite = require('./pg_db_defects_write');
const pgDbArchivePlan = require('./pg_db_archive_plan');
const pgDbMetrics = require('./pg_db_metrics');

const {
  prep,
  getPlansDbPath,
  closePlansDb,
  normaliseWorkspaceRoot,
  computeWorkspaceHash,
  resolveLaneOpt,
  computeLanePartitionKey
} = pgDbCore;

const { openPlansDb } = pgDbConn;
const { purgeSyntheticTestWorkspacesInSqlite, bumpWorkspaceStateCacheEpoch } = pgDbStateMaint;
const { upsertDefectHistoryEntry } = pgDbDefectsWrite;
const { archiveActivePlanInSqlite, gcOrphanIrBlobsInSqlite } = pgDbArchivePlan;
const { recordJobMetricsInSqlite } = pgDbMetrics;

const DEFAULT_MAX_DEFECT_HISTORY_PER_WS = 500;
const DEFAULT_MAX_JOB_METRICS_PER_WS = 500;
const DEFAULT_MAX_WAVE_MANIFESTS_PER_WS = 100;
const DEFAULT_MAX_FILE_RISK_STATS_PER_WS = 1000;
const DEFAULT_MAX_VERIFY_TIMINGS_PER_WS = 250;
const DEFAULT_MAX_HANDOFFS_PER_WS = 20;

function buildEmptyCleanupResult(dbPath, flags) {
  return {
    ...flags,
    cleanedRows: 0,
    gcBlobsDeleted: 0,
    archivedDefects: 0,
    prunedHistoryRows: 0,
    syntheticPurgedWorkspaces: 0,
    walTruncated: false,
    vacuumed: false,
    freelistCount: 0,
    metricsSaved: false,
    archivedPlan: null,
    dbPath
  };
}

function buildMergedCleanupMetrics(db, programId, progRow, explicitMetrics) {
  const totalStepsRow = prep(db, 'SELECT COUNT(*) AS cnt FROM steps WHERE program_id = ?').get(programId);
  const firstPassRow = prep(db, `
    SELECT COUNT(*) AS cnt FROM steps s
    WHERE s.program_id = ?
      AND s.status = 'COMPLETED'
      AND NOT EXISTS (
        SELECT 1 FROM receipts r
        WHERE r.step_id = s.step_id
          AND r.status IN ('FAIL', 'FAILED', 'VERIFIED_FAIL', 'ERROR')
      )
  `).get(programId);
  const remRow = prep(db, 'SELECT COALESCE(MAX(remediation_pass_count), 0) AS cnt FROM waves WHERE program_id = ?').get(programId);
  const defCaughtRow = prep(db, 'SELECT COUNT(*) AS cnt FROM defects WHERE program_id = ?').get(programId);
  const defResolvedRow = prep(db, "SELECT COUNT(*) AS cnt FROM defects WHERE program_id = ? AND status = 'RESOLVED'").get(programId);
  const sliceRow = prep(db, 'SELECT COUNT(*) AS cnt FROM slice_cache WHERE program_id = ?').get(programId);
  const createdMs = progRow && progRow.created_at ? Date.parse(progRow.created_at) : NaN;
  const fallbackDurationMs = Number.isFinite(createdMs) ? Math.max(0, Date.now() - createdMs) : 0;
  const pick = (key, fallback) => (explicitMetrics && explicitMetrics[key] != null) ? explicitMetrics[key] : fallback;

  return {
    program_id: programId,
    feature: (explicitMetrics && explicitMetrics.feature) || (progRow && progRow.feature) || 'Completed Job',
    wave_num: pick('wave_num', (progRow && progRow.active_wave) || 1),
    executor_profile: (explicitMetrics && explicitMetrics.executor_profile) || (progRow && progRow.executor_profile) || 'helium',
    steps_total: pick('steps_total', totalStepsRow ? Number(totalStepsRow.cnt) : 0),
    first_pass_steps: pick('first_pass_steps', firstPassRow ? Number(firstPassRow.cnt) : 0),
    retry_count: pick('retry_count', 0),
    amendments_count: pick('amendments_count', 0),
    remediation_passes: pick('remediation_passes', remRow ? Number(remRow.cnt) : 0),
    defects_caught: pick('defects_caught', defCaughtRow ? Number(defCaughtRow.cnt) : 0),
    defects_resolved: pick('defects_resolved', defResolvedRow ? Number(defResolvedRow.cnt) : 0),
    slice_cache_hits: pick('slice_cache_hits', sliceRow ? Number(sliceRow.cnt) : 0),
    duration_ms: pick('duration_ms', fallbackDurationMs),
    turn1_tokens: pick('turn1_tokens', 0),
    tokens_total: pick('tokens_total', 0),
    tokens_per_step: pick('tokens_per_step', undefined),
    self_heal_count: pick('self_heal_count', 0),
    phase_transitions: pick('phase_transitions', 0),
    plan_bytes: pick('plan_bytes', 0),
    verify_ms_total: pick('verify_ms_total', 0),
    xplan_verdict: pick('xplan_verdict', null)
  };
}

function runPreCleanupArchiveAndMetrics(db, ctx, opts) {
  const progRow = prep(db, 'SELECT workspace_root, feature, active_wave, executor_profile, created_at FROM programs WHERE program_id = ?').get(ctx.programId);
  const archWsRoot = (progRow && progRow.workspace_root) ? progRow.workspace_root : ctx.archWsRoot;
  const archNow = new Date().toISOString();
  let archivedDefects = 0;
  const defRows = prep(db, 'SELECT * FROM defects WHERE program_id = ?').all(ctx.programId);
  for (const d of defRows) {
    if (upsertDefectHistoryEntry(db, ctx.baseWsHash, { ...d, workspace_root: archWsRoot }, archNow)) {
      archivedDefects++;
    }
  }
  let archivedPlan = null;
  if (opts.skipArchive !== true && (progRow || opts.stateSnapshot || opts.planContent)) {
    const snapColl = opts.stateSnapshot && (opts.stateSnapshot.collection || opts.stateSnapshot.collection_name);
    archivedPlan = archiveActivePlanInSqlite(archWsRoot, {
      db,
      laneId: ctx.laneId,
      nowIso: archNow,
      status: opts.archiveStatus || 'XPLAN_PASSED',
      collectionName: opts.collectionName != null ? opts.collectionName : (snapColl || null),
      retentionMode: opts.retentionMode,
      ttlDays: opts.ttlDays,
      stateSnapshot: opts.stateSnapshot || null,
      planContent: opts.planContent || null,
      feature: opts.feature || (opts.metricsPayload && opts.metricsPayload.feature) || null
    });
  }
  let metricsSaved = false;
  const explicitMetrics = (opts.metricsPayload && typeof opts.metricsPayload === 'object') ? opts.metricsPayload : null;
  if (progRow || explicitMetrics) {
    const mergedMetrics = buildMergedCleanupMetrics(db, ctx.programId, progRow, explicitMetrics);
    const metricRes = recordJobMetricsInSqlite(archWsRoot, mergedMetrics, { db, nowIso: archNow });
    metricsSaved = Boolean(metricRes && metricRes.ok && metricRes.saved);
  }
  return { archWsRoot, archivedDefects, archivedPlan, metricsSaved };
}

function purgeCompletedJobRows(db, ctx) {
  const countQuery = (tbl) => {
    const row = prep(db, `SELECT COUNT(*) AS cnt FROM ${tbl} WHERE program_id = ?`).get(ctx.programId);
    return row ? Number(row.cnt) : 0;
  };
  let cleanedRows = 0;
  for (const tbl of ['slice_cache', 'op_snapshots', 'receipts', 'defects', 'step_companions', 'ops', 'steps', 'waves', 'programs']) {
    cleanedRows += countQuery(tbl);
  }
  prep(db, 'DELETE FROM programs WHERE workspace_hash = ?').run(ctx.wsHash);
  const gcRes = gcOrphanIrBlobsInSqlite(db);
  const gcBlobsDeleted = Number(gcRes && gcRes.deleted) || 0;
  cleanedRows += gcBlobsDeleted;

  const existingTables = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => String(r.name))
  );
  if (existingTables.has('plan_drafts')) {
    const draftDel = prep(db, 'DELETE FROM plan_drafts WHERE workspace_hash = ?').run(ctx.wsHash);
    cleanedRows += Number(draftDel && draftDel.changes) || 0;
  }
  if (existingTables.has('step_baselines')) {
    const baseDel = prep(db, 'DELETE FROM step_baselines WHERE workspace_hash = ?').run(ctx.wsHash);
    cleanedRows += Number(baseDel && baseDel.changes) || 0;
    if (existingTables.has('workspace_state')) {
      const relStepGuard = (existingTables.has('programs') && existingTables.has('steps'))
        ? " AND NOT EXISTS (SELECT 1 FROM programs p JOIN steps s ON s.program_id = p.program_id WHERE p.workspace_hash = ws.workspace_hash AND s.status IN ('PENDING', 'IN_PROGRESS'))"
        : '';
      const orphanDel = prep(db, `
        DELETE FROM step_baselines
        WHERE workspace_hash NOT IN (SELECT workspace_hash FROM workspace_state)
           OR workspace_hash IN (
             SELECT ws.workspace_hash FROM workspace_state ws
             WHERE ws.stage = 'STAGE_1_DISCUSSION'
               AND (
                 json_valid(ws.state_json) = 0
                 OR COALESCE(json_type(ws.state_json, '$.plan.steps'), 'null') != 'array'
                 OR json_array_length(ws.state_json, '$.plan.steps') = 0
               )${relStepGuard}
           )
      `).run();
      cleanedRows += Number(orphanDel && orphanDel.changes) || 0;
    }
  }
  if (existingTables.has('workspace_state')) {
    const wsRow = prep(db, 'SELECT state_json FROM workspace_state WHERE workspace_hash = ?').get(ctx.wsHash);
    if (wsRow && wsRow.state_json) {
      try {
        const parsedWs = JSON.parse(wsRow.state_json);
        if (parsedWs && typeof parsedWs === 'object' && (
          Object.prototype.hasOwnProperty.call(parsedWs, 'step_file_baselines') ||
          Object.prototype.hasOwnProperty.call(parsedWs, 'cplan_file_baselines')
        )) {
          delete parsedWs.step_file_baselines;
          delete parsedWs.cplan_file_baselines;
          prep(db, 'UPDATE workspace_state SET state_json = ? WHERE workspace_hash = ?').run(JSON.stringify(parsedWs), ctx.wsHash);
        }
      } catch (wsErr) {
        void wsErr;
      }
    }
  }
  return { cleanedRows, gcBlobsDeleted, existingTables };
}

function enforceWorkspaceRetentionCaps(db, existingTables, ctx, opts) {
  if (existingTables.has('session_handoffs')) {
    const nowMs = (opts && Number.isFinite(Number(opts.nowMs))) ? Math.floor(Number(opts.nowMs)) : Date.now();
    const nowIso = (opts && typeof opts.nowIso === 'string' && opts.nowIso.trim()) ? opts.nowIso.trim() : new Date(nowMs).toISOString();
    const rawTtl = opts && opts.stalePendingTtlMs !== undefined ? Number(opts.stalePendingTtlMs) : (7 * 24 * 60 * 60 * 1000);
    const ttlMs = (Number.isFinite(rawTtl) && rawTtl > 0) ? Math.floor(rawTtl) : (7 * 24 * 60 * 60 * 1000);
    const cutoffMs = nowMs - ttlMs;
    prep(db, `
      UPDATE session_handoffs
      SET status = 'SUPERSEDED', updated_at = ?
      WHERE workspace_hash = ?
        AND status = 'PENDING_RESUMPTION'
        AND (
          (ts_ms >= 1000000000000 AND ts_ms < ?)
          OR EXISTS (
            SELECT 1 FROM session_handoffs c
            WHERE c.workspace_hash = session_handoffs.workspace_hash
              AND c.lane_id = session_handoffs.lane_id
              AND COALESCE(c.channel_name, '') = COALESCE(session_handoffs.channel_name, '')
              AND c.status = 'CONSUMED'
              AND c.ts_ms > session_handoffs.ts_ms
          )
        )
    `).run(nowIso, ctx.baseWsHash, cutoffMs);
  }
  const resolveCap = (val, fallback) => (
    val != null && Number.isFinite(Number(val)) && Number(val) >= 0
      ? Math.floor(Number(val))
      : fallback
  );
  const retentionSpecs = [
    { table: 'defect_history', pkCol: 'id', orderBy: 'archived_at DESC, id DESC', capWsHash: ctx.baseWsHash, cap: resolveCap(opts.maxDefectHistory, DEFAULT_MAX_DEFECT_HISTORY_PER_WS) },
    { table: 'job_metrics', pkCol: 'metric_id', orderBy: 'completed_at DESC, metric_id DESC', capWsHash: ctx.baseWsHash, cap: resolveCap(opts.maxJobMetrics, DEFAULT_MAX_JOB_METRICS_PER_WS) },
    { table: 'wave_manifests', pkCol: 'wave_num', orderBy: 'archived_at DESC, wave_num DESC', capWsHash: ctx.wsHash, cap: resolveCap(opts.maxWaveManifests, DEFAULT_MAX_WAVE_MANIFESTS_PER_WS) },
    { table: 'file_risk_stats', pkCol: 'target_file', orderBy: 'last_event_at DESC, target_file DESC', capWsHash: ctx.baseWsHash, cap: resolveCap(opts.maxFileRiskStats, DEFAULT_MAX_FILE_RISK_STATS_PER_WS) },
    { table: 'verify_timings', pkCol: 'timing_id', orderBy: 'recorded_at DESC, timing_id DESC', capWsHash: ctx.baseWsHash, cap: resolveCap(opts.maxVerifyTimings, DEFAULT_MAX_VERIFY_TIMINGS_PER_WS) },
    { table: 'session_handoffs', pkCol: 'handoff_id', orderBy: 'ts_ms DESC, handoff_id DESC', capWsHash: ctx.baseWsHash, cap: resolveCap(opts.maxHandoffs, DEFAULT_MAX_HANDOFFS_PER_WS), whereExtra: " AND status IN ('CONSUMED', 'SUPERSEDED')" }
  ];
  let prunedHistoryRows = 0;
  for (const spec of retentionSpecs) {
    if (!existingTables.has(spec.table)) continue;
    const extra = spec.whereExtra || '';
    const capDel = prep(db, `
      DELETE FROM ${spec.table}
      WHERE workspace_hash = ?${extra}
        AND ${spec.pkCol} IN (
          SELECT ${spec.pkCol}
          FROM ${spec.table}
          WHERE workspace_hash = ?${extra}
          ORDER BY ${spec.orderBy}
          LIMIT -1 OFFSET ?
        )
    `).run(spec.capWsHash, spec.capWsHash, spec.cap);
    prunedHistoryRows += Number(capDel && capDel.changes) || 0;
  }
  return prunedHistoryRows;
}

function runPostCleanupMaintenance(db, archWsRoot, opts) {
  let syntheticPurgedWorkspaces = 0;
  let syntheticDeletedRows = 0;
  if (opts.skipSyntheticPurge !== true) {
    const synthRes = purgeSyntheticTestWorkspacesInSqlite({ db, keepWorkspaceRoot: archWsRoot, skipVacuum: true });
    if (synthRes && synthRes.ok && !synthRes.skipped) {
      syntheticPurgedWorkspaces = Number(synthRes.purgedWorkspaces) || 0;
      syntheticDeletedRows = Number(synthRes.deletedRows) || 0;
    }
  }
  db.exec('PRAGMA optimize;');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  const flRow = prep(db, 'PRAGMA freelist_count').get();
  const freelistCount = flRow ? Number(flRow.freelist_count || 0) : 0;
  const shouldVacuum = Boolean(opts.forceVacuum === true || freelistCount >= 16);
  let vacuumed = false;
  if (shouldVacuum) {
    db.exec('VACUUM;');
    vacuumed = true;
  }
  return { syntheticPurgedWorkspaces, syntheticDeletedRows, freelistCount, vacuumed };
}

function cleanupCompletedJob(workspaceRoot, opts = {}) {
  const dbPath = getPlansDbPath(opts.dbPath);
  if (!dbPath || (!opts.db && !fs.existsSync(dbPath))) {
    return buildEmptyCleanupResult(dbPath, { ok: true, skipped: true });
  }
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(dbPath);
  if (!db) {
    return buildEmptyCleanupResult(dbPath, { ok: false, available: false });
  }
  try {
    const laneId = resolveLaneOpt(opts, opts.stateSnapshot);
    const ctx = {
      laneId,
      baseWsHash: computeWorkspaceHash(workspaceRoot),
      wsHash: computeLanePartitionKey(workspaceRoot, laneId),
      programId: `PRG-${computeLanePartitionKey(workspaceRoot, laneId)}`,
      archWsRoot: normaliseWorkspaceRoot(workspaceRoot)
    };
    let pre;
    let purged;
    let prunedHistoryRows = 0;
    db.exec('BEGIN IMMEDIATE;');
    try {
      pre = runPreCleanupArchiveAndMetrics(db, ctx, opts);
      purged = purgeCompletedJobRows(db, ctx);
      prunedHistoryRows = enforceWorkspaceRetentionCaps(db, purged.existingTables, ctx, opts);
      db.exec('COMMIT;');
    } catch (txErr) {
      try { db.exec('ROLLBACK;'); } catch (rbErr) { void rbErr; }
      throw txErr;
    }
    bumpWorkspaceStateCacheEpoch();
    const maint = runPostCleanupMaintenance(db, pre.archWsRoot, opts);
    return {
      ok: true,
      skipped: false,
      cleanedRows: purged.cleanedRows + prunedHistoryRows + maint.syntheticDeletedRows,
      gcBlobsDeleted: purged.gcBlobsDeleted,
      archivedDefects: pre.archivedDefects,
      prunedHistoryRows,
      syntheticPurgedWorkspaces: maint.syntheticPurgedWorkspaces,
      walTruncated: true,
      vacuumed: maint.vacuumed,
      freelistCount: maint.freelistCount,
      metricsSaved: pre.metricsSaved,
      archivedPlan: pre.archivedPlan,
      dbPath
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

module.exports = {
  cleanupCompletedJob
};
