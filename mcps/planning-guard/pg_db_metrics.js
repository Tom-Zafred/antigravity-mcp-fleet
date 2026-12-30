/**
 * planning-guard v7.0.1 - Job Metrics and File Risk Hotspot Engine (pg_db_metrics.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_kpi, ./pg_db_core, ./pg_db_conn)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const pgKpi = require('./pg_kpi');
const pgDbCore = require('./pg_db_core');
const pgDbConn = require('./pg_db_conn');

const {
  prep,
  closePlansDb,
  computeWorkspaceHash,
  computeProgramId,
  normaliseRiskTargetFile
} = pgDbCore;

const { openPlansDb } = pgDbConn;

function coerceNonNegInt(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : fallback;
}

function hydrateJobMetricsPayload(db, programId, payload) {
  const hydratedPayload = { ...payload, program_id: programId };
  if (hydratedPayload.slice_cache_hits == null) {
    try {
      const scTbl = prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'slice_cache'").get();
      if (scTbl) {
        const scRow = prep(db, 'SELECT COUNT(*) AS cnt FROM slice_cache WHERE program_id = ?').get(programId);
        if (scRow && Number.isFinite(Number(scRow.cnt))) {
          hydratedPayload.slice_cache_hits = coerceNonNegInt(scRow.cnt, 0);
        }
      }
    } catch (hydrateErr) {
      void hydrateErr;
    }
  }
  if (hydratedPayload.defects_caught == null || hydratedPayload.defects_resolved == null) {
    try {
      const dTbl = prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'defects'").get();
      if (dTbl) {
        const dRow = prep(db, `
          SELECT COUNT(*) AS caught, SUM(CASE WHEN status = 'RESOLVED' THEN 1 ELSE 0 END) AS resolved
          FROM defects WHERE program_id = ?
        `).get(programId);
        if (dRow) {
          if (hydratedPayload.defects_caught == null) {
            hydratedPayload.defects_caught = coerceNonNegInt(dRow.caught, 0);
          }
          if (hydratedPayload.defects_resolved == null) {
            hydratedPayload.defects_resolved = coerceNonNegInt(dRow.resolved, 0);
          }
        }
      }
    } catch (hydrateErr) {
      void hydrateErr;
    }
  }
  return hydratedPayload;
}

function recordJobMetricsInSqlite(workspaceRoot, metricsPayload = {}, opts = {}) {
  const payload = (metricsPayload && typeof metricsPayload === 'object') ? metricsPayload : {};
  const safeOpts = (opts && typeof opts === 'object') ? opts : {};
  const targetDbPath = safeOpts.dbPath || payload.dbPath;
  const localDb = !safeOpts.db;
  const db = safeOpts.db || openPlansDb(targetDbPath);
  if (!db) return { ok: false, available: false, saved: false };
  try {
    const resolvedWs = workspaceRoot || '.';
    const wsHash = computeWorkspaceHash(resolvedWs);
    const laneOpt = safeOpts.laneId || payload.lane_id || payload.laneId;
    const programId = payload.program_id ? pgDbCore.sanitiseAscii(payload.program_id) : computeProgramId(resolvedWs, laneOpt);
    const nowIso = safeOpts.nowIso || payload.completed_at || new Date().toISOString();
    const hydratedPayload = hydrateJobMetricsPayload(db, programId, payload);
    const res = pgKpi.recordWaveKpiInSqlite(
      db,
      resolvedWs,
      hydratedPayload,
      { ...safeOpts, dbPath: targetDbPath, laneId: laneOpt, nowIso }
    );
    if (!res || !res.ok || !res.saved) {
      return { ok: false, available: false, saved: false };
    }
    return { ok: true, available: true, saved: true, metricId: res.metricId, workspaceHash: wsHash, kpi: res.kpi };
  } catch (err) {
    void err;
    return { ok: false, available: false, saved: false };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function queryJobMetricsInSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: true, available: false, metrics: [], summary: null, kpiSummary: null };
  try {
    const ledger = pgKpi.queryWaveKpiLedgerInSqlite(db, workspaceRoot || '.', opts);
    if (!ledger || !ledger.ok) {
      return { ok: true, available: false, metrics: [], summary: null, kpiSummary: null };
    }
    const rows = Array.isArray(ledger.entries) ? ledger.entries : [];
    let totalSteps = 0;
    let totalFirstPass = 0;
    let totalRetries = 0;
    let totalDefectsCaught = 0;
    let totalDefectsResolved = 0;
    for (const r of rows) {
      totalSteps += Number(r.steps_total || 0);
      totalFirstPass += Number(r.first_pass_steps || 0);
      totalRetries += Number(r.retry_count || 0);
      totalDefectsCaught += Number(r.defects_caught || 0);
      totalDefectsResolved += Number(r.defects_resolved || 0);
    }
    const firstPassRate = totalSteps > 0 ? Number(((totalFirstPass / totalSteps) * 100).toFixed(1)) : 100;
    return {
      ok: true,
      available: true,
      metrics: rows,
      summary: {
        totalJobs: rows.length,
        totalSteps,
        totalFirstPassSteps: totalFirstPass,
        firstPassRate,
        totalRetries,
        totalDefectsCaught,
        totalDefectsResolved,
        kpi: ledger.summary
      },
      kpiSummary: ledger.summary
    };
  } catch (err) {
    void err;
    return { ok: true, available: false, metrics: [], summary: null, kpiSummary: null };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function recordFileRiskEventInSqlite(workspaceRoot, eventOrEvents = {}, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, recorded: 0, targetFiles: [] };
  try {
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const nowIso = opts.nowIso || new Date().toISOString();
    const events = Array.isArray(eventOrEvents) ? eventOrEvents : [eventOrEvents];
    const upsertStmt = prep(db, `
      INSERT INTO file_risk_stats (
        workspace_hash, target_file, touch_count, retry_count, rollback_count,
        defect_count, last_defect_severity, last_event_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_hash, target_file) DO UPDATE SET
        touch_count = file_risk_stats.touch_count + excluded.touch_count,
        retry_count = file_risk_stats.retry_count + excluded.retry_count,
        rollback_count = file_risk_stats.rollback_count + excluded.rollback_count,
        defect_count = file_risk_stats.defect_count + excluded.defect_count,
        last_defect_severity = COALESCE(excluded.last_defect_severity, file_risk_stats.last_defect_severity),
        last_event_at = excluded.last_event_at
    `);
    const recordedFiles = [];
    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue;
      const rawType = String(ev.eventType || ev.event_type || ev.type || 'touch').trim().toLowerCase();
      const rawFiles = Array.isArray(ev.targetFiles || ev.files)
        ? (ev.targetFiles || ev.files)
        : [ev.targetFile || ev.target_file || ev.file];
      const touchDelta = ev.touchDelta != null ? coerceNonNegInt(ev.touchDelta, 0) : (rawType === 'touch' ? 1 : 0);
      const retryDelta = ev.retryDelta != null ? coerceNonNegInt(ev.retryDelta, 0) : ((rawType === 'retry' || rawType === 'fail') ? 1 : 0);
      const rollbackDelta = ev.rollbackDelta != null ? coerceNonNegInt(ev.rollbackDelta, 0) : (rawType === 'rollback' ? 1 : 0);
      const defectDelta = ev.defectDelta != null ? coerceNonNegInt(ev.defectDelta, 0) : (rawType === 'defect' ? 1 : 0);
      const severity = /^P[012]$/i.test(String(ev.severity || '')) ? String(ev.severity).toUpperCase() : null;
      for (const rf of rawFiles) {
        const normFile = normaliseRiskTargetFile(workspaceRoot, rf);
        if (!normFile) continue;
        upsertStmt.run(wsHash, normFile, touchDelta, retryDelta, rollbackDelta, defectDelta, severity, nowIso);
        recordedFiles.push(normFile);
      }
    }
    return { ok: true, available: true, recorded: recordedFiles.length, targetFiles: recordedFiles };
  } catch (err) {
    void err;
    return { ok: false, available: false, recorded: 0, targetFiles: [] };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function collectNormalisedHotspotKeys(workspaceRoot, rawTargets) {
  const seen = new Set();
  for (const rf of rawTargets) {
    const nf = normaliseRiskTargetFile(workspaceRoot, rf);
    if (!nf) continue;
    seen.add(nf.toLowerCase());
  }
  return seen;
}

function queryFileHotspotsInSqlite(workspaceRoot, targetFilesOrOpts = [], opts = {}) {
  const isArr = Array.isArray(targetFilesOrOpts);
  const qObj = (!isArr && targetFilesOrOpts && typeof targetFilesOrOpts === 'object') ? targetFilesOrOpts : {};
  const mergedOpts = { ...qObj, ...(opts && typeof opts === 'object' ? opts : {}) };
  const rawTargets = isArr ? targetFilesOrOpts : (Array.isArray(mergedOpts.targetFiles) ? mergedOpts.targetFiles : []);
  const localDb = !mergedOpts.db;
  const db = mergedOpts.db || openPlansDb({ dbPath: mergedOpts.dbPath, readonly: true });
  if (!db) return { ok: true, available: false, hotspots: [], anirBanner: '' };
  try {
    const tbl = prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'file_risk_stats'").get();
    if (!tbl) return { ok: true, available: true, hotspots: [], anirBanner: '' };
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const limit = Math.max(1, Math.min(20, parseInt(mergedOpts.limit, 10) || 5));
    const seen = collectNormalisedHotspotKeys(workspaceRoot, rawTargets);
    const allRows = prep(db, `
      SELECT target_file, touch_count, retry_count, rollback_count, defect_count, last_defect_severity, last_event_at,
        (defect_count * 5 + rollback_count * 3 + retry_count * 2 + CASE WHEN touch_count >= 5 THEN 1 ELSE 0 END) AS risk_score
      FROM file_risk_stats
      WHERE workspace_hash = ?
        AND (defect_count > 0 OR rollback_count > 0 OR retry_count > 0 OR touch_count >= 5)
      ORDER BY risk_score DESC, defect_count DESC, rollback_count DESC, retry_count DESC, last_event_at DESC
    `).all(wsHash);
    const filtered = seen.size > 0
      ? allRows.filter(r => seen.has(String(r.target_file || '').toLowerCase()))
      : allRows;
    const hotspots = filtered.slice(0, limit).map(r => ({
      target_file: r.target_file,
      touch_count: Number(r.touch_count || 0),
      retry_count: Number(r.retry_count || 0),
      rollback_count: Number(r.rollback_count || 0),
      defect_count: Number(r.defect_count || 0),
      last_defect_severity: r.last_defect_severity || null,
      last_event_at: r.last_event_at,
      risk_score: Number(r.risk_score || 0)
    }));
    const anirBanner = hotspots.length > 0
      ? `[HOTSPOT: ${hotspots.length} risky file(s) | ${hotspots.slice(0, 4).map(h => `${h.target_file}(defects:${h.defect_count},rollbacks:${h.rollback_count},retries:${h.retry_count},touches:${h.touch_count}${h.last_defect_severity ? `,last:${h.last_defect_severity}` : ''})`).join(' ; ')}]`
      : '';
    return { ok: true, available: true, hotspots, anirBanner };
  } catch (err) {
    void err;
    return { ok: true, available: false, hotspots: [], anirBanner: '' };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

module.exports = {
  coerceNonNegInt,
  recordJobMetricsInSqlite,
  queryJobMetricsInSqlite,
  recordFileRiskEventInSqlite,
  queryFileHotspotsInSqlite
};
