/**
 * planning-guard v7.0.1 - FTS Historical Defect Memory and Cross-MCP Encyclopedia Lookup (pg_db_fts.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_state, ./pg_db_core, ./pg_db_conn + Node builtins)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const pgState = require('./pg_state');
const pgDbCore = require('./pg_db_core');
const pgDbConn = require('./pg_db_conn');

const {
  prep,
  getDatabaseSync,
  getPlansDbPath,
  closePlansDb,
  computeWorkspaceHash,
  sanitiseAscii
} = pgDbCore;

const { openPlansDb } = pgDbConn;

function buildSafeFtsQuery(rawText, targetFiles = []) {
  const stopWords = new Set(['and', 'or', 'not', 'near', 'the', 'for', 'with', 'from', 'into', 'this', 'that', 'step', 'edit', 'write', 'create', 'delete']);
  const tokens = [];
  const seen = new Set();
  const pushText = (txt) => {
    const matches = String(txt || '').match(/[A-Za-z0-9_]{2,}/g) || [];
    for (const rawTok of matches) {
      const low = rawTok.toLowerCase();
      if (stopWords.has(low) || /^\d+$/.test(low)) continue;
      if (!seen.has(low)) {
        seen.add(low);
        tokens.push(`"${low}"`);
        if (tokens.length >= 14) return;
      }
    }
  };
  if (Array.isArray(targetFiles)) {
    for (const f of targetFiles) {
      if (tokens.length >= 14) break;
      pushText(f);
    }
  }
  pushText(rawText);
  return tokens.join(' OR ');
}

function mapDefectMemoryResult(rows, queryUsed) {
  const hits = rows.map(r => ({
    defect_id: r.defect_id,
    workspace_hash: r.workspace_hash,
    severity: r.severity,
    status: r.status,
    wave_num: r.wave_num,
    step_num: r.step_num,
    target_file: r.target_file,
    summary: r.summary,
    resolution: r.resolution,
    bm25_score: Number(r.bm25_score) || 0
  }));
  const anirBanner = hits.length > 0
    ? `[HISTORICAL_RISK: ${hits.length} matched | ${hits.slice(0, 3).map(h => `${h.defect_id}(${h.severity}${h.target_file ? `:${h.target_file}` : ''}): ${sanitiseAscii(h.summary).slice(0, 64)}`).join(' ; ')}]`
    : '';
  return { ok: true, available: true, hits, queryUsed, anirBanner };
}

function queryHistoricalDefectMemory(workspaceRoot, queryOrOpts, opts = {}) {
  const qObj = (queryOrOpts && typeof queryOrOpts === 'object' && !Array.isArray(queryOrOpts))
    ? queryOrOpts
    : { query: typeof queryOrOpts === 'string' ? queryOrOpts : '' };
  const mergedOpts = { ...qObj, ...(opts && typeof opts === 'object' ? opts : {}) };
  const localDb = !mergedOpts.db;
  const db = mergedOpts.db || openPlansDb({ dbPath: mergedOpts.dbPath, readonly: true });
  if (!db) return { ok: true, available: false, hits: [], queryUsed: '', anirBanner: '' };
  try {
    const ftsTbl = prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'defect_history_fts'").get();
    if (!ftsTbl) return { ok: true, available: true, hits: [], queryUsed: '', anirBanner: '' };
    const queryUsed = buildSafeFtsQuery(mergedOpts.query || '', mergedOpts.targetFiles || []);
    if (!queryUsed) return { ok: true, available: true, hits: [], queryUsed: '', anirBanner: '' };
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const includeAll = Boolean(mergedOpts.includeAllWorkspaces === true || mergedOpts.workspaceOnly === false);
    const limit = Math.max(1, Math.min(20, parseInt(mergedOpts.limit, 10) || 5));
    const rows = prep(db, `
      SELECT h.defect_id, h.workspace_hash, h.severity, h.status, h.wave_num, h.step_num,
        h.target_file, h.summary, h.resolution, h.created_at, h.resolved_at, h.archived_at,
        bm25(defect_history_fts) AS bm25_score
      FROM defect_history_fts
      JOIN defect_history h ON h.id = defect_history_fts.rowid
      WHERE defect_history_fts MATCH ? AND (? = 1 OR h.workspace_hash = ?)
      ORDER BY bm25(defect_history_fts) ASC, h.archived_at DESC
      LIMIT ?
    `).all(queryUsed, includeAll ? 1 : 0, wsHash, limit);
    return mapDefectMemoryResult(rows, queryUsed);
  } catch (err) {
    void err;
    return { ok: true, available: false, hits: [], queryUsed: '', anirBanner: '' };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function resolveEncyclopediaDbPath(mergedOpts) {
  const envEnc = (process.env.AGY_ENCYCLOPEDIA_DB || '').trim();
  const defaultEnc = pgState.USER_HOME
    ? path.join(pgState.USER_HOME, '.gemini', 'antigravity', 'spine', 'encyclopedia.db')
    : '';
  return mergedOpts.encyclopediaDbPath
    ? path.resolve(String(mergedOpts.encyclopediaDbPath))
    : (envEnc ? path.resolve(envEnc) : defaultEnc);
}

function executeAttachedEncyclopediaQuery(DatabaseSync, encDbPath, plansDbPath, queryUsed, limit) {
  const usePlansDb = Boolean(plansDbPath && fs.existsSync(plansDbPath));
  let db = null;
  let attached = false;
  try {
    db = usePlansDb ? new DatabaseSync(plansDbPath, { readOnly: true }) : new DatabaseSync(':memory:');
    db.exec('PRAGMA query_only = ON;');
    db.prepare('ATTACH DATABASE ? AS enc').run(encDbPath);
    attached = true;
    const ftsExists = db.prepare("SELECT name FROM enc.sqlite_master WHERE type = 'table' AND name = 'encyclopedia_fts'").get();
    if (!ftsExists) {
      return { ok: true, available: true, dbPath: encDbPath, hits: [], queryUsed, anirBanner: '' };
    }
    const rows = db.prepare(`
      SELECT e.entry_id, e.canonical_topic_key, e.title, e.zoom0_gist, e.trust_tier,
        bm25(encyclopedia_fts) AS bm25_score
      FROM enc.encyclopedia_fts
      JOIN enc.encyclopedia_entries e ON e.entry_id = encyclopedia_fts.entry_id
      WHERE encyclopedia_fts MATCH ? AND e.lifecycle_status = 'ACTIVE' AND e.trust_tier != 'ARCHIVE_QUARANTINE'
      ORDER BY bm25(encyclopedia_fts) ASC
      LIMIT ?
    `).all(queryUsed, limit);
    const hits = rows.map(r => ({
      entry_id: r.entry_id,
      canonical_topic_key: r.canonical_topic_key,
      title: r.title,
      zoom0_gist: r.zoom0_gist,
      trust_tier: r.trust_tier,
      bm25_score: Number(r.bm25_score) || 0
    }));
    const anirBanner = hits.length > 0
      ? `[CONTRACT_ENRICHMENT: ${hits.map(h => `${h.canonical_topic_key} (${sanitiseAscii(h.title).slice(0, 50)})`).join(' ; ')}]`
      : '';
    return { ok: true, available: true, dbPath: encDbPath, hits, queryUsed, anirBanner };
  } catch (err) {
    void err;
    return { ok: true, available: false, dbPath: encDbPath, hits: [], queryUsed, anirBanner: '' };
  } finally {
    if (db) {
      if (attached) {
        try { db.exec('DETACH DATABASE enc'); } catch (detachErr) { void detachErr; }
      }
      try { db.close(); } catch (closeErr) { void closeErr; }
    }
  }
}

function queryCrossMcpEncyclopediaAttach(workspaceRoot, queryOrOpts, opts = {}) {
  void workspaceRoot;
  const qObj = (queryOrOpts && typeof queryOrOpts === 'object' && !Array.isArray(queryOrOpts))
    ? queryOrOpts
    : { query: typeof queryOrOpts === 'string' ? queryOrOpts : '' };
  const mergedOpts = { ...qObj, ...(opts && typeof opts === 'object' ? opts : {}) };
  const encDbPath = resolveEncyclopediaDbPath(mergedOpts);
  if (!encDbPath || !fs.existsSync(encDbPath)) {
    return { ok: true, available: false, reason: 'ENCYCLOPEDIA_DB_NOT_FOUND', hits: [], anirBanner: '' };
  }
  const queryUsed = buildSafeFtsQuery(mergedOpts.query || '', mergedOpts.targetFiles || []);
  if (!queryUsed) {
    return { ok: true, available: true, dbPath: encDbPath, hits: [], queryUsed: '', anirBanner: '' };
  }
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync) {
    return { ok: true, available: false, reason: 'SQLITE_UNAVAILABLE', hits: [], anirBanner: '' };
  }
  const plansDbPath = getPlansDbPath(mergedOpts.dbPath);
  const limit = Math.max(1, Math.min(10, parseInt(mergedOpts.limit, 10) || 3));
  return executeAttachedEncyclopediaQuery(DatabaseSync, encDbPath, plansDbPath, queryUsed, limit);
}

module.exports = {
  buildSafeFtsQuery,
  queryHistoricalDefectMemory,
  queryCrossMcpEncyclopediaAttach
};
