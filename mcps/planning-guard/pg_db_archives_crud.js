'use strict';

/**
 * planning-guard v7.0.1 - L1 SQLite Plan Archive Context & Read Operations (pg_db_archives_crud.js)
 * Architecture: Flat 185-File Acyclic DAG (L1: imports strictly from ./plans_db_contract)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const plansDbContract = require('./plans_db_contract');

function buildArchiveStoreHelpers(safeDeps) {
  const normaliseWorkspaceRoot = typeof safeDeps.normaliseWorkspaceRoot === 'function'
    ? safeDeps.normaliseWorkspaceRoot
    : (workspaceRoot) => plansDbContract.normaliseWorkspaceRoot(workspaceRoot);
  const computeWorkspaceHash = typeof safeDeps.computeWorkspaceHash === 'function'
    ? safeDeps.computeWorkspaceHash
    : (workspaceRoot) => plansDbContract.computeWorkspaceHash(workspaceRoot);
  const computeLanePartitionKey = typeof safeDeps.computeLanePartitionKey === 'function'
    ? safeDeps.computeLanePartitionKey
    : (workspaceRoot, laneId) => plansDbContract.computeLanePartitionKey(workspaceRoot, laneId);
  const resolveLaneOpt = typeof safeDeps.resolveLaneOpt === 'function'
    ? safeDeps.resolveLaneOpt
    : (opts, fallbackObj) => {
        const o = (opts && typeof opts === 'object') ? opts : {};
        const f = (fallbackObj && typeof fallbackObj === 'object') ? fallbackObj : {};
        const raw = o.laneId || o.lane_id || o.lane || o.channel_name || f.laneId || f.lane_id || f.lane || f.channel_name || '';
        return plansDbContract.normalizeLaneId(raw);
      };
  const sanitiseAscii = typeof safeDeps.sanitiseAscii === 'function'
    ? safeDeps.sanitiseAscii
    : (str) => String(str == null ? '' : str)
        .replace(/\uFEFF/g, '')
        .replace(/\u2014/g, '-')
        .replace(/\u2013/g, '-')
        .replace(/[^\x09\x0A\x0D\x20-\x7E]/g, '-');
  const formatBytesCompact = typeof safeDeps.formatBytesCompact === 'function'
    ? safeDeps.formatBytesCompact
    : (bytes) => {
        const n = Number(bytes) || 0;
        if (n < 1024) return `${n} B`;
        if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
        return `${(n / (1024 * 1024)).toFixed(2)} MB`;
      };
  return { normaliseWorkspaceRoot, computeWorkspaceHash, computeLanePartitionKey, resolveLaneOpt, sanitiseAscii, formatBytesCompact };
}

function buildArchiveStoreContext(deps = {}) {
  const safeDeps = (deps && typeof deps === 'object') ? deps : {};
  const helpers = buildArchiveStoreHelpers(safeDeps);
  return {
    openPlansDb: typeof safeDeps.openPlansDb === 'function' ? safeDeps.openPlansDb : () => null,
    closePlansDb: typeof safeDeps.closePlansDb === 'function' ? safeDeps.closePlansDb : () => false,
    prep: typeof safeDeps.prep === 'function'
      ? safeDeps.prep
      : (db, sql) => (db && typeof db.prepare === 'function' ? db.prepare(sql) : null),
    hasWave2Tables: typeof safeDeps.hasWave2Tables === 'function' ? safeDeps.hasWave2Tables : () => false,
    decompressArchivePayload: typeof safeDeps.decompressArchivePayload === 'function'
      ? safeDeps.decompressArchivePayload
      : () => ({ ok: false, error: 'DECOMPRESS_UNAVAILABLE', detail: 'decompressArchivePayload helper not configured.' }),
    purgeExpiredRollingArchives: typeof safeDeps.purgeExpiredRollingArchives === 'function'
      ? safeDeps.purgeExpiredRollingArchives
      : () => ({ ok: false, available: false, purged: 0 }),
    upgradeCollectionToBrotliInSqlite: typeof safeDeps.upgradeCollectionToBrotliInSqlite === 'function'
      ? safeDeps.upgradeCollectionToBrotliInSqlite
      : () => ({ ok: false, available: false, upgraded: 0 }),
    SHARED_ADVERSARIAL_DOM_AUDIT_VIEWPORTS: Array.isArray(safeDeps.SHARED_ADVERSARIAL_DOM_AUDIT_VIEWPORTS)
      ? safeDeps.SHARED_ADVERSARIAL_DOM_AUDIT_VIEWPORTS
      : Object.freeze(['1920x1080', '1366x768']),
    SHARED_ADVERSARIAL_DOM_AUDIT_RUBRIC: typeof safeDeps.SHARED_ADVERSARIAL_DOM_AUDIT_RUBRIC === 'string'
      ? safeDeps.SHARED_ADVERSARIAL_DOM_AUDIT_RUBRIC
      : '',
    SHARED_ADVERSARIAL_DOM_AUDIT_PROBE: typeof safeDeps.SHARED_ADVERSARIAL_DOM_AUDIT_PROBE === 'string'
      ? safeDeps.SHARED_ADVERSARIAL_DOM_AUDIT_PROBE
      : '',
    ...helpers
  };
}

function buildEmptyArchiveListResult(available, savingsSummary = 'No plan archives stored.') {
  return {
    ok: true,
    available,
    archives: [],
    totals: {
      count: 0,
      pinnedCount: 0,
      rollingCount: 0,
      expiringSoonCount: 0,
      collections: [],
      totalRawBytes: 0,
      totalStoredBytes: 0,
      totalSavedBytes: 0,
      totalSavingsPct: 0
    },
    savingsSummary
  };
}

function mapArchiveListRows(ctx, rows, nowMs) {
  const soonThresholdMs = nowMs + 7 * 86400000;
  let totalRawBytes = 0;
  let totalStoredBytes = 0;
  let pinnedCount = 0;
  let rollingCount = 0;
  let expiringSoonCount = 0;
  const collSet = new Set();

  const archives = rows.map(r => {
    const rawB = Number(r.raw_bytes) || 0;
    const storedB = Number(r.stored_bytes) || 0;
    const savedB = Math.max(0, rawB - storedB);
    const savingsPct = rawB > 0 ? Math.round((savedB / rawB) * 100) : 0;
    totalRawBytes += rawB;
    totalStoredBytes += storedB;
    if (r.retention_mode === 'permanent') {
      pinnedCount++;
      if (r.collection_name) collSet.add(r.collection_name);
    } else {
      rollingCount++;
    }
    if (r.retention_mode === 'rolling' && r.expires_at) {
      const expMs = Date.parse(r.expires_at);
      if (Number.isFinite(expMs) && expMs <= soonThresholdMs) expiringSoonCount++;
    }
    let coverage = null;
    try { coverage = JSON.parse(r.coverage_json || '{}'); } catch (err) { void err; }
    return {
      archive_id: r.archive_id,
      collection_name: r.collection_name || null,
      feature: r.feature,
      wave_num: Number(r.wave_num) || 1,
      total_waves: Number(r.total_waves) || 1,
      status: r.status,
      retention_mode: r.retention_mode,
      ttl_days: r.ttl_days != null ? Number(r.ttl_days) : null,
      expires_at: r.expires_at || null,
      executor_profile: r.executor_profile,
      steps_total: Number(r.steps_total) || 0,
      steps_completed: Number(r.steps_completed) || 0,
      defects_caught: Number(r.defects_caught) || 0,
      defects_resolved: Number(r.defects_resolved) || 0,
      compression_codec: r.compression_codec,
      raw_bytes: rawB,
      stored_bytes: storedB,
      savings_pct: savingsPct,
      savings_line: `${r.compression_codec}: ${ctx.formatBytesCompact(storedB)} vs ${ctx.formatBytesCompact(rawB)} raw (${savingsPct}% saved)`,
      payload_sha256: r.payload_sha256,
      plan_path: r.plan_path || null,
      archived_at: r.archived_at,
      updated_at: r.updated_at,
      coverage
    };
  });

  return {
    archives,
    totalRawBytes,
    totalStoredBytes,
    pinnedCount,
    rollingCount,
    expiringSoonCount,
    collections: Array.from(collSet).sort()
  };
}

function listPlanArchivesInSqlite(ctx, workspaceRoot, opts = {}) {
  const readonly = Boolean(opts && opts.readonly);
  const localDb = !opts.db;
  const db = opts.db || ctx.openPlansDb({ dbPath: opts.dbPath, readonly });
  if (!db) return buildEmptyArchiveListResult(false);
  try {
    if (!ctx.hasWave2Tables(db)) return buildEmptyArchiveListResult(true);
    if (!readonly && opts.skipPurge !== true) {
      try { ctx.purgeExpiredRollingArchives(workspaceRoot, { db, nowIso: opts.nowIso, laneId: ctx.resolveLaneOpt(opts) }); } catch (err) { void err; }
    }
    const wsHash = ctx.computeLanePartitionKey(workspaceRoot, ctx.resolveLaneOpt(opts));
    const clauses = ['workspace_hash = ?'];
    const params = [wsHash];
    if (opts.collection) {
      clauses.push('collection_name = ?');
      params.push(ctx.sanitiseAscii(String(opts.collection).trim()));
    }
    if (opts.retentionMode === 'rolling' || opts.retentionMode === 'permanent') {
      clauses.push('retention_mode = ?');
      params.push(opts.retentionMode);
    }
    if (opts.status) {
      clauses.push('status = ?');
      params.push(String(opts.status).toUpperCase());
    }
    params.push(Math.max(1, Math.min(200, Number(opts.limit) || 50)));

    const rows = ctx.prep(db, `
      SELECT archive_id, workspace_hash, workspace_root, collection_name, feature,
             wave_num, total_waves, status, retention_mode, ttl_days, expires_at,
             executor_profile, steps_total, steps_completed, defects_caught, defects_resolved,
             coverage_json, compression_codec, raw_bytes, stored_bytes, payload_sha256,
             plan_path, archived_at, updated_at
      FROM plan_archives
      WHERE ${clauses.join(' AND ')}
      ORDER BY archived_at DESC, archive_id DESC
      LIMIT ?
    `).all(...params);

    const nowMs = Date.parse(opts.nowIso || new Date().toISOString()) || Date.now();
    const mapped = mapArchiveListRows(ctx, rows, nowMs);
    const totalSavedBytes = Math.max(0, mapped.totalRawBytes - mapped.totalStoredBytes);
    const totalSavingsPct = mapped.totalRawBytes > 0 ? Math.round((totalSavedBytes / mapped.totalRawBytes) * 100) : 0;
    const savingsSummary = mapped.archives.length > 0
      ? `Stored ${ctx.formatBytesCompact(mapped.totalStoredBytes)} vs ${ctx.formatBytesCompact(mapped.totalRawBytes)} raw (${totalSavingsPct}% saved across ${mapped.archives.length} archive(s): ${mapped.pinnedCount} pinned, ${mapped.rollingCount} rolling)`
      : 'No plan archives stored for this workspace.';

    return {
      ok: true,
      available: true,
      archives: mapped.archives,
      totals: {
        count: mapped.archives.length,
        pinnedCount: mapped.pinnedCount,
        rollingCount: mapped.rollingCount,
        expiringSoonCount: mapped.expiringSoonCount,
        collections: mapped.collections,
        totalRawBytes: mapped.totalRawBytes,
        totalStoredBytes: mapped.totalStoredBytes,
        totalSavedBytes,
        totalSavingsPct
      },
      savingsSummary
    };
  } finally {
    if (localDb) ctx.closePlansDb(db);
  }
}

function formatArchiveRecord(row, dec, coverage, payload) {
  const rawB = Number(row.raw_bytes) || dec.rawBytes;
  const storedB = Number(row.stored_bytes) || 0;
  const savingsPct = rawB > 0 ? Math.round((Math.max(0, rawB - storedB) / rawB) * 100) : 0;
  return {
    archive_id: row.archive_id,
    workspace_root: row.workspace_root,
    collection_name: row.collection_name || null,
    feature: row.feature,
    wave_num: Number(row.wave_num) || 1,
    total_waves: Number(row.total_waves) || 1,
    status: row.status,
    retention_mode: row.retention_mode,
    ttl_days: row.ttl_days != null ? Number(row.ttl_days) : null,
    expires_at: row.expires_at || null,
    executor_profile: row.executor_profile,
    steps_total: Number(row.steps_total) || 0,
    steps_completed: Number(row.steps_completed) || 0,
    defects_caught: Number(row.defects_caught) || 0,
    defects_resolved: Number(row.defects_resolved) || 0,
    compression_codec: row.compression_codec,
    raw_bytes: rawB,
    stored_bytes: storedB,
    savings_pct: savingsPct,
    payload_sha256: row.payload_sha256,
    verified_sha256: dec.actualSha256,
    plan_path: row.plan_path || null,
    archived_at: row.archived_at,
    updated_at: row.updated_at,
    coverage,
    payload,
    rawText: dec.rawText
  };
}

function getPlanArchiveInSqlite(ctx, workspaceRoot, archiveId, opts = {}) {
  const cleanId = ctx.sanitiseAscii(archiveId || '').trim();
  if (!cleanId) return { ok: false, available: true, error: 'ARCHIVE_ID_REQUIRED', detail: 'archive_id is required.' };
  const localDb = !opts.db;
  const db = opts.db || ctx.openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: false, available: false, error: 'DB_UNAVAILABLE' };
  try {
    if (!ctx.hasWave2Tables(db)) {
      return { ok: false, available: true, error: 'ARCHIVE_NOT_FOUND', archiveId: cleanId };
    }
    const wsHash = ctx.computeLanePartitionKey(workspaceRoot, ctx.resolveLaneOpt(opts));
    const row = opts.anyWorkspace === true
      ? ctx.prep(db, 'SELECT * FROM plan_archives WHERE archive_id = ?').get(cleanId)
      : ctx.prep(db, 'SELECT * FROM plan_archives WHERE archive_id = ? AND workspace_hash = ?').get(cleanId, wsHash);
    if (!row) {
      return { ok: false, available: true, error: 'ARCHIVE_NOT_FOUND', archiveId: cleanId };
    }
    const dec = ctx.decompressArchivePayload(row.payload_blob, row.compression_codec, row.payload_sha256);
    if (!dec.ok) {
      return {
        ok: false,
        available: true,
        error: dec.error,
        detail: dec.detail,
        expectedSha256: dec.expectedSha256 || row.payload_sha256,
        actualSha256: dec.actualSha256 || null,
        archiveId: cleanId
      };
    }
    let coverage = null;
    let payload = null;
    try { coverage = JSON.parse(row.coverage_json || '{}'); } catch (err) { void err; }
    try { payload = JSON.parse(dec.rawText); } catch (err) { void err; payload = { raw: dec.rawText }; }
    return {
      ok: true,
      available: true,
      archive: formatArchiveRecord(row, dec, coverage, payload)
    };
  } finally {
    if (localDb) ctx.closePlansDb(db);
  }
}

module.exports = {
  buildArchiveStoreContext,
  listPlanArchivesInSqlite,
  getPlanArchiveInSqlite
};
