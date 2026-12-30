/**
 * planning-guard v7.0.1 - L1c State Hydration & Synthetic-Workspace Maintenance (pg_db_state_maint.js)
 * Architecture: Acyclic module (imports strictly builtins, pg_db_core, pg_db_conn)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const {
  prep,
  clearStmtCache,
  getPlansDbPath,
  normaliseWorkspaceRoot,
  resolveLaneOpt,
  computeLanePartitionKey,
  computeProgramId,
  loadStepBaselinesFromSqlite,
  getPart2Hook,
  closePlansDb
} = require('./pg_db_core');
const { openPlansDb } = require('./pg_db_conn');

const ROOT_BEARING_TABLES = Object.freeze([
  'workspace_state',
  'workspace_lanes',
  'programs',
  'plan_archives',
  'sprint_manifests',
  'wave_manifests',
  'job_metrics',
  'plan_drafts',
  'workspace_defaults',
  'defect_history'
]);

const HASH_ONLY_TABLES = Object.freeze([
  'file_hash_cache',
  'file_risk_stats',
  'verify_timings',
  'conversation_lanes',
  'step_baselines'
]);

function isSyntheticTestWorkspaceRow(wsRoot) {
  const norm = String(wsRoot || '').trim().replace(/\\/g, '/');
  if (!norm) return false;
  return (
    /(?:^|\/)(?:StressRepo|SimulatedProjects|ProjectAlpha)(?:\/|$)/i.test(norm) ||
    /(?:^|\/)__mock_planning_guard_test_client_ws__(?:\/|$)/i.test(norm) ||
    /(?:^|\/)(?:AppData\/Local\/Temp|Temp|tmp)\/(?:rfc003-|test_compaction_|agy-audit|wave[a-z0-9_-]*audit|pg_gate|pg_w\d|pg_e2e_|pg_chaos_|pg_happy_|pg_lane_|pg_pf_|pg_hk_|pg_v\d|pg_test_|planning_guard_test)/i.test(norm) ||
    /(?:^|\/)__(?:mock_verify_|v\d+_|svn_worktree_)[A-Za-z0-9_.-]+__(?:\/|$)/i.test(norm)
  );
}

function collectSyntheticWorkspaceCandidates(db, existingTables, keepWorkspaceRoot) {
  const syntheticHashes = new Set();
  const syntheticRoots = new Set();
  const keepNorm = keepWorkspaceRoot ? normaliseWorkspaceRoot(keepWorkspaceRoot).toLowerCase() : '';
  for (const tbl of ROOT_BEARING_TABLES) {
    if (!existingTables.has(tbl)) continue;
    const rows = db.prepare(`SELECT DISTINCT workspace_hash, workspace_root FROM ${tbl}`).all();
    for (const r of rows) {
      const wsRoot = r && r.workspace_root ? String(r.workspace_root) : '';
      const wsNormLower = normaliseWorkspaceRoot(wsRoot).toLowerCase();
      if (keepNorm && wsNormLower === keepNorm) continue;
      if (!isSyntheticTestWorkspaceRow(wsRoot)) continue;
      if (r.workspace_hash) {
        const hStr = String(r.workspace_hash);
        syntheticHashes.add(hStr);
        if (hStr.includes('--')) syntheticHashes.add(hStr.split('--')[0]);
      }
      if (wsRoot) syntheticRoots.add(wsRoot);
    }
  }
  return { syntheticHashes, syntheticRoots };
}

function purgeSyntheticRowsInTx(db, existingTables, syntheticHashes, syntheticRoots) {
  const purgeHashTables = [
    ...ROOT_BEARING_TABLES.filter(t => t !== 'programs'),
    ...HASH_ONLY_TABLES,
    'programs'
  ];
  let deletedRows = 0;
  let gcBlobsDeleted = 0;
  db.exec('BEGIN IMMEDIATE;');
  try {
    for (const wsHash of syntheticHashes) {
      for (const tbl of purgeHashTables) {
        if (!existingTables.has(tbl)) continue;
        const delRes = prep(db, `DELETE FROM ${tbl} WHERE workspace_hash = ?`).run(wsHash);
        deletedRows += Number(delRes && delRes.changes) || 0;
      }
    }
    for (const wsRoot of syntheticRoots) {
      for (const tbl of ROOT_BEARING_TABLES) {
        if (!existingTables.has(tbl)) continue;
        const delRes = prep(db, `DELETE FROM ${tbl} WHERE workspace_root = ?`).run(wsRoot);
        deletedRows += Number(delRes && delRes.changes) || 0;
      }
    }
    const gcOrphanIrBlobs = getPart2Hook('gcOrphanIrBlobsInSqlite');
    if (gcOrphanIrBlobs) {
      const gcRes = gcOrphanIrBlobs(db);
      gcBlobsDeleted = Number(gcRes && gcRes.deleted) || 0;
      deletedRows += gcBlobsDeleted;
    }
    db.exec('COMMIT;');
    clearStmtCache(db);
  } catch (txErr) {
    try { db.exec('ROLLBACK;'); } catch (rbErr) { void rbErr; }
    throw txErr;
  }
  return { deletedRows, gcBlobsDeleted };
}

function purgeSyntheticTestWorkspacesInSqlite(opts = {}) {
  const dbPath = getPlansDbPath(opts.dbPath);
  const emptyStats = { purgedWorkspaces: 0, deletedRows: 0, gcBlobsDeleted: 0, walTruncated: false, vacuumed: false, dbPath };
  if (!dbPath || (!opts.db && !fs.existsSync(dbPath))) return { ok: true, skipped: true, ...emptyStats };
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(dbPath);
  if (!db) return { ok: false, available: false, ...emptyStats };
  try {
    const existingTables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => String(r.name))
    );
    const { syntheticHashes, syntheticRoots } = collectSyntheticWorkspaceCandidates(db, existingTables, opts.keepWorkspaceRoot);
    let deletedRows = 0;
    let gcBlobsDeleted = 0;
    if (syntheticHashes.size > 0 || syntheticRoots.size > 0) {
      const purged = purgeSyntheticRowsInTx(db, existingTables, syntheticHashes, syntheticRoots);
      deletedRows = purged.deletedRows;
      gcBlobsDeleted = purged.gcBlobsDeleted;
    }
    db.exec('PRAGMA optimize;');
    const ckpt = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    const walTruncated = Boolean(!ckpt || Number(ckpt.busy || 0) === 0);
    let vacuumed = false;
    if (opts.skipVacuum !== true) {
      db.exec('VACUUM;');
      vacuumed = true;
    }
    if (deletedRows > 0 || gcBlobsDeleted > 0) bumpWorkspaceStateCacheEpoch();
    return {
      ok: true,
      skipped: false,
      purgedWorkspaces: syntheticHashes.size,
      purgedHashes: Array.from(syntheticHashes),
      deletedRows,
      gcBlobsDeleted,
      walTruncated,
      vacuumed,
      dbPath
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function hydrateCompletedStepsFromRelational(db, parsed, workspaceRoot, laneId) {
  try {
    const progId = computeProgramId(workspaceRoot, laneId);
    const progRow = prep(db, 'SELECT active_wave, plan_nonce FROM programs WHERE program_id = ?').get(progId);
    const hasParsedNonce = Boolean(parsed.plan_nonce && String(parsed.plan_nonce).trim());
    const isDiscussionPhase = String(parsed.workflow_phase || '').toUpperCase() === 'DISCUSSION';
    const progNonceMatches = Boolean(
      progRow &&
      hasParsedNonce &&
      !isDiscussionPhase &&
      (!progRow.plan_nonce || String(progRow.plan_nonce) === String(parsed.plan_nonce))
    );
    if (!progRow || !progNonceMatches) return;
    const activeWaveId = `${progId}:W${Math.max(1, Number(progRow.active_wave) || 1)}`;
    const stepRows = prep(db, `
      SELECT step_num, title, status, summary, completed_at, tree_hash_after
      FROM steps
      WHERE wave_id = ? AND status IN ('COMPLETED', 'FAILED')
      ORDER BY step_num ASC
    `).all(activeWaveId);
    if (!stepRows || stepRows.length === 0) return;
    const byStep = new Map();
    if (Array.isArray(parsed.completed_steps)) {
      for (const cs of parsed.completed_steps) {
        const sn = cs && (cs.step_number != null ? Number(cs.step_number) : (cs.step != null ? Number(cs.step) : NaN));
        if (Number.isFinite(sn)) byStep.set(sn, cs);
      }
    }
    for (const sr of stepRows) {
      const sn = Number(sr.step_num);
      if (byStep.has(sn)) continue;
      byStep.set(sn, {
        step_number: sn,
        step: sn,
        status: sr.status,
        summary: sr.summary || sr.title || `Step ${sn}`,
        ...(sr.completed_at ? { completed_at: sr.completed_at } : {}),
        ...(sr.tree_hash_after ? { working_tree_hash: sr.tree_hash_after } : {})
      });
    }
    parsed.completed_steps = Array.from(byStep.values()).sort(
      (a, b) => Number(a.step_number || a.step || 0) - Number(b.step_number || b.step || 0)
    );
  } catch (stepHydErr) {
    void stepHydErr;
  }
}

function hydrateParsedWorkspaceState(db, row, parsed, laneId, opts) {
  if (parsed && parsed.allowed_steps === null && parsed.execution_mode === 'BATCH_EXECUTION') {
    parsed.allowed_steps = Infinity;
  }
  if (!parsed || typeof parsed !== 'object') return;
  if (!parsed.lane_id) parsed.lane_id = laneId;
  if (opts.skipBaselines !== true) {
    const hydrated = loadStepBaselinesFromSqlite(db, row.workspace_hash);
    if (Object.keys(hydrated.step_file_baselines).length > 0 || !parsed.step_file_baselines) {
      parsed.step_file_baselines = hydrated.step_file_baselines;
    }
    if (Object.keys(hydrated.cplan_file_baselines).length > 0 || !parsed.cplan_file_baselines) {
      parsed.cplan_file_baselines = hydrated.cplan_file_baselines;
    }
  }
  const loadWaveProgram = getPart2Hook('loadWaveProgramFromSqlite');
  if (loadWaveProgram) {
    const relWaveProgram = loadWaveProgram(db, row.workspace_root, laneId);
    if (relWaveProgram) parsed.wave_program = relWaveProgram;
  }
  hydrateCompletedStepsFromRelational(db, parsed, row.workspace_root, laneId);
}

const WORKSPACE_STATE_CACHE_MAX = 64;
const workspaceStateCache = new Map();
let workspaceStateCacheEpoch = 0;

function bumpWorkspaceStateCacheEpoch() {
  workspaceStateCacheEpoch++;
}

function readDbDataVersion(db) {
  try {
    const row = prep(db, 'PRAGMA data_version').get();
    if (!row || typeof row !== 'object') return -1;
    const val = row.data_version !== undefined ? row.data_version : Object.values(row)[0];
    return Number.isFinite(Number(val)) ? Number(val) : -1;
  } catch (dvErr) {
    void dvErr;
    return -1;
  }
}

function loadWorkspaceStateFromSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: false, available: false, found: false, state: null };
  try {
    const wsNormLower = normaliseWorkspaceRoot(workspaceRoot).toLowerCase();
    const laneId = resolveLaneOpt(opts);
    const wsHash = computeLanePartitionKey(workspaceRoot, laneId);
    const dbPathKey = opts.db ? (opts.dbPath || '') : (getPlansDbPath(opts.dbPath) || '');
    const canCache = Boolean(dbPathKey && dbPathKey !== ':memory:');
    const cacheKey = canCache
      ? `${dbPathKey}|${wsHash}|${opts.skipBaselines === true ? 'nobase' : 'base'}`
      : '';
    const dataVersion = canCache ? readDbDataVersion(db) : -1;
    if (canCache && dataVersion >= 0) {
      const cached = workspaceStateCache.get(cacheKey);
      if (
        cached &&
        cached.dbRef === db &&
        cached.dataVersion === dataVersion &&
        cached.epoch === workspaceStateCacheEpoch
      ) {
        workspaceStateCache.delete(cacheKey);
        workspaceStateCache.set(cacheKey, cached);
        return structuredClone(cached.result);
      }
    }
    let row = prep(db, 'SELECT * FROM workspace_state WHERE workspace_hash = ? LIMIT 1').get(wsHash);
    if (!row && laneId === 'default') {
      row = prep(db, `
        SELECT * FROM workspace_state
        WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ?
          AND INSTR(workspace_hash, '--') = 0
        LIMIT 1
      `).get(wsNormLower);
    }
    if (!row || !row.state_json) {
      if (canCache) workspaceStateCache.delete(cacheKey);
      return { ok: true, available: true, found: false, laneId, state: null };
    }
    const parsed = JSON.parse(row.state_json);
    hydrateParsedWorkspaceState(db, row, parsed, laneId, opts);
    const result = {
      ok: true,
      available: true,
      found: true,
      laneId,
      workspaceHash: row.workspace_hash,
      workspaceRoot: row.workspace_root,
      updatedAt: row.updated_at,
      state: parsed
    };
    if (canCache && dataVersion >= 0) {
      if (workspaceStateCache.has(cacheKey)) {
        workspaceStateCache.delete(cacheKey);
      } else if (workspaceStateCache.size >= WORKSPACE_STATE_CACHE_MAX) {
        const oldestKey = workspaceStateCache.keys().next().value;
        if (oldestKey !== undefined) workspaceStateCache.delete(oldestKey);
      }
      workspaceStateCache.set(cacheKey, {
        dbRef: db,
        dataVersion,
        epoch: workspaceStateCacheEpoch,
        result: structuredClone(result)
      });
    }
    return result;
  } catch (err) {
    void err;
    return { ok: true, available: false, found: false, state: null };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

module.exports = {
  isSyntheticTestWorkspaceRow,
  purgeSyntheticTestWorkspacesInSqlite,
  loadWorkspaceStateFromSqlite,
  bumpWorkspaceStateCacheEpoch
};
