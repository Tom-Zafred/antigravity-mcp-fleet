/**
 * planning-guard v7.0.1 - File Hash Cache SQLite Persistence (pg_db_hash_cache.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_db_core, ./pg_db_predicates, ./pg_db_conn + Node builtins)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const pgDbCore = require('./pg_db_core');
const pgDbPredicates = require('./pg_db_predicates');
const pgDbConn = require('./pg_db_conn');

const {
  prep,
  getPlansDbPath,
  closePlansDb,
  computeWorkspaceHash
} = pgDbCore;

const { hasWave3FileHashCacheTable } = pgDbPredicates;
const { openPlansDb } = pgDbConn;

const FILE_HASH_CACHE_MAX_ROWS_PER_WS = 4096;

function loadFileHashCacheForWorkspaceInSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  let db = opts.db || null;
  if (!db) {
    const dbPath = getPlansDbPath(opts.dbPath);
    if (!dbPath || !fs.existsSync(dbPath)) {
      return { ok: true, available: false, entries: [] };
    }
    db = openPlansDb({ dbPath, readonly: true });
  }
  if (!db) return { ok: false, available: false, entries: [] };
  try {
    if (!hasWave3FileHashCacheTable(db)) {
      return { ok: true, available: false, entries: [] };
    }
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const limit = Number.isFinite(Number(opts.limit))
      ? Math.max(1, parseInt(opts.limit, 10))
      : FILE_HASH_CACHE_MAX_ROWS_PER_WS;
    const rows = prep(db, `
      SELECT file_path, workspace_hash, size_bytes, mtime_ms, sha256_16, updated_at
      FROM file_hash_cache
      WHERE workspace_hash = ?
      ORDER BY updated_at DESC, file_path DESC
      LIMIT ?
    `).all(wsHash, limit);
    const entries = rows.map(r => ({
      filePath: r.file_path,
      workspaceHash: r.workspace_hash,
      size: Number(r.size_bytes),
      mtimeMs: Number(r.mtime_ms),
      digest: r.sha256_16,
      updatedAt: r.updated_at
    }));
    return { ok: true, available: true, workspaceHash: wsHash, count: entries.length, entries };
  } catch (err) {
    void err;
    return { ok: false, available: false, entries: [] };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function normaliseHashCacheBatch(entries) {
  return Array.isArray(entries)
    ? entries.filter(e => e && e.filePath && e.digest && Number.isFinite(Number(e.size)) && Number.isFinite(Number(e.mtimeMs)))
    : [];
}

function runHashCacheUpsertTx(db, wsHash, items, nowIso, maxRows) {
  const upsertStmt = prep(db, `
    INSERT INTO file_hash_cache (file_path, workspace_hash, size_bytes, mtime_ms, sha256_16, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(file_path) DO UPDATE SET
      workspace_hash = excluded.workspace_hash,
      size_bytes = excluded.size_bytes,
      mtime_ms = excluded.mtime_ms,
      sha256_16 = excluded.sha256_16,
      updated_at = excluded.updated_at
  `);
  const countStmt = prep(db, 'SELECT COUNT(*) AS cnt FROM file_hash_cache WHERE workspace_hash = ?');
  const pruneStmt = prep(db, `
    DELETE FROM file_hash_cache
    WHERE workspace_hash = ?
      AND file_path NOT IN (
        SELECT file_path FROM file_hash_cache
        WHERE workspace_hash = ?
        ORDER BY updated_at DESC, file_path DESC
        LIMIT ?
      )
  `);
  let upserted = 0;
  let pruned = 0;
  db.exec('BEGIN IMMEDIATE;');
  try {
    for (const item of items) {
      const fp = path.resolve(String(item.filePath));
      upsertStmt.run(fp, wsHash, Math.trunc(Number(item.size)), Number(item.mtimeMs), String(item.digest), String(item.updatedAt || nowIso));
      upserted++;
    }
    const cntRow = countStmt.get(wsHash);
    if (cntRow && Number(cntRow.cnt) > maxRows) {
      const delInfo = pruneStmt.run(wsHash, wsHash, maxRows);
      pruned = Number(delInfo && delInfo.changes) || 0;
    }
    db.exec('COMMIT;');
  } catch (txErr) {
    try { db.exec('ROLLBACK;'); } catch (rbErr) { void rbErr; }
    throw txErr;
  }
  return { upserted, pruned };
}

function upsertCachedFileHashesInSqlite(workspaceRoot, entries = [], opts = {}) {
  const items = normaliseHashCacheBatch(entries);
  if (items.length === 0) {
    return { ok: true, available: false, upserted: 0, pruned: 0 };
  }
  const localDb = !opts.db;
  let db = opts.db || null;
  if (!db) {
    const dbPath = getPlansDbPath(opts.dbPath);
    if (!dbPath) return { ok: true, available: false, upserted: 0, pruned: 0 };
    if (!fs.existsSync(dbPath) && opts.createIfMissing !== true) {
      return { ok: true, available: false, upserted: 0, pruned: 0 };
    }
    db = openPlansDb(dbPath);
  }
  if (!db) return { ok: false, available: false, upserted: 0, pruned: 0 };
  try {
    if (!hasWave3FileHashCacheTable(db)) {
      return { ok: true, available: false, upserted: 0, pruned: 0 };
    }
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const nowIso = new Date().toISOString();
    const maxRows = Number.isFinite(Number(opts.maxRows))
      ? Math.max(1, parseInt(opts.maxRows, 10))
      : FILE_HASH_CACHE_MAX_ROWS_PER_WS;
    const { upserted, pruned } = runHashCacheUpsertTx(db, wsHash, items, nowIso, maxRows);
    return { ok: true, available: true, workspaceHash: wsHash, upserted, pruned };
  } catch (err) {
    void err;
    return { ok: false, available: false, upserted: 0, pruned: 0 };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function invalidateFileHashCacheInSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  let db = opts.db || null;
  if (!db) {
    const dbPath = getPlansDbPath(opts.dbPath);
    if (!dbPath || !fs.existsSync(dbPath)) {
      return { ok: true, available: false, deleted: 0 };
    }
    const roCheck = openPlansDb({ dbPath, readonly: true });
    if (!roCheck) return { ok: false, available: false, deleted: 0 };
    const tableReady = hasWave3FileHashCacheTable(roCheck);
    closePlansDb(roCheck);
    if (!tableReady) {
      return { ok: true, available: false, deleted: 0 };
    }
    db = openPlansDb(dbPath);
  }
  if (!db) return { ok: false, available: false, deleted: 0 };
  try {
    if (!hasWave3FileHashCacheTable(db)) {
      return { ok: true, available: false, deleted: 0 };
    }
    if (!workspaceRoot) {
      const info = prep(db, 'DELETE FROM file_hash_cache').run();
      return { ok: true, available: true, deleted: Number(info && info.changes) || 0 };
    }
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const info = prep(db, 'DELETE FROM file_hash_cache WHERE workspace_hash = ?').run(wsHash);
    return { ok: true, available: true, workspaceHash: wsHash, deleted: Number(info && info.changes) || 0 };
  } catch (err) {
    void err;
    return { ok: false, available: false, deleted: 0 };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

module.exports = {
  loadFileHashCacheForWorkspaceInSqlite,
  upsertCachedFileHashesInSqlite,
  invalidateFileHashCacheInSqlite
};
