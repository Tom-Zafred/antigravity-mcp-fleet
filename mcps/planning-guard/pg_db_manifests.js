/**
 * planning-guard v7.0.1 - Sprint and Wave Manifest SQLite Persistence (pg_db_manifests.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_db_core, ./pg_db_predicates, ./pg_db_conn + Node builtins)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const path = require('node:path');
const pgDbCore = require('./pg_db_core');
const pgDbPredicates = require('./pg_db_predicates');
const pgDbConn = require('./pg_db_conn');

const {
  prep,
  closePlansDb,
  normaliseWorkspaceRoot,
  resolveLaneOpt,
  computeLanePartitionKey,
  sanitiseAscii
} = pgDbCore;

const { hasV4ManifestTables, ensureV4ManifestTables } = pgDbPredicates;
const { openPlansDb } = pgDbConn;

function saveSprintManifestToSqlite(workspaceRoot, manifest = {}, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, path: '' };
  try {
    if (!hasV4ManifestTables(db)) ensureV4ManifestTables(db);
    const wsRaw = (manifest && manifest.workspace_root) ? manifest.workspace_root : workspaceRoot;
    const wsNorm = normaliseWorkspaceRoot(wsRaw);
    const laneId = resolveLaneOpt(opts, manifest);
    const wsHash = computeLanePartitionKey(wsRaw, laneId);
    const updatedAt = new Date().toISOString();
    const payload = {
      ...(manifest && typeof manifest === 'object' ? manifest : {}),
      lane_id: laneId,
      workspace_root: (manifest && manifest.workspace_root) || path.resolve(String(wsRaw || '.')),
      updated_at: updatedAt
    };
    if (manifest && typeof manifest === 'object') {
      manifest.lane_id = laneId;
      manifest.updated_at = updatedAt;
    }
    prep(db, `
      INSERT INTO sprint_manifests (
        workspace_hash, workspace_root, feature, plan_nonce, manifest_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_hash) DO UPDATE SET
        workspace_root = excluded.workspace_root,
        feature = excluded.feature,
        plan_nonce = excluded.plan_nonce,
        manifest_json = excluded.manifest_json,
        updated_at = excluded.updated_at
    `).run(
      wsHash,
      wsNorm,
      payload.feature ? sanitiseAscii(payload.feature) : null,
      payload.plan_nonce ? String(payload.plan_nonce) : null,
      JSON.stringify(payload),
      updatedAt
    );
    return {
      ok: true,
      available: true,
      laneId,
      workspaceHash: wsHash,
      workspaceRoot: wsNorm,
      updatedAt,
      path: `sqlite://sprint_manifests/${wsHash}`
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function readSprintManifestFromSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: false, available: false, found: false, manifest: null };
  try {
    if (!hasV4ManifestTables(db)) {
      return { ok: true, available: true, found: false, manifest: null };
    }
    const wsNormLower = normaliseWorkspaceRoot(workspaceRoot).toLowerCase();
    const laneId = resolveLaneOpt(opts);
    const wsHash = computeLanePartitionKey(workspaceRoot, laneId);
    let row = prep(db, 'SELECT * FROM sprint_manifests WHERE workspace_hash = ? LIMIT 1').get(wsHash);
    if (!row && laneId === 'default') {
      row = prep(db, `
        SELECT * FROM sprint_manifests
        WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ?
          AND INSTR(workspace_hash, '--') = 0
        LIMIT 1
      `).get(wsNormLower);
    }
    if (!row || !row.manifest_json) {
      return { ok: true, available: true, found: false, manifest: null };
    }
    const parsed = JSON.parse(row.manifest_json);
    return {
      ok: true,
      available: true,
      found: true,
      workspaceHash: row.workspace_hash,
      workspaceRoot: row.workspace_root,
      updatedAt: row.updated_at,
      manifest: parsed
    };
  } catch (err) {
    void err;
    return { ok: true, available: false, found: false, manifest: null };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function saveWaveManifestToSqlite(workspaceRoot, manifest = {}, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, path: '' };
  try {
    if (!hasV4ManifestTables(db)) ensureV4ManifestTables(db);
    const wsRaw = (manifest && manifest.workspace_root) ? manifest.workspace_root : workspaceRoot;
    const wsNorm = normaliseWorkspaceRoot(wsRaw);
    const laneId = resolveLaneOpt(opts, manifest);
    const wsHash = computeLanePartitionKey(wsRaw, laneId);
    const rawWave = (manifest && (manifest.wave_num !== undefined ? manifest.wave_num : manifest.waveNum)) ?? opts.waveNum ?? 1;
    const waveNum = Math.max(1, parseInt(rawWave, 10) || 1);
    const archivedAt = (manifest && manifest.archived_at) || new Date().toISOString();
    const payload = {
      ...(manifest && typeof manifest === 'object' ? manifest : {}),
      lane_id: laneId,
      workspace_root: (manifest && manifest.workspace_root) || path.resolve(String(wsRaw || '.')),
      wave_num: waveNum,
      archived_at: archivedAt
    };
    prep(db, `
      INSERT INTO wave_manifests (
        workspace_hash, wave_num, workspace_root, plan_nonce, xplan_verdict, manifest_json, archived_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_hash, wave_num) DO UPDATE SET
        workspace_root = excluded.workspace_root,
        plan_nonce = excluded.plan_nonce,
        xplan_verdict = excluded.xplan_verdict,
        manifest_json = excluded.manifest_json,
        archived_at = excluded.archived_at
    `).run(
      wsHash,
      waveNum,
      wsNorm,
      payload.plan_nonce ? String(payload.plan_nonce) : null,
      payload.xplan_verdict ? String(payload.xplan_verdict) : null,
      JSON.stringify(payload),
      archivedAt
    );
    return {
      ok: true,
      available: true,
      laneId,
      workspaceHash: wsHash,
      workspaceRoot: wsNorm,
      waveNum,
      archivedAt,
      path: `sqlite://wave_manifests/${wsHash}/wave-${waveNum}`
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function listWaveManifestsFromSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: false, available: false, manifests: [] };
  try {
    if (!hasV4ManifestTables(db)) {
      return { ok: true, available: true, manifests: [] };
    }
    const wsNormLower = normaliseWorkspaceRoot(workspaceRoot).toLowerCase();
    const laneId = resolveLaneOpt(opts);
    const wsHash = computeLanePartitionKey(workspaceRoot, laneId);
    let rows = prep(db, `
      SELECT workspace_hash, wave_num, manifest_json
      FROM wave_manifests
      WHERE workspace_hash = ?
      ORDER BY wave_num ASC
    `).all(wsHash);
    if (rows.length === 0 && laneId === 'default') {
      rows = prep(db, `
        SELECT workspace_hash, wave_num, manifest_json
        FROM wave_manifests
        WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ?
          AND INSTR(workspace_hash, '--') = 0
        ORDER BY wave_num ASC
      `).all(wsNormLower);
    }
    const manifests = [];
    for (const r of rows) {
      try {
        const parsed = JSON.parse(r.manifest_json);
        if (parsed && typeof parsed === 'object') {
          manifests.push({
            ...parsed,
            wave_num: Number(parsed.wave_num || r.wave_num),
            path: `sqlite://wave_manifests/${r.workspace_hash}/wave-${r.wave_num}`
          });
        }
      } catch (parseErr) {
        void parseErr;
      }
    }
    return { ok: true, available: true, manifests };
  } catch (err) {
    void err;
    return { ok: true, available: false, manifests: [] };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

module.exports = {
  saveSprintManifestToSqlite,
  readSprintManifestFromSqlite,
  saveWaveManifestToSqlite,
  listWaveManifestsFromSqlite
};
