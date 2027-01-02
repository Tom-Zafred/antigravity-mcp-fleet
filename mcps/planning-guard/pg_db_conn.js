/**
 * planning-guard v7.0.1 - L1b Connection Pool & Schema Orchestrator (pg_db_conn.js)
 * Architecture: Acyclic module (imports strictly builtins, pg_state, pg_kpi, pg_db_core, pg_db_predicates, pg_db_triggers, pg_db_schema, pg_db_migrations_v4/v5/v6)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const pgState = require('./pg_state');
const pgKpi = require('./pg_kpi');
const {
  PLANS_DB_SCHEMA_VERSION,
  openConnPool,
  pooledDbSet,
  readonlyDbSet,
  prep,
  clearStmtCache,
  getDatabaseSync,
  getPlansDbPath,
  closePlansDb,
  normalizeLaneId,
  purgeExcludedFileRiskStats,
  runFkOffTransaction,
  getPart2Hook
} = require('./pg_db_core');
const {
  hasWave2Tables,
  hasDroppedDeadTablesV7,
  hasPendingWaveProgramStateJsonMigration,
  hasWave3FileHashCacheTable,
  hasV4ManifestTables,
  hasHardenedReceiptStepTrigger,
  hasReceiptsSyntaxOnlyCheck,
  hasV5EngineTurbo,
  hasV5AuditChain,
  hasV6MultiChatLanes,
  hasStepBaselinesTable,
  hasPendingStepBaselineOrRootMigration,
  hasV8SessionTables,
  ensureV4FileHashCache,
  ensureV4ManifestTables,
  ensureV5AuditChain
} = require('./pg_db_predicates');
const { inspectKernelTriggersOnDb } = require('./pg_db_triggers');
const {
  ensureCoreBaseTablesDdl,
  ensureV4ArchivesInvariantsAndBaselines,
  ensureV5SqliteNativePlanningTables
} = require('./pg_db_schema');
const {
  ensureV3DagStateAndFts,
  ensureWaveScopedSnapshotsAndTriggers,
  ensureV4MetricsHotspotsAndExternalFts,
  ensureTwoTierProgramColumns
} = require('./pg_db_migrations_v4');
const {
  ensureV6MultiChatLanes,
  ensureStepBaselinesAndCanonicaliseRoots
} = require('./pg_db_migrations_v5');
const {
  ensureV5EngineTurboAndMigrations,
  ensureHeliumExecutorProfileMigration
} = require('./pg_db_migrations_v6');
const { ensureV8SessionTables } = require('./pg_db_migrations_v8');

function ensureV7DeadWeightPurge(db) {
  let changed = false;
  try {
    const deadBefore = prep(db,
      "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type IN ('table', 'index') AND name IN ('module_invariants', 'ui_baselines', 'idx_module_invariants_ws', 'idx_ui_baselines_ws')"
    ).get();
    if (deadBefore && Number(deadBefore.cnt) > 0) {
      db.exec(`
        DROP INDEX IF EXISTS idx_module_invariants_ws;
        DROP INDEX IF EXISTS idx_ui_baselines_ws;
        DROP TABLE IF EXISTS module_invariants;
        DROP TABLE IF EXISTS ui_baselines;
      `);
      changed = true;
    }
  } catch (dropErr) {
    void dropErr;
  }
  try {
    const wsTbl = prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_state'").get();
    if (wsTbl) {
      const legacyRows = prep(db, `
        SELECT workspace_hash, workspace_root, state_json, updated_at FROM workspace_state
        WHERE json_valid(state_json) = 1
          AND json_type(state_json, '$.wave_program') IS NOT NULL
      `).all();
      const updStmt = prep(db, 'UPDATE workspace_state SET state_json = ? WHERE workspace_hash = ?');
      const syncWaveProgram = getPart2Hook('syncWaveProgramToSqlite');
      for (const row of legacyRows) {
        try {
          const parsed = JSON.parse(row.state_json);
          if (!parsed || typeof parsed !== 'object' || !Object.prototype.hasOwnProperty.call(parsed, 'wave_program')) continue;
          const wsHashStr = String(row.workspace_hash || '');
          const sepIdx = wsHashStr.indexOf('--');
          const laneId = sepIdx >= 0
            ? normalizeLaneId(wsHashStr.slice(sepIdx + 2))
            : normalizeLaneId(parsed.lane_id || parsed.lane || 'default');
          const hasWaves = Boolean(parsed.wave_program && typeof parsed.wave_program === 'object' && Array.isArray(parsed.wave_program.waves) && parsed.wave_program.waves.length > 0);
          if (hasWaves && !syncWaveProgram) continue;
          if (hasWaves) {
            syncWaveProgram(row.workspace_root, parsed.wave_program, { db, laneId, feature: parsed.active_feature || undefined });
          }
          delete parsed.wave_program;
          updStmt.run(JSON.stringify(parsed), row.workspace_hash);
          changed = true;
        } catch (rowErr) {
          void rowErr;
        }
      }
    }
  } catch (migErr) {
    void migErr;
  }
  try {
    const hasPrograms = prep(db, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'programs'").get();
    if (hasPrograms) {
      const shRes = prep(db, "UPDATE programs SET workflow_phase = 'STEP_FAILED' WHERE UPPER(COALESCE(workflow_phase, '')) = 'SELF_HEAL_RETRY'").run();
      if (shRes && Number(shRes.changes) > 0) changed = true;
    }
  } catch (shErr) {
    void shErr;
  }
  if (changed) clearStmtCache(db);
  return { changed };
}

function runPostBaseMigrations(db) {
  ensureV3DagStateAndFts(db);
  ensureV4MetricsHotspotsAndExternalFts(db);
  ensureV4ArchivesInvariantsAndBaselines(db);
  ensureV4FileHashCache(db);
  ensureV4ManifestTables(db);
  ensureV5EngineTurboAndMigrations(db);
  ensureV5AuditChain(db);
  ensureV5SqliteNativePlanningTables(db);
  ensureV6MultiChatLanes(db);
  ensureHeliumExecutorProfileMigration(db);
  ensureTwoTierProgramColumns(db);
  ensureStepBaselinesAndCanonicaliseRoots(db);
  ensureV7DeadWeightPurge(db);
  ensureV8SessionTables(db);
}

function runCurrentSchemaMaintenance(db) {
  runPostBaseMigrations(db);
  purgeExcludedFileRiskStats(db);
  ensureWaveScopedSnapshotsAndTriggers(db);
  const kpiMig = pgKpi.ensureKpiSchema(db);
  if (kpiMig && kpiMig.addedColumns && kpiMig.addedColumns.length > 0) clearStmtCache(db);
}

function ensureSchema(db) {
  db.exec('PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY;');
  const verRow = db.prepare('PRAGMA user_version').get();
  if ((verRow ? Number(verRow.user_version) : 0) >= PLANS_DB_SCHEMA_VERSION) {
    runCurrentSchemaMaintenance(db);
    return;
  }
  const alreadyCurrent = runFkOffTransaction(db, () => {
    const innerRow = db.prepare('PRAGMA user_version').get();
    if ((innerRow ? Number(innerRow.user_version) : 0) >= PLANS_DB_SCHEMA_VERSION) return true;
    ensureCoreBaseTablesDdl(db);
    runPostBaseMigrations(db);
    pgKpi.ensureKpiSchema(db);
    ensureWaveScopedSnapshotsAndTriggers(db);
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_step_deps_dep ON step_deps(depends_on_step_id);
      CREATE INDEX IF NOT EXISTS idx_defect_history_ws ON defect_history(workspace_hash, status);
      CREATE INDEX IF NOT EXISTS idx_snapshots_step ON op_snapshots(program_id, wave_num, step_num);
      PRAGMA user_version = ${PLANS_DB_SCHEMA_VERSION};
      PRAGMA temp_store = MEMORY;
    `);
    return false;
  });
  if (alreadyCurrent) {
    runCurrentSchemaMaintenance(db);
    return;
  }
  clearStmtCache(db);
}

function openPlansDb(opts = {}) {
  const isStr = typeof opts === 'string';
  const dbPath = getPlansDbPath(isStr ? opts : (opts && opts.dbPath));
  const readonly = !isStr && Boolean(opts && opts.readonly);
  if (!dbPath) return null;
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync) return null;
  if (readonly && !fs.existsSync(dbPath)) return null;
  const defaultDbPath = pgState.PLANS_DB_FILE ? path.resolve(pgState.PLANS_DB_FILE) : '';
  const envDbOverride = Boolean(process.env.PLANNING_GUARD_PLANS_DB && String(process.env.PLANNING_GUARD_PLANS_DB).trim());
  const isDefaultPlansDb = Boolean(defaultDbPath) && !envDbOverride && path.resolve(dbPath).toLowerCase() === defaultDbPath.toLowerCase();
  const shouldPool = (!isStr && opts && opts.pooled === true) || isDefaultPlansDb;
  const poolKey = `${path.resolve(dbPath).toLowerCase()}::${readonly ? 'ro' : 'rw'}`;
  if (shouldPool && openConnPool.has(poolKey)) {
    const cachedDb = openConnPool.get(poolKey);
    try {
      cachedDb.prepare('SELECT 1').get();
      return cachedDb;
    } catch (pingErr) {
      void pingErr;
      openConnPool.delete(poolKey);
      pooledDbSet.delete(cachedDb);
    }
  }
  if (!readonly) {
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }
  const db = readonly ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath);
  if (readonly) readonlyDbSet.add(db);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    if (!readonly) {
      const jmRow = db.prepare('PRAGMA journal_mode').get();
      if (String((jmRow && jmRow.journal_mode) || '').toLowerCase() !== 'wal') {
        db.exec('PRAGMA journal_mode = WAL;');
      }
      db.exec('PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY; PRAGMA mmap_size = 67108864; PRAGMA cache_size = -16384; PRAGMA wal_autocheckpoint = 250; PRAGMA journal_size_limit = 2097152;');
      ensureSchema(db);
    } else {
      db.exec('PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY; PRAGMA mmap_size = 67108864; PRAGMA cache_size = -8192;');
    }
  } catch (err) {
    try { db.close(); } catch (closeErr) { void closeErr; }
    throw err;
  }
  if (shouldPool) {
    openConnPool.set(poolKey, db);
    pooledDbSet.add(db);
  }
  return db;
}

function isPlansDbCurrent(db) {
  const verRow = db.prepare('PRAGMA user_version').get();
  const curVer = verRow ? Number(verRow.user_version) : 0;
  return (
    curVer >= PLANS_DB_SCHEMA_VERSION &&
    hasWave2Tables(db) &&
    hasWave3FileHashCacheTable(db) &&
    hasV4ManifestTables(db) &&
    hasHardenedReceiptStepTrigger(db) &&
    hasReceiptsSyntaxOnlyCheck(db) &&
    hasV5EngineTurbo(db) &&
    hasV5AuditChain(db) &&
    hasV6MultiChatLanes(db) &&
    hasStepBaselinesTable(db) &&
    !hasPendingStepBaselineOrRootMigration(db) &&
    hasDroppedDeadTablesV7(db) &&
    !hasPendingWaveProgramStateJsonMigration(db) &&
    hasV8SessionTables(db) &&
    pgKpi.hasKpiColumns(db) &&
    inspectKernelTriggersOnDb(db).intact
  );
}

function probePooledPlansDb(dbPath) {
  const poolKey = `${path.resolve(dbPath).toLowerCase()}::rw`;
  if (!openConnPool.has(poolKey)) return null;
  const pooled = openConnPool.get(poolKey);
  try {
    const verRow = pooled.prepare('PRAGMA user_version').get();
    const curVer = verRow ? Number(verRow.user_version) : 0;
    if (!isPlansDbCurrent(pooled)) {
      ensureSchema(pooled);
      const verAfter = pooled.prepare('PRAGMA user_version').get();
      return {
        ok: true,
        available: true,
        migrated: true,
        created: false,
        userVersion: verAfter ? Number(verAfter.user_version) : PLANS_DB_SCHEMA_VERSION,
        dbPath
      };
    }
    return { ok: true, available: true, migrated: false, alreadyCurrent: true, userVersion: curVer, dbPath };
  } catch (probeErr) {
    void probeErr;
    openConnPool.delete(poolKey);
    pooledDbSet.delete(pooled);
    clearStmtCache(pooled);
    return null;
  }
}

function probeReadonlyPlansDb(DatabaseSync, dbPath) {
  let roDb = null;
  try {
    roDb = new DatabaseSync(dbPath, { readOnly: true });
    const verRow = roDb.prepare('PRAGMA user_version').get();
    const curVer = verRow ? Number(verRow.user_version) : 0;
    const schemaReady = isPlansDbCurrent(roDb);
    roDb.close();
    roDb = null;
    if (schemaReady) {
      return { ok: true, available: true, migrated: false, alreadyCurrent: true, userVersion: curVer, dbPath };
    }
  } catch (roErr) {
    void roErr;
    if (roDb) {
      try { roDb.close(); } catch (closeErr) { void closeErr; }
    }
  }
  return null;
}

function ensurePlansDbMigrated(dbPathOverride) {
  const dbPath = getPlansDbPath(dbPathOverride);
  if (!dbPath) return { ok: false, available: false, migrated: false, userVersion: 0, dbPath: '' };
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync) return { ok: false, available: false, migrated: false, userVersion: 0, dbPath };
  const pooledRes = probePooledPlansDb(dbPath);
  if (pooledRes) return pooledRes;
  const existed = fs.existsSync(dbPath);
  if (existed) {
    const roRes = probeReadonlyPlansDb(DatabaseSync, dbPath);
    if (roRes) return roRes;
  }
  const db = openPlansDb(dbPath);
  if (!db) return { ok: false, available: false, migrated: false, userVersion: 0, dbPath };
  try {
    const verCheck = db.prepare('PRAGMA user_version').get();
    let userVersion = verCheck ? Number(verCheck.user_version) : 0;
    if (!isPlansDbCurrent(db)) {
      ensureSchema(db);
      const verAfter = db.prepare('PRAGMA user_version').get();
      userVersion = verAfter ? Number(verAfter.user_version) : PLANS_DB_SCHEMA_VERSION;
    }
    return { ok: true, available: true, migrated: true, created: !existed, userVersion, dbPath };
  } finally {
    if (!pooledDbSet.has(db)) closePlansDb(db);
  }
}

function verifyKernelTriggersIntact(opts = {}) {
  const cfg = typeof opts === 'string' ? { dbPath: opts } : (opts && typeof opts === 'object' ? opts : {});
  const localDb = !cfg.db;
  let db = cfg.db || null;
  if (!db) {
    const dbPath = getPlansDbPath(cfg.dbPath);
    if (!dbPath || !fs.existsSync(dbPath)) {
      return { ok: true, available: false, intact: true, missing: [], altered: [] };
    }
    db = openPlansDb({ dbPath, readonly: true });
  }
  if (!db) return { ok: true, available: false, intact: true, missing: [], altered: [] };
  try {
    return inspectKernelTriggersOnDb(db);
  } finally {
    if (localDb) closePlansDb(db);
  }
}

module.exports = {
  ensureV7DeadWeightPurge,
  ensureSchema,
  openPlansDb,
  isPlansDbCurrent,
  ensurePlansDbMigrated,
  verifyKernelTriggersIntact
};
