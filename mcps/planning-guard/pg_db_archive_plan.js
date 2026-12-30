/**
 * planning-guard v7.0.1 - Active Plan Archiving and Orphan IR Blob GC (pg_db_archive_plan.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_db_core, ./pg_db_conn, ./pg_db_archive_codec + Node builtins)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const crypto = require('node:crypto');
const pgDbCore = require('./pg_db_core');
const pgDbConn = require('./pg_db_conn');
const pgDbArchiveCodec = require('./pg_db_archive_codec');

const {
  prep,
  closePlansDb,
  normaliseWorkspaceRoot,
  resolveLaneOpt,
  computeLanePartitionKey,
  sanitiseAscii
} = pgDbCore;

const { openPlansDb } = pgDbConn;

const {
  DEFAULT_ROLLING_TTL_DAYS,
  compressArchivePayload,
  upgradeCollectionToBrotliInSqlite,
  purgeExpiredRollingArchives,
  extractCompletedStepSet
} = pgDbArchiveCodec;

function loadArchiveSourceRows(db, programId) {
  const progRow = prep(db, 'SELECT * FROM programs WHERE program_id = ?').get(programId);
  const waveRows = prep(db, 'SELECT * FROM waves WHERE program_id = ? ORDER BY wave_num ASC').all(programId);
  const stepRows = prep(db, 'SELECT s.*, COALESCE(w.wave_num, 1) AS wave_num FROM steps s LEFT JOIN waves w ON w.wave_id = s.wave_id WHERE s.program_id = ? ORDER BY wave_num ASC, s.step_num ASC').all(programId);
  const opRows = prep(db, 'SELECT step_id, op_code, verb, target_file, start_line, end_line, anchor_text, spec_text FROM ops WHERE program_id = ? ORDER BY step_id ASC, op_code ASC').all(programId);
  const defRows = prep(db, 'SELECT defect_id, wave_num, severity, summary, target_file, status, created_at, resolved_at FROM defects WHERE program_id = ?').all(programId);
  const recRows = prep(db, 'SELECT receipt_id, step_num, status, command, passed_count, failed_count, working_tree_hash, created_at FROM receipts WHERE program_id = ? ORDER BY step_num ASC').all(programId);
  return { progRow, waveRows, stepRows, opRows, defRows, recRows };
}

function resolveArchiveSourceInputs(opts, progRow, snap, waveRows, nowMs) {
  const rawColl = opts.collectionName != null
    ? opts.collectionName
    : (snap && (snap.collection || snap.collection_name) ? (snap.collection || snap.collection_name) : null);
  const collectionName = rawColl ? sanitiseAscii(String(rawColl).trim()) : null;
  const validStatuses = new Set(['XPLAN_PASSED', 'SUPERSEDED', 'MANUAL', 'COMPLETED']);
  const archiveStatus = validStatuses.has(String(opts.status || '').toUpperCase())
    ? String(opts.status).toUpperCase()
    : 'XPLAN_PASSED';

  const requestedRetention = opts.retentionMode ? String(opts.retentionMode).toLowerCase() : '';
  const retentionMode = (requestedRetention === 'permanent' || requestedRetention === 'rolling')
    ? requestedRetention
    : (collectionName && archiveStatus !== 'SUPERSEDED' ? 'permanent' : 'rolling');
  const ttlDays = retentionMode === 'permanent'
    ? null
    : Math.max(1, Number(opts.ttlDays) || DEFAULT_ROLLING_TTL_DAYS);
  const expiresAt = retentionMode === 'permanent'
    ? null
    : new Date(nowMs + ttlDays * 86400000).toISOString();

  const feature = sanitiseAscii(
    opts.feature || (progRow && progRow.feature) || (snap && snap.feature) || 'Archived Plan'
  ).trim() || 'Archived Plan';
  const planPath = opts.planPath || (progRow && progRow.plan_path) || (snap && snap.plan_path) || null;
  const executorProfile = String(
    opts.executorProfile || (progRow && progRow.executor_profile) || (snap && snap.executor_profile) || 'helium'
  );
  const waveNum = Number(
    opts.waveNum != null ? opts.waveNum : ((progRow && progRow.active_wave) || (snap && snap.wave_num) || 1)
  ) || 1;
  const totalWaves = Math.max(
    waveNum,
    waveRows.length || 0,
    Array.isArray(snap && snap.wave_queue) ? snap.wave_queue.length : 0,
    1
  );

  let planMarkdown = typeof opts.planContent === 'string' ? opts.planContent : '';
  if (!planMarkdown && planPath) {
    try {
      if (fs.existsSync(planPath)) {
        planMarkdown = fs.readFileSync(planPath, 'utf8');
      }
    } catch (readErr) { void readErr; }
  }

  return {
    collectionName,
    archiveStatus,
    retentionMode,
    ttlDays,
    expiresAt,
    feature,
    planPath,
    executorProfile,
    waveNum,
    totalWaves,
    planMarkdown
  };
}

function buildArchiveStepTitles(snap, meta, stepRows) {
  const completedStepSet = extractCompletedStepSet(snap && snap.completed_steps);
  if (stepRows.length > 0) {
    return stepRows.map(s => ({
      wave_num: Number(s.wave_num) || 1,
      step_num: Number(s.step_num) || 0,
      title: sanitiseAscii(s.title || ''),
      status: String(s.status || 'PENDING')
    }));
  }
  if (Array.isArray(snap && snap.steps)) {
    return snap.steps.map((t, idx) => ({
      wave_num: meta.waveNum,
      step_num: idx + 1,
      title: sanitiseAscii(typeof t === 'string' ? t : (t && t.title) || `Step ${idx + 1}`),
      status: completedStepSet.has(idx + 1) ? 'COMPLETED' : 'PENDING'
    }));
  }
  return [];
}

function buildArchivePayloadObject(wsRoot, nowIso, meta, rows, coverage, waveSummaries, stepTitles) {
  return {
    schema: 'anir-plan-archive-v1',
    archived_at: nowIso,
    workspace_root: wsRoot,
    collection_name: meta.collectionName,
    feature: meta.feature,
    wave_num: meta.waveNum,
    total_waves: meta.totalWaves,
    status: meta.archiveStatus,
    executor_profile: meta.executorProfile,
    plan_path: meta.planPath ? sanitiseAscii(meta.planPath) : null,
    plan_markdown: meta.planMarkdown,
    coverage,
    waves: waveSummaries,
    steps: stepTitles,
    ops: rows.opRows.map(o => ({
      op_code: o.op_code,
      verb: o.verb,
      target_file: o.target_file,
      start_line: o.start_line,
      end_line: o.end_line,
      anchor_text: o.anchor_text,
      spec_text: o.spec_text
    })),
    defects: rows.defRows,
    receipts: rows.recRows
  };
}

function collectArchivePlanBundle(wsRoot, nowIso, snap, meta, rows) {
  const { waveRows, stepRows, opRows, defRows } = rows;
  const filesSet = new Set();
  for (const op of opRows) {
    if (op && op.target_file) filesSet.add(sanitiseAscii(op.target_file).replace(/\\/g, '/'));
  }
  if (snap && Array.isArray(snap.target_files)) {
    for (const tf of snap.target_files) {
      if (tf) filesSet.add(sanitiseAscii(tf).replace(/\\/g, '/'));
    }
  }
  const stepTitles = buildArchiveStepTitles(snap, meta, stepRows);
  const stepsTotal = stepTitles.length;
  const stepsCompleted = stepTitles.filter(s => s.status === 'COMPLETED').length;
  const defectsCaught = defRows.length;
  const defectsResolved = defRows.filter(d => String(d.status || '').toUpperCase() === 'RESOLVED').length;
  const waveSummaries = waveRows.map(w => ({
    wave_num: Number(w.wave_num) || 1,
    title: sanitiseAscii(w.label || w.title || ''),
    status: String(w.status || 'PENDING'),
    remediation_pass_count: Number(w.remediation_pass_count) || 0
  }));
  const coverage = {
    feature: meta.feature,
    collection: meta.collectionName,
    wave_num: meta.waveNum,
    total_waves: meta.totalWaves,
    status: meta.archiveStatus,
    executor_profile: meta.executorProfile,
    steps_total: stepsTotal,
    steps_completed: stepsCompleted,
    defects_caught: defectsCaught,
    defects_resolved: defectsResolved,
    files_touched: Array.from(filesSet).sort(),
    step_titles: stepTitles,
    wave_summaries: waveSummaries,
    archived_at: nowIso
  };
  const payloadObj = buildArchivePayloadObject(wsRoot, nowIso, meta, rows, coverage, waveSummaries, stepTitles);
  return {
    stepsTotal,
    stepsCompleted,
    defectsCaught,
    defectsResolved,
    filesTouchedCount: filesSet.size,
    coverageJson: JSON.stringify(coverage),
    payloadStr: JSON.stringify(payloadObj)
  };
}

function refreshArchiveCompressionAndPurge(db, ctx, meta, archiveId, comp) {
  let brotliUpgrade = null;
  if (meta.retentionMode === 'permanent' && meta.collectionName) {
    brotliUpgrade = upgradeCollectionToBrotliInSqlite(ctx.wsRoot, meta.collectionName, { db, nowIso: ctx.nowIso, laneId: ctx.laneId });
  }
  const purgeRes = purgeExpiredRollingArchives(ctx.wsRoot, { db, nowIso: ctx.nowIso, laneId: ctx.laneId });
  let finalCodec = comp.codec;
  let finalStoredBytes = comp.storedBytes;
  if (brotliUpgrade && brotliUpgrade.upgraded > 0) {
    const refreshedRow = prep(db, 'SELECT compression_codec, stored_bytes FROM plan_archives WHERE archive_id = ?').get(archiveId);
    if (refreshedRow) {
      finalCodec = refreshedRow.compression_codec || finalCodec;
      finalStoredBytes = Number(refreshedRow.stored_bytes) || finalStoredBytes;
    }
  }
  return { finalCodec, finalStoredBytes, purgedExpired: purgeRes && purgeRes.ok ? purgeRes.purged : 0, brotliUpgrade };
}

function persistArchiveRowAndRefresh(db, ctx, meta, bundle, comp) {
  const randHex = crypto.randomBytes(3).toString('hex');
  const archiveId = `ARC-${ctx.wsHash.slice(0, 8)}-${ctx.nowMs.toString(36)}-${randHex}`;
  prep(db, `
    INSERT INTO plan_archives (
      archive_id, workspace_hash, workspace_root, collection_name, feature,
      wave_num, total_waves, status, retention_mode, ttl_days, expires_at,
      executor_profile, steps_total, steps_completed, defects_caught, defects_resolved,
      coverage_json, compression_codec, raw_bytes, stored_bytes, payload_sha256,
      payload_blob, plan_path, archived_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    archiveId, ctx.wsHash, ctx.wsRoot, meta.collectionName, meta.feature,
    meta.waveNum, meta.totalWaves, meta.archiveStatus, meta.retentionMode, meta.ttlDays, meta.expiresAt,
    meta.executorProfile, bundle.stepsTotal, bundle.stepsCompleted, bundle.defectsCaught, bundle.defectsResolved,
    bundle.coverageJson, comp.codec, comp.rawBytes, comp.storedBytes, comp.payloadSha256,
    comp.payloadBlob, meta.planPath ? sanitiseAscii(meta.planPath) : null, ctx.nowIso, ctx.nowIso
  );
  const { finalCodec, finalStoredBytes, purgedExpired, brotliUpgrade } = refreshArchiveCompressionAndPurge(db, ctx, meta, archiveId, comp);
  return {
    ok: true,
    available: true,
    archived: true,
    archiveId,
    collectionName: meta.collectionName,
    feature: meta.feature,
    waveNum: meta.waveNum,
    totalWaves: meta.totalWaves,
    status: meta.archiveStatus,
    retentionMode: meta.retentionMode,
    ttlDays: meta.ttlDays,
    expiresAt: meta.expiresAt,
    codec: finalCodec,
    rawBytes: comp.rawBytes,
    storedBytes: finalStoredBytes,
    payloadSha256: comp.payloadSha256,
    filesTouchedCount: bundle.filesTouchedCount,
    purgedExpired,
    brotliUpgrade
  };
}

function archiveActivePlanInSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, archived: false };
  try {
    const wsRoot = normaliseWorkspaceRoot(workspaceRoot);
    const snap = (opts.stateSnapshot && typeof opts.stateSnapshot === 'object') ? opts.stateSnapshot : null;
    const laneId = resolveLaneOpt(opts, snap);
    const wsHash = computeLanePartitionKey(wsRoot, laneId);
    const programId = `PRG-${wsHash}`;
    const nowIso = opts.nowIso || new Date().toISOString();
    const nowMs = Date.parse(nowIso) || Date.now();

    const rows = loadArchiveSourceRows(db, programId);
    const meta = resolveArchiveSourceInputs(opts, rows.progRow, snap, rows.waveRows, nowMs);
    const bundle = collectArchivePlanBundle(wsRoot, nowIso, snap, meta, rows);
    const comp = compressArchivePayload(bundle.payloadStr, { codec: opts.codec });

    return persistArchiveRowAndRefresh(
      db,
      { wsRoot, laneId, wsHash, nowIso, nowMs },
      meta,
      bundle,
      comp
    );
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function gcOrphanIrBlobsInSqlite(dbOrOpts, opts = {}) {
  const isDbArg = Boolean(dbOrOpts && typeof dbOrOpts.prepare === 'function');
  const cfg = isDbArg ? (opts || {}) : ((dbOrOpts && typeof dbOrOpts === 'object') ? dbOrOpts : {});
  const localDb = !isDbArg && !cfg.db;
  const db = isDbArg ? dbOrOpts : (cfg.db || openPlansDb(cfg.dbPath));
  if (!db) return { ok: false, available: false, deleted: 0 };
  try {
    const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ir_blobs'").get();
    if (!tbl) return { ok: true, available: true, deleted: 0 };
    const blobDel = prep(db, `
      DELETE FROM ir_blobs
      WHERE blob_hash NOT IN (
        SELECT patch_blob_hash FROM ops WHERE patch_blob_hash IS NOT NULL
        UNION
        SELECT blob_hash FROM op_snapshots WHERE blob_hash IS NOT NULL
      )
    `).run();
    return { ok: true, available: true, deleted: Number(blobDel && blobDel.changes) || 0 };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

module.exports = {
  archiveActivePlanInSqlite,
  gcOrphanIrBlobsInSqlite
};
