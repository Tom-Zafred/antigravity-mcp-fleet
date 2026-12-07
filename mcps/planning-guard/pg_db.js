/**
 * planning-guard v5.1.0 - L1 SQLite Relational Plan Engine (pg_db.js)
 * Architecture: Flat 8-File Acyclic DAG (L1: imports strictly ./pg_state + Node builtins)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const pgState = require('./pg_state');

const PLANS_DB_SCHEMA_VERSION = 4;
const openConnPool = new Map();
const pooledDbSet = new WeakSet();
const stmtCache = new WeakMap();
let cachedDatabaseSync = undefined;

function prep(db, sql) {
  if (!db || typeof db.prepare !== 'function') return null;
  let cacheMap = stmtCache.get(db);
  if (!cacheMap) {
    cacheMap = new Map();
    stmtCache.set(db, cacheMap);
  }
  let stmt = cacheMap.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    cacheMap.set(sql, stmt);
  }
  return stmt;
}

function clearStmtCache(db) {
  if (db) stmtCache.delete(db);
}

function getDatabaseSync() {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  try {
    const sqliteMod = require('node:sqlite');
    cachedDatabaseSync = (sqliteMod && typeof sqliteMod.DatabaseSync === 'function')
      ? sqliteMod.DatabaseSync
      : null;
  } catch (_) {
    cachedDatabaseSync = null;
  }
  return cachedDatabaseSync;
}

function getPlansDbPath(dbPathOverride) {
  if (dbPathOverride && String(dbPathOverride).trim()) {
    return path.resolve(String(dbPathOverride).trim());
  }
  const envOverride = process.env.PLANNING_GUARD_PLANS_DB;
  if (envOverride && String(envOverride).trim()) {
    return path.resolve(String(envOverride).trim());
  }
  return pgState.PLANS_DB_FILE || '';
}

function normaliseWorkspaceRoot(workspaceRoot) {
  return path.resolve(String(workspaceRoot || '.')).replace(/\\/g, '/');
}

function computeWorkspaceHash(workspaceRoot) {
  const norm = normaliseWorkspaceRoot(workspaceRoot).toLowerCase();
  return crypto.createHash('sha256').update(norm).digest('hex').slice(0, 16);
}

function computeProgramId(workspaceRoot) {
  return `PRG-${computeWorkspaceHash(workspaceRoot)}`;
}

function sanitiseAscii(str) {
  return String(str == null ? '' : str)
    .replace(/\uFEFF/g, '')
    .replace(/\u2014/g, '-')
    .replace(/\u2013/g, '-')
    .replace(/[^\x09\x0A\x0D\x20-\x7E]/g, '-');
}

function addColumnIfMissing(db, tableName, colName, colDef) {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
  const hasCol = cols.some(c => String(c && c.name).toLowerCase() === String(colName).toLowerCase());
  if (!hasCol) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${colDef};`);
  }
}

function ensureWaveScopedSnapshotsAndTriggers(db) {
  const snapTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'op_snapshots'").get();
  if (snapTable) {
    const snapCols = db.prepare('PRAGMA table_info(op_snapshots)').all();
    const hasWaveNum = snapCols.some(c => String(c && c.name).toLowerCase() === 'wave_num');
    if (!hasWaveNum) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        db.exec(`
          CREATE TABLE op_snapshots_v2_mig (
            snapshot_id TEXT PRIMARY KEY,
            program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
            wave_num INTEGER NOT NULL DEFAULT 1,
            step_id TEXT REFERENCES steps(step_id) ON DELETE CASCADE,
            step_num INTEGER NOT NULL,
            target_file TEXT NOT NULL,
            existed INTEGER NOT NULL CHECK (existed IN (0, 1)),
            content_sha256 TEXT,
            blob_hash TEXT REFERENCES ir_blobs(blob_hash) ON DELETE SET NULL,
            captured_at TEXT NOT NULL,
            UNIQUE(program_id, wave_num, step_num, target_file)
          ) STRICT;
          INSERT INTO op_snapshots_v2_mig (snapshot_id, program_id, wave_num, step_id, step_num, target_file, existed, content_sha256, blob_hash, captured_at)
          SELECT
            s.snapshot_id,
            s.program_id,
            COALESCE((SELECT w.wave_num FROM steps st JOIN waves w ON w.wave_id = st.wave_id WHERE st.step_id = s.step_id), 1),
            s.step_id,
            s.step_num,
            s.target_file,
            s.existed,
            s.content_sha256,
            s.blob_hash,
            s.captured_at
          FROM op_snapshots s;
          DROP TABLE op_snapshots;
          ALTER TABLE op_snapshots_v2_mig RENAME TO op_snapshots;
          CREATE INDEX IF NOT EXISTS idx_snapshots_step ON op_snapshots(program_id, wave_num, step_num);
        `);
        db.exec('COMMIT;');
      } catch (migErr) {
        try { db.exec('ROLLBACK;'); } catch (_) {}
        throw migErr;
      }
    }
  }

  const trgRow = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_step_require_receipt'").get();
  const trgSql = trgRow && trgRow.sql ? String(trgRow.sql) : '';
  if (!trgRow || /\br\.step_num\s*=\s*NEW\.step_num\b/i.test(trgSql)) {
    db.exec(`
      DROP TRIGGER IF EXISTS trg_step_require_receipt;
      CREATE TRIGGER trg_step_require_receipt
      BEFORE UPDATE OF status ON steps
      WHEN NEW.status = 'COMPLETED' AND NEW.require_receipt = 1
        AND NOT EXISTS (
          SELECT 1 FROM receipts r
          WHERE r.program_id = NEW.program_id
            AND r.step_id = NEW.step_id
            AND r.status = 'VERIFIED_PASS'
        )
      BEGIN
        SELECT RAISE(ABORT, 'ERR_KERNEL_RECEIPT_REQUIRED: step requires VERIFIED_PASS receipt before COMPLETED');
      END;
    `);
  }
}

function ensureV3DagStateAndFts(db) {
  const stepsTbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get();
  if (stepsTbl) {
    addColumnIfMissing(db, 'steps', 'is_stale', 'INTEGER NOT NULL DEFAULT 0 CHECK (is_stale IN (0, 1))');
    addColumnIfMissing(db, 'steps', 'stale_reason', 'TEXT');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS step_deps (
      step_id TEXT NOT NULL REFERENCES steps(step_id) ON DELETE CASCADE,
      depends_on_step_id TEXT NOT NULL REFERENCES steps(step_id) ON DELETE CASCADE,
      PRIMARY KEY (step_id, depends_on_step_id),
      CHECK (step_id != depends_on_step_id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS workspace_state (
      workspace_hash TEXT PRIMARY KEY,
      workspace_root TEXT NOT NULL,
      stage TEXT NOT NULL DEFAULT 'STAGE_1_DISCUSSION',
      workflow_phase TEXT NOT NULL DEFAULT 'DISCUSSION',
      active_feature TEXT,
      plan_nonce TEXT,
      next_step INTEGER,
      next_step_model TEXT,
      execution_mode TEXT,
      working_tree_hash TEXT,
      state_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_step_deps_dep ON step_deps(depends_on_step_id);
    CREATE INDEX IF NOT EXISTS idx_workspace_state_root ON workspace_state(workspace_root);
  `);
}

function ensureV4MetricsHotspotsAndExternalFts(db) {
  const dhTbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'defect_history'").get();
  const dhCols = dhTbl ? db.prepare('PRAGMA table_info(defect_history)').all() : [];
  const hasIdPk = dhCols.some(c => String(c && c.name).toLowerCase() === 'id' && Number(c.pk) > 0);
  const ftsRow = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'defect_history_fts'").get();
  const ftsSql = ftsRow && ftsRow.sql ? String(ftsRow.sql) : '';
  const ftsIsExternal = /content\s*=\s*['"]?defect_history['"]?/i.test(ftsSql) && /content_rowid\s*=\s*['"]?id['"]?/i.test(ftsSql);
  const trgCountRow = db.prepare("SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'trigger' AND name IN ('trg_defect_history_ai', 'trg_defect_history_ad', 'trg_defect_history_au')").get();
  const hasAllFtsTrg = trgCountRow && Number(trgCountRow.cnt) === 3;

  if (!dhTbl || !hasIdPk || !ftsIsExternal || !hasAllFtsTrg) {
    let recreatedTable = false;
    db.exec('BEGIN IMMEDIATE;');
    try {
      if (dhTbl && !hasIdPk) {
        db.exec(`
          CREATE TABLE defect_history_v4_mig (
            id INTEGER PRIMARY KEY,
            defect_id TEXT UNIQUE NOT NULL,
            workspace_hash TEXT NOT NULL,
            workspace_root TEXT,
            severity TEXT NOT NULL DEFAULT 'P1' CHECK (severity IN ('P0', 'P1', 'P2')),
            status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'RESOLVED', 'WONTFIX')),
            wave_num INTEGER,
            step_num INTEGER,
            target_file TEXT,
            summary TEXT NOT NULL,
            source TEXT DEFAULT 'planning-guard',
            resolution TEXT,
            created_at TEXT NOT NULL,
            resolved_at TEXT,
            archived_at TEXT NOT NULL
          ) STRICT;
          INSERT INTO defect_history_v4_mig (
            defect_id, workspace_hash, workspace_root, severity, status, wave_num, step_num,
            target_file, summary, source, resolution, created_at, resolved_at, archived_at
          )
          SELECT
            defect_id, workspace_hash, workspace_root, severity, status, wave_num, step_num,
            target_file, summary, source, resolution, created_at, resolved_at, archived_at
          FROM defect_history;
          DROP TRIGGER IF EXISTS trg_defect_history_ai;
          DROP TRIGGER IF EXISTS trg_defect_history_ad;
          DROP TRIGGER IF EXISTS trg_defect_history_au;
          DROP TABLE IF EXISTS defect_history_fts;
          DROP TABLE defect_history;
          ALTER TABLE defect_history_v4_mig RENAME TO defect_history;
        `);
        recreatedTable = true;
      } else if (!dhTbl) {
        db.exec(`
          CREATE TABLE defect_history (
            id INTEGER PRIMARY KEY,
            defect_id TEXT UNIQUE NOT NULL,
            workspace_hash TEXT NOT NULL,
            workspace_root TEXT,
            severity TEXT NOT NULL DEFAULT 'P1' CHECK (severity IN ('P0', 'P1', 'P2')),
            status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'RESOLVED', 'WONTFIX')),
            wave_num INTEGER,
            step_num INTEGER,
            target_file TEXT,
            summary TEXT NOT NULL,
            source TEXT DEFAULT 'planning-guard',
            resolution TEXT,
            created_at TEXT NOT NULL,
            resolved_at TEXT,
            archived_at TEXT NOT NULL
          ) STRICT;
        `);
        recreatedTable = true;
      }

      db.exec('CREATE INDEX IF NOT EXISTS idx_defect_history_ws ON defect_history(workspace_hash, status);');

      if (recreatedTable || !ftsIsExternal) {
        db.exec(`
          DROP TRIGGER IF EXISTS trg_defect_history_ai;
          DROP TRIGGER IF EXISTS trg_defect_history_ad;
          DROP TRIGGER IF EXISTS trg_defect_history_au;
          DROP TABLE IF EXISTS defect_history_fts;
          CREATE VIRTUAL TABLE defect_history_fts USING fts5(
            target_file,
            summary,
            resolution,
            content='defect_history',
            content_rowid='id',
            tokenize='porter unicode61'
          );
          INSERT INTO defect_history_fts(defect_history_fts) VALUES ('rebuild');
        `);
      }

      db.exec(`
        CREATE TRIGGER IF NOT EXISTS trg_defect_history_ai AFTER INSERT ON defect_history BEGIN
          INSERT INTO defect_history_fts(rowid, target_file, summary, resolution)
          VALUES (NEW.id, NEW.target_file, NEW.summary, NEW.resolution);
        END;
        CREATE TRIGGER IF NOT EXISTS trg_defect_history_ad AFTER DELETE ON defect_history BEGIN
          INSERT INTO defect_history_fts(defect_history_fts, rowid, target_file, summary, resolution)
          VALUES ('delete', OLD.id, OLD.target_file, OLD.summary, OLD.resolution);
        END;
        CREATE TRIGGER IF NOT EXISTS trg_defect_history_au AFTER UPDATE ON defect_history BEGIN
          INSERT INTO defect_history_fts(defect_history_fts, rowid, target_file, summary, resolution)
          VALUES ('delete', OLD.id, OLD.target_file, OLD.summary, OLD.resolution);
          INSERT INTO defect_history_fts(rowid, target_file, summary, resolution)
          VALUES (NEW.id, NEW.target_file, NEW.summary, NEW.resolution);
        END;
      `);
      db.exec('COMMIT;');
      clearStmtCache(db);
    } catch (migErr) {
      try { db.exec('ROLLBACK;'); } catch (_) {}
      throw migErr;
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS job_metrics (
      metric_id TEXT PRIMARY KEY,
      workspace_hash TEXT NOT NULL,
      workspace_root TEXT,
      program_id TEXT,
      feature TEXT,
      wave_num INTEGER NOT NULL DEFAULT 1,
      executor_profile TEXT,
      steps_total INTEGER NOT NULL DEFAULT 0,
      first_pass_steps INTEGER NOT NULL DEFAULT 0,
      retry_count INTEGER NOT NULL DEFAULT 0,
      amendments_count INTEGER NOT NULL DEFAULT 0,
      remediation_passes INTEGER NOT NULL DEFAULT 0,
      defects_caught INTEGER NOT NULL DEFAULT 0,
      defects_resolved INTEGER NOT NULL DEFAULT 0,
      slice_cache_hits INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      completed_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS file_risk_stats (
      workspace_hash TEXT NOT NULL,
      target_file TEXT NOT NULL,
      touch_count INTEGER NOT NULL DEFAULT 0,
      retry_count INTEGER NOT NULL DEFAULT 0,
      rollback_count INTEGER NOT NULL DEFAULT 0,
      defect_count INTEGER NOT NULL DEFAULT 0,
      last_defect_severity TEXT,
      last_event_at TEXT NOT NULL,
      PRIMARY KEY (workspace_hash, target_file)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_job_metrics_ws ON job_metrics(workspace_hash, completed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_file_risk_ws ON file_risk_stats(workspace_hash, defect_count DESC, rollback_count DESC, retry_count DESC);
  `);
}

const ARCHIVE_ZLIB_THRESHOLD_BYTES = 2048;
const ARCHIVE_BROTLI_MIN_JOBS = 5;
const ARCHIVE_BROTLI_MIN_RAW_BYTES = 256 * 1024;
const DEFAULT_ROLLING_TTL_DAYS = 30;

function hasWave2Tables(db) {
  try {
    const row = db.prepare(
      "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name IN ('plan_archives', 'module_invariants', 'ui_baselines')"
    ).get();
    return Boolean(row && Number(row.cnt) >= 3);
  } catch (_) {
    return false;
  }
}

function hasWave3FileHashCacheTable(db) {
  try {
    const row = db.prepare(
      "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name = 'file_hash_cache'"
    ).get();
    return Boolean(row && Number(row.cnt) >= 1);
  } catch (_) {
    return false;
  }
}

function ensureV4FileHashCache(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS file_hash_cache (
      file_path TEXT PRIMARY KEY,
      workspace_hash TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      mtime_ms REAL NOT NULL,
      sha256_16 TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_file_hash_cache_ws
      ON file_hash_cache(workspace_hash, updated_at DESC);
  `);
}

function ensureV4ArchivesInvariantsAndBaselines(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS plan_archives (
      archive_id TEXT PRIMARY KEY,
      workspace_hash TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      collection_name TEXT,
      feature TEXT NOT NULL,
      wave_num INTEGER NOT NULL DEFAULT 1,
      total_waves INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL CHECK (status IN ('XPLAN_PASSED', 'SUPERSEDED', 'MANUAL', 'COMPLETED')),
      retention_mode TEXT NOT NULL DEFAULT 'rolling' CHECK (retention_mode IN ('rolling', 'permanent')),
      ttl_days INTEGER,
      expires_at TEXT,
      executor_profile TEXT DEFAULT 'hydrogen',
      steps_total INTEGER NOT NULL DEFAULT 0,
      steps_completed INTEGER NOT NULL DEFAULT 0,
      defects_caught INTEGER NOT NULL DEFAULT 0,
      defects_resolved INTEGER NOT NULL DEFAULT 0,
      coverage_json TEXT NOT NULL,
      compression_codec TEXT NOT NULL DEFAULT 'raw' CHECK (compression_codec IN ('raw', 'zlib', 'brotli')),
      raw_bytes INTEGER NOT NULL DEFAULT 0,
      stored_bytes INTEGER NOT NULL DEFAULT 0,
      payload_sha256 TEXT NOT NULL,
      payload_blob BLOB NOT NULL,
      plan_path TEXT,
      archived_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS module_invariants (
      invariant_id TEXT PRIMARY KEY,
      workspace_hash TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      collection_name TEXT,
      target_pattern TEXT NOT NULL,
      rule_text TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'P1' CHECK (severity IN ('P0', 'P1', 'P2')),
      active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS ui_baselines (
      baseline_id TEXT PRIMARY KEY,
      workspace_hash TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      collection_name TEXT NOT NULL DEFAULT 'default',
      route_or_modal TEXT NOT NULL,
      viewport TEXT NOT NULL,
      geometry_json TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(workspace_hash, collection_name, route_or_modal, viewport)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_plan_archives_lookup
      ON plan_archives(workspace_hash, collection_name, retention_mode, archived_at DESC);
    CREATE INDEX IF NOT EXISTS idx_module_invariants_ws
      ON module_invariants(workspace_hash, active, collection_name, severity);
    CREATE INDEX IF NOT EXISTS idx_ui_baselines_ws
      ON ui_baselines(workspace_hash, collection_name, route_or_modal);
  `);
}

function ensureSchema(db) {
  db.exec('PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY;');
  const verRow = db.prepare('PRAGMA user_version').get();
  const currentVersion = verRow ? Number(verRow.user_version) : 0;
  if (currentVersion >= PLANS_DB_SCHEMA_VERSION) {
    ensureWaveScopedSnapshotsAndTriggers(db);
    ensureV3DagStateAndFts(db);
    ensureV4MetricsHotspotsAndExternalFts(db);
    ensureV4ArchivesInvariantsAndBaselines(db);
    ensureV4FileHashCache(db);
    return;
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS programs (
      program_id TEXT PRIMARY KEY,
      workspace_hash TEXT NOT NULL UNIQUE,
      workspace_root TEXT NOT NULL,
      feature TEXT NOT NULL,
      plan_path TEXT,
      plan_view_path TEXT,
      plan_nonce TEXT,
      plan_version TEXT DEFAULT '4.2',
      executor_profile TEXT DEFAULT 'hydrogen' CHECK (executor_profile IN ('hydrogen', 'neon_high')),
      working_tree_hash TEXT,
      workflow_phase TEXT DEFAULT 'PLAN_LOCKED' CHECK (workflow_phase IN ('DISCUSSION', 'PLAN_LOCKED', 'CCPLAN_PASSED', 'AWAITING_APPROVAL', 'EXECUTING', 'SELF_HEAL_RETRY', 'STEP_FAILED', 'ROLLED_BACK', 'CROSS_FAMILY_PAUSE', 'AWAITING_XPLAN', 'XPLAN_REMEDIATE', 'XPLAN_PASSED', 'FAILED')),
      active_wave INTEGER DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS waves (
      wave_id TEXT PRIMARY KEY,
      program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
      wave_num INTEGER NOT NULL,
      label TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'ACTIVE', 'REMEDIATING', 'EXECUTED_UNAUDITED', 'XPLAN_PASSED', 'FAILED', 'SKIPPED')),
      remediation_pass_count INTEGER NOT NULL DEFAULT 0,
      plan_path TEXT,
      plan_nonce TEXT,
      conversation_id TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE(program_id, wave_num)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS steps (
      step_id TEXT PRIMARY KEY,
      wave_id TEXT NOT NULL REFERENCES waves(wave_id) ON DELETE CASCADE,
      program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
      step_num INTEGER NOT NULL,
      title TEXT NOT NULL,
      model_tier TEXT NOT NULL DEFAULT 'HYDROGEN_HIGH' CHECK (model_tier IN ('HYDROGEN', 'NEON', 'HYDROGEN_HIGH', 'HYDROGEN_XHIGH', 'NEON_HIGH', 'NEON_XHIGH')),
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'IN_PROGRESS', 'COMPLETED', 'FAILED', 'SKIPPED')),
      require_receipt INTEGER NOT NULL DEFAULT 0 CHECK (require_receipt IN (0, 1)),
      tree_hash_after TEXT,
      verify_cmd TEXT,
      fast_verify_cmd TEXT,
      contract_text TEXT,
      assert_text TEXT,
      probe_text TEXT,
      hygiene_text TEXT,
      sweep_text TEXT,
      complete_flags_json TEXT,
      is_stale INTEGER NOT NULL DEFAULT 0 CHECK (is_stale IN (0, 1)),
      stale_reason TEXT,
      summary TEXT,
      completed_at TEXT,
      UNIQUE(wave_id, step_num)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS ops (
      op_id TEXT PRIMARY KEY,
      step_id TEXT NOT NULL REFERENCES steps(step_id) ON DELETE CASCADE,
      program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
      op_code TEXT NOT NULL,
      verb TEXT NOT NULL CHECK (verb IN ('EDIT', 'WRITE', 'CREATE', 'DELETE')),
      target_file TEXT NOT NULL,
      start_line INTEGER,
      end_line INTEGER,
      anchor_text TEXT,
      spec_text TEXT,
      expected_sha256 TEXT,
      patch_blob_hash TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'IN_PROGRESS', 'COMPLETED', 'FAILED', 'SKIPPED'))
    ) STRICT;

    CREATE TABLE IF NOT EXISTS step_companions (
      companion_id TEXT PRIMARY KEY,
      step_id TEXT NOT NULL REFERENCES steps(step_id) ON DELETE CASCADE,
      program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
      companion_file TEXT NOT NULL,
      companion_kind TEXT NOT NULL DEFAULT 'AUTO' CHECK (companion_kind IN ('AUTO', 'MINIFIED_BUNDLE', 'PACKAGE_CHECKSUMS', 'CMD_CHECKSUMS')),
      source_file TEXT,
      UNIQUE(step_id, companion_file)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS defects (
      defect_id TEXT PRIMARY KEY,
      program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
      workspace_hash TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'P1' CHECK (severity IN ('P0', 'P1', 'P2')),
      status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'RESOLVED', 'WONTFIX')),
      wave_num INTEGER,
      step_num INTEGER,
      target_file TEXT,
      summary TEXT NOT NULL,
      source TEXT DEFAULT 'planning-guard',
      remediation_op_id TEXT REFERENCES ops(op_id) ON DELETE SET NULL,
      resolution TEXT,
      created_at TEXT NOT NULL,
      resolved_at TEXT
    ) STRICT;

    CREATE TABLE IF NOT EXISTS receipts (
      receipt_id TEXT PRIMARY KEY,
      program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
      step_id TEXT REFERENCES steps(step_id) ON DELETE SET NULL,
      step_num INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('VERIFIED_PASS', 'VERIFIED_FAIL', 'PASS', 'FAIL', 'FAILED', 'SKIPPED', 'ERROR')),
      command TEXT,
      passed_count INTEGER DEFAULT 0,
      failed_count INTEGER DEFAULT 0,
      working_tree_hash TEXT,
      receipt_sig TEXT,
      created_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS ir_blobs (
      blob_hash TEXT PRIMARY KEY,
      encoding TEXT NOT NULL DEFAULT 'zlib' CHECK (encoding IN ('zlib', 'raw')),
      raw_bytes INTEGER NOT NULL,
      payload BLOB NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS op_snapshots (
      snapshot_id TEXT PRIMARY KEY,
      program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
      wave_num INTEGER NOT NULL DEFAULT 1,
      step_id TEXT REFERENCES steps(step_id) ON DELETE CASCADE,
      step_num INTEGER NOT NULL,
      target_file TEXT NOT NULL,
      existed INTEGER NOT NULL CHECK (existed IN (0, 1)),
      content_sha256 TEXT,
      blob_hash TEXT REFERENCES ir_blobs(blob_hash) ON DELETE SET NULL,
      captured_at TEXT NOT NULL,
      UNIQUE(program_id, wave_num, step_num, target_file)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS slice_cache (
      cache_key TEXT PRIMARY KEY,
      program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
      session_key TEXT NOT NULL,
      target_file TEXT,
      start_line INTEGER,
      end_line INTEGER,
      slice_hash TEXT,
      sent_at TEXT NOT NULL
    ) STRICT;
  `);

  addColumnIfMissing(db, 'steps', 'require_receipt', 'INTEGER NOT NULL DEFAULT 0 CHECK (require_receipt IN (0, 1))');
  addColumnIfMissing(db, 'steps', 'tree_hash_after', 'TEXT');
  addColumnIfMissing(db, 'ops', 'expected_sha256', 'TEXT');
  addColumnIfMissing(db, 'ops', 'patch_blob_hash', 'TEXT');

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_waves_program ON waves(program_id, wave_num);
    CREATE INDEX IF NOT EXISTS idx_steps_wave ON steps(wave_id, step_num);
    CREATE INDEX IF NOT EXISTS idx_ops_step ON ops(step_id);
    CREATE INDEX IF NOT EXISTS idx_companions_step ON step_companions(step_id);
    CREATE INDEX IF NOT EXISTS idx_defects_ws_status ON defects(workspace_hash, status);
    CREATE INDEX IF NOT EXISTS idx_receipts_program ON receipts(program_id, step_num);
    CREATE INDEX IF NOT EXISTS idx_slice_cache_program ON slice_cache(program_id, session_key);

    CREATE TRIGGER IF NOT EXISTS trg_wave_zero_nit_xplan
    BEFORE UPDATE OF status ON waves
    WHEN NEW.status = 'XPLAN_PASSED'
      AND EXISTS (
        SELECT 1 FROM defects d
        WHERE d.program_id = NEW.program_id
          AND d.status = 'OPEN'
          AND (d.wave_num IS NULL OR d.wave_num = NEW.wave_num)
      )
    BEGIN
      SELECT RAISE(ABORT, 'ERR_KERNEL_OPEN_DEFECTS: cannot mark wave XPLAN_PASSED while OPEN defects exist');
    END;

    DROP TRIGGER IF EXISTS trg_receipts_immutable;
    CREATE TRIGGER trg_receipts_immutable
    BEFORE UPDATE OF receipt_id, program_id, step_num, status, command, passed_count, failed_count, working_tree_hash, receipt_sig, created_at ON receipts
    BEGIN
      SELECT RAISE(ABORT, 'ERR_KERNEL_RECEIPTS_IMMUTABLE: receipts table is append-only');
    END;

    DROP TRIGGER IF EXISTS trg_receipts_step_immutable;
    CREATE TRIGGER trg_receipts_step_immutable
    BEFORE UPDATE OF step_id ON receipts
    WHEN NEW.step_id IS NOT NULL
    BEGIN
      SELECT RAISE(ABORT, 'ERR_KERNEL_RECEIPTS_IMMUTABLE: receipts table is append-only');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_receipts_no_delete
    BEFORE DELETE ON receipts
    WHEN EXISTS (SELECT 1 FROM programs p WHERE p.program_id = OLD.program_id)
    BEGIN
      SELECT RAISE(ABORT, 'ERR_KERNEL_RECEIPTS_IMMUTABLE: direct deletion from receipts is forbidden');
    END;
  `);

  ensureV3DagStateAndFts(db);
  ensureV4MetricsHotspotsAndExternalFts(db);
  ensureV4ArchivesInvariantsAndBaselines(db);
  ensureV4FileHashCache(db);
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_step_deps_dep ON step_deps(depends_on_step_id);
    CREATE INDEX IF NOT EXISTS idx_defect_history_ws ON defect_history(workspace_hash, status);
    PRAGMA user_version = ${PLANS_DB_SCHEMA_VERSION};
    PRAGMA temp_store = MEMORY;
  `);

  ensureWaveScopedSnapshotsAndTriggers(db);
  db.exec('CREATE INDEX IF NOT EXISTS idx_snapshots_step ON op_snapshots(program_id, wave_num, step_num);');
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
  const shouldPool = (!isStr && opts && opts.pooled === true) || (!readonly && isDefaultPlansDb);
  const poolKey = `${path.resolve(dbPath).toLowerCase()}::${readonly ? 'ro' : 'rw'}`;

  if (shouldPool && openConnPool.has(poolKey)) {
    const cachedDb = openConnPool.get(poolKey);
    try {
      cachedDb.prepare('SELECT 1').get();
      return cachedDb;
    } catch (_) {
      openConnPool.delete(poolKey);
      pooledDbSet.delete(cachedDb);
    }
  }

  if (!readonly) {
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
  const db = readonly ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath);
  try {
    if (!readonly) {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000; PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY;');
      ensureSchema(db);
    } else {
      db.exec('PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY;');
    }
  } catch (err) {
    try { db.close(); } catch (_) {}
    throw err;
  }
  if (shouldPool) {
    openConnPool.set(poolKey, db);
    pooledDbSet.add(db);
  }
  return db;
}

function closePlansDb(db, opts = {}) {
  if (!db || typeof db.close !== 'function') return false;
  const force = Boolean(opts === true || (opts && opts.force === true));
  if (!force && pooledDbSet.has(db)) {
    return true;
  }
  try {
    if (pooledDbSet.has(db)) {
      pooledDbSet.delete(db);
      for (const [k, v] of openConnPool.entries()) {
        if (v === db) openConnPool.delete(k);
      }
    }
    db.close();
    clearStmtCache(db);
    return true;
  } catch (_) {
    clearStmtCache(db);
    return false;
  }
}

function closeAllPlansDbs() {
  let closed = 0;
  for (const [key, db] of Array.from(openConnPool.entries())) {
    openConnPool.delete(key);
    if (db) {
      pooledDbSet.delete(db);
      clearStmtCache(db);
    }
    if (db && typeof db.close === 'function') {
      try {
        db.close();
        closed++;
      } catch (_) {}
    }
  }
  openConnPool.clear();
  return closed;
}

function ensurePlansDbMigrated(dbPathOverride) {
  const dbPath = getPlansDbPath(dbPathOverride);
  if (!dbPath) return { ok: false, available: false, migrated: false, userVersion: 0, dbPath: '' };
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync) return { ok: false, available: false, migrated: false, userVersion: 0, dbPath };

  const poolKey = `${path.resolve(dbPath).toLowerCase()}::rw`;
  if (openConnPool.has(poolKey)) {
    const pooled = openConnPool.get(poolKey);
    try {
      const verRow = pooled.prepare('PRAGMA user_version').get();
      const curVer = verRow ? Number(verRow.user_version) : 0;
      if (curVer < PLANS_DB_SCHEMA_VERSION || !hasWave2Tables(pooled) || !hasWave3FileHashCacheTable(pooled)) {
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
    } catch (_) {
      openConnPool.delete(poolKey);
      pooledDbSet.delete(pooled);
      clearStmtCache(pooled);
    }
  }

  const existed = fs.existsSync(dbPath);
  if (existed) {
    let roDb = null;
    try {
      roDb = new DatabaseSync(dbPath, { readOnly: true });
      const verRow = roDb.prepare('PRAGMA user_version').get();
      const curVer = verRow ? Number(verRow.user_version) : 0;
      const wave3Ready = curVer >= PLANS_DB_SCHEMA_VERSION && hasWave2Tables(roDb) && hasWave3FileHashCacheTable(roDb);
      roDb.close();
      roDb = null;
      if (wave3Ready) {
        return { ok: true, available: true, migrated: false, alreadyCurrent: true, userVersion: curVer, dbPath };
      }
    } catch (_) {
      if (roDb) {
        try { roDb.close(); } catch (__) {}
      }
    }
  }

  const db = openPlansDb(dbPath);
  if (!db) return { ok: false, available: false, migrated: false, userVersion: 0, dbPath };
  try {
    const verCheck = db.prepare('PRAGMA user_version').get();
    let userVersion = verCheck ? Number(verCheck.user_version) : 0;
    if (userVersion < PLANS_DB_SCHEMA_VERSION || !hasWave2Tables(db) || !hasWave3FileHashCacheTable(db)) {
      ensureSchema(db);
      const verAfter = db.prepare('PRAGMA user_version').get();
      userVersion = verAfter ? Number(verAfter.user_version) : PLANS_DB_SCHEMA_VERSION;
    }
    return {
      ok: true,
      available: true,
      migrated: true,
      created: !existed,
      userVersion,
      dbPath
    };
  } finally {
    if (!pooledDbSet.has(db)) {
      closePlansDb(db);
    }
  }
}

if (typeof global.__pgDbActiveCloseAll__ === 'function') {
  try { global.__pgDbActiveCloseAll__(); } catch (_) {}
  try { process.removeListener('exit', global.__pgDbActiveCloseAll__); } catch (_) {}
}
global.__pgDbActiveCloseAll__ = closeAllPlansDbs;
process.on('exit', closeAllPlansDbs);

function parseStepDepsTokens(rawStr) {
  const s = String(rawStr || '').trim();
  if (!s || /^(?:none|nil|null|-)$/i.test(s)) return [];
  const out = [];
  const seen = new Set();
  const rx = /(?:^|[\s,;|\[])S?(\d+)\b/gi;
  let m;
  while ((m = rx.exec(s)) !== null) {
    const n = parseInt(m[1], 10);
    if (Number.isFinite(n) && n >= 1 && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out;
}

function parseOpMeta(rawOpLine) {
  const s = String(rawOpLine || '').trim();
  if (!s) return null;
  const isaWrapM = s.match(/^\s*(?:[-*+]\s*)?`?\[ISA_OP\|(.+)\]`?\s*$/i);
  if (isaWrapM) {
    const body = isaWrapM[1];
    const specIdx = body.search(/\|SPEC\s*:/i);
    const headStr = specIdx >= 0 ? body.slice(0, specIdx) : body;
    let specText = specIdx >= 0 ? body.slice(specIdx).replace(/^\|SPEC\s*:\s*/i, '').trim() : null;
    const parts = headStr.split('|').map(p => p.trim());
    if (parts.length >= 4) {
      const rawSeq = parts[0];
      const stepMatch = parts[1].match(/^S?(\d+)$/i);
      const verbMatch = parts[2].match(/^(EDIT|WRITE|CREATE|DELETE)$/i);
      const targetFile = parts[3].replace(/\\/g, '/').trim();
      if (stepMatch && verbMatch && targetFile) {
        const stepNum = parseInt(stepMatch[1], 10);
        const normSeq = rawSeq.replace(/^OP_/i, '').trim();
        const opCode = normSeq.includes('.') ? `OP_${normSeq}` : `OP_${stepNum}.${normSeq || '1'}`;
        let anchorText = null;
        let startLine = null;
        let endLine = null;
        let expectedSha256 = null;
        for (let i = 4; i < parts.length; i++) {
          const tok = parts[i];
          if (!tok) continue;
          const lineM = tok.match(/^L(\d+)(?:-L?(\d+))?$/i);
          if (lineM && startLine === null) {
            startLine = parseInt(lineM[1], 10);
            endLine = lineM[2] ? parseInt(lineM[2], 10) : startLine;
            continue;
          }
          const shaM = tok.match(/^SHA\s*:\s*([a-f0-9]{6,64})$/i);
          if (shaM && expectedSha256 === null) {
            expectedSha256 = shaM[1].toLowerCase();
            continue;
          }
          if (i === 4 && anchorText === null) {
            const unquoted = tok.replace(/^"([\s\S]*)"$/, '$1').trim();
            anchorText = unquoted || null;
            continue;
          }
          if (specText === null) {
            specText = tok;
          } else {
            specText = `${specText} | ${tok}`;
          }
        }
        return {
          opCode,
          stepNum,
          verb: verbMatch[1].toUpperCase(),
          targetFile,
          startLine,
          endLine,
          anchorText,
          expectedSha256,
          specText: specText || null
        };
      }
    }
  }
  const colonM = s.match(/^\s*(?:[-*+]\s*)?`?\[OP_([0-9]+(?:\.[0-9a-z_-]+)*)\s*:\s*(EDIT|WRITE|CREATE|DELETE)\s+`?([^\s\]#|`]+)`?(?:\s+#L(\d+)(?:-L?(\d+))?)?(?:\s*\|(.*))?\]`?\s*$/i);
  if (colonM) {
    const tail = colonM[6] || '';
    const ancM = tail.match(/\bANCHOR\s*:\s*"([^"]*)"/i) || tail.match(/\bANCHOR\s*:\s*([^|\]]+)/i);
    const shaM = tail.match(/\bSHA\s*:\s*([a-f0-9]{6,64})\b/i);
    const specM = tail.match(/\bSPEC\s*:\s*(.+)$/i);
    const rawSpec = specM ? specM[1].trim() : (tail ? tail.trim() : null);
    const cleanSpec = rawSpec
      ? rawSpec
        .replace(/\s*\|\s*SHA\s*:\s*[a-f0-9]{6,64}(?=\s*(?:\||$))/gi, '')
        .replace(/^\s*SHA\s*:\s*[a-f0-9]{6,64}\s*$/i, '')
        .trim()
      : '';
    return {
      opCode: `OP_${colonM[1]}`,
      verb: colonM[2].toUpperCase(),
      targetFile: colonM[3].trim().replace(/\\/g, '/'),
      startLine: colonM[4] ? parseInt(colonM[4], 10) : null,
      endLine: colonM[5] ? parseInt(colonM[5], 10) : (colonM[4] ? parseInt(colonM[4], 10) : null),
      anchorText: ancM ? ancM[1].trim() : null,
      expectedSha256: shaM ? shaM[1].toLowerCase() : null,
      specText: cleanSpec || null
    };
  }
  const pipeM = s.match(/^\s*(?:[-*+]\s*)?`?\[OP_([0-9]+(?:\.[0-9a-z_-]+)*)\|(EDIT|WRITE|CREATE|DELETE)\|([^|\]]+)(?:\|([^|\]]*))?(?:\|L(\d+)(?:-L?(\d+))?)?(?:\|SHA:([a-f0-9]{6,64}))?(?:\|([^\]]*))?\]`?\s*$/i);
  if (pipeM) {
    return {
      opCode: `OP_${pipeM[1]}`,
      verb: pipeM[2].toUpperCase(),
      targetFile: pipeM[3].trim().replace(/\\/g, '/'),
      startLine: pipeM[5] ? parseInt(pipeM[5], 10) : null,
      endLine: pipeM[6] ? parseInt(pipeM[6], 10) : (pipeM[5] ? parseInt(pipeM[5], 10) : null),
      anchorText: pipeM[4] ? pipeM[4].trim() : null,
      expectedSha256: pipeM[7] ? pipeM[7].toLowerCase() : null,
      specText: pipeM[8] ? pipeM[8].trim() : null
    };
  }
  const summaryM = s.match(/^\[OP_([0-9]+(?:\.[0-9a-z_-]+)*)\s*:\s*(EDIT|WRITE|CREATE|DELETE)\s*:\s*([^\]#]+)(?:#L(\d+)(?:-(\d+))?)?\]$/i);
  if (summaryM) {
    return {
      opCode: `OP_${summaryM[1]}`,
      verb: summaryM[2].toUpperCase(),
      targetFile: summaryM[3].trim().replace(/\\/g, '/'),
      startLine: summaryM[4] ? parseInt(summaryM[4], 10) : null,
      endLine: summaryM[5] ? parseInt(summaryM[5], 10) : (summaryM[4] ? parseInt(summaryM[4], 10) : null),
      anchorText: null,
      expectedSha256: null,
      specText: null
    };
  }
  return null;
}

function parsePlanMarkdownLightweight(mdText, defaultProfile = 'hydrogen') {
  const result = {
    stepsMeta: new Map(),
    opsByStep: new Map(),
    depsByStep: new Map(),
    cmdsByStep: new Map(),
    verifyByStep: new Map(),
    fastVerifyByStep: new Map(),
    contractByStep: new Map(),
    assertByStep: new Map(),
    probeByStep: new Map(),
    hygieneByStep: new Map(),
    sweepByStep: new Map(),
    completeByStep: new Map(),
    waveProgramLine: null,
    planVersion: null
  };
  if (!mdText || typeof mdText !== 'string') return result;
  const verM = mdText.match(/\[ANIR_PLAN(?:\s+v(4\.[012]|5\.0)|[^\]]*\bVER:\s*(4\.[012]|5\.0))\b/i);
  if (verM) result.planVersion = verM[1] || verM[2];
  const wpM = mdText.match(/\[WAVE_PROGRAM\s*:\s*[^\]]+\]/i);
  if (wpM) result.waveProgramLine = wpM[0];

  const addDepsForStep = (stepNum, rawDeps) => {
    const nums = parseStepDepsTokens(rawDeps);
    if (nums.length === 0) return;
    if (!result.depsByStep.has(stepNum)) result.depsByStep.set(stepNum, []);
    const existing = result.depsByStep.get(stepNum);
    for (const n of nums) {
      if (!existing.includes(n)) existing.push(n);
    }
  };

  const lines = mdText.split(/\r?\n/);
  let inReplace = false;
  let curStep = 1;
  for (const line of lines) {
    if (/^\s*<<<REPLACE\s*$/.test(line)) { inReplace = true; continue; }
    if (/^\s*REPLACE>>>\s*$/.test(line)) { inReplace = false; continue; }
    if (inReplace) continue;

    const stM = line.match(/^\s*\[STEP_(\d+)\s*\|([^\]]+)\]/i);
    if (stM) {
      curStep = parseInt(stM[1], 10);
      const body = stM[2];
      const modelM = body.match(/\bMODEL:\s*([A-Z_]+)/i);
      const titleM = body.match(/\bTITLE:\s*(.+?)(?=\s*\||$)/i);
      const depsM = body.match(/\b(?:DEPS|DEPENDS_ON)\s*:\s*([^|\]]+)/i);
      if (depsM) addDepsForStep(curStep, depsM[1]);
      result.stepsMeta.set(curStep, {
        stepNum: curStep,
        modelTier: modelM ? modelM[1].toUpperCase() : (defaultProfile === 'neon_high' ? 'NEON_HIGH' : 'HYDROGEN_HIGH'),
        title: titleM ? titleM[1].trim() : `Step ${curStep}`
      });
      continue;
    }

    const opParsed = parseOpMeta(line);
    if (opParsed) {
      const sNumMatch = opParsed.opCode.match(/^OP_(\d+)/);
      const sNum = Number.isFinite(opParsed.stepNum)
        ? opParsed.stepNum
        : (sNumMatch ? parseInt(sNumMatch[1], 10) : curStep);
      if (!result.opsByStep.has(sNum)) result.opsByStep.set(sNum, []);
      result.opsByStep.get(sNum).push(opParsed);
      continue;
    }

    const tagM = line.match(/^\s*\[(VERIFY|CONTRACT|ASSERT|COMPLETE|CMD|PROBE|HYGIENE|SWEEP|FAST_VERIFY|DEPS|DEPENDS_ON)_(\d+)(?:\.(\d+))?\s*:\s*(.+)\]\s*$/i);
    if (tagM) {
      const kind = tagM[1].toUpperCase();
      const sNum = parseInt(tagM[2], 10);
      const body = tagM[4].trim();
      const append = (mapRef) => {
        const prev = mapRef.get(sNum);
        mapRef.set(sNum, prev ? `${prev} | ${body}` : body);
      };
      if (kind === 'VERIFY') result.verifyByStep.set(sNum, body);
      else if (kind === 'FAST_VERIFY') result.fastVerifyByStep.set(sNum, body);
      else if (kind === 'CONTRACT') append(result.contractByStep);
      else if (kind === 'ASSERT') append(result.assertByStep);
      else if (kind === 'PROBE') append(result.probeByStep);
      else if (kind === 'HYGIENE') append(result.hygieneByStep);
      else if (kind === 'SWEEP') append(result.sweepByStep);
      else if (kind === 'COMPLETE') result.completeByStep.set(sNum, body);
      else if (kind === 'DEPS' || kind === 'DEPENDS_ON') addDepsForStep(sNum, body);
      else if (kind === 'CMD') {
        if (!result.cmdsByStep.has(sNum)) result.cmdsByStep.set(sNum, []);
        result.cmdsByStep.get(sNum).push(body);
      }
    }
  }
  return result;
}

function collectCompanionsForStep(opsList = [], stepCmds = []) {
  const seen = new Set();
  const out = [];
  const addComp = (fileRel, kind, sourceFile) => {
    const clean = String(fileRel || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ companionFile: clean, companionKind: kind, sourceFile: sourceFile || null });
  };

  for (const op of opsList) {
    const target = op && op.targetFile ? op.targetFile : '';
    if (!target) continue;
    if (!pgState.QUICK_FIX_MINIFIED_FILE_REGEX.test(target) && typeof pgState.resolveCompanionBundleSiblings === 'function') {
      for (const sib of pgState.resolveCompanionBundleSiblings(target)) {
        if (pgState.QUICK_FIX_MINIFIED_FILE_REGEX.test(sib)) {
          addComp(sib, 'MINIFIED_BUNDLE', target);
        }
      }
    }
    if (typeof pgState.resolvePackageCompanionFiles === 'function') {
      for (const pkgComp of pgState.resolvePackageCompanionFiles(target)) {
        addComp(pkgComp, 'PACKAGE_CHECKSUMS', target);
      }
    }
  }

  for (const cmdItem of (Array.isArray(stepCmds) ? stepCmds : [])) {
    const cmdStr = typeof cmdItem === 'string' ? cmdItem : String((cmdItem && cmdItem.cmd) || '');
    if (!cmdStr) continue;
    if (/refreshStandaloneChecksums|checksums\.json/i.test(cmdStr)) {
      const pkgMatches = cmdStr.matchAll(/mcps[\\\/]+([^\\\/\s"'`]+)[\\\/]+/gi);
      for (const m of pkgMatches) {
        addComp(`mcps/${m[1]}/checksums.json`, 'CMD_CHECKSUMS', null);
      }
    }
  }
  return out;
}

function resolveSiblingPlanViewPath(planPath, workspaceRoot, dbPath) {
  if (planPath && typeof planPath === 'string' && planPath !== 'None') {
    const clean = planPath.trim().replace(/^file:\/\/\//i, '');
    const resolved = (typeof pgState.resolvePlanDiskPath === 'function' ? pgState.resolvePlanDiskPath(clean, workspaceRoot) : null) ||
      (path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(workspaceRoot || '.', clean));
    return path.join(path.dirname(resolved), 'plan_view.md');
  }
  if (dbPath) {
    return path.join(path.dirname(dbPath), 'plan_view.md');
  }
  return '';
}

function upsertProgramStub(db, workspaceRoot, overrides = {}) {
  const nowIso = new Date().toISOString();
  const wsNorm = normaliseWorkspaceRoot(workspaceRoot);
  const wsHash = computeWorkspaceHash(workspaceRoot);
  const programId = `PRG-${wsHash}`;
  const existing = db.prepare('SELECT * FROM programs WHERE program_id = ?').get(programId);
  const feature = sanitiseAscii(overrides.feature || (existing && existing.feature) || 'Active Program');
  const planPath = overrides.plan_path !== undefined ? overrides.plan_path : (existing && existing.plan_path) || null;
  const planViewPath = overrides.plan_view_path !== undefined ? overrides.plan_view_path : (existing && existing.plan_view_path) || null;
  const planNonce = overrides.plan_nonce !== undefined ? overrides.plan_nonce : (existing && existing.plan_nonce) || null;
  const planVersion = overrides.plan_version !== undefined ? overrides.plan_version : (existing && existing.plan_version) || '4.2';
  const profile = overrides.executor_profile !== undefined ? overrides.executor_profile : (existing && existing.executor_profile) || 'hydrogen';
  const treeHash = overrides.working_tree_hash !== undefined ? overrides.working_tree_hash : (existing && existing.working_tree_hash) || null;
  const phase = overrides.workflow_phase !== undefined ? overrides.workflow_phase : (existing && existing.workflow_phase) || 'PLAN_LOCKED';
  const activeWave = Number.isFinite(Number(overrides.active_wave))
    ? Number(overrides.active_wave)
    : ((existing && Number(existing.active_wave)) || 1);
  const createdAt = (existing && existing.created_at) || overrides.created_at || nowIso;

  db.prepare(`
    INSERT INTO programs (
      program_id, workspace_hash, workspace_root, feature, plan_path, plan_view_path,
      plan_nonce, plan_version, executor_profile, working_tree_hash, workflow_phase,
      active_wave, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(program_id) DO UPDATE SET
      workspace_root = excluded.workspace_root,
      feature = excluded.feature,
      plan_path = COALESCE(excluded.plan_path, programs.plan_path),
      plan_view_path = COALESCE(excluded.plan_view_path, programs.plan_view_path),
      plan_nonce = COALESCE(excluded.plan_nonce, programs.plan_nonce),
      plan_version = COALESCE(excluded.plan_version, programs.plan_version),
      executor_profile = COALESCE(excluded.executor_profile, programs.executor_profile),
      working_tree_hash = COALESCE(excluded.working_tree_hash, programs.working_tree_hash),
      workflow_phase = COALESCE(excluded.workflow_phase, programs.workflow_phase),
      active_wave = excluded.active_wave,
      updated_at = excluded.updated_at
  `).run(
    programId, wsHash, wsNorm, feature, planPath, planViewPath,
    planNonce, planVersion, profile, treeHash, phase, activeWave, createdAt, nowIso
  );
  return { programId, wsHash, wsNorm, nowIso };
}

function upsertDefectHistoryEntry(db, wsHash, rec, nowIso) {
  if (!db || !rec || !rec.defect_id) return false;
  const summary = sanitiseAscii(rec.summary || '').trim();
  if (!summary) return false;
  const severity = /^P[012]$/i.test(String(rec.severity || '')) ? String(rec.severity).toUpperCase() : 'P1';
  const rawStatus = String(rec.status || 'OPEN').toUpperCase();
  const status = (rawStatus === 'RESOLVED' || rawStatus === 'WONTFIX') ? rawStatus : 'OPEN';
  const waveNum = Number.isFinite(Number(rec.wave_num)) ? parseInt(rec.wave_num, 10) : null;
  const stepNum = Number.isFinite(Number(rec.step_num ?? rec.step)) ? parseInt(rec.step_num ?? rec.step, 10) : null;
  const targetFile = rec.target_file || rec.file ? sanitiseAscii(rec.target_file || rec.file) : null;
  const source = sanitiseAscii(rec.source || 'planning-guard');
  const resolution = rec.resolution ? sanitiseAscii(rec.resolution) : null;
  const createdAt = rec.created_at || nowIso;
  const resolvedAt = status === 'RESOLVED' ? (rec.resolved_at || nowIso) : (rec.resolved_at || null);
  const archivedAt = nowIso || new Date().toISOString();
  const wsRoot = rec.workspace_root ? normaliseWorkspaceRoot(rec.workspace_root) : null;

  prep(db, `
    INSERT INTO defect_history (
      defect_id, workspace_hash, workspace_root, severity, status, wave_num, step_num,
      target_file, summary, source, resolution, created_at, resolved_at, archived_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(defect_id) DO UPDATE SET
      workspace_root = COALESCE(excluded.workspace_root, defect_history.workspace_root),
      severity = excluded.severity,
      status = excluded.status,
      wave_num = COALESCE(excluded.wave_num, defect_history.wave_num),
      step_num = COALESCE(excluded.step_num, defect_history.step_num),
      target_file = COALESCE(excluded.target_file, defect_history.target_file),
      summary = excluded.summary,
      source = COALESCE(excluded.source, defect_history.source),
      resolution = COALESCE(excluded.resolution, defect_history.resolution),
      resolved_at = CASE WHEN excluded.status = 'RESOLVED' THEN COALESCE(excluded.resolved_at, defect_history.resolved_at) ELSE defect_history.resolved_at END,
      archived_at = excluded.archived_at
  `).run(
    String(rec.defect_id),
    wsHash,
    wsRoot,
    severity,
    status,
    waveNum,
    stepNum,
    targetFile,
    summary,
    source,
    resolution,
    createdAt,
    resolvedAt,
    archivedAt
  );
  return true;
}

function syncDefectsToSqlite(workspaceRoot, defectsList = [], opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, synced: 0, openCount: 0 };

  try {
    const { programId, wsHash, wsNorm, nowIso } = upsertProgramStub(db, workspaceRoot, {
      feature: opts.feature
    });
    const list = Array.isArray(defectsList) ? defectsList : (defectsList ? [defectsList] : []);
    const stmt = db.prepare(`
      INSERT INTO defects (
        defect_id, program_id, workspace_hash, severity, status, wave_num, step_num,
        target_file, summary, source, remediation_op_id, resolution, created_at, resolved_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(defect_id) DO UPDATE SET
        severity = excluded.severity,
        status = excluded.status,
        wave_num = COALESCE(excluded.wave_num, defects.wave_num),
        step_num = COALESCE(excluded.step_num, defects.step_num),
        target_file = COALESCE(excluded.target_file, defects.target_file),
        summary = excluded.summary,
        source = COALESCE(excluded.source, defects.source),
        remediation_op_id = COALESCE(excluded.remediation_op_id, defects.remediation_op_id),
        resolution = COALESCE(excluded.resolution, defects.resolution),
        resolved_at = CASE WHEN excluded.status = 'RESOLVED' THEN COALESCE(excluded.resolved_at, defects.resolved_at) ELSE NULL END
    `);

    const runSync = () => {
      if (opts.resolveAll === true) {
        db.prepare(`
          UPDATE defects SET status = 'RESOLVED', resolution = COALESCE(?, resolution, 'XPLAN_PASS'), resolved_at = COALESCE(resolved_at, ?)
          WHERE program_id = ? AND status != 'RESOLVED'
        `).run(opts.resolution || 'XPLAN_PASS', nowIso, programId);
        const resolvedRows = db.prepare("SELECT * FROM defects WHERE program_id = ? AND status = 'RESOLVED'").all(programId);
        for (const r of resolvedRows) {
          upsertDefectHistoryEntry(db, wsHash, { ...r, workspace_root: wsNorm }, nowIso);
        }
      }
      if (opts.resolveId) {
        const resId = String(opts.resolveId).trim();
        db.prepare(`
          UPDATE defects SET status = 'RESOLVED', resolution = ?, resolved_at = ?
          WHERE defect_id = ? AND workspace_hash = ?
        `).run(opts.resolution || 'RESOLVED', nowIso, resId, wsHash);
        const resRow = db.prepare('SELECT * FROM defects WHERE defect_id = ? AND workspace_hash = ?').get(resId, wsHash);
        if (resRow) {
          upsertDefectHistoryEntry(db, wsHash, { ...resRow, workspace_root: wsNorm }, nowIso);
        }
      }
      let synced = 0;
      for (const item of list) {
        if (!item) continue;
        const rawObj = typeof item === 'string' ? { summary: item } : item;
        const summary = sanitiseAscii(rawObj.summary || rawObj.description || rawObj.message || '').trim();
        if (!summary) continue;
        const defectId = rawObj.id || rawObj.defect_id ||
          ('DEF-' + crypto.createHash('sha256').update(`${wsHash.slice(0, 12)}|${summary}`).digest('hex').slice(0, 8));
        const severity = /^P[012]$/i.test(String(rawObj.severity || '')) ? String(rawObj.severity).toUpperCase() : 'P1';
        const status = String(rawObj.status || 'OPEN').toUpperCase() === 'RESOLVED' ? 'RESOLVED' : 'OPEN';
        const waveNum = Number.isFinite(Number(rawObj.wave_num)) ? parseInt(rawObj.wave_num, 10) : null;
        const stepNum = Number.isFinite(Number(rawObj.step ?? rawObj.step_num)) ? parseInt(rawObj.step ?? rawObj.step_num, 10) : null;
        const targetFile = rawObj.file || rawObj.target_file || null;
        const source = rawObj.source || opts.source || 'planning-guard';
        const remOpId = rawObj.remediation_op_id || null;
        const resolution = rawObj.resolution || null;
        const createdAt = rawObj.created_at || nowIso;
        const resolvedAt = status === 'RESOLVED' ? (rawObj.resolved_at || nowIso) : null;

        stmt.run(
          defectId, programId, wsHash, severity, status, waveNum, stepNum,
          targetFile, summary, source, remOpId, resolution, createdAt, resolvedAt
        );
        upsertDefectHistoryEntry(db, wsHash, {
          defect_id: defectId,
          workspace_root: wsNorm,
          severity,
          status,
          wave_num: waveNum,
          step_num: stepNum,
          target_file: targetFile,
          summary,
          source,
          resolution,
          created_at: createdAt,
          resolved_at: resolvedAt
        }, nowIso);
        synced++;
      }
      return synced;
    };

    let synced = 0;
    if (localDb) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        synced = runSync();
        db.exec('COMMIT;');
      } catch (txErr) {
        try { db.exec('ROLLBACK;'); } catch (_) {}
        throw txErr;
      }
    } else {
      synced = runSync();
    }

    const row = db.prepare("SELECT COUNT(*) AS cnt FROM defects WHERE workspace_hash = ? AND status = 'OPEN'").get(wsHash);
    return { ok: true, available: true, synced, openCount: row ? Number(row.cnt) : 0 };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function linkDefectToOp(workspaceRoot, defectId, opIdOrCode, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, linked: false };
  try {
    const programId = computeProgramId(workspaceRoot);
    const rawOp = String(opIdOrCode || '').trim();
    const normCode = rawOp.replace(/^OP_/i, '');
    const opRow = db.prepare(
      'SELECT op_id FROM ops WHERE program_id = ? AND (op_id = ? OR op_code = ? OR op_code = ?) LIMIT 1'
    ).get(programId, rawOp, rawOp, `OP_${normCode}`);
    if (!opRow) {
      return { ok: true, available: true, linked: false, reason: 'OP_NOT_FOUND', defectId, opId: null };
    }
    const info = db.prepare(
      'UPDATE defects SET remediation_op_id = ? WHERE defect_id = ? AND program_id = ?'
    ).run(opRow.op_id, String(defectId || '').trim(), programId);
    return { ok: true, available: true, linked: info.changes > 0, defectId, opId: opRow.op_id };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function countOpenDefectsInSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return 0;
  try {
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const row = db.prepare("SELECT COUNT(*) AS cnt FROM defects WHERE workspace_hash = ? AND status = 'OPEN'").get(wsHash);
    return row ? Number(row.cnt) : 0;
  } catch (_) {
    return 0;
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function normaliseIrOpsInput(irOpsInput) {
  const byStep = new Map();
  if (!irOpsInput) return byStep;
  const pushOp = (raw, fallbackStep) => {
    if (!raw) return;
    if (typeof raw === 'string') {
      const parsed = parseOpMeta(raw);
      if (parsed) {
        const sMatch = parsed.opCode.match(/^OP_(\d+)/);
        const sNum = Number.isFinite(parsed.stepNum) ? parsed.stepNum : (sMatch ? parseInt(sMatch[1], 10) : (fallbackStep || 1));
        if (!byStep.has(sNum)) byStep.set(sNum, []);
        byStep.get(sNum).push(parsed);
      }
      return;
    }
    if (typeof raw !== 'object') return;
    const rawStep = raw.step ?? raw.stepNum ?? raw.step_num ?? fallbackStep ?? 1;
    const stepNum = Math.max(1, parseInt(String(rawStep).replace(/^S/i, ''), 10) || 1);
    const seqVal = String(raw.seq || raw.opCode || raw.op_code || '').trim();
    const idx = (byStep.get(stepNum) ? byStep.get(stepNum).length : 0) + 1;
    const normSeq = seqVal.replace(/^OP_/i, '');
    const opCode = normSeq
      ? (normSeq.includes('.') ? `OP_${normSeq}` : `OP_${stepNum}.${normSeq}`)
      : `OP_${stepNum}.${idx}`;
    const verb = String(raw.verb || 'EDIT').toUpperCase();
    const targetFile = String(raw.file || raw.targetFile || raw.target_file || '').trim().replace(/\\/g, '/');
    if (!targetFile) return;
    let startLine = Number.isFinite(Number(raw.startLine ?? raw.start_line)) ? parseInt(raw.startLine ?? raw.start_line, 10) : null;
    let endLine = Number.isFinite(Number(raw.endLine ?? raw.end_line)) ? parseInt(raw.endLine ?? raw.end_line, 10) : startLine;
    if (startLine === null && typeof raw.lines === 'string') {
      const lm = raw.lines.trim().match(/^L?(\d+)(?:-L?(\d+))?$/i);
      if (lm) {
        startLine = parseInt(lm[1], 10);
        endLine = lm[2] ? parseInt(lm[2], 10) : startLine;
      }
    }
    const anchorRaw = raw.locator ?? raw.anchor ?? raw.anchorText ?? raw.anchor_text ?? null;
    const shaRaw = raw.sha ?? raw.expectedSha256 ?? raw.expected_sha256 ?? null;
    const specRaw = raw.spec ?? raw.specText ?? raw.spec_text ?? null;
    if (!byStep.has(stepNum)) byStep.set(stepNum, []);
    byStep.get(stepNum).push({
      opCode,
      stepNum,
      verb: /^(EDIT|WRITE|CREATE|DELETE)$/.test(verb) ? verb : 'EDIT',
      targetFile,
      startLine,
      endLine,
      anchorText: anchorRaw ? String(anchorRaw).trim() : null,
      expectedSha256: shaRaw ? String(shaRaw).trim().toLowerCase() : null,
      specText: specRaw ? String(specRaw).trim() : null
    });
  };
  if (Array.isArray(irOpsInput)) {
    for (const item of irOpsInput) pushOp(item, null);
  } else if (irOpsInput instanceof Map) {
    for (const [k, list] of irOpsInput.entries()) {
      const sNum = parseInt(String(k).replace(/^S/i, ''), 10) || 1;
      for (const item of (Array.isArray(list) ? list : [list])) pushOp(item, sNum);
    }
  } else if (typeof irOpsInput === 'object') {
    for (const [k, list] of Object.entries(irOpsInput)) {
      const sNum = parseInt(String(k).replace(/^S/i, ''), 10) || 1;
      for (const item of (Array.isArray(list) ? list : [list])) pushOp(item, sNum);
    }
  }
  return byStep;
}

function normaliseStepDepsInput(stepDepsInput) {
  const byStep = new Map();
  if (!stepDepsInput) return byStep;
  const addEdges = (stepKey, rawDeps) => {
    const sNum = parseInt(String(stepKey).replace(/^S/i, ''), 10);
    if (!Number.isFinite(sNum) || sNum < 1) return;
    const depList = Array.isArray(rawDeps) ? rawDeps : parseStepDepsTokens(String(rawDeps || ''));
    if (!byStep.has(sNum)) byStep.set(sNum, []);
    const arr = byStep.get(sNum);
    for (const d of depList) {
      const dn = parseInt(String(d).replace(/^S/i, ''), 10);
      if (Number.isFinite(dn) && dn >= 1 && !arr.includes(dn)) {
        arr.push(dn);
      }
    }
  };
  if (stepDepsInput instanceof Map) {
    for (const [k, v] of stepDepsInput.entries()) addEdges(k, v);
  } else if (Array.isArray(stepDepsInput)) {
    for (const entry of stepDepsInput) {
      if (Array.isArray(entry) && entry.length >= 2) {
        addEdges(entry[0], entry.slice(1));
      } else if (entry && typeof entry === 'object') {
        const sk = entry.step ?? entry.stepNum ?? entry.step_num;
        const dv = entry.deps ?? entry.depends_on ?? entry.dependsOn ?? [];
        if (sk !== undefined) addEdges(sk, Array.isArray(dv) ? dv : [dv]);
      }
    }
  } else if (typeof stepDepsInput === 'object') {
    for (const [k, v] of Object.entries(stepDepsInput)) addEdges(k, v);
  }
  return byStep;
}

function syncPlanToSqlite(workspaceRoot, stateOrPlan, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, reason: 'SQLite DatabaseSync unavailable' };

  try {
    const input = (stateOrPlan && typeof stateOrPlan === 'object') ? stateOrPlan : {};
    const stateObj = (input.state && typeof input.state === 'object') ? input.state : input;
    const planObj = (stateObj.plan && typeof stateObj.plan === 'object') ? stateObj.plan : input;
    const planPath = planObj.plan_path || input.planPath || null;
    let planText = typeof opts.planText === 'string'
      ? opts.planText
      : (typeof input.planText === 'string' ? input.planText : '');
    if (!planText && planPath) {
      const diskP = typeof pgState.resolvePlanDiskPath === 'function'
        ? pgState.resolvePlanDiskPath(planPath, workspaceRoot)
        : (path.isAbsolute(planPath) ? planPath : path.resolve(workspaceRoot || '.', planPath));
      if (diskP && fs.existsSync(diskP)) {
        try { planText = fs.readFileSync(diskP, 'utf8'); } catch (_) {}
      }
    }

    const profile = planObj.executor_profile || input.executorProfile || 'hydrogen';
    const parsed = parsePlanMarkdownLightweight(planText, profile);
    const dbPath = getPlansDbPath(opts.dbPath);
    const viewPath = opts.viewPath || resolveSiblingPlanViewPath(planPath, workspaceRoot, dbPath);
    const waveProgram = stateObj.wave_program || input.wave_program || null;
    const activeWaveNum = Number(planObj.wave_num || (waveProgram && waveProgram.active_wave) || input.waveNum || 1) || 1;
    const feature = stateObj.active_feature || input.feature || 'Untitled Blueprint';
    const planNonce = stateObj.plan_nonce || planObj.plan_nonce || input.planNonce || null;
    const planVersion = planObj.plan_version || parsed.planVersion || '4.2';
    const workingTreeHash = stateObj.working_tree_hash || planObj.working_tree_hash || null;
    const workflowPhase = stateObj.workflow_phase || 'CCPLAN_PASSED';
    const compiledPatches = Array.isArray(planObj.compiled_patches)
      ? planObj.compiled_patches
      : (Array.isArray(input.compiledPatches) ? input.compiledPatches : []);

    let stepCount = 0;
    let opCount = 0;
    let depCount = 0;
    let companionCount = 0;
    let blobCount = 0;
    let snapshotCount = 0;

    const irOpsByStep = normaliseIrOpsInput(opts.irOps || planObj.ir_ops || input.irOps);
    const mergedDepsByStep = new Map();
    const mergeDepsMap = (m) => {
      if (!(m instanceof Map)) return;
      for (const [sNum, deps] of m.entries()) {
        if (!mergedDepsByStep.has(sNum)) mergedDepsByStep.set(sNum, []);
        const target = mergedDepsByStep.get(sNum);
        for (const d of deps) {
          if (!target.includes(d)) target.push(d);
        }
      }
    };
    mergeDepsMap(parsed.depsByStep);
    mergeDepsMap(normaliseStepDepsInput(planObj.step_deps));
    mergeDepsMap(normaliseStepDepsInput(input.stepDeps));
    mergeDepsMap(normaliseStepDepsInput(opts.stepDeps));

    const hasReceiptRequirement = (flags) => {
      if (!flags) return false;
      if (typeof flags === 'object') {
        return Boolean(flags.auto_verify === true || flags.require_verified_receipt === true);
      }
      return /\b(?:auto_verify|require_verified_receipt)\s*[:=]\s*true\b/i.test(String(flags));
    };

    const runSync = () => {
      const { programId, wsHash, nowIso } = upsertProgramStub(db, workspaceRoot, {
        feature,
        plan_path: planPath,
        plan_view_path: viewPath || null,
        plan_nonce: planNonce,
        plan_version: planVersion,
        executor_profile: profile,
        working_tree_hash: workingTreeHash,
        workflow_phase: workflowPhase,
        active_wave: activeWaveNum,
        created_at: planObj.created_at
      });

      const insBlob = db.prepare(`
        INSERT OR IGNORE INTO ir_blobs (blob_hash, encoding, raw_bytes, payload, created_at)
        VALUES (?, 'zlib', ?, ?, ?)
      `);
      const patchMetaByStepOp = new Map();
      const patchMetaByStepFile = new Map();
      for (const p of compiledPatches) {
        if (!p || typeof p !== 'object') continue;
        const pStepNum = Number(p.stepNum) || 1;
        const pJson = Buffer.from(JSON.stringify(p), 'utf8');
        const blobHash = crypto.createHash('sha256').update(pJson).digest('hex');
        const compressed = zlib.deflateSync(pJson);
        insBlob.run(blobHash, pJson.length, compressed, nowIso);
        blobCount++;
        const sliceSha = p.expectedSha256 || (typeof p.targetSlice === 'string'
          ? crypto.createHash('sha256').update(p.targetSlice, 'utf8').digest('hex').slice(0, 12)
          : null);
        const metaObj = { expectedSha256: sliceSha, patchBlobHash: blobHash };
        if (p.opId) {
          patchMetaByStepOp.set(`${pStepNum}:${String(p.opId).toUpperCase()}`, metaObj);
        }
        if (p.relFile) {
          const normRel = String(p.relFile).replace(/\\/g, '/').toLowerCase();
          if (!patchMetaByStepFile.has(`${pStepNum}:${normRel}`)) {
            patchMetaByStepFile.set(`${pStepNum}:${normRel}`, metaObj);
          }
        }
      }

      const waveEntries = new Map();
      const existingWaves = db.prepare('SELECT * FROM waves WHERE program_id = ?').all(programId);
      for (const ew of existingWaves) {
        const wn = Number(ew.wave_num);
        if (!Number.isFinite(wn)) continue;
        waveEntries.set(wn, {
          wave_num: wn,
          label: ew.label || `Wave ${wn}`,
          status: ew.status || 'PENDING',
          remediation_pass_count: Number(ew.remediation_pass_count) || 0,
          plan_path: ew.plan_path || null,
          plan_nonce: ew.plan_nonce || null,
          conversation_id: ew.conversation_id || null
        });
      }
      if (waveProgram && Array.isArray(waveProgram.waves)) {
        for (const w of waveProgram.waves) {
          if (!w || !Number.isFinite(Number(w.wave_num))) continue;
          const wn = Math.max(1, parseInt(w.wave_num, 10));
          const prev = waveEntries.get(wn) || {};
          waveEntries.set(wn, {
            wave_num: wn,
            label: sanitiseAscii(w.label || prev.label || `Wave ${wn}`),
            status: String(w.status || prev.status || 'PENDING').toUpperCase(),
            remediation_pass_count: Number.isFinite(Number(w.remediation_pass_count)) ? Number(w.remediation_pass_count) : (prev.remediation_pass_count || 0),
            plan_path: w.plan_path || prev.plan_path || null,
            plan_nonce: w.plan_nonce || prev.plan_nonce || null,
            conversation_id: w.conversation_id || prev.conversation_id || null
          });
        }
      }
      const prevActive = waveEntries.get(activeWaveNum) || {};
      const derivedActiveStatus = workflowPhase === 'XPLAN_REMEDIATE'
        ? 'REMEDIATING'
        : (workflowPhase === 'XPLAN_PASSED'
          ? 'XPLAN_PASSED'
          : (workflowPhase === 'AWAITING_XPLAN'
            ? 'EXECUTED_UNAUDITED'
            : (String(prevActive.status || '').toUpperCase() === 'REMEDIATING' ? 'REMEDIATING' : 'ACTIVE')));
      waveEntries.set(activeWaveNum, {
        wave_num: activeWaveNum,
        label: sanitiseAscii(feature || prevActive.label || `Wave ${activeWaveNum}`),
        status: derivedActiveStatus,
        remediation_pass_count: prevActive.remediation_pass_count || 0,
        plan_path: planPath || prevActive.plan_path || null,
        plan_nonce: planNonce || prevActive.plan_nonce || null,
        conversation_id: stateObj.owner_conversation_id || prevActive.conversation_id || null
      });

      const insWave = db.prepare(`
        INSERT INTO waves (wave_id, program_id, wave_num, label, status, remediation_pass_count, plan_path, plan_nonce, conversation_id, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(program_id, wave_num) DO UPDATE SET
          label = excluded.label,
          status = excluded.status,
          remediation_pass_count = excluded.remediation_pass_count,
          plan_path = COALESCE(excluded.plan_path, waves.plan_path),
          plan_nonce = COALESCE(excluded.plan_nonce, waves.plan_nonce),
          conversation_id = COALESCE(excluded.conversation_id, waves.conversation_id),
          updated_at = excluded.updated_at
      `);
      for (const w of Array.from(waveEntries.values()).sort((a, b) => a.wave_num - b.wave_num)) {
        const wId = `${programId}:W${w.wave_num}`;
        insWave.run(wId, programId, w.wave_num, w.label, w.status, w.remediation_pass_count, w.plan_path, w.plan_nonce, w.conversation_id, nowIso);
      }

      const activeWaveId = `${programId}:W${activeWaveNum}`;
      // Preserve prior waves; rebuild only active wave steps & ops and clear stale slice_cache for newly synced plans
      db.prepare('DELETE FROM slice_cache WHERE program_id = ?').run(programId);
      db.prepare('DELETE FROM steps WHERE wave_id = ?').run(activeWaveId);
      const completedMap = new Map();
      for (const cs of (Array.isArray(stateObj.completed_steps) ? stateObj.completed_steps : [])) {
        if (cs && Number.isFinite(Number(cs.step))) {
          completedMap.set(Number(cs.step), cs);
        }
      }

      const plannedStepsArr = Array.isArray(planObj.steps) ? planObj.steps : [];
      const maxIrStep = irOpsByStep.size > 0 ? Math.max(...Array.from(irOpsByStep.keys())) : 0;
      const maxDepStep = mergedDepsByStep.size > 0 ? Math.max(...Array.from(mergedDepsByStep.keys())) : 0;
      const totalSteps = Math.max(plannedStepsArr.length, parsed.stepsMeta.size, parsed.opsByStep.size, maxIrStep, maxDepStep);
      const insStep = db.prepare(`
        INSERT INTO steps (
          step_id, wave_id, program_id, step_num, title, model_tier, status,
          require_receipt, tree_hash_after, verify_cmd, fast_verify_cmd, contract_text,
          assert_text, probe_text, hygiene_text, sweep_text, complete_flags_json,
          is_stale, stale_reason, summary, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)
      `);
      const insOp = db.prepare(`
        INSERT INTO ops (
          op_id, step_id, program_id, op_code, verb, target_file, start_line, end_line,
          anchor_text, spec_text, expected_sha256, patch_blob_hash, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insComp = db.prepare(`
        INSERT OR IGNORE INTO step_companions (companion_id, step_id, program_id, companion_file, companion_kind, source_file)
        VALUES (?, ?, ?, ?, ?, ?)
      `);

      const insertedOps = [];
      for (let sNum = 1; sNum <= totalSteps; sNum++) {
        const stepId = `${activeWaveId}:S${sNum}`;
        const meta = parsed.stepsMeta.get(sNum) || {};
        const stepLineText = plannedStepsArr[sNum - 1] || '';
        const modelM = String(stepLineText).match(/\bMODEL:\s*([A-Z_]+)/i);
        const titleM = String(stepLineText).match(/\bTITLE:\s*(.+?)(?=\s*\||$)/i);
        const modelTier = meta.modelTier || (modelM ? modelM[1].toUpperCase() : (profile === 'neon_high' ? 'NEON_HIGH' : 'HYDROGEN_HIGH'));
        const title = sanitiseAscii(meta.title || (titleM ? titleM[1].trim() : (stepLineText || `Step ${sNum}`))).slice(0, 320);

        const doneRec = completedMap.get(sNum);
        const stepStatus = doneRec
          ? (String(doneRec.status || 'COMPLETED').toUpperCase() === 'FAILED' ? 'FAILED' : 'COMPLETED')
          : 'PENDING';

        const verifyCmd = (planObj.verify_cmd_by_step && planObj.verify_cmd_by_step[sNum]) || parsed.verifyByStep.get(sNum) || null;
        const fastVerifyCmd = (planObj.step_fast_verify && planObj.step_fast_verify[sNum]) || parsed.fastVerifyByStep.get(sNum) || null;
        const contractText = (planObj.step_contracts && planObj.step_contracts[sNum]) || parsed.contractByStep.get(sNum) || null;
        const assertText = (planObj.step_asserts && planObj.step_asserts[sNum]) || parsed.assertByStep.get(sNum) || null;
        const probeArr = (planObj.step_probes && planObj.step_probes[sNum]) || null;
        const probeText = Array.isArray(probeArr) ? probeArr.join(' | ') : (parsed.probeByStep.get(sNum) || null);
        const hygieneArr = (planObj.step_hygiene && planObj.step_hygiene[sNum]) || null;
        const hygieneText = Array.isArray(hygieneArr)
          ? hygieneArr.map(h => (h && h.raw) || String(h || '')).filter(Boolean).join(' | ')
          : (parsed.hygieneByStep.get(sNum) || null);
        const sweepArr = (planObj.step_sweeps && planObj.step_sweeps[sNum]) || null;
        const sweepText = Array.isArray(sweepArr)
          ? sweepArr.map(sw => (sw && sw.raw) || String(sw || '')).filter(Boolean).join(' | ')
          : (parsed.sweepByStep.get(sNum) || null);
        const completeFlags = (planObj.step_complete_flags && planObj.step_complete_flags[sNum]) || parsed.completeByStep.get(sNum) || null;
        const requireReceipt = (verifyCmd && hasReceiptRequirement(completeFlags)) ? 1 : 0;
        const treeHashAfter = (doneRec && doneRec.working_tree_hash) || null;

        insStep.run(
          stepId,
          activeWaveId,
          programId,
          sNum,
          title,
          modelTier,
          stepStatus,
          requireReceipt,
          treeHashAfter,
          verifyCmd ? sanitiseAscii(verifyCmd) : null,
          fastVerifyCmd ? sanitiseAscii(fastVerifyCmd) : null,
          contractText ? sanitiseAscii(contractText) : null,
          assertText ? sanitiseAscii(assertText) : null,
          probeText ? sanitiseAscii(probeText) : null,
          hygieneText ? sanitiseAscii(hygieneText) : null,
          sweepText ? sanitiseAscii(sweepText) : null,
          completeFlags ? JSON.stringify(completeFlags) : null,
          doneRec && doneRec.summary ? sanitiseAscii(doneRec.summary) : null,
          doneRec && doneRec.completed_at ? doneRec.completed_at : null
        );
        stepCount++;

        let opsList = parsed.opsByStep.get(sNum) || [];
        if (opsList.length === 0 && irOpsByStep.has(sNum)) {
          opsList = irOpsByStep.get(sNum);
        }
        if (opsList.length === 0 && planObj.anir_ops_by_step && Array.isArray(planObj.anir_ops_by_step[sNum])) {
          opsList = planObj.anir_ops_by_step[sNum].map(parseOpMeta).filter(Boolean);
        }
        const seenOpIds = new Set();
        for (let oi = 0; oi < opsList.length; oi++) {
          const op = opsList[oi];
          let opCode = op.opCode || `OP_${sNum}.${oi + 1}`;
          let opId = `${stepId}:${opCode}`;
          if (seenOpIds.has(opId)) opId = `${opId}#${oi + 1}`;
          seenOpIds.add(opId);
          const normOpFile = String(op.targetFile || '').replace(/\\/g, '/').toLowerCase();
          const patchMeta = patchMetaByStepOp.get(`${sNum}:${opCode.toUpperCase()}`) ||
            patchMetaByStepFile.get(`${sNum}:${normOpFile}`) || null;
          const opExpectedSha = op.expectedSha256 || (patchMeta && patchMeta.expectedSha256) || null;
          const patchBlobHash = (patchMeta && patchMeta.patchBlobHash) || null;
          insOp.run(
            opId,
            stepId,
            programId,
            opCode,
            op.verb || 'EDIT',
            op.targetFile,
            op.startLine || null,
            op.endLine || null,
            op.anchorText ? sanitiseAscii(op.anchorText) : null,
            op.specText ? sanitiseAscii(op.specText) : null,
            opExpectedSha,
            patchBlobHash,
            stepStatus
          );
          insertedOps.push({ opId, stepNum: sNum, targetFile: op.targetFile, specText: op.specText || '' });
          opCount++;
        }

        const stepCmds = (planObj.step_cmds && planObj.step_cmds[sNum]) || parsed.cmdsByStep.get(sNum) || [];
        const comps = collectCompanionsForStep(opsList, stepCmds);
        for (const c of comps) {
          const compId = `${stepId}:${crypto.createHash('sha1').update(c.companionFile.toLowerCase()).digest('hex').slice(0, 10)}`;
          insComp.run(compId, stepId, programId, c.companionFile, c.companionKind, c.sourceFile);
          companionCount++;
        }
      }

      const insDep = db.prepare('INSERT OR IGNORE INTO step_deps (step_id, depends_on_step_id) VALUES (?, ?)');
      for (const [sNum, depNums] of mergedDepsByStep.entries()) {
        if (sNum < 1 || sNum > totalSteps) continue;
        const stepId = `${activeWaveId}:S${sNum}`;
        for (const depNum of depNums) {
          if (depNum < 1 || depNum > totalSteps || depNum === sNum) continue;
          const depStepId = `${activeWaveId}:S${depNum}`;
          const depRes = insDep.run(stepId, depStepId);
          depCount += Number(depRes && depRes.changes) || 0;
        }
      }

      if (Array.isArray(opts.openDefects) && opts.openDefects.length > 0) {
        syncDefectsToSqlite(workspaceRoot, opts.openDefects, { db, feature });
      }

      // Auto-link any OPEN defects matching op target_file, step_num, or defect_id in op spec
      const openDefRows = db.prepare("SELECT defect_id, step_num, target_file, summary FROM defects WHERE workspace_hash = ? AND status = 'OPEN'").all(wsHash);
      for (const dRow of openDefRows) {
        const dFile = dRow.target_file ? String(dRow.target_file).replace(/\\/g, '/').toLowerCase() : '';
        const matchOp = insertedOps.find(op =>
          op.specText.includes(dRow.defect_id) ||
          (dFile && op.targetFile.toLowerCase() === dFile) ||
          (dRow.step_num != null && Number(dRow.step_num) === op.stepNum)
        );
        if (matchOp) {
          db.prepare('UPDATE defects SET remediation_op_id = ? WHERE defect_id = ?').run(matchOp.opId, dRow.defect_id);
        }
      }

      const snapRow = db.prepare('SELECT COUNT(*) AS cnt FROM op_snapshots WHERE program_id = ?').get(programId);
      snapshotCount = snapRow ? Number(snapRow.cnt) : 0;
    };

    if (localDb) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        runSync();
        db.exec('COMMIT;');
      } catch (txErr) {
        try { db.exec('ROLLBACK;'); } catch (_) {}
        throw txErr;
      }
    } else {
      runSync();
    }

    const defectCount = countOpenDefectsInSqlite(workspaceRoot, { db });
    return {
      ok: true,
      available: true,
      dbPath,
      viewPath,
      programId: computeProgramId(workspaceRoot),
      waveNum: activeWaveNum,
      stepCount,
      opCount,
      depCount,
      companionCount,
      blobCount,
      snapshotCount,
      defectCount
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function renderPlanViewMarkdown(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: false, available: false, viewPath: '' };
  try {
    const programId = computeProgramId(workspaceRoot);
    const prog = db.prepare('SELECT * FROM programs WHERE program_id = ?').get(programId);
    if (!prog) return { ok: false, available: true, viewPath: '', reason: 'PROGRAM_NOT_FOUND' };

    const waves = db.prepare('SELECT * FROM waves WHERE program_id = ? ORDER BY wave_num ASC').all(programId);
    const steps = db.prepare('SELECT * FROM steps WHERE program_id = ? ORDER BY step_num ASC').all(programId);
    const ops = db.prepare('SELECT * FROM ops WHERE program_id = ? ORDER BY op_code ASC').all(programId);
    const comps = db.prepare('SELECT * FROM step_companions WHERE program_id = ?').all(programId);
    let stepDepsRows = [];
    try {
      stepDepsRows = db.prepare(`
        SELECT d.step_id, s_dep.step_num AS dep_step_num
        FROM step_deps d
        JOIN steps s ON s.step_id = d.step_id
        JOIN steps s_dep ON s_dep.step_id = d.depends_on_step_id
        WHERE s.program_id = ?
        ORDER BY s_dep.step_num ASC
      `).all(programId);
    } catch (_) {
      stepDepsRows = [];
    }
    const openDefs = db.prepare("SELECT * FROM defects WHERE program_id = ? AND status = 'OPEN' ORDER BY severity ASC, defect_id ASC").all(programId);
    const receipts = db.prepare('SELECT * FROM receipts WHERE program_id = ? ORDER BY step_num ASC, created_at ASC').all(programId);

    const opsByStepId = new Map();
    for (const o of ops) {
      if (!opsByStepId.has(o.step_id)) opsByStepId.set(o.step_id, []);
      opsByStepId.get(o.step_id).push(o);
    }
    const compByStepId = new Map();
    for (const c of comps) {
      if (!compByStepId.has(c.step_id)) compByStepId.set(c.step_id, []);
      compByStepId.get(c.step_id).push(c);
    }
    const depsByStepId = new Map();
    for (const dep of stepDepsRows) {
      if (!depsByStepId.has(dep.step_id)) depsByStepId.set(dep.step_id, []);
      depsByStepId.get(dep.step_id).push(`S${dep.dep_step_num}`);
    }

    const lines = [
      '<!-- READ-ONLY GENERATED VIEW FROM SQLITE plans.db (DO NOT EDIT DIRECTLY) -->',
      `# Plan View: ${prog.feature}`,
      '',
      `- **Program ID**: \`${prog.program_id}\``,
      `- **Profile**: \`${prog.executor_profile}\` | **Version**: \`${prog.plan_version}\` | **Phase**: \`${prog.workflow_phase}\``,
      `- **Active Wave**: W${prog.active_wave} | **Nonce**: \`${prog.plan_nonce || 'none'}\` | **Tree**: \`${prog.working_tree_hash || 'untracked'}\``,
      ''
    ];

    if (waves.length > 0) {
      lines.push('## Waves', '', '| Wave | Status | Remediations | Label |', '| :--- | :--- | :---: | :--- |');
      for (const w of waves) {
        lines.push(`| W${w.wave_num} | ${w.status} | ${w.remediation_pass_count} | ${String(w.label).replace(/\|/g, '/')} |`);
      }
      lines.push('');
    }

    lines.push('## Steps & Operations', '', '| Step | Model | Status | Deps | Targets | Companions | Verify |', '| :---: | :--- | :--- | :--- | :--- | :--- | :--- |');
    for (const s of steps) {
      const sOps = opsByStepId.get(s.step_id) || [];
      const sComps = compByStepId.get(s.step_id) || [];
      const sDeps = depsByStepId.get(s.step_id) || [];
      const isStale = Number(s.is_stale || 0) === 1;
      const statusLabel = isStale
        ? `${s.status} [STALE${s.stale_reason ? `: ${sanitiseAscii(s.stale_reason).replace(/\|/g, '/')}` : ''}]`
        : s.status;
      const depsLabel = sDeps.length > 0 ? sDeps.join(', ') : '-';
      const targets = sOps.map(o => `${o.op_code}:${o.verb}:${o.target_file}`).join(', ') || '-';
      const compNames = sComps.map(c => c.companion_file).join(', ') || '-';
      const vCmd = s.verify_cmd ? `\`${String(s.verify_cmd).replace(/\|/g, '\\|').slice(0, 80)}\`` : '-';
      lines.push(`| S${s.step_num} | ${s.model_tier} | ${statusLabel} | ${depsLabel} | ${targets} | ${compNames} | ${vCmd} |`);
    }
    lines.push('');

    lines.push(`## Open Defects (${openDefs.length})`, '');
    if (openDefs.length === 0) {
      lines.push('None.', '');
    } else {
      for (const d of openDefs) {
        lines.push(`- \`${d.defect_id}\` [${d.severity}] ${d.summary}${d.remediation_op_id ? ` (remediation: \`${d.remediation_op_id}\`)` : ''}`);
      }
      lines.push('');
    }

    if (receipts.length > 0) {
      lines.push(`## Verification Receipts (${receipts.length})`, '');
      for (const r of receipts) {
        lines.push(`- Step ${r.step_num}: \`${r.status}\` | passed=${r.passed_count} | tree=\`${r.working_tree_hash || 'none'}\` | sig=\`${r.receipt_sig || 'none'}\``);
      }
      lines.push('');
    }

    const asciiContent = sanitiseAscii(lines.join('\n'));
    const viewPath = opts.viewPath || prog.plan_view_path || resolveSiblingPlanViewPath(prog.plan_path, workspaceRoot, getPlansDbPath(opts.dbPath));
    if (viewPath && opts.writeFile !== false) {
      fs.mkdirSync(path.dirname(viewPath), { recursive: true });
      fs.writeFileSync(viewPath, asciiContent, { encoding: 'utf8' });
    }
    return { ok: true, available: true, viewPath, bytes: Buffer.byteLength(asciiContent, 'utf8'), content: asciiContent };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function getStepMicroPayload(workspaceRoot, stepNum, opts = {}) {
  const sNum = Math.max(1, parseInt(stepNum, 10) || 1);
  const maxBytes = Number.isFinite(Number(opts.maxBytes)) && Number(opts.maxBytes) > 0
    ? Math.floor(Number(opts.maxBytes))
    : 2400;
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });

  const formatMicro = (payload) => {
    const opsSummary = payload.ops.length > 0
      ? payload.ops.map(o => `${o.opId}:${o.verb}:${o.targetFile}${o.startLine ? `#L${o.startLine}${o.endLine ? `-${o.endLine}` : ''}` : ''}`).join('; ')
      : 'NONE';
    const shaGuardsList = payload.ops
      .filter(o => o && o.expectedSha256)
      .map(o => `${o.opId}:${o.targetFile}=${o.expectedSha256}`);
    const shaGuardsSummary = shaGuardsList.length > 0 ? shaGuardsList.join('; ') : 'NONE';
    const contractVal = payload.contractText ? sanitiseAscii(payload.contractText) : 'NONE';
    const assertVal = payload.assertText ? sanitiseAscii(payload.assertText) : 'NONE';
    const hygieneVal = payload.hygieneText ? sanitiseAscii(payload.hygieneText) : 'NONE';
    const compSummary = payload.companions.length > 0 ? payload.companions.join('; ') : 'NONE';
    const defSummary = payload.openDefects.length > 0
      ? payload.openDefects.map(d => `${d.id}(${d.severity})`).join(', ')
      : 'NONE';
    const vText = payload.verifyCmd ? sanitiseAscii(payload.verifyCmd) : 'NONE';
    const titleVal = sanitiseAscii(payload.title || `Step ${sNum}`);
    const depsVal = Array.isArray(payload.deps) && payload.deps.length > 0 ? payload.deps.join(', ') : 'NONE';
    const staleVal = payload.isStale
      ? `YES${payload.staleReason ? ` (${sanitiseAscii(payload.staleReason)})` : ''}`
      : 'NO';

    const buildLines = (t, dp, stFlag, o, sg, c, a, h, cp, v, df) => [
      `[STEP_MICRO S${sNum} | MODEL:${payload.modelTier} | STATUS:${payload.status} | SRC:${payload.source}]`,
      `[TITLE: ${t}]`,
      `[DEPS: ${dp}]`,
      `[STALE: ${stFlag}]`,
      `[OPS: ${o}]`,
      `[SHA_GUARDS: ${sg}]`,
      `[CONTRACT: ${c}]`,
      `[ASSERT: ${a}]`,
      `[HYGIENE: ${h}]`,
      `[COMPANIONS: ${cp}]`,
      `[VERIFY: ${v}]`,
      `[OPEN_DEFECTS: ${df}]`
    ].join('\n');

    let text = buildLines(titleVal, depsVal, staleVal, opsSummary, shaGuardsSummary, contractVal, assertVal, hygieneVal, compSummary, vText, defSummary);
    if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
      return text;
    }
    const fields = { t: titleVal, dp: depsVal, st: staleVal, o: opsSummary, sg: shaGuardsSummary, c: contractVal, a: assertVal, h: hygieneVal, cp: compSummary, v: vText, df: defSummary };
    const trimOrder = ['t', 'st', 'dp', 'h', 'cp', 'c', 'a', 'o', 'sg', 'v', 'df'];
    for (const k of trimOrder) {
      const over = Buffer.byteLength(text, 'utf8') - maxBytes;
      if (over <= 0) break;
      if (fields[k].length > 64) {
        const targetLen = Math.max(48, fields[k].length - over - 3);
        fields[k] = `${fields[k].slice(0, targetLen)}...`;
        text = buildLines(fields.t, fields.dp, fields.st, fields.o, fields.sg, fields.c, fields.a, fields.h, fields.cp, fields.v, fields.df);
      }
    }
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      text = text.slice(0, Math.max(0, maxBytes));
    }
    return text;
  };

  try {
    if (db) {
      const programId = computeProgramId(workspaceRoot);
      const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
      const activeWave = prog ? Number(prog.active_wave || 1) : 1;
      const targetWave = Number.isFinite(Number(opts.waveNum))
        ? Math.max(1, parseInt(opts.waveNum, 10) || 1)
        : activeWave;
      const stepRow = db.prepare(`
        SELECT s.* FROM steps s
        JOIN waves w ON w.wave_id = s.wave_id
        WHERE s.program_id = ? AND w.wave_num = ? AND s.step_num = ?
        LIMIT 1
      `).get(programId, targetWave, sNum);

      if (stepRow) {
        const opsRows = db.prepare('SELECT * FROM ops WHERE step_id = ? ORDER BY op_code ASC').all(stepRow.step_id);
        const compRows = db.prepare('SELECT companion_file, companion_kind FROM step_companions WHERE step_id = ? ORDER BY companion_file ASC').all(stepRow.step_id);
        let depRows = [];
        try {
          depRows = db.prepare(`
            SELECT s2.step_num FROM step_deps d
            JOIN steps s2 ON s2.step_id = d.depends_on_step_id
            WHERE d.step_id = ?
            ORDER BY s2.step_num ASC
          `).all(stepRow.step_id);
        } catch (_) {
          depRows = [];
        }
        const defectRows = db.prepare(`
          SELECT defect_id, severity, summary, remediation_op_id
          FROM defects
          WHERE program_id = ? AND status = 'OPEN'
          ORDER BY severity ASC, defect_id ASC
          LIMIT 5
        `).all(programId);

        const payload = {
          ok: true,
          source: 'sqlite',
          stepNum: sNum,
          title: stepRow.title,
          modelTier: stepRow.model_tier,
          status: stepRow.status,
          isStale: Number(stepRow.is_stale || 0) === 1,
          staleReason: stepRow.stale_reason || null,
          deps: depRows.map(r => `S${r.step_num}`),
          ops: opsRows.map(o => ({
            opId: o.op_code,
            verb: o.verb,
            targetFile: o.target_file,
            startLine: o.start_line,
            endLine: o.end_line,
            anchor: o.anchor_text,
            spec: o.spec_text,
            expectedSha256: o.expected_sha256 || null,
            patchBlobHash: o.patch_blob_hash || null
          })),
          companions: compRows.map(c => c.companion_file),
          contractText: stepRow.contract_text || null,
          assertText: stepRow.assert_text || null,
          hygieneText: stepRow.hygiene_text || null,
          verifyCmd: stepRow.verify_cmd || stepRow.fast_verify_cmd || null,
          openDefects: defectRows.map(d => ({
            id: d.defect_id,
            severity: d.severity,
            summary: d.summary,
            remediationOpId: d.remediation_op_id
          }))
        };
        payload.anirText = formatMicro(payload);
        return payload;
      }
    }
  } catch (_) {
    // Fallback to state object below
  } finally {
    if (localDb && db) closePlansDb(db);
  }

  const st = opts.state || null;
  const plan = st && st.plan ? st.plan : null;
  if (!plan || !Array.isArray(plan.steps) || plan.steps.length < sNum) {
    return { ok: false, source: 'none', stepNum: sNum, ops: [], companions: [], verifyCmd: null, openDefects: [], anirText: `[STEP_MICRO S${sNum} | STATUS:NOT_FOUND]` };
  }
  const rawStep = String(plan.steps[sNum - 1] || '');
  const rawOps = (plan.anir_ops_by_step && plan.anir_ops_by_step[sNum]) || [];
  const parsedOps = rawOps.map(parseOpMeta).filter(Boolean).map((o, idx) => ({
    opId: o.opCode || `OP_${sNum}.${idx + 1}`,
    verb: o.verb,
    targetFile: o.targetFile,
    startLine: o.startLine,
    endLine: o.endLine,
    anchor: o.anchorText,
    spec: o.specText,
    expectedSha256: o.expectedSha256 || null
  }));
  const rawCmds = (plan.step_cmds && plan.step_cmds[sNum]) || [];
  const comps = collectCompanionsForStep(parsedOps, rawCmds).map(c => c.companionFile);
  const doneEntry = Array.isArray(st.completed_steps) ? st.completed_steps.find(c => c && Number(c.step) === sNum) : null;
  const hygRaw = (plan.step_hygiene && plan.step_hygiene[sNum]) || null;
  const hygieneText = Array.isArray(hygRaw)
    ? hygRaw.map(h => (h && h.raw) || String(h || '')).filter(Boolean).join(' | ')
    : (hygRaw || null);
  const fallbackDeps = (plan.step_deps && Array.isArray(plan.step_deps[sNum]))
    ? plan.step_deps[sNum].map(d => `S${String(d).replace(/^S/i, '')}`)
    : [];
  const payload = {
    ok: true,
    source: 'state_fallback',
    stepNum: sNum,
    title: rawStep,
    modelTier: st.next_step === sNum && st.next_step_model ? st.next_step_model : (plan.executor_profile === 'neon_high' ? 'NEON_HIGH' : 'HYDROGEN_HIGH'),
    status: doneEntry ? String(doneEntry.status || 'COMPLETED').toUpperCase() : 'PENDING',
    isStale: false,
    staleReason: null,
    deps: fallbackDeps,
    ops: parsedOps,
    companions: comps,
    contractText: (plan.step_contracts && plan.step_contracts[sNum]) || null,
    assertText: (plan.step_asserts && plan.step_asserts[sNum]) || null,
    hygieneText,
    verifyCmd: (plan.verify_cmd_by_step && plan.verify_cmd_by_step[sNum]) || plan.verify_cmd || null,
    openDefects: Array.isArray(opts.openDefects) ? opts.openDefects.map(d => ({ id: d.id || d.defect_id, severity: d.severity || 'P1', summary: d.summary || '' })) : []
  };
  payload.anirText = formatMicro(payload);
  return payload;
}

function markStepStatusInSqlite(workspaceRoot, stepNum, status, meta = {}, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false };
  try {
    const programId = computeProgramId(workspaceRoot);
    const sNum = Math.max(1, parseInt(stepNum, 10) || 1);
    const normStatus = String(status || 'COMPLETED').toUpperCase();
    const nowIso = meta.completed_at || new Date().toISOString();
    const treeHashAfter = meta.tree_hash_after || meta.treeHashAfter || null;
    const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
    const activeWave = prog ? Number(prog.active_wave || 1) : 1;
    const targetWave = Number.isFinite(Number(opts.waveNum))
      ? Math.max(1, parseInt(opts.waveNum, 10) || 1)
      : activeWave;
    const stepRow = db.prepare(`
      SELECT s.step_id FROM steps s
      JOIN waves w ON w.wave_id = s.wave_id
      WHERE s.program_id = ? AND w.wave_num = ? AND s.step_num = ?
      LIMIT 1
    `).get(programId, targetWave, sNum);
    if (!stepRow) return { ok: true, available: true, updated: 0 };
    const info = db.prepare(`
      UPDATE steps
      SET status = ?,
          summary = COALESCE(?, summary),
          is_stale = CASE WHEN ? = 1 THEN is_stale ELSE 0 END,
          stale_reason = CASE WHEN ? = 1 THEN stale_reason ELSE NULL END,
          tree_hash_after = CASE WHEN ? = 'PENDING' THEN NULL ELSE COALESCE(?, tree_hash_after) END,
          completed_at = ?
      WHERE step_id = ?
    `).run(
      normStatus,
      meta.summary ? sanitiseAscii(meta.summary) : null,
      opts.preserveStale ? 1 : 0,
      opts.preserveStale ? 1 : 0,
      normStatus,
      treeHashAfter,
      normStatus === 'PENDING' ? null : nowIso,
      stepRow.step_id
    );
    db.prepare('UPDATE ops SET status = ? WHERE step_id = ?').run(normStatus, stepRow.step_id);
    return { ok: true, available: true, updated: info.changes };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function markWaveStatusInSqlite(workspaceRoot, waveNum, status, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false };
  try {
    const programId = computeProgramId(workspaceRoot);
    const wNum = Math.max(1, parseInt(waveNum, 10) || 1);
    const normStatus = String(status || 'ACTIVE').toUpperCase();
    const nowIso = new Date().toISOString();
    const remInc = opts.incrementRemediation ? 1 : 0;
    const info = db.prepare(`
      UPDATE waves
      SET status = ?,
          remediation_pass_count = remediation_pass_count + ?,
          updated_at = ?
      WHERE program_id = ? AND wave_num = ?
    `).run(normStatus, remInc, nowIso, programId, wNum);
    return { ok: true, available: true, waveNum: wNum, status: normStatus, updated: info.changes };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function captureStepSnapshotsToSqlite(workspaceRoot, stepNum, targetFiles = [], opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, captured: 0 };
  try {
    const sNum = Math.max(1, parseInt(stepNum, 10) || 1);
    const wsAbs = path.resolve(workspaceRoot || '.');
    const { programId, nowIso } = upsertProgramStub(db, workspaceRoot, { feature: opts.feature });
    const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
    const activeWave = prog ? Number(prog.active_wave || 1) : 1;
    const targetWave = Number.isFinite(Number(opts.waveNum))
      ? Math.max(1, parseInt(opts.waveNum, 10) || 1)
      : activeWave;
    const stepRow = db.prepare(`
      SELECT s.step_id FROM steps s
      JOIN waves w ON w.wave_id = s.wave_id
      WHERE s.program_id = ? AND w.wave_num = ? AND s.step_num = ?
      LIMIT 1
    `).get(programId, targetWave, sNum);
    const stepId = stepRow ? stepRow.step_id : null;

    const relList = [];
    const seenRel = new Set();
    const addRel = (rawF) => {
      if (!rawF) return;
      const absF = path.isAbsolute(String(rawF)) ? path.resolve(String(rawF)) : path.resolve(wsAbs, String(rawF));
      const rel = path.relative(wsAbs, absF).replace(/\\/g, '/');
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
      const k = rel.toLowerCase();
      if (seenRel.has(k)) return;
      seenRel.add(k);
      relList.push(rel);
    };

    if (Array.isArray(targetFiles)) {
      for (const f of targetFiles) addRel(f);
    }
    if (relList.length === 0 && stepId) {
      const opTargets = db.prepare('SELECT target_file FROM ops WHERE step_id = ?').all(stepId);
      for (const r of opTargets) addRel(r.target_file);
      const compTargets = db.prepare('SELECT companion_file FROM step_companions WHERE step_id = ?').all(stepId);
      for (const r of compTargets) addRel(r.companion_file);
    }

    const insBlob = db.prepare(`
      INSERT OR IGNORE INTO ir_blobs (blob_hash, encoding, raw_bytes, payload, created_at)
      VALUES (?, 'zlib', ?, ?, ?)
    `);
    const insSnap = opts.preserveExisting === true
      ? db.prepare(`
          INSERT OR IGNORE INTO op_snapshots (snapshot_id, program_id, wave_num, step_id, step_num, target_file, existed, content_sha256, blob_hash, captured_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
      : db.prepare(`
          INSERT INTO op_snapshots (snapshot_id, program_id, wave_num, step_id, step_num, target_file, existed, content_sha256, blob_hash, captured_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(program_id, wave_num, step_num, target_file) DO UPDATE SET
            step_id = COALESCE(excluded.step_id, op_snapshots.step_id),
            existed = excluded.existed,
            content_sha256 = excluded.content_sha256,
            blob_hash = excluded.blob_hash,
            captured_at = excluded.captured_at
        `);

    let captured = 0;
    let existedCount = 0;
    let missingCount = 0;

    const runCap = () => {
      for (const rel of relList) {
        const fullPath = path.resolve(wsAbs, rel);
        const snapId = `SNP-${crypto.createHash('sha256').update(`${programId}|W${targetWave}|${sNum}|${rel.toLowerCase()}`).digest('hex').slice(0, 12)}`;
        if (fs.existsSync(fullPath)) {
          const st = fs.statSync(fullPath);
          if (st.isDirectory()) continue;
          const rawBuf = fs.readFileSync(fullPath);
          const contentSha = crypto.createHash('sha256').update(rawBuf).digest('hex');
          const compressed = zlib.deflateSync(rawBuf);
          insBlob.run(contentSha, rawBuf.length, compressed, nowIso);
          insSnap.run(snapId, programId, targetWave, stepId, sNum, rel, 1, contentSha, contentSha, nowIso);
          existedCount++;
        } else {
          insSnap.run(snapId, programId, targetWave, stepId, sNum, rel, 0, null, null, nowIso);
          missingCount++;
        }
        captured++;
      }
    };

    if (localDb) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        runCap();
        db.exec('COMMIT;');
      } catch (txErr) {
        try { db.exec('ROLLBACK;'); } catch (_) {}
        throw txErr;
      }
    } else {
      runCap();
    }

    return { ok: true, available: true, waveNum: targetWave, stepNum: sNum, captured, existedCount, missingCount };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function restoreStepSnapshotsFromSqlite(workspaceRoot, stepNum, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, hasSnapshots: false, restored: [], removed: [], restoredCount: 0 };
  try {
    const sNum = Math.max(1, parseInt(stepNum, 10) || 1);
    const wsAbs = path.resolve(workspaceRoot || '.');
    const programId = computeProgramId(workspaceRoot);
    const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
    const activeWave = prog ? Number(prog.active_wave || 1) : 1;
    const targetWave = Number.isFinite(Number(opts.waveNum))
      ? Math.max(1, parseInt(opts.waveNum, 10) || 1)
      : activeWave;
    const rows = db.prepare(`
      SELECT s.*, b.encoding, b.payload
      FROM op_snapshots s
      LEFT JOIN ir_blobs b ON b.blob_hash = s.blob_hash
      WHERE s.program_id = ? AND s.wave_num = ? AND s.step_num = ?
      ORDER BY s.target_file ASC
    `).all(programId, targetWave, sNum);

    if (!rows || rows.length === 0) {
      return { ok: true, available: true, hasSnapshots: false, restored: [], removed: [], restoredCount: 0 };
    }

    const restored = [];
    const removed = [];
    for (const r of rows) {
      const fullPath = path.resolve(wsAbs, r.target_file);
      const relCheck = path.relative(wsAbs, fullPath);
      if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) continue;
      if (Number(r.existed) === 1 && r.payload != null) {
        const buf = Buffer.from(r.payload);
        const rawBuf = r.encoding === 'zlib' ? zlib.inflateSync(buf) : buf;
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, rawBuf);
        restored.push(r.target_file);
      } else if (Number(r.existed) === 0) {
        if (fs.existsSync(fullPath)) {
          fs.unlinkSync(fullPath);
          removed.push(r.target_file);
        }
      }
    }

    if (opts.resetStatus !== false) {
      markStepStatusInSqlite(workspaceRoot, sNum, 'PENDING', { summary: null }, { db, waveNum: targetWave });
    }
    return {
      ok: true,
      available: true,
      hasSnapshots: true,
      restored,
      removed,
      restoredCount: restored.length + removed.length
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function auditPlanCollisionsInSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: true, available: false, overlaps: [], fileCapBreaches: [] };
  try {
    const programId = computeProgramId(workspaceRoot);
    const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
    const targetWave = Number.isFinite(Number(opts.waveNum))
      ? Number(opts.waveNum)
      : (prog ? Number(prog.active_wave || 1) : 1);
    const waveRow = db.prepare('SELECT wave_id FROM waves WHERE program_id = ? AND wave_num = ?').get(programId, targetWave);
    if (!waveRow) {
      return { ok: true, available: true, waveNum: targetWave, overlaps: [], fileCapBreaches: [] };
    }

    const overlaps = db.prepare(`
      SELECT
        s1.step_num AS step1,
        o1.op_code AS op1,
        s2.step_num AS step2,
        o2.op_code AS op2,
        o1.target_file AS targetFile,
        o1.start_line AS start1,
        COALESCE(o1.end_line, o1.start_line) AS end1,
        o2.start_line AS start2,
        COALESCE(o2.end_line, o2.start_line) AS end2
      FROM ops o1
      JOIN steps s1 ON s1.step_id = o1.step_id
      JOIN ops o2 ON o2.program_id = o1.program_id
      JOIN steps s2 ON s2.step_id = o2.step_id
      WHERE o1.program_id = ?
        AND s1.wave_id = ?
        AND s2.wave_id = ?
        AND LOWER(o1.target_file) = LOWER(o2.target_file)
        AND o1.op_id < o2.op_id
        AND o1.start_line IS NOT NULL
        AND o2.start_line IS NOT NULL
        AND COALESCE(o1.end_line, o1.start_line) >= o2.start_line
        AND COALESCE(o2.end_line, o2.start_line) >= o1.start_line
      ORDER BY o1.target_file ASC, o1.start_line ASC
    `).all(programId, waveRow.wave_id, waveRow.wave_id);

    const stepOpRows = db.prepare(`
      SELECT s.step_num AS stepNum, o.target_file AS targetFile
      FROM ops o
      JOIN steps s ON s.step_id = o.step_id
      WHERE o.program_id = ? AND s.wave_id = ?
      ORDER BY s.step_num ASC
    `).all(programId, waveRow.wave_id);

    const filesByStep = new Map();
    for (const r of stepOpRows) {
      const f = String(r.targetFile || '').trim();
      if (!f) continue;
      if (/(?:^|\/)checksums\.json$/i.test(f)) continue;
      if (pgState.QUICK_FIX_MINIFIED_FILE_REGEX && pgState.QUICK_FIX_MINIFIED_FILE_REGEX.test(f)) continue;
      if (!filesByStep.has(r.stepNum)) filesByStep.set(r.stepNum, new Set());
      filesByStep.get(r.stepNum).add(f.toLowerCase());
    }
    const fileCapBreaches = [];
    for (const [sNum, fileSet] of filesByStep.entries()) {
      if (fileSet.size > 3) {
        fileCapBreaches.push({ stepNum: sNum, fileCount: fileSet.size, files: Array.from(fileSet) });
      }
    }

    return {
      ok: overlaps.length === 0 && fileCapBreaches.length === 0,
      available: true,
      waveNum: targetWave,
      overlaps,
      fileCapBreaches
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function normaliseSliceSessionScope(opts = {}, meta = {}) {
  const raw = (opts && opts.sessionScope !== undefined && opts.sessionScope !== null)
    ? opts.sessionScope
    : ((meta && meta.sessionScope !== undefined && meta.sessionScope !== null) ? meta.sessionScope : '');
  return String(raw || '').trim();
}

function hasSliceInCache(workspaceRoot, sessionKey, opts = {}) {
  const keyStr = String(sessionKey || '').trim();
  if (!keyStr) return false;
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return false;
  try {
    const programId = computeProgramId(workspaceRoot);
    const sessionScope = normaliseSliceSessionScope(opts);
    const scopedKey = sessionScope ? `${sessionScope}::${keyStr}` : keyStr;
    const fullKey = `${programId}|${scopedKey}`;
    const row = db.prepare('SELECT 1 AS hit FROM slice_cache WHERE cache_key = ? OR (program_id = ? AND session_key = ?) LIMIT 1').get(fullKey, programId, scopedKey);
    return Boolean(row);
  } catch (_) {
    return false;
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function recordSliceInCache(workspaceRoot, metaOrKey, opts = {}) {
  const meta = (metaOrKey && typeof metaOrKey === 'object') ? metaOrKey : { sessionKey: String(metaOrKey || '') };
  const keyStr = String(meta.sessionKey || meta.cacheKey || meta.key || '').trim();
  if (!keyStr) return { ok: false, available: false };
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false };
  try {
    const programId = computeProgramId(workspaceRoot);
    const existingProg = db.prepare('SELECT 1 FROM programs WHERE program_id = ?').get(programId);
    const nowIso = new Date().toISOString();
    if (!existingProg) {
      upsertProgramStub(db, workspaceRoot, { feature: opts.feature });
    }
    const sessionScope = normaliseSliceSessionScope(opts, meta);
    const scopedKey = sessionScope ? `${sessionScope}::${keyStr}` : keyStr;
    const cacheKey = `${programId}|${scopedKey}`;
    db.prepare(`
      INSERT INTO slice_cache (cache_key, program_id, session_key, target_file, start_line, end_line, slice_hash, sent_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET sent_at = excluded.sent_at
    `).run(
      cacheKey,
      programId,
      scopedKey,
      meta.targetFile || meta.relFile || null,
      Number.isFinite(Number(meta.startLine)) ? Number(meta.startLine) : null,
      Number.isFinite(Number(meta.endLine)) ? Number(meta.endLine) : null,
      meta.sliceHash || null,
      nowIso
    );
    return { ok: true, available: true, cacheKey };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function clearSliceCacheInSqlite(workspaceRoot, opts = {}) {
  const dbPath = getPlansDbPath(opts.dbPath);
  if (!dbPath || (!opts.db && !fs.existsSync(dbPath))) {
    return { ok: true, available: false, cleared: 0 };
  }
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(dbPath);
  if (!db) return { ok: false, available: false, cleared: 0 };
  try {
    const programId = computeProgramId(workspaceRoot);
    const sessionScope = normaliseSliceSessionScope(opts);
    let info;
    if (sessionScope) {
      const likePrefix = `${sessionScope.replace(/[\\%_]/g, '\\$&')}::%`;
      info = db.prepare("DELETE FROM slice_cache WHERE program_id = ? AND session_key LIKE ? ESCAPE '\\'").run(programId, likePrefix);
    } else {
      info = db.prepare('DELETE FROM slice_cache WHERE program_id = ?').run(programId);
    }
    return { ok: true, available: true, cleared: Number(info && info.changes) || 0 };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function recordReceiptInSqlite(workspaceRoot, receiptObj = {}, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false };
  try {
    const { programId, nowIso } = upsertProgramStub(db, workspaceRoot, {});
    const sNum = Math.max(1, parseInt(receiptObj.step_num ?? receiptObj.step ?? 1, 10) || 1);
    const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
    const activeWave = prog ? Number(prog.active_wave || 1) : 1;
    const rawWave = opts.waveNum !== undefined && opts.waveNum !== null ? opts.waveNum : receiptObj.wave_num;
    const targetWave = Number.isFinite(Number(rawWave))
      ? Math.max(1, parseInt(rawWave, 10) || 1)
      : activeWave;
    const stepRow = db.prepare(`
      SELECT s.step_id FROM steps s
      JOIN waves w ON w.wave_id = s.wave_id
      WHERE s.program_id = ? AND w.wave_num = ? AND s.step_num = ?
      LIMIT 1
    `).get(programId, targetWave, sNum);
    const receiptId = receiptObj.receipt_id || `RCP-${crypto.randomBytes(6).toString('hex')}`;
    db.prepare(`
      INSERT INTO receipts (
        receipt_id, program_id, step_id, step_num, status, command,
        passed_count, failed_count, working_tree_hash, receipt_sig, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      receiptId,
      programId,
      stepRow ? stepRow.step_id : null,
      sNum,
      String(receiptObj.status || 'VERIFIED_PASS'),
      receiptObj.command ? sanitiseAscii(receiptObj.command) : null,
      Number(receiptObj.passed_count) || 0,
      Number(receiptObj.failed_count) || 0,
      receiptObj.working_tree_hash || null,
      receiptObj.receipt_sig || null,
      receiptObj.timestamp || receiptObj.created_at || nowIso
    );
    return { ok: true, available: true, receiptId };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function compressArchivePayload(rawTextOrBuf, opts = {}) {
  const rawBuf = Buffer.isBuffer(rawTextOrBuf)
    ? rawTextOrBuf
    : Buffer.from(String(rawTextOrBuf == null ? '' : rawTextOrBuf), 'utf8');
  const rawBytes = rawBuf.length;
  const payloadSha256 = crypto.createHash('sha256').update(rawBuf).digest('hex');
  const requested = opts && opts.codec ? String(opts.codec).toLowerCase() : '';
  let codec = 'raw';
  let payloadBlob = rawBuf;

  if (requested === 'brotli' || (opts && opts.preferBrotli === true)) {
    codec = 'brotli';
    payloadBlob = zlib.brotliCompressSync(rawBuf, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 }
    });
  } else if (requested === 'zlib' || (requested !== 'raw' && rawBytes >= ARCHIVE_ZLIB_THRESHOLD_BYTES)) {
    codec = 'zlib';
    payloadBlob = zlib.deflateSync(rawBuf, { level: 6 });
  }

  return {
    codec,
    rawBytes,
    storedBytes: payloadBlob.length,
    payloadSha256,
    payloadBlob
  };
}

function decompressArchivePayload(payloadBlob, codec, expectedSha256) {
  if (!payloadBlob) {
    return { ok: false, error: 'EMPTY_PAYLOAD', detail: 'Archive payload_blob is missing or empty.' };
  }
  const inBuf = Buffer.isBuffer(payloadBlob) ? payloadBlob : Buffer.from(payloadBlob);
  const normCodec = String(codec || 'raw').toLowerCase();
  let rawBuf = null;
  try {
    if (normCodec === 'raw') {
      rawBuf = inBuf;
    } else if (normCodec === 'zlib') {
      rawBuf = zlib.inflateSync(inBuf);
    } else if (normCodec === 'brotli') {
      rawBuf = zlib.brotliDecompressSync(inBuf);
    } else {
      return { ok: false, error: 'UNSUPPORTED_CODEC', detail: `Unsupported compression codec: ${normCodec}` };
    }
  } catch (err) {
    return {
      ok: false,
      error: 'CHECKSUM_MISMATCH',
      detail: `Archive decompression failed for codec '${normCodec}': ${sanitiseAscii(err && err.message || String(err))}`
    };
  }
  const actualSha256 = crypto.createHash('sha256').update(rawBuf).digest('hex');
  const exp = expectedSha256 ? String(expectedSha256).trim().toLowerCase() : '';
  if (exp && actualSha256 !== exp) {
    return {
      ok: false,
      error: 'CHECKSUM_MISMATCH',
      expectedSha256: exp,
      actualSha256,
      detail: `SHA-256 verification failed: expected ${exp}, got ${actualSha256}`
    };
  }
  return {
    ok: true,
    rawText: rawBuf.toString('utf8'),
    rawBytes: rawBuf.length,
    actualSha256
  };
}

function upgradeCollectionToBrotliInSqlite(workspaceRoot, collectionName, opts = {}) {
  const cleanColl = sanitiseAscii(collectionName || '').trim();
  if (!cleanColl) {
    return { ok: true, available: true, upgraded: 0, skipped: true, thresholdMet: false, totalJobs: 0, totalRawBytes: 0, bytesSaved: 0 };
  }
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, upgraded: 0, thresholdMet: false };
  try {
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const rows = prep(db, `
      SELECT archive_id, compression_codec, raw_bytes, stored_bytes, payload_sha256, payload_blob
      FROM plan_archives
      WHERE workspace_hash = ? AND collection_name = ? AND retention_mode = 'permanent'
    `).all(wsHash, cleanColl);
    const totalJobs = rows.length;
    const totalRawBytes = rows.reduce((acc, r) => acc + (Number(r.raw_bytes) || 0), 0);
    const thresholdMet = Boolean(opts.force === true || totalJobs >= ARCHIVE_BROTLI_MIN_JOBS || totalRawBytes >= ARCHIVE_BROTLI_MIN_RAW_BYTES);
    if (!thresholdMet) {
      return { ok: true, available: true, upgraded: 0, skipped: false, thresholdMet: false, totalJobs, totalRawBytes, bytesSaved: 0 };
    }
    const nowIso = opts.nowIso || new Date().toISOString();
    let upgraded = 0;
    let bytesSaved = 0;
    const errors = [];
    for (const row of rows) {
      if (String(row.compression_codec || '').toLowerCase() === 'brotli') continue;
      const dec = decompressArchivePayload(row.payload_blob, row.compression_codec, row.payload_sha256);
      if (!dec.ok) {
        errors.push({ archive_id: row.archive_id, error: dec.error, detail: dec.detail });
        continue;
      }
      const comp = compressArchivePayload(dec.rawText, { codec: 'brotli' });
      prep(db, `
        UPDATE plan_archives
        SET compression_codec = 'brotli',
            stored_bytes = ?,
            payload_blob = ?,
            updated_at = ?
        WHERE archive_id = ?
      `).run(comp.storedBytes, comp.payloadBlob, nowIso, row.archive_id);
      upgraded++;
      bytesSaved += Math.max(0, (Number(row.stored_bytes) || 0) - comp.storedBytes);
    }
    return { ok: true, available: true, upgraded, thresholdMet: true, totalJobs, totalRawBytes, bytesSaved, errors };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function purgeExpiredRollingArchives(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, purged: 0 };
  try {
    const nowIso = opts.nowIso || new Date().toISOString();
    let res;
    if (opts.allWorkspaces === true || !workspaceRoot) {
      res = prep(db, `
        DELETE FROM plan_archives
        WHERE retention_mode = 'rolling'
          AND expires_at IS NOT NULL
          AND expires_at <= ?
      `).run(nowIso);
    } else {
      const wsHash = computeWorkspaceHash(workspaceRoot);
      res = prep(db, `
        DELETE FROM plan_archives
        WHERE workspace_hash = ?
          AND retention_mode = 'rolling'
          AND expires_at IS NOT NULL
          AND expires_at <= ?
      `).run(wsHash, nowIso);
    }
    return { ok: true, available: true, purged: Number(res && res.changes) || 0 };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function extractCompletedStepSet(completedSteps) {
  const out = new Set();
  if (!Array.isArray(completedSteps)) return out;
  for (const item of completedSteps) {
    if (typeof item === 'number' && Number.isFinite(item)) {
      out.add(Math.trunc(item));
    } else if (typeof item === 'string' && /^\d+$/.test(item.trim())) {
      out.add(parseInt(item.trim(), 10));
    } else if (item && typeof item === 'object') {
      const statusStr = item.status ? String(item.status).toUpperCase() : '';
      if (statusStr === 'FAILED') continue;
      const stepVal = item.step != null ? item.step : item.step_num;
      if (stepVal != null && Number.isFinite(Number(stepVal))) {
        out.add(Math.trunc(Number(stepVal)));
      }
    }
  }
  return out;
}

function archiveActivePlanInSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, archived: false };
  try {
    const wsRoot = normaliseWorkspaceRoot(workspaceRoot);
    const wsHash = computeWorkspaceHash(wsRoot);
    const programId = `PRG-${wsHash}`;
    const nowIso = opts.nowIso || new Date().toISOString();
    const nowMs = Date.parse(nowIso) || Date.now();
    const snap = (opts.stateSnapshot && typeof opts.stateSnapshot === 'object') ? opts.stateSnapshot : null;

    const progRow = prep(db, 'SELECT * FROM programs WHERE program_id = ?').get(programId);
    const waveRows = prep(db, 'SELECT * FROM waves WHERE program_id = ? ORDER BY wave_num ASC').all(programId);
    const stepRows = prep(db, 'SELECT s.*, COALESCE(w.wave_num, 1) AS wave_num FROM steps s LEFT JOIN waves w ON w.wave_id = s.wave_id WHERE s.program_id = ? ORDER BY wave_num ASC, s.step_num ASC').all(programId);
    const opRows = prep(db, 'SELECT step_id, op_code, verb, target_file, start_line, end_line, anchor_text, spec_text FROM ops WHERE program_id = ? ORDER BY step_id ASC, op_code ASC').all(programId);
    const defRows = prep(db, 'SELECT defect_id, wave_num, severity, summary, target_file, status, created_at, resolved_at FROM defects WHERE program_id = ?').all(programId);
    const recRows = prep(db, 'SELECT receipt_id, step_num, status, command, passed_count, failed_count, working_tree_hash, created_at FROM receipts WHERE program_id = ? ORDER BY step_num ASC').all(programId);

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
    const planPath = (opts.planPath || (progRow && progRow.plan_path) || (snap && snap.plan_path) || null);
    const executorProfile = String(
      opts.executorProfile || (progRow && progRow.executor_profile) || (snap && snap.executor_profile) || 'hydrogen'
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
      } catch (_) {}
    }

    const filesSet = new Set();
    for (const op of opRows) {
      if (op && op.target_file) filesSet.add(sanitiseAscii(op.target_file).replace(/\\/g, '/'));
    }
    if (snap && Array.isArray(snap.target_files)) {
      for (const tf of snap.target_files) {
        if (tf) filesSet.add(sanitiseAscii(tf).replace(/\\/g, '/'));
      }
    }

    const completedStepSet = extractCompletedStepSet(snap && snap.completed_steps);
    const stepTitles = stepRows.length > 0
      ? stepRows.map(s => ({
        wave_num: Number(s.wave_num) || 1,
        step_num: Number(s.step_num) || 0,
        title: sanitiseAscii(s.title || ''),
        status: String(s.status || 'PENDING')
      }))
      : (Array.isArray(snap && snap.steps)
        ? snap.steps.map((t, idx) => ({
          wave_num: waveNum,
          step_num: idx + 1,
          title: sanitiseAscii(typeof t === 'string' ? t : (t && t.title) || `Step ${idx + 1}`),
          status: completedStepSet.has(idx + 1) ? 'COMPLETED' : 'PENDING'
        }))
        : []);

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
      feature,
      collection: collectionName,
      wave_num: waveNum,
      total_waves: totalWaves,
      status: archiveStatus,
      executor_profile: executorProfile,
      steps_total: stepsTotal,
      steps_completed: stepsCompleted,
      defects_caught: defectsCaught,
      defects_resolved: defectsResolved,
      files_touched: Array.from(filesSet).sort(),
      step_titles: stepTitles,
      wave_summaries: waveSummaries,
      archived_at: nowIso
    };
    const coverageJson = JSON.stringify(coverage);

    const payloadObj = {
      schema: 'anir-plan-archive-v1',
      archived_at: nowIso,
      workspace_root: wsRoot,
      collection_name: collectionName,
      feature,
      wave_num: waveNum,
      total_waves: totalWaves,
      status: archiveStatus,
      executor_profile: executorProfile,
      plan_path: planPath ? sanitiseAscii(planPath) : null,
      plan_markdown: planMarkdown,
      coverage,
      waves: waveSummaries,
      steps: stepTitles,
      ops: opRows.map(o => ({
        op_code: o.op_code,
        verb: o.verb,
        target_file: o.target_file,
        start_line: o.start_line,
        end_line: o.end_line,
        anchor_text: o.anchor_text,
        spec_text: o.spec_text
      })),
      defects: defRows,
      receipts: recRows
    };
    const payloadStr = JSON.stringify(payloadObj);
    const comp = compressArchivePayload(payloadStr, { codec: opts.codec });

    const randHex = crypto.randomBytes(3).toString('hex');
    const archiveId = `ARC-${wsHash.slice(0, 8)}-${nowMs.toString(36)}-${randHex}`;

    prep(db, `
      INSERT INTO plan_archives (
        archive_id, workspace_hash, workspace_root, collection_name, feature,
        wave_num, total_waves, status, retention_mode, ttl_days, expires_at,
        executor_profile, steps_total, steps_completed, defects_caught, defects_resolved,
        coverage_json, compression_codec, raw_bytes, stored_bytes, payload_sha256,
        payload_blob, plan_path, archived_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      archiveId,
      wsHash,
      wsRoot,
      collectionName,
      feature,
      waveNum,
      totalWaves,
      archiveStatus,
      retentionMode,
      ttlDays,
      expiresAt,
      executorProfile,
      stepsTotal,
      stepsCompleted,
      defectsCaught,
      defectsResolved,
      coverageJson,
      comp.codec,
      comp.rawBytes,
      comp.storedBytes,
      comp.payloadSha256,
      comp.payloadBlob,
      planPath ? sanitiseAscii(planPath) : null,
      nowIso,
      nowIso
    );

    let brotliUpgrade = null;
    if (retentionMode === 'permanent' && collectionName) {
      brotliUpgrade = upgradeCollectionToBrotliInSqlite(wsRoot, collectionName, { db, nowIso });
    }
    const purgeRes = purgeExpiredRollingArchives(wsRoot, { db, nowIso });
    let finalCodec = comp.codec;
    let finalStoredBytes = comp.storedBytes;
    if (brotliUpgrade && brotliUpgrade.upgraded > 0) {
      const refreshedRow = prep(db, 'SELECT compression_codec, stored_bytes FROM plan_archives WHERE archive_id = ?').get(archiveId);
      if (refreshedRow) {
        finalCodec = refreshedRow.compression_codec || finalCodec;
        finalStoredBytes = Number(refreshedRow.stored_bytes) || finalStoredBytes;
      }
    }

    return {
      ok: true,
      available: true,
      archived: true,
      archiveId,
      collectionName,
      feature,
      waveNum,
      totalWaves,
      status: archiveStatus,
      retentionMode,
      ttlDays,
      expiresAt,
      codec: finalCodec,
      rawBytes: comp.rawBytes,
      storedBytes: finalStoredBytes,
      payloadSha256: comp.payloadSha256,
      filesTouchedCount: filesSet.size,
      purgedExpired: purgeRes && purgeRes.ok ? purgeRes.purged : 0,
      brotliUpgrade
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function cleanupCompletedJob(workspaceRoot, opts = {}) {
  const dbPath = getPlansDbPath(opts.dbPath);
  if (!dbPath || (!opts.db && !fs.existsSync(dbPath))) {
    return {
      ok: true,
      skipped: true,
      cleanedRows: 0,
      archivedDefects: 0,
      walTruncated: false,
      vacuumed: false,
      freelistCount: 0,
      metricsSaved: false,
      archivedPlan: null,
      dbPath
    };
  }
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(dbPath);
  if (!db) {
    return {
      ok: false,
      available: false,
      cleanedRows: 0,
      archivedDefects: 0,
      walTruncated: false,
      vacuumed: false,
      freelistCount: 0,
      metricsSaved: false,
      archivedPlan: null,
      dbPath
    };
  }
  try {
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const programId = `PRG-${wsHash}`;
    let cleanedRows = 0;
    let archivedDefects = 0;
    let metricsSaved = false;
    let archivedPlan = null;
    db.exec('BEGIN IMMEDIATE;');
    try {
      const progRow = prep(db, 'SELECT workspace_root, feature, active_wave, executor_profile, created_at FROM programs WHERE program_id = ?').get(programId);
      const archWsRoot = (progRow && progRow.workspace_root) || normaliseWorkspaceRoot(workspaceRoot);
      const archNow = new Date().toISOString();
      const defRows = prep(db, 'SELECT * FROM defects WHERE program_id = ?').all(programId);
      for (const d of defRows) {
        if (upsertDefectHistoryEntry(db, wsHash, { ...d, workspace_root: archWsRoot }, archNow)) {
          archivedDefects++;
        }
      }

      if (opts.skipArchive !== true && (progRow || opts.stateSnapshot || opts.planContent)) {
        const snapColl = opts.stateSnapshot && (opts.stateSnapshot.collection || opts.stateSnapshot.collection_name);
        archivedPlan = archiveActivePlanInSqlite(archWsRoot, {
          db,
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

      const explicitMetrics = (opts.metricsPayload && typeof opts.metricsPayload === 'object') ? opts.metricsPayload : null;
      if (progRow || explicitMetrics) {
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

        const mergedMetrics = {
          program_id: programId,
          feature: (explicitMetrics && explicitMetrics.feature) || (progRow && progRow.feature) || 'Completed Job',
          wave_num: (explicitMetrics && explicitMetrics.wave_num != null) ? explicitMetrics.wave_num : ((progRow && progRow.active_wave) || 1),
          executor_profile: (explicitMetrics && explicitMetrics.executor_profile) || (progRow && progRow.executor_profile) || 'hydrogen',
          steps_total: (explicitMetrics && explicitMetrics.steps_total != null) ? explicitMetrics.steps_total : (totalStepsRow ? Number(totalStepsRow.cnt) : 0),
          first_pass_steps: (explicitMetrics && explicitMetrics.first_pass_steps != null) ? explicitMetrics.first_pass_steps : (firstPassRow ? Number(firstPassRow.cnt) : 0),
          retry_count: (explicitMetrics && explicitMetrics.retry_count != null) ? explicitMetrics.retry_count : 0,
          amendments_count: (explicitMetrics && explicitMetrics.amendments_count != null) ? explicitMetrics.amendments_count : 0,
          remediation_passes: (explicitMetrics && explicitMetrics.remediation_passes != null) ? explicitMetrics.remediation_passes : (remRow ? Number(remRow.cnt) : 0),
          defects_caught: (explicitMetrics && explicitMetrics.defects_caught != null) ? explicitMetrics.defects_caught : (defCaughtRow ? Number(defCaughtRow.cnt) : 0),
          defects_resolved: (explicitMetrics && explicitMetrics.defects_resolved != null) ? explicitMetrics.defects_resolved : (defResolvedRow ? Number(defResolvedRow.cnt) : 0),
          slice_cache_hits: (explicitMetrics && explicitMetrics.slice_cache_hits != null) ? explicitMetrics.slice_cache_hits : (sliceRow ? Number(sliceRow.cnt) : 0),
          duration_ms: (explicitMetrics && explicitMetrics.duration_ms != null) ? explicitMetrics.duration_ms : fallbackDurationMs
        };
        const metricRes = recordJobMetricsInSqlite(archWsRoot, mergedMetrics, { db, nowIso: archNow });
        metricsSaved = Boolean(metricRes && metricRes.ok && metricRes.saved);
      }

      const countQuery = (tbl) => {
        const row = prep(db, `SELECT COUNT(*) AS cnt FROM ${tbl} WHERE program_id = ?`).get(programId);
        return row ? Number(row.cnt) : 0;
      };
      cleanedRows += countQuery('slice_cache');
      cleanedRows += countQuery('op_snapshots');
      cleanedRows += countQuery('receipts');
      cleanedRows += countQuery('defects');
      cleanedRows += countQuery('step_companions');
      cleanedRows += countQuery('ops');
      cleanedRows += countQuery('steps');
      cleanedRows += countQuery('waves');
      cleanedRows += countQuery('programs');
      prep(db, 'DELETE FROM programs WHERE workspace_hash = ?').run(wsHash);
      const blobDel = prep(db, `
        DELETE FROM ir_blobs
        WHERE blob_hash NOT IN (
          SELECT patch_blob_hash FROM ops WHERE patch_blob_hash IS NOT NULL
          UNION
          SELECT blob_hash FROM op_snapshots WHERE blob_hash IS NOT NULL
        )
      `).run();
      cleanedRows += Number(blobDel && blobDel.changes) || 0;
      db.exec('COMMIT;');
    } catch (txErr) {
      try { db.exec('ROLLBACK;'); } catch (_) {}
      throw txErr;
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
    return {
      ok: true,
      skipped: false,
      cleanedRows,
      archivedDefects,
      walTruncated: true,
      vacuumed,
      freelistCount,
      metricsSaved,
      archivedPlan,
      dbPath
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function saveWorkspaceStateToSqlite(workspaceRoot, stateOrEntry, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false };
  try {
    const rawState = (stateOrEntry && stateOrEntry.state && typeof stateOrEntry.state === 'object' && !stateOrEntry.stage)
      ? stateOrEntry.state
      : ((stateOrEntry && typeof stateOrEntry === 'object') ? stateOrEntry : {});
    const wsRootRaw = rawState.workspace_root || workspaceRoot;
    const wsNorm = normaliseWorkspaceRoot(wsRootRaw);
    const wsHash = computeWorkspaceHash(wsRootRaw);
    const updatedAt = rawState.updated_at || new Date().toISOString();
    const stateToPersist = {
      ...rawState,
      workspace_root: rawState.workspace_root || path.resolve(String(wsRootRaw || '.')),
      updated_at: updatedAt
    };
    const stateJson = JSON.stringify(stateToPersist);

    prep(db, `
      INSERT INTO workspace_state (
        workspace_hash, workspace_root, stage, workflow_phase, active_feature,
        plan_nonce, next_step, next_step_model, execution_mode, working_tree_hash,
        state_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_hash) DO UPDATE SET
        workspace_root = excluded.workspace_root,
        stage = excluded.stage,
        workflow_phase = excluded.workflow_phase,
        active_feature = excluded.active_feature,
        plan_nonce = excluded.plan_nonce,
        next_step = excluded.next_step,
        next_step_model = excluded.next_step_model,
        execution_mode = excluded.execution_mode,
        working_tree_hash = excluded.working_tree_hash,
        state_json = excluded.state_json,
        updated_at = excluded.updated_at
    `).run(
      wsHash,
      wsNorm,
      String(rawState.stage || 'STAGE_1_DISCUSSION'),
      String(rawState.workflow_phase || 'DISCUSSION'),
      rawState.active_feature ? sanitiseAscii(rawState.active_feature) : null,
      rawState.plan_nonce ? String(rawState.plan_nonce) : null,
      Number.isFinite(Number(rawState.next_step)) ? parseInt(rawState.next_step, 10) : null,
      rawState.next_step_model ? String(rawState.next_step_model) : null,
      rawState.execution_mode ? String(rawState.execution_mode) : null,
      rawState.working_tree_hash ? String(rawState.working_tree_hash) : null,
      stateJson,
      updatedAt
    );
    return { ok: true, available: true, workspaceHash: wsHash, workspaceRoot: wsNorm, updatedAt };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function loadWorkspaceStateFromSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: false, available: false, found: false, state: null };
  try {
    const wsNormLower = normaliseWorkspaceRoot(workspaceRoot).toLowerCase();
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const row = prep(db, `
      SELECT * FROM workspace_state
      WHERE workspace_hash = ? OR LOWER(REPLACE(workspace_root, '\\', '/')) = ?
      LIMIT 1
    `).get(wsHash, wsNormLower);
    if (!row || !row.state_json) {
      return { ok: true, available: true, found: false, state: null };
    }
    const parsed = JSON.parse(row.state_json);
    if (parsed && parsed.allowed_steps === null && parsed.execution_mode === 'BATCH_EXECUTION') {
      parsed.allowed_steps = Infinity;
    }
    return {
      ok: true,
      available: true,
      found: true,
      workspaceHash: row.workspace_hash,
      workspaceRoot: row.workspace_root,
      updatedAt: row.updated_at,
      state: parsed
    };
  } catch (_) {
    return { ok: true, available: false, found: false, state: null };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function detectStepCyclesInSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: true, available: false, hasCycle: false, cycles: [] };
  try {
    const programId = computeProgramId(workspaceRoot);
    const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
    const targetWave = Number.isFinite(Number(opts.waveNum))
      ? Math.max(1, parseInt(opts.waveNum, 10))
      : (prog ? Number(prog.active_wave || 1) : 1);
    const waveId = `${programId}:W${targetWave}`;
    const depTbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'step_deps'").get();
    if (!depTbl) {
      return { ok: true, available: true, hasCycle: false, waveNum: targetWave, cycles: [] };
    }

    const cycleRows = db.prepare(`
      WITH RECURSIVE walk(start_step_id, cur_step_id, path, depth, is_cycle) AS (
        SELECT
          d.step_id,
          d.depends_on_step_id,
          ',' || d.step_id || ',' || d.depends_on_step_id || ',',
          1,
          CASE WHEN d.step_id = d.depends_on_step_id THEN 1 ELSE 0 END
        FROM step_deps d
        JOIN steps s ON s.step_id = d.step_id
        WHERE s.wave_id = ?
        UNION ALL
        SELECT
          w.start_step_id,
          d.depends_on_step_id,
          w.path || d.depends_on_step_id || ',',
          w.depth + 1,
          CASE WHEN INSTR(w.path, ',' || d.depends_on_step_id || ',') > 0 THEN 1 ELSE 0 END
        FROM walk w
        JOIN step_deps d ON d.step_id = w.cur_step_id
        WHERE w.is_cycle = 0 AND w.depth < 64
      )
      SELECT start_step_id, cur_step_id, path, depth
      FROM walk
      WHERE is_cycle = 1
      ORDER BY depth ASC
      LIMIT 20
    `).all(waveId);

    const cycles = cycleRows.map(r => {
      const nodes = String(r.path || '')
        .split(',')
        .filter(Boolean)
        .map(id => {
          const m = id.match(/:S(\d+)$/i);
          return m ? `S${m[1]}` : id;
        });
      return {
        startStepId: r.start_step_id,
        endStepId: r.cur_step_id,
        depth: Number(r.depth) || 1,
        nodes,
        chain: nodes.join(' -> ')
      };
    });
    return {
      ok: cycles.length === 0,
      available: true,
      hasCycle: cycles.length > 0,
      waveNum: targetWave,
      cycles
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function invalidateDownstreamStepsInSqlite(workspaceRoot, originStepNum, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, invalidatedSteps: [], invalidatedStepIds: [] };
  try {
    const sNum = Math.max(1, parseInt(originStepNum, 10) || 1);
    const programId = computeProgramId(workspaceRoot);
    const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
    const targetWave = Number.isFinite(Number(opts.waveNum))
      ? Math.max(1, parseInt(opts.waveNum, 10))
      : (prog ? Number(prog.active_wave || 1) : 1);
    const waveId = `${programId}:W${targetWave}`;
    const originStepId = `${waveId}:S${sNum}`;
    const reason = sanitiseAscii(opts.reason || `Upstream S${sNum} rolled back`);

    const downstreamRows = db.prepare(`
      WITH RECURSIVE downstream(step_id, depth, path) AS (
        SELECT d.step_id, 1, ',' || ? || ',' || d.step_id || ','
        FROM step_deps d
        WHERE d.depends_on_step_id = ?
        UNION ALL
        SELECT d.step_id, ds.depth + 1, ds.path || d.step_id || ','
        FROM downstream ds
        JOIN step_deps d ON d.depends_on_step_id = ds.step_id
        WHERE ds.depth < 64 AND INSTR(ds.path, ',' || d.step_id || ',') = 0
      )
      SELECT DISTINCT ds.step_id, s.step_num, s.status, s.title
      FROM downstream ds
      JOIN steps s ON s.step_id = ds.step_id
      ORDER BY s.step_num ASC
    `).all(originStepId, originStepId);

    const applyUpdate = () => {
      const updStep = db.prepare(`
        UPDATE steps
        SET status = 'PENDING',
            is_stale = 1,
            stale_reason = ?,
            tree_hash_after = NULL,
            completed_at = NULL
        WHERE step_id = ?
      `);
      const updOp = db.prepare("UPDATE ops SET status = 'PENDING' WHERE step_id = ?");
      for (const row of downstreamRows) {
        updStep.run(reason, row.step_id);
        updOp.run(row.step_id);
      }
    };

    if (downstreamRows.length > 0) {
      if (localDb) {
        db.exec('BEGIN IMMEDIATE;');
        try {
          applyUpdate();
          db.exec('COMMIT;');
        } catch (txErr) {
          try { db.exec('ROLLBACK;'); } catch (_) {}
          throw txErr;
        }
      } else {
        applyUpdate();
      }
    }

    return {
      ok: true,
      available: true,
      waveNum: targetWave,
      originStepNum: sNum,
      reason,
      invalidatedSteps: downstreamRows.map(r => Number(r.step_num)),
      invalidatedStepIds: downstreamRows.map(r => r.step_id)
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function getReadyStepsInSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) {
    return {
      ok: false,
      available: false,
      hasDeps: false,
      depEdgeCount: 0,
      readySteps: [],
      readyStepNums: [],
      batchableGroups: [],
      blockedSteps: [],
      anirBanner: '[READY_STEPS: NONE | BATCHES: NONE]'
    };
  }
  try {
    const programId = computeProgramId(workspaceRoot);
    const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
    const targetWave = Number.isFinite(Number(opts.waveNum))
      ? Math.max(1, parseInt(opts.waveNum, 10))
      : (prog ? Number(prog.active_wave || 1) : 1);
    const waveId = `${programId}:W${targetWave}`;

    const allSteps = db.prepare('SELECT * FROM steps WHERE wave_id = ? ORDER BY step_num ASC').all(waveId);
    if (allSteps.length === 0) {
      return {
        ok: true,
        available: true,
        waveNum: targetWave,
        hasDeps: false,
        depEdgeCount: 0,
        readySteps: [],
        readyStepNums: [],
        batchableGroups: [],
        blockedSteps: [],
        anirBanner: '[READY_STEPS: NONE | BATCHES: NONE]'
      };
    }

    let depRows = [];
    try {
      depRows = db.prepare(`
        SELECT d.step_id, d.depends_on_step_id, dep.step_num AS dep_step_num, dep.status AS dep_status, dep.is_stale AS dep_is_stale
        FROM step_deps d
        JOIN steps s ON s.step_id = d.step_id
        JOIN steps dep ON dep.step_id = d.depends_on_step_id
        WHERE s.wave_id = ?
        ORDER BY dep.step_num ASC
      `).all(waveId);
    } catch (_) {
      depRows = [];
    }

    const opRows = db.prepare(`
      SELECT o.step_id, o.target_file
      FROM ops o
      JOIN steps s ON s.step_id = o.step_id
      WHERE s.wave_id = ?
      ORDER BY o.op_code ASC
    `).all(waveId);

    const filesByStepId = new Map();
    for (const r of opRows) {
      if (!filesByStepId.has(r.step_id)) filesByStepId.set(r.step_id, []);
      const norm = String(r.target_file || '').trim().replace(/\\/g, '/').toLowerCase();
      if (norm && !filesByStepId.get(r.step_id).includes(norm)) {
        filesByStepId.get(r.step_id).push(norm);
      }
    }

    const depsByStepId = new Map();
    for (const dr of depRows) {
      if (!depsByStepId.has(dr.step_id)) depsByStepId.set(dr.step_id, []);
      depsByStepId.get(dr.step_id).push({
        stepNum: Number(dr.dep_step_num),
        status: String(dr.dep_status || 'PENDING').toUpperCase(),
        isStale: Number(dr.dep_is_stale || 0) === 1
      });
    }

    const readySteps = [];
    const blockedSteps = [];
    for (const s of allSteps) {
      const sDeps = depsByStepId.get(s.step_id) || [];
      const unmet = sDeps.filter(d => d.status !== 'COMPLETED' || d.isStale);
      const tFiles = filesByStepId.get(s.step_id) || [];
      const item = {
        stepNum: Number(s.step_num),
        stepId: s.step_id,
        title: s.title,
        modelTier: s.model_tier,
        status: String(s.status || 'PENDING').toUpperCase(),
        isStale: Number(s.is_stale || 0) === 1,
        targetFiles: tFiles,
        deps: sDeps.map(d => d.stepNum)
      };
      if (item.status === 'PENDING' && unmet.length === 0) {
        readySteps.push(item);
      } else if (item.status === 'PENDING') {
        blockedSteps.push({
          ...item,
          blockedBy: unmet.map(d => d.stepNum)
        });
      }
    }

    const groups = [];
    for (const st of readySteps) {
      let placed = false;
      for (const g of groups) {
        if (g.modelTier !== st.modelTier) continue;
        const collides = st.targetFiles.some(f => g.fileSet.has(f));
        if (!collides) {
          g.steps.push(st.stepNum);
          for (const f of st.targetFiles) {
            if (!g.fileSet.has(f)) {
              g.fileSet.add(f);
              g.targetFiles.push(f);
            }
          }
          placed = true;
          break;
        }
      }
      if (!placed) {
        groups.push({
          steps: [st.stepNum],
          targetFiles: [...st.targetFiles],
          modelTier: st.modelTier,
          fileSet: new Set(st.targetFiles)
        });
      }
    }

    const batchableGroups = groups.map(g => ({
      steps: g.steps,
      targetFiles: g.targetFiles,
      modelTier: g.modelTier
    }));
    const readyStepNums = readySteps.map(r => r.stepNum);
    const readyStr = readyStepNums.length > 0 ? readyStepNums.map(n => `S${n}`).join(', ') : 'NONE';
    const batchStr = batchableGroups.length > 0
      ? batchableGroups.map(g => `[${g.steps.map(n => `S${n}`).join('+')}]`).join(', ')
      : 'NONE';

    return {
      ok: true,
      available: true,
      waveNum: targetWave,
      hasDeps: depRows.length > 0,
      depEdgeCount: depRows.length,
      readySteps,
      readyStepNums,
      batchableGroups,
      blockedSteps,
      anirBanner: `[READY_STEPS: ${readyStr} | BATCHES: ${batchStr}]`
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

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
    if (!ftsTbl) {
      return { ok: true, available: true, hits: [], queryUsed: '', anirBanner: '' };
    }
    const queryUsed = buildSafeFtsQuery(mergedOpts.query || '', mergedOpts.targetFiles || []);
    if (!queryUsed) {
      return { ok: true, available: true, hits: [], queryUsed: '', anirBanner: '' };
    }
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const includeAll = Boolean(mergedOpts.includeAllWorkspaces === true || mergedOpts.workspaceOnly === false);
    const limit = Math.max(1, Math.min(20, parseInt(mergedOpts.limit, 10) || 5));

    const rows = prep(db, `
      SELECT
        h.defect_id,
        h.workspace_hash,
        h.severity,
        h.status,
        h.wave_num,
        h.step_num,
        h.target_file,
        h.summary,
        h.resolution,
        h.created_at,
        h.resolved_at,
        h.archived_at,
        bm25(defect_history_fts) AS bm25_score
      FROM defect_history_fts
      JOIN defect_history h ON h.id = defect_history_fts.rowid
      WHERE defect_history_fts MATCH ?
        AND (? = 1 OR h.workspace_hash = ?)
      ORDER BY bm25(defect_history_fts) ASC, h.archived_at DESC
      LIMIT ?
    `).all(queryUsed, includeAll ? 1 : 0, wsHash, limit);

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
  } catch (_) {
    return { ok: true, available: false, hits: [], queryUsed: '', anirBanner: '' };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function queryCrossMcpEncyclopediaAttach(workspaceRoot, queryOrOpts, opts = {}) {
  const qObj = (queryOrOpts && typeof queryOrOpts === 'object' && !Array.isArray(queryOrOpts))
    ? queryOrOpts
    : { query: typeof queryOrOpts === 'string' ? queryOrOpts : '' };
  const mergedOpts = { ...qObj, ...(opts && typeof opts === 'object' ? opts : {}) };

  const envEnc = (process.env.AGY_ENCYCLOPEDIA_DB || '').trim();
  const defaultEnc = pgState.USER_HOME
    ? path.join(pgState.USER_HOME, '.gemini', 'antigravity', 'spine', 'encyclopedia.db')
    : '';
  const encDbPath = mergedOpts.encyclopediaDbPath
    ? path.resolve(String(mergedOpts.encyclopediaDbPath))
    : (envEnc ? path.resolve(envEnc) : defaultEnc);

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
  const usePlansDb = Boolean(plansDbPath && fs.existsSync(plansDbPath));
  let db = null;
  let attached = false;
  try {
    db = usePlansDb
      ? new DatabaseSync(plansDbPath, { readOnly: true })
      : new DatabaseSync(':memory:');
    db.exec('PRAGMA query_only = ON;');
    db.prepare('ATTACH DATABASE ? AS enc').run(encDbPath);
    attached = true;

    const ftsExists = db.prepare("SELECT name FROM enc.sqlite_master WHERE type = 'table' AND name = 'encyclopedia_fts'").get();
    if (!ftsExists) {
      return { ok: true, available: true, dbPath: encDbPath, hits: [], queryUsed, anirBanner: '' };
    }
    const limit = Math.max(1, Math.min(10, parseInt(mergedOpts.limit, 10) || 3));
    const rows = db.prepare(`
      SELECT
        e.entry_id,
        e.canonical_topic_key,
        e.title,
        e.zoom0_gist,
        e.trust_tier,
        bm25(encyclopedia_fts) AS bm25_score
      FROM enc.encyclopedia_fts
      JOIN enc.encyclopedia_entries e ON e.entry_id = encyclopedia_fts.entry_id
      WHERE encyclopedia_fts MATCH ?
        AND e.lifecycle_status = 'ACTIVE'
        AND e.trust_tier != 'ARCHIVE_QUARANTINE'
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
  } catch (_) {
    return { ok: true, available: false, dbPath: encDbPath, hits: [], queryUsed, anirBanner: '' };
  } finally {
    if (db) {
      if (attached) {
        try { db.exec('DETACH DATABASE enc'); } catch (_) {}
      }
      try { db.close(); } catch (_) {}
    }
  }
}

function ingestIrOpsToSqlite(workspaceRoot, irSpecOrOps, opts = {}) {
  const isArr = Array.isArray(irSpecOrOps);
  const specObj = isArr ? {} : ((irSpecOrOps && typeof irSpecOrOps === 'object') ? irSpecOrOps : {});
  const rawOps = isArr ? irSpecOrOps : (specObj.irOps || specObj.ir_ops || specObj.ops || opts.irOps || []);
  const irOpsByStep = normaliseIrOpsInput(rawOps);
  const stepDepsRaw = opts.stepDeps || specObj.stepDeps || specObj.step_deps || null;
  const maxIrStep = irOpsByStep.size > 0 ? Math.max(...Array.from(irOpsByStep.keys())) : 0;
  const depsMap = normaliseStepDepsInput(stepDepsRaw);
  const maxDepStep = depsMap.size > 0 ? Math.max(...Array.from(depsMap.keys())) : 0;
  const totalSteps = Math.max(
    Array.isArray(specObj.steps) ? specObj.steps.length : 0,
    maxIrStep,
    maxDepStep
  );

  const stepsArr = [];
  for (let i = 1; i <= totalSteps; i++) {
    const customStep = Array.isArray(specObj.steps) ? specObj.steps[i - 1] : null;
    if (typeof customStep === 'string' && customStep.trim()) {
      stepsArr.push(customStep.trim());
    } else if (customStep && typeof customStep === 'object') {
      const m = String(customStep.model || customStep.modelTier || 'HYDROGEN_HIGH').toUpperCase();
      const t = String(customStep.title || `Step ${i}`);
      stepsArr.push(`Step ${i}: MODEL: ${m} | TITLE: ${t}`);
    } else {
      stepsArr.push(`Step ${i}: MODEL: HYDROGEN_HIGH | TITLE: Step ${i}`);
    }
  }

  const syntheticState = {
    active_feature: opts.feature || specObj.feature || 'Structured ANIR-ISA v5.0 Plan',
    plan_nonce: opts.planNonce || specObj.planNonce || null,
    workflow_phase: opts.workflowPhase || specObj.workflowPhase || 'CCPLAN_PASSED',
    working_tree_hash: opts.workingTreeHash || specObj.workingTreeHash || specObj.working_tree_hash || null,
    wave_program: opts.waveProgram || specObj.waveProgram || specObj.wave_program || null,
    plan: {
      plan_path: opts.planPath || specObj.planPath || null,
      plan_version: '5.0',
      wave_num: opts.waveNum || specObj.waveNum || 1,
      executor_profile: opts.executorProfile || specObj.executorProfile || 'hydrogen',
      working_tree_hash: opts.workingTreeHash || specObj.workingTreeHash || specObj.working_tree_hash || null,
      created_at: opts.createdAt || specObj.createdAt || specObj.created_at || null,
      compiled_patches: Array.isArray(specObj.compiledPatches || specObj.compiled_patches || opts.compiledPatches)
        ? (specObj.compiledPatches || specObj.compiled_patches || opts.compiledPatches)
        : [],
      steps: stepsArr,
      ir_ops: rawOps,
      step_deps: stepDepsRaw,
      verify_cmd_by_step: specObj.verifyByStep || opts.verifyByStep || {},
      step_contracts: specObj.contractByStep || opts.contractByStep || {},
      step_asserts: specObj.assertByStep || opts.assertByStep || {}
    }
  };

  const syncRes = syncPlanToSqlite(workspaceRoot, syntheticState, {
    ...opts,
    planText: opts.planText || '',
    irOps: rawOps,
    stepDeps: stepDepsRaw
  });
  const cycleCheck = (syncRes && syncRes.ok)
    ? detectStepCyclesInSqlite(workspaceRoot, { db: opts.db, dbPath: opts.dbPath, waveNum: syncRes.waveNum })
    : { ok: false, hasCycle: false, cycles: [] };
  return {
    ...syncRes,
    cycleCheck
  };
}

function normaliseRiskTargetFile(workspaceRoot, rawFile) {
  const rawStr = String(rawFile || '').trim();
  if (!rawStr) return '';
  if (workspaceRoot) {
    try {
      const wsAbs = path.resolve(String(workspaceRoot));
      const absF = path.isAbsolute(rawStr) ? path.resolve(rawStr) : path.resolve(wsAbs, rawStr);
      const rel = path.relative(wsAbs, absF).replace(/\\/g, '/').replace(/^\.\//, '');
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        return sanitiseAscii(rel).trim();
      }
    } catch (_) {}
  }
  return sanitiseAscii(rawStr.replace(/\\/g, '/').replace(/^\.\//, '')).trim();
}

function coerceNonNegInt(val, fallback = 0) {
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : fallback;
}

function recordJobMetricsInSqlite(workspaceRoot, metricsPayload = {}, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, saved: false };
  try {
    const payload = (metricsPayload && typeof metricsPayload === 'object') ? metricsPayload : {};
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const wsNorm = normaliseWorkspaceRoot(workspaceRoot);
    const programId = payload.program_id ? sanitiseAscii(payload.program_id) : computeProgramId(workspaceRoot);
    const nowIso = opts.nowIso || payload.completed_at || new Date().toISOString();
    const metricId = payload.metric_id
      ? sanitiseAscii(payload.metric_id)
      : `MET-${wsHash}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const feature = payload.feature ? sanitiseAscii(payload.feature).slice(0, 240) : null;
    const waveNum = Math.max(1, coerceNonNegInt(payload.wave_num, 1));
    const execProfile = payload.executor_profile ? sanitiseAscii(payload.executor_profile) : 'hydrogen';
    const stepsTotal = coerceNonNegInt(payload.steps_total, 0);
    const firstPassSteps = Math.min(stepsTotal > 0 ? stepsTotal : Number.MAX_SAFE_INTEGER, coerceNonNegInt(payload.first_pass_steps, 0));
    const retryCount = coerceNonNegInt(payload.retry_count, 0);
    const amendmentsCount = coerceNonNegInt(payload.amendments_count, 0);
    const remediationPasses = coerceNonNegInt(payload.remediation_passes, 0);
    const defectsCaught = coerceNonNegInt(payload.defects_caught, 0);
    const defectsResolved = coerceNonNegInt(payload.defects_resolved, 0);
    const sliceCacheHits = coerceNonNegInt(payload.slice_cache_hits, 0);
    const durationMs = coerceNonNegInt(payload.duration_ms, 0);

    prep(db, `
      INSERT INTO job_metrics (
        metric_id, workspace_hash, workspace_root, program_id, feature, wave_num,
        executor_profile, steps_total, first_pass_steps, retry_count, amendments_count,
        remediation_passes, defects_caught, defects_resolved, slice_cache_hits,
        duration_ms, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(metric_id) DO UPDATE SET
        feature = COALESCE(excluded.feature, job_metrics.feature),
        wave_num = excluded.wave_num,
        executor_profile = COALESCE(excluded.executor_profile, job_metrics.executor_profile),
        steps_total = excluded.steps_total,
        first_pass_steps = excluded.first_pass_steps,
        retry_count = excluded.retry_count,
        amendments_count = excluded.amendments_count,
        remediation_passes = excluded.remediation_passes,
        defects_caught = excluded.defects_caught,
        defects_resolved = excluded.defects_resolved,
        slice_cache_hits = excluded.slice_cache_hits,
        duration_ms = excluded.duration_ms,
        completed_at = excluded.completed_at
    `).run(
      metricId, wsHash, wsNorm, programId, feature, waveNum,
      execProfile, stepsTotal, firstPassSteps, retryCount, amendmentsCount,
      remediationPasses, defectsCaught, defectsResolved, sliceCacheHits,
      durationMs, nowIso
    );
    return { ok: true, available: true, saved: true, metricId, workspaceHash: wsHash };
  } catch (_) {
    return { ok: false, available: false, saved: false };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function queryJobMetricsInSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: true, available: false, metrics: [], summary: null };
  try {
    const tbl = prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'job_metrics'").get();
    if (!tbl) return { ok: true, available: true, metrics: [], summary: null };
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const includeAll = Boolean(opts.includeAllWorkspaces === true);
    const limit = Math.max(1, Math.min(100, parseInt(opts.limit, 10) || 20));
    const rows = prep(db, `
      SELECT * FROM job_metrics
      WHERE (? = 1 OR workspace_hash = ?)
      ORDER BY completed_at DESC
      LIMIT ?
    `).all(includeAll ? 1 : 0, wsHash, limit);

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
        totalDefectsResolved
      }
    };
  } catch (_) {
    return { ok: true, available: false, metrics: [], summary: null };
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
        upsertStmt.run(
          wsHash,
          normFile,
          touchDelta,
          retryDelta,
          rollbackDelta,
          defectDelta,
          severity,
          nowIso
        );
        recordedFiles.push(normFile);
      }
    }
    return { ok: true, available: true, recorded: recordedFiles.length, targetFiles: recordedFiles };
  } catch (_) {
    return { ok: false, available: false, recorded: 0, targetFiles: [] };
  } finally {
    if (localDb) closePlansDb(db);
  }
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
    const normTargets = [];
    const seen = new Set();
    for (const rf of rawTargets) {
      const nf = normaliseRiskTargetFile(workspaceRoot, rf);
      if (!nf) continue;
      const key = nf.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      normTargets.push(nf);
    }

    const allRows = prep(db, `
      SELECT
        target_file,
        touch_count,
        retry_count,
        rollback_count,
        defect_count,
        last_defect_severity,
        last_event_at,
        (defect_count * 5 + rollback_count * 3 + retry_count * 2 + CASE WHEN touch_count >= 5 THEN 1 ELSE 0 END) AS risk_score
      FROM file_risk_stats
      WHERE workspace_hash = ?
        AND (defect_count > 0 OR rollback_count > 0 OR retry_count > 0 OR touch_count >= 5)
      ORDER BY risk_score DESC, defect_count DESC, rollback_count DESC, retry_count DESC, last_event_at DESC
    `).all(wsHash);

    const filtered = normTargets.length > 0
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
  } catch (_) {
    return { ok: true, available: false, hotspots: [], anirBanner: '' };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

const SHARED_ADVERSARIAL_DOM_AUDIT_VIEWPORTS = Object.freeze(['1920x1080', '1366x768']);

const SHARED_ADVERSARIAL_DOM_AUDIT_RUBRIC = [
  '### Part 2: Adversarial Dialog, Tabulator & Whitespace DOM Audit Rubric',
  '- **Mandatory Viewports**: Execute the DOM audit probe at both `1920x1080` (desktop) and `1366x768` (laptop) before sign-off.',
  '- **Dialog / Modal Geometry**: Every open dialog must fit strictly within `window.innerWidth` and `window.innerHeight`, with primary/cancel footer actions fully visible and clickable without vertical clipping.',
  '- **Tabulator / Data Grid Integrity**: Verify `.tabulator` header cells align with body columns (`misaligned_cols === 0`), headers are not dropped, horizontal scrollbar is absent unless intentional, and populated grids do not collapse to zero visible rows.',
  '- **Whitespace & Density Budget**: Compute visible content coverage vs viewport area. Flag any >10% whitespace jump relative to recorded `ui_baselines`, horizontal overflow (`scrollWidth > innerWidth`), or hidden-overflow text clipping.',
  '- **Runtime Hygiene**: Zero uncaught exceptions or console errors across route transitions and modal open/close cycles.',
  '- **Baseline Regression Diff**: Pass the probe JSON output to `planning_archive(action: "baseline", sub_action: "diff", ...)` to check against stored `ui_baselines`.'
].join('\n');

const SHARED_ADVERSARIAL_DOM_AUDIT_PROBE = [
  '(() => {',
  '  const vw = window.innerWidth || 1;',
  '  const vh = window.innerHeight || 1;',
  '  const docEl = document.documentElement;',
  '  const horizontalOverflowPx = Math.max(0, (docEl ? docEl.scrollWidth : 0) - vw);',
  '  let clippedElements = 0;',
  '  let occupiedArea = 0;',
  '  const nodes = document.querySelectorAll("main, section, article, table, form, .tabulator, [role=dialog], .modal, button, input, select, textarea");',
  '  for (const el of nodes) {',
  '    const st = window.getComputedStyle(el);',
  '    if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity || "1") === 0) continue;',
  '    const r = el.getBoundingClientRect();',
  '    if (r.width <= 0 || r.height <= 0) continue;',
  '    const ix = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));',
  '    const iy = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));',
  '    occupiedArea += (ix * iy);',
  '    if ((st.overflowX === "hidden" || st.overflow === "hidden") && el.scrollWidth > el.clientWidth + 2) clippedElements++;',
  '    if ((st.overflowY === "hidden" || st.overflow === "hidden") && el.scrollHeight > el.clientHeight + 2) clippedElements++;',
  '  }',
  '  const coverageRatio = Math.min(1, occupiedArea / Math.max(1, vw * vh));',
  '  const whitespaceRatio = Number(Math.max(0, 1 - coverageRatio).toFixed(4));',
  '  let dialogClipped = false;',
  '  const dialogs = document.querySelectorAll("[role=dialog], dialog[open], .modal.show, .modal-dialog");',
  '  for (const dlg of dialogs) {',
  '    const r = dlg.getBoundingClientRect();',
  '    if (r.width > 0 && r.height > 0 && (r.left < -1 || r.top < -1 || r.right > vw + 1 || r.bottom > vh + 1)) {',
  '      dialogClipped = true;',
  '    }',
  '  }',
  '  const tabHeaders = document.querySelectorAll(".tabulator .tabulator-col").length;',
  '  const tabRows = document.querySelectorAll(".tabulator .tabulator-row").length;',
  '  let tabMisalignedCols = 0;',
  '  const firstRowCells = document.querySelectorAll(".tabulator .tabulator-row:first-child .tabulator-cell");',
  '  const headerCols = document.querySelectorAll(".tabulator .tabulator-col");',
  '  const pairCount = Math.min(firstRowCells.length, headerCols.length);',
  '  for (let i = 0; i < pairCount; i++) {',
  '    const hr = headerCols[i].getBoundingClientRect();',
  '    const cr = firstRowCells[i].getBoundingClientRect();',
  '    if (Math.abs(hr.left - cr.left) > 3 || Math.abs(hr.width - cr.width) > 3) tabMisalignedCols++;',
  '  }',
  '  return {',
  '    viewport: vw + "x" + vh,',
  '    whitespace_ratio: whitespaceRatio,',
  '    horizontal_overflow_px: horizontalOverflowPx,',
  '    clipped_elements: clippedElements,',
  '    dialog_clipped: dialogClipped,',
  '    tabulator_headers: tabHeaders,',
  '    tabulator_rows: tabRows,',
  '    tabulator_misaligned_cols: tabMisalignedCols',
  '  };',
  '})()'
].join('\n');

function formatBytesCompact(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function listPlanArchivesInSqlite(workspaceRoot, opts = {}) {
  const readonly = Boolean(opts && opts.readonly);
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly });
  if (!db) {
    return {
      ok: true,
      available: false,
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
      savingsSummary: 'No plan archives stored.'
    };
  }
  try {
    if (!hasWave2Tables(db)) {
      return {
        ok: true,
        available: true,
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
        savingsSummary: 'No plan archives stored.'
      };
    }
    if (!readonly && opts.skipPurge !== true) {
      try { purgeExpiredRollingArchives(workspaceRoot, { db, nowIso: opts.nowIso }); } catch (_) {}
    }
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const clauses = ['workspace_hash = ?'];
    const params = [wsHash];
    if (opts.collection) {
      clauses.push('collection_name = ?');
      params.push(sanitiseAscii(String(opts.collection).trim()));
    }
    if (opts.retentionMode === 'rolling' || opts.retentionMode === 'permanent') {
      clauses.push('retention_mode = ?');
      params.push(opts.retentionMode);
    }
    if (opts.status) {
      clauses.push('status = ?');
      params.push(String(opts.status).toUpperCase());
    }
    const limit = Math.max(1, Math.min(200, Number(opts.limit) || 50));
    params.push(limit);

    const rows = prep(db, `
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
      try { coverage = JSON.parse(r.coverage_json || '{}'); } catch (_) {}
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
        savings_line: `${r.compression_codec}: ${formatBytesCompact(storedB)} vs ${formatBytesCompact(rawB)} raw (${savingsPct}% saved)`,
        payload_sha256: r.payload_sha256,
        plan_path: r.plan_path || null,
        archived_at: r.archived_at,
        updated_at: r.updated_at,
        coverage
      };
    });

    const totalSavedBytes = Math.max(0, totalRawBytes - totalStoredBytes);
    const totalSavingsPct = totalRawBytes > 0 ? Math.round((totalSavedBytes / totalRawBytes) * 100) : 0;
    const collections = Array.from(collSet).sort();
    const savingsSummary = archives.length > 0
      ? `Stored ${formatBytesCompact(totalStoredBytes)} vs ${formatBytesCompact(totalRawBytes)} raw (${totalSavingsPct}% saved across ${archives.length} archive(s): ${pinnedCount} pinned, ${rollingCount} rolling)`
      : 'No plan archives stored for this workspace.';

    return {
      ok: true,
      available: true,
      archives,
      totals: {
        count: archives.length,
        pinnedCount,
        rollingCount,
        expiringSoonCount,
        collections,
        totalRawBytes,
        totalStoredBytes,
        totalSavedBytes,
        totalSavingsPct
      },
      savingsSummary
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function getPlanArchiveInSqlite(workspaceRoot, archiveId, opts = {}) {
  const cleanId = sanitiseAscii(archiveId || '').trim();
  if (!cleanId) return { ok: false, available: true, error: 'ARCHIVE_ID_REQUIRED', detail: 'archive_id is required.' };
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: false, available: false, error: 'DB_UNAVAILABLE' };
  try {
    if (!hasWave2Tables(db)) {
      return { ok: false, available: true, error: 'ARCHIVE_NOT_FOUND', archiveId: cleanId };
    }
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const row = opts.anyWorkspace === true
      ? prep(db, 'SELECT * FROM plan_archives WHERE archive_id = ?').get(cleanId)
      : prep(db, 'SELECT * FROM plan_archives WHERE archive_id = ? AND workspace_hash = ?').get(cleanId, wsHash);
    if (!row) {
      return { ok: false, available: true, error: 'ARCHIVE_NOT_FOUND', archiveId: cleanId };
    }
    const dec = decompressArchivePayload(row.payload_blob, row.compression_codec, row.payload_sha256);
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
    try { coverage = JSON.parse(row.coverage_json || '{}'); } catch (_) {}
    try { payload = JSON.parse(dec.rawText); } catch (_) { payload = { raw: dec.rawText }; }
    const rawB = Number(row.raw_bytes) || dec.rawBytes;
    const storedB = Number(row.stored_bytes) || 0;
    const savingsPct = rawB > 0 ? Math.round((Math.max(0, rawB - storedB) / rawB) * 100) : 0;

    return {
      ok: true,
      available: true,
      archive: {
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
      }
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function pinPlanArchiveInSqlite(workspaceRoot, archiveId, collectionName, opts = {}) {
  const cleanId = sanitiseAscii(archiveId || '').trim();
  const cleanColl = sanitiseAscii(collectionName || '').trim();
  if (!cleanId) return { ok: false, available: true, error: 'ARCHIVE_ID_REQUIRED', detail: 'archive_id is required to pin an archive.' };
  if (!cleanColl) return { ok: false, available: true, error: 'COLLECTION_REQUIRED', detail: 'A non-empty collection name is required to pin an archive permanently.' };
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, error: 'DB_UNAVAILABLE' };
  try {
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const existing = prep(db, 'SELECT archive_id, compression_codec, stored_bytes, raw_bytes FROM plan_archives WHERE archive_id = ? AND workspace_hash = ?').get(cleanId, wsHash);
    if (!existing) {
      return { ok: false, available: true, error: 'ARCHIVE_NOT_FOUND', archiveId: cleanId };
    }
    const nowIso = opts.nowIso || new Date().toISOString();
    prep(db, `
      UPDATE plan_archives
      SET collection_name = ?,
          retention_mode = 'permanent',
          ttl_days = NULL,
          expires_at = NULL,
          updated_at = ?
      WHERE archive_id = ? AND workspace_hash = ?
    `).run(cleanColl, nowIso, cleanId, wsHash);

    const brotliUpgrade = upgradeCollectionToBrotliInSqlite(workspaceRoot, cleanColl, { db, nowIso, force: opts.forceBrotli === true });
    const updated = prep(db, 'SELECT compression_codec, stored_bytes, raw_bytes FROM plan_archives WHERE archive_id = ? AND workspace_hash = ?').get(cleanId, wsHash);
    return {
      ok: true,
      available: true,
      pinned: true,
      archiveId: cleanId,
      collectionName: cleanColl,
      retentionMode: 'permanent',
      expiresAt: null,
      codec: updated ? updated.compression_codec : existing.compression_codec,
      storedBytes: updated ? Number(updated.stored_bytes) : Number(existing.stored_bytes),
      rawBytes: updated ? Number(updated.raw_bytes) : Number(existing.raw_bytes),
      brotliUpgrade
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function deletePlanArchiveInSqlite(workspaceRoot, opts = {}) {
  const cleanId = opts.archiveId ? sanitiseAscii(opts.archiveId).trim() : '';
  const cleanColl = opts.collection ? sanitiseAscii(opts.collection).trim() : '';
  if (!cleanId && !cleanColl) {
    return { ok: false, available: true, error: 'TARGET_REQUIRED', detail: 'Provide archive_id or collection to delete.' };
  }
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, error: 'DB_UNAVAILABLE' };
  try {
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const rows = cleanId
      ? prep(db, `
          SELECT archive_id, collection_name, feature, wave_num, status, retention_mode, stored_bytes, archived_at
          FROM plan_archives
          WHERE workspace_hash = ? AND archive_id = ?
        `).all(wsHash, cleanId)
      : prep(db, `
          SELECT archive_id, collection_name, feature, wave_num, status, retention_mode, stored_bytes, archived_at
          FROM plan_archives
          WHERE workspace_hash = ? AND collection_name = ?
          ORDER BY archived_at DESC
        `).all(wsHash, cleanColl);

    if (rows.length === 0) {
      return { ok: false, available: true, error: 'ARCHIVE_NOT_FOUND', matchedCount: 0 };
    }

    const targets = rows.map(r => ({
      archive_id: r.archive_id,
      collection_name: r.collection_name || null,
      feature: r.feature,
      wave_num: Number(r.wave_num) || 1,
      status: r.status,
      retention_mode: r.retention_mode,
      stored_bytes: Number(r.stored_bytes) || 0,
      archived_at: r.archived_at
    }));

    if (opts.confirm !== true) {
      return {
        ok: true,
        available: true,
        dryRun: true,
        deleted: false,
        confirmRequired: true,
        matchedCount: targets.length,
        targets,
        warning: `DRY-RUN PREVIEW ONLY: Zero rows deleted. ${targets.length} archive(s) matched. Re-run with confirm: true to permanently delete.`
      };
    }

    const delRes = cleanId
      ? prep(db, 'DELETE FROM plan_archives WHERE workspace_hash = ? AND archive_id = ?').run(wsHash, cleanId)
      : prep(db, 'DELETE FROM plan_archives WHERE workspace_hash = ? AND collection_name = ?').run(wsHash, cleanColl);
    return {
      ok: true,
      available: true,
      dryRun: false,
      deleted: true,
      confirmRequired: false,
      deletedCount: Number(delRes && delRes.changes) || 0,
      targets
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function isPathInsideRoot(candidatePath, rootDir) {
  if (!candidatePath || !rootDir) return false;
  const resolvedCand = path.resolve(candidatePath);
  const resolvedRoot = path.resolve(rootDir);
  const normCand = process.platform === 'win32' ? resolvedCand.toLowerCase() : resolvedCand;
  const normRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
  const rel = path.relative(normRoot, normCand);
  return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function getAllowedExportRoots(workspaceRoot, extraRoots = []) {
  const roots = [];
  if (workspaceRoot) roots.push(path.resolve(String(workspaceRoot)));
  const userHome = (pgState && pgState.USER_HOME) || process.env.USERPROFILE || process.env.HOME || '';
  if (userHome) {
    roots.push(path.resolve(path.join(userHome, '.gemini', 'antigravity', 'brain')));
  }
  if (Array.isArray(extraRoots)) {
    for (const r of extraRoots) {
      if (r && String(r).trim()) roots.push(path.resolve(String(r).trim()));
    }
  }
  return roots;
}

function exportPlanArchiveMarkdown(workspaceRoot, opts = {}) {
  const rawOutPath = opts.outPath || opts.out_path || '';
  if (!rawOutPath || typeof rawOutPath !== 'string' || rawOutPath.includes('\0')) {
    return { ok: false, available: true, error: 'INVALID_OUT_PATH', detail: 'A valid out_path inside the workspace or brain directory is required.' };
  }
  const resolvedOut = path.isAbsolute(rawOutPath)
    ? path.resolve(rawOutPath)
    : path.resolve(String(workspaceRoot || '.'), rawOutPath);
  const allowedRoots = getAllowedExportRoots(workspaceRoot, opts.allowedRoots);
  const isAllowed = allowedRoots.some(root => isPathInsideRoot(resolvedOut, root));
  if (!isAllowed) {
    return {
      ok: false,
      available: true,
      error: 'PATH_TRAVERSAL_BLOCKED',
      outPath: resolvedOut,
      detail: 'out_path must reside strictly inside the active workspace or Antigravity brain directory.'
    };
  }

  const cleanId = opts.archiveId ? sanitiseAscii(opts.archiveId).trim() : '';
  const cleanColl = opts.collection ? sanitiseAscii(opts.collection).trim() : '';
  if (!cleanId && !cleanColl) {
    return { ok: false, available: true, error: 'TARGET_REQUIRED', detail: 'Provide archive_id or collection to export.' };
  }

  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: false, available: false, error: 'DB_UNAVAILABLE' };
  try {
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const idRows = cleanId
      ? prep(db, 'SELECT archive_id FROM plan_archives WHERE workspace_hash = ? AND archive_id = ?').all(wsHash, cleanId)
      : prep(db, 'SELECT archive_id FROM plan_archives WHERE workspace_hash = ? AND collection_name = ? ORDER BY archived_at ASC, archive_id ASC').all(wsHash, cleanColl);

    if (idRows.length === 0) {
      return { ok: false, available: true, error: 'ARCHIVE_NOT_FOUND' };
    }

    const loaded = [];
    for (const r of idRows) {
      const res = getPlanArchiveInSqlite(workspaceRoot, r.archive_id, { db });
      if (!res.ok) return res;
      loaded.push(res.archive);
    }

    const lines = [
      `# Plan Archive Export${cleanColl ? `: ${cleanColl}` : ''}`,
      '',
      `- **Workspace**: \`${normaliseWorkspaceRoot(workspaceRoot)}\``,
      `- **Exported At**: ${new Date().toISOString()}`,
      `- **Archives Included**: ${loaded.length}`,
      ''
    ];

    for (const arc of loaded) {
      const cov = arc.coverage || {};
      const files = Array.isArray(cov.files_touched) ? cov.files_touched : [];
      const steps = Array.isArray(cov.step_titles) ? cov.step_titles : [];
      lines.push(`## ${sanitiseAscii(arc.feature)} (${arc.archive_id})`);
      lines.push('');
      lines.push(`- **Collection**: ${arc.collection_name || 'rolling (unassigned)'}`);
      lines.push(`- **Wave**: ${arc.wave_num}/${arc.total_waves} | **Status**: ${arc.status} | **Retention**: ${arc.retention_mode}`);
      lines.push(`- **Compression**: ${arc.compression_codec} (${arc.stored_bytes} B stored vs ${arc.raw_bytes} B raw, ${arc.savings_pct}% saved)`);
      lines.push(`- **Verified SHA-256**: \`${arc.verified_sha256}\``);
      lines.push(`- **Steps**: ${arc.steps_completed}/${arc.steps_total} | **Defects**: ${arc.defects_resolved}/${arc.defects_caught} resolved`);
      lines.push(`- **Archived At**: ${arc.archived_at}`);
      if (files.length > 0) {
        lines.push(`- **Files Touched (${files.length})**: ${files.map(f => `\`${sanitiseAscii(f)}\``).join(', ')}`);
      }
      if (steps.length > 0) {
        lines.push('');
        lines.push('### Steps');
        for (const s of steps) {
          lines.push(`- [W${s.wave_num || arc.wave_num} S${s.step_num}] (${s.status}) ${sanitiseAscii(s.title)}`);
        }
      }
      const mdBody = arc.payload && typeof arc.payload.plan_markdown === 'string' ? arc.payload.plan_markdown.trim() : '';
      if (mdBody) {
        lines.push('');
        lines.push('### Original Blueprint');
        lines.push('```markdown');
        lines.push(sanitiseAscii(mdBody));
        lines.push('```');
      }
      lines.push('');
    }

    const outContent = sanitiseAscii(lines.join('\n').replace(/\r\n/g, '\n')) + '\n';
    const parentDir = path.dirname(resolvedOut);
    if (!fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }
    fs.writeFileSync(resolvedOut, outContent, 'utf8');
    const outBuf = Buffer.from(outContent, 'utf8');
    const fileSha256 = crypto.createHash('sha256').update(outBuf).digest('hex');

    return {
      ok: true,
      available: true,
      exported: true,
      outPath: resolvedOut,
      archiveCount: loaded.length,
      bytesWritten: outBuf.length,
      fileSha256
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function saveModuleInvariantInSqlite(workspaceRoot, invariantObj = {}, opts = {}) {
  const targetPattern = sanitiseAscii(invariantObj.target_pattern || invariantObj.targetPattern || '').trim();
  const ruleText = sanitiseAscii(invariantObj.rule_text || invariantObj.ruleText || '').trim();
  if (!targetPattern || !ruleText) {
    return { ok: false, available: true, error: 'INVARIANT_FIELDS_REQUIRED', detail: 'Both target_pattern and rule_text are required.' };
  }
  const sevRaw = String(invariantObj.severity || 'P1').toUpperCase();
  const severity = (sevRaw === 'P0' || sevRaw === 'P1' || sevRaw === 'P2') ? sevRaw : 'P1';
  const rawColl = invariantObj.collection_name != null ? invariantObj.collection_name : invariantObj.collection;
  const collectionName = rawColl ? sanitiseAscii(String(rawColl).trim()) : null;
  const active = invariantObj.active === false || invariantObj.active === 0 ? 0 : 1;

  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, error: 'DB_UNAVAILABLE' };
  try {
    const wsRoot = normaliseWorkspaceRoot(workspaceRoot);
    const wsHash = computeWorkspaceHash(wsRoot);
    const nowIso = opts.nowIso || new Date().toISOString();
    const invariantId = invariantObj.invariant_id || invariantObj.invariantId
      ? sanitiseAscii(invariantObj.invariant_id || invariantObj.invariantId).trim()
      : `INV-${wsHash.slice(0, 8)}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;

    prep(db, `
      INSERT INTO module_invariants (
        invariant_id, workspace_hash, workspace_root, collection_name,
        target_pattern, rule_text, severity, active, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(invariant_id) DO UPDATE SET
        collection_name = excluded.collection_name,
        target_pattern = excluded.target_pattern,
        rule_text = excluded.rule_text,
        severity = excluded.severity,
        active = excluded.active,
        updated_at = excluded.updated_at
    `).run(invariantId, wsHash, wsRoot, collectionName, targetPattern, ruleText, severity, active, nowIso, nowIso);

    return {
      ok: true,
      available: true,
      saved: true,
      invariantId,
      collectionName,
      targetPattern,
      ruleText,
      severity,
      active: Boolean(active)
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function listModuleInvariantsInSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: true, available: false, invariants: [] };
  try {
    if (!hasWave2Tables(db)) return { ok: true, available: true, invariants: [] };
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const clauses = ['workspace_hash = ?'];
    const params = [wsHash];
    if (opts.includeInactive !== true) {
      clauses.push('active = 1');
    }
    if (opts.collection) {
      clauses.push('collection_name = ?');
      params.push(sanitiseAscii(String(opts.collection).trim()));
    }
    const rows = prep(db, `
      SELECT invariant_id, collection_name, target_pattern, rule_text, severity, active, created_at, updated_at
      FROM module_invariants
      WHERE ${clauses.join(' AND ')}
      ORDER BY CASE severity WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 ELSE 2 END ASC, updated_at DESC
    `).all(...params);
    return {
      ok: true,
      available: true,
      invariants: rows.map(r => ({
        invariant_id: r.invariant_id,
        collection_name: r.collection_name || null,
        target_pattern: r.target_pattern,
        rule_text: r.rule_text,
        severity: r.severity,
        active: Boolean(r.active),
        created_at: r.created_at,
        updated_at: r.updated_at
      }))
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function deleteModuleInvariantInSqlite(workspaceRoot, invariantId, opts = {}) {
  const cleanId = sanitiseAscii(invariantId || '').trim();
  if (!cleanId) return { ok: false, available: true, error: 'INVARIANT_ID_REQUIRED', detail: 'invariant_id is required.' };
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, error: 'DB_UNAVAILABLE' };
  try {
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const res = prep(db, 'DELETE FROM module_invariants WHERE workspace_hash = ? AND invariant_id = ?').run(wsHash, cleanId);
    const deletedCount = Number(res && res.changes) || 0;
    return {
      ok: deletedCount > 0,
      available: true,
      deleted: deletedCount > 0,
      deletedCount,
      invariantId: cleanId,
      error: deletedCount > 0 ? undefined : 'INVARIANT_NOT_FOUND'
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function matchesInvariantPattern(pattern, targetFiles, feature, rowCollection, queryCollection) {
  const pat = String(pattern || '').trim();
  if (!pat) return false;
  const qColl = queryCollection ? String(queryCollection).trim().toLowerCase() : '';
  const rColl = rowCollection ? String(rowCollection).trim().toLowerCase() : '';
  if (rColl && qColl && rColl !== qColl) return false;
  if (pat === '*') return !rColl || (Boolean(qColl) && rColl === qColl);

  const collapsed = pat.replace(/\*+/g, '*');
  const escaped = collapsed.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  const re = new RegExp(escaped, 'i');
  const normFiles = Array.isArray(targetFiles) ? targetFiles.map(f => String(f || '').replace(/\\/g, '/')) : [];
  if (normFiles.some(f => re.test(f))) return true;
  if (feature && re.test(String(feature))) return true;
  return false;
}

function queryMatchingInvariantsInSqlite(workspaceRoot, matchOpts = {}, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: true, available: false, invariants: [], anirBanner: '' };
  try {
    if (!hasWave2Tables(db)) return { ok: true, available: true, invariants: [], anirBanner: '' };
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const rows = prep(db, `
      SELECT invariant_id, collection_name, target_pattern, rule_text, severity, updated_at
      FROM module_invariants
      WHERE workspace_hash = ? AND active = 1
      ORDER BY CASE severity WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 ELSE 2 END ASC, updated_at DESC
    `).all(wsHash);

    const targetFiles = Array.isArray(matchOpts.targetFiles) ? matchOpts.targetFiles : [];
    const feature = String(matchOpts.feature || '');
    const collection = matchOpts.collection || matchOpts.collectionName || null;

    const matched = rows.filter(r =>
      matchesInvariantPattern(r.target_pattern, targetFiles, feature, r.collection_name, collection)
    ).map(r => ({
      invariant_id: r.invariant_id,
      collection_name: r.collection_name || null,
      target_pattern: r.target_pattern,
      rule_text: r.rule_text,
      severity: r.severity,
      updated_at: r.updated_at
    }));

    const anirBanner = matched.length > 0
      ? `[MODULE_INVARIANTS: ${matched.length} active rule(s) | ${matched.slice(0, 6).map(m => `${m.invariant_id}(${m.severity},${m.target_pattern}): ${m.rule_text}`).join(' ; ')}]`
      : '';

    return { ok: true, available: true, invariants: matched, anirBanner };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function normaliseWhitespaceRatio(val) {
  const num = Number(val);
  if (!Number.isFinite(num) || num < 0) return null;
  return num > 1 ? num / 100 : num;
}

function recordUiBaselineInSqlite(workspaceRoot, baselineObj = {}, opts = {}) {
  const routeOrModal = sanitiseAscii(baselineObj.route_or_modal || baselineObj.routeOrModal || '').trim();
  const viewport = sanitiseAscii(baselineObj.viewport || '').trim();
  if (!routeOrModal || !viewport) {
    return { ok: false, available: true, error: 'BASELINE_FIELDS_REQUIRED', detail: 'Both route_or_modal and viewport are required.' };
  }
  let geometryObj = baselineObj.geometry;
  if (typeof geometryObj === 'string') {
    try { geometryObj = JSON.parse(geometryObj); } catch (_) {
      return { ok: false, available: true, error: 'INVALID_GEOMETRY_JSON', detail: 'geometry must be a valid JSON object.' };
    }
  }
  if (!geometryObj || typeof geometryObj !== 'object' || Array.isArray(geometryObj)) {
    return { ok: false, available: true, error: 'INVALID_GEOMETRY', detail: 'geometry must be a non-null object.' };
  }
  const rawColl = baselineObj.collection_name != null ? baselineObj.collection_name : baselineObj.collection;
  const collectionName = rawColl ? sanitiseAscii(String(rawColl).trim()) : 'default';

  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, error: 'DB_UNAVAILABLE' };
  try {
    const wsRoot = normaliseWorkspaceRoot(workspaceRoot);
    const wsHash = computeWorkspaceHash(wsRoot);
    const nowIso = opts.nowIso || new Date().toISOString();
    const baselineId = `UIB-${wsHash.slice(0, 8)}-${crypto.createHash('sha256').update(`${collectionName}|${routeOrModal}|${viewport}`).digest('hex').slice(0, 10)}`;
    const geometryJson = JSON.stringify(geometryObj);

    prep(db, `
      INSERT INTO ui_baselines (
        baseline_id, workspace_hash, workspace_root, collection_name,
        route_or_modal, viewport, geometry_json, recorded_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_hash, collection_name, route_or_modal, viewport) DO UPDATE SET
        geometry_json = excluded.geometry_json,
        updated_at = excluded.updated_at
    `).run(baselineId, wsHash, wsRoot, collectionName, routeOrModal, viewport, geometryJson, nowIso, nowIso);

    return {
      ok: true,
      available: true,
      saved: true,
      baselineId,
      collectionName,
      routeOrModal,
      viewport,
      geometry: geometryObj,
      updatedAt: nowIso
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function listUiBaselinesInSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: true, available: false, baselines: [] };
  try {
    if (!hasWave2Tables(db)) return { ok: true, available: true, baselines: [] };
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const clauses = ['workspace_hash = ?'];
    const params = [wsHash];
    if (opts.collection) {
      clauses.push('collection_name = ?');
      params.push(sanitiseAscii(String(opts.collection).trim()));
    }
    if (opts.routeOrModal) {
      clauses.push('route_or_modal = ?');
      params.push(sanitiseAscii(String(opts.routeOrModal).trim()));
    }
    if (opts.viewport) {
      clauses.push('viewport = ?');
      params.push(sanitiseAscii(String(opts.viewport).trim()));
    }
    const rows = prep(db, `
      SELECT baseline_id, collection_name, route_or_modal, viewport, geometry_json, recorded_at, updated_at
      FROM ui_baselines
      WHERE ${clauses.join(' AND ')}
      ORDER BY collection_name ASC, route_or_modal ASC, viewport ASC
    `).all(...params);
    return {
      ok: true,
      available: true,
      baselines: rows.map(r => {
        let geom = {};
        try { geom = JSON.parse(r.geometry_json || '{}'); } catch (_) {}
        return {
          baseline_id: r.baseline_id,
          collection_name: r.collection_name,
          route_or_modal: r.route_or_modal,
          viewport: r.viewport,
          geometry: geom,
          recorded_at: r.recorded_at,
          updated_at: r.updated_at
        };
      })
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function diffUiBaselineInSqlite(workspaceRoot, currentObj = {}, opts = {}) {
  const routeOrModal = sanitiseAscii(currentObj.route_or_modal || currentObj.routeOrModal || '').trim();
  const viewport = sanitiseAscii(currentObj.viewport || '').trim();
  if (!routeOrModal || !viewport) {
    return { ok: false, available: true, error: 'BASELINE_FIELDS_REQUIRED', detail: 'Both route_or_modal and viewport are required for diff.' };
  }
  let currGeom = currentObj.geometry;
  if (typeof currGeom === 'string') {
    try { currGeom = JSON.parse(currGeom); } catch (_) {
      return { ok: false, available: true, error: 'INVALID_GEOMETRY_JSON', detail: 'geometry must be a valid JSON object.' };
    }
  }
  if (!currGeom || typeof currGeom !== 'object' || Array.isArray(currGeom)) {
    return { ok: false, available: true, error: 'INVALID_GEOMETRY', detail: 'geometry must be a non-null object.' };
  }
  const rawColl = currentObj.collection_name != null ? currentObj.collection_name : currentObj.collection;
  const collectionName = rawColl ? sanitiseAscii(String(rawColl).trim()) : 'default';

  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: false, available: false, error: 'DB_UNAVAILABLE' };
  try {
    if (!hasWave2Tables(db)) {
      return {
        ok: true,
        available: true,
        baselineFound: false,
        passed: true,
        regressions: [],
        collectionName,
        routeOrModal,
        viewport,
        currentGeometry: currGeom,
        summary: `No prior UI baseline recorded for ${collectionName} | ${routeOrModal} @ ${viewport}.`
      };
    }
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const row = prep(db, `
      SELECT baseline_id, geometry_json, updated_at
      FROM ui_baselines
      WHERE workspace_hash = ? AND collection_name = ? AND route_or_modal = ? AND viewport = ?
    `).get(wsHash, collectionName, routeOrModal, viewport);

    if (!row) {
      return {
        ok: true,
        available: true,
        baselineFound: false,
        passed: true,
        regressions: [],
        collectionName,
        routeOrModal,
        viewport,
        currentGeometry: currGeom,
        summary: `No prior UI baseline recorded for ${collectionName} | ${routeOrModal} @ ${viewport}.`
      };
    }

    let baseGeom = {};
    try { baseGeom = JSON.parse(row.geometry_json || '{}'); } catch (_) {}

    const regressions = [];
    const baseWs = normaliseWhitespaceRatio(baseGeom.whitespace_ratio != null ? baseGeom.whitespace_ratio : baseGeom.whitespace_pct);
    const currWs = normaliseWhitespaceRatio(currGeom.whitespace_ratio != null ? currGeom.whitespace_ratio : currGeom.whitespace_pct);
    if (baseWs !== null && currWs !== null && (currWs - baseWs) > 0.10) {
      regressions.push({
        code: 'WHITESPACE_JUMP',
        severity: 'P1',
        detail: `Whitespace ratio jumped by +${((currWs - baseWs) * 100).toFixed(1)}% (${(baseWs * 100).toFixed(1)}% -> ${(currWs * 100).toFixed(1)}%, threshold >10.0%).`
      });
    }

    const baseOverflow = Number(baseGeom.horizontal_overflow_px) || 0;
    const currOverflow = Number(currGeom.horizontal_overflow_px) || 0;
    if (currOverflow > 0 && currOverflow > baseOverflow) {
      regressions.push({
        code: 'HORIZONTAL_OVERFLOW',
        severity: 'P0',
        detail: `Horizontal overflow regressed from ${baseOverflow}px to ${currOverflow}px.`
      });
    }

    const baseClipped = Number(baseGeom.clipped_elements) || 0;
    const currClipped = Number(currGeom.clipped_elements) || 0;
    if (currClipped > baseClipped) {
      regressions.push({
        code: 'CLIPPING_REGRESSION',
        severity: 'P0',
        detail: `Clipped elements increased from ${baseClipped} to ${currClipped}.`
      });
    }
    if (currGeom.dialog_clipped === true && baseGeom.dialog_clipped !== true) {
      regressions.push({
        code: 'DIALOG_CLIPPED',
        severity: 'P0',
        detail: 'Dialog/modal bounding box now clips outside the viewport.'
      });
    }

    const baseMisaligned = Number(baseGeom.tabulator_misaligned_cols) || 0;
    const currMisaligned = Number(currGeom.tabulator_misaligned_cols) || 0;
    if (currMisaligned > baseMisaligned) {
      regressions.push({
        code: 'TABULATOR_COLUMN_MISALIGNMENT',
        severity: 'P1',
        detail: `Tabulator misaligned columns increased from ${baseMisaligned} to ${currMisaligned}.`
      });
    }

    const baseTabRows = Number(baseGeom.tabulator_rows) || 0;
    const currTabRows = currGeom.tabulator_rows != null ? Number(currGeom.tabulator_rows) : baseTabRows;
    if (baseTabRows > 0 && currTabRows === 0) {
      regressions.push({
        code: 'TABULATOR_EMPTY_ROWS',
        severity: 'P0',
        detail: `Tabulator visible rows collapsed from ${baseTabRows} to 0.`
      });
    }

    const baseTabHeaders = Number(baseGeom.tabulator_headers) || 0;
    const currTabHeaders = currGeom.tabulator_headers != null ? Number(currGeom.tabulator_headers) : baseTabHeaders;
    if (baseTabHeaders > 0 && currTabHeaders < baseTabHeaders) {
      regressions.push({
        code: 'TABULATOR_HEADER_LOSS',
        severity: 'P1',
        detail: `Tabulator header count dropped from ${baseTabHeaders} to ${currTabHeaders}.`
      });
    }

    if (currGeom.tabulator_broken === true && baseGeom.tabulator_broken !== true) {
      regressions.push({
        code: 'TABULATOR_LAYOUT_BROKEN',
        severity: 'P0',
        detail: 'Tabulator grid reported broken layout state.'
      });
    }

    const baseErrors = Number(baseGeom.console_errors) || 0;
    const currErrors = Number(currGeom.console_errors) || 0;
    if (currErrors > baseErrors) {
      regressions.push({
        code: 'CONSOLE_ERROR_REGRESSION',
        severity: 'P1',
        detail: `Console error count increased from ${baseErrors} to ${currErrors}.`
      });
    }

    const passed = regressions.length === 0;
    return {
      ok: true,
      available: true,
      baselineFound: true,
      baselineId: row.baseline_id,
      passed,
      regressions,
      collectionName,
      routeOrModal,
      viewport,
      baselineGeometry: baseGeom,
      currentGeometry: currGeom,
      summary: passed
        ? `UI baseline PASS for ${collectionName} | ${routeOrModal} @ ${viewport} (0 regressions).`
        : `UI baseline REGRESSION for ${collectionName} | ${routeOrModal} @ ${viewport}: ${regressions.length} issue(s) [${regressions.map(r => r.code).join(', ')}].`
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function buildPrecisionBrowserPlanInSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: false, available: false, error: 'DB_UNAVAILABLE' };
  try {
    if (!hasWave2Tables(db)) {
      return {
        ok: false,
        available: true,
        error: 'NO_ARCHIVES_FOR_SCOPE',
        detail: 'No archived plans available yet (Wave 2 tables not initialised).'
      };
    }
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const cleanId = opts.archiveId ? sanitiseAscii(opts.archiveId).trim() : '';
    const cleanColl = opts.collection ? sanitiseAscii(opts.collection).trim() : '';

    let rows = [];
    let scopeLabel = '';
    if (cleanId) {
      rows = prep(db, `
        SELECT archive_id, collection_name, feature, wave_num, total_waves, status,
               retention_mode, coverage_json, archived_at
        FROM plan_archives
        WHERE workspace_hash = ? AND archive_id = ?
      `).all(wsHash, cleanId);
      scopeLabel = `Archive ${cleanId}`;
    } else if (cleanColl) {
      rows = prep(db, `
        SELECT archive_id, collection_name, feature, wave_num, total_waves, status,
               retention_mode, coverage_json, archived_at
        FROM plan_archives
        WHERE workspace_hash = ? AND collection_name = ?
        ORDER BY wave_num DESC, archived_at DESC
      `).all(wsHash, cleanColl);
      scopeLabel = `Collection ${cleanColl}`;
    } else {
      rows = prep(db, `
        SELECT archive_id, collection_name, feature, wave_num, total_waves, status,
               retention_mode, coverage_json, archived_at
        FROM plan_archives
        WHERE workspace_hash = ?
        ORDER BY archived_at DESC
        LIMIT 1
      `).all(wsHash);
      scopeLabel = rows.length > 0 ? `Latest Archive (${rows[0].archive_id})` : 'Active Workspace';
    }

    if (rows.length === 0) {
      return {
        ok: false,
        available: true,
        error: 'NO_ARCHIVES_FOR_SCOPE',
        detail: `No archived plans matched scope (${scopeLabel}). Archive or pin a plan first.`
      };
    }

    const latestWaveNum = rows.reduce((mx, r) => Math.max(mx, Number(r.wave_num) || 1), 1);
    const newestArchivedAt = rows.reduce((mx, r) => (r.archived_at > mx ? r.archived_at : mx), '');
    const allFiles = new Set();
    const matrix = [];

    for (let idx = 0; idx < rows.length; idx++) {
      const r = rows[idx];
      let cov = {};
      try { cov = JSON.parse(r.coverage_json || '{}'); } catch (_) {}
      const files = Array.isArray(cov.files_touched) ? cov.files_touched : [];
      for (const f of files) allFiles.add(f);
      const isLatest = (idx === 0) || ((Number(r.wave_num) || 1) === latestWaveNum && r.archived_at === newestArchivedAt);
      const waveTag = isLatest ? 'LATEST_WAVE' : 'PRIOR_WAVE';
      matrix.push({
        archive_id: r.archive_id,
        collection_name: r.collection_name || null,
        feature: r.feature,
        wave_num: Number(r.wave_num) || 1,
        total_waves: Number(r.total_waves) || 1,
        wave_tag: waveTag,
        status: r.status,
        retention_mode: r.retention_mode,
        steps_total: Number(cov.steps_total) || 0,
        steps_completed: Number(cov.steps_completed) || 0,
        files_touched: files,
        step_titles: Array.isArray(cov.step_titles) ? cov.step_titles : [],
        archived_at: r.archived_at
      });
    }

    const effectiveColl = cleanColl || (rows[0] && rows[0].collection_name) || null;
    const invRes = queryMatchingInvariantsInSqlite(workspaceRoot, {
      collection: effectiveColl,
      targetFiles: Array.from(allFiles),
      feature: rows.map(r => r.feature).join(' ')
    }, { db });
    const baseRes = listUiBaselinesInSqlite(workspaceRoot, {
      db,
      collection: effectiveColl || undefined
    });

    const lines = [
      `# Precision Browser Verification Plan (${scopeLabel})`,
      '',
      '### Part 1: Complete Job / Collection Coverage Matrix',
      `- **Scope**: ${scopeLabel} (${matrix.length} archived wave/job record(s))`,
      `- **Target Viewports**: ${SHARED_ADVERSARIAL_DOM_AUDIT_VIEWPORTS.join(', ')}`,
      `- **Distinct Files Touched**: ${allFiles.size}`,
      `- **Active Module Invariants Matched**: ${invRes.invariants.length}`,
      `- **Recorded UI Baselines**: ${baseRes.baselines.length}`,
      '',
      '| Tag | Wave | Archive ID | Feature | Status | Steps | Files |',
      '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |'
    ];

    for (const m of matrix) {
      const filesCell = m.files_touched.length > 0
        ? m.files_touched.slice(0, 4).map(f => `\`${sanitiseAscii(f)}\``).join(', ') + (m.files_touched.length > 4 ? ` (+${m.files_touched.length - 4})` : '')
        : '(none)';
      lines.push(`| \`${m.wave_tag}\` | W${m.wave_num}/${m.total_waves} | \`${m.archive_id}\` | ${sanitiseAscii(m.feature)} | ${m.status} | ${m.steps_completed}/${m.steps_total} | ${filesCell} |`);
    }

    if (invRes.invariants.length > 0) {
      lines.push('');
      lines.push('#### Active Module Invariants to Enforce');
      for (const inv of invRes.invariants) {
        lines.push(`- **[${inv.severity}]** \`${inv.invariant_id}\` (\`${inv.target_pattern}\`): ${sanitiseAscii(inv.rule_text)}`);
      }
    }

    if (baseRes.baselines.length > 0) {
      lines.push('');
      lines.push('#### Recorded UI Baselines for Regression Diff');
      for (const b of baseRes.baselines) {
        lines.push(`- \`${b.collection_name}\` | \`${b.route_or_modal}\` @ \`${b.viewport}\` (updated ${b.updated_at})`);
      }
    }

    lines.push('');
    lines.push(SHARED_ADVERSARIAL_DOM_AUDIT_RUBRIC);
    lines.push('');
    lines.push('#### Shared Adversarial DOM Audit JS Probe');
    lines.push('```javascript');
    lines.push(SHARED_ADVERSARIAL_DOM_AUDIT_PROBE);
    lines.push('```');

    return {
      ok: true,
      available: true,
      scope: scopeLabel,
      collection: effectiveColl,
      archiveCount: matrix.length,
      latestWave: latestWaveNum,
      viewports: [...SHARED_ADVERSARIAL_DOM_AUDIT_VIEWPORTS],
      invariantsCount: invRes.invariants.length,
      baselinesCount: baseRes.baselines.length,
      matrix,
      invariants: invRes.invariants,
      baselines: baseRes.baselines,
      probeScript: SHARED_ADVERSARIAL_DOM_AUDIT_PROBE,
      markdown: sanitiseAscii(lines.join('\n'))
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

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
      ORDER BY updated_at DESC, rowid DESC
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
    return {
      ok: true,
      available: true,
      workspaceHash: wsHash,
      count: entries.length,
      entries
    };
  } catch (_) {
    return { ok: false, available: false, entries: [] };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function upsertCachedFileHashesInSqlite(workspaceRoot, entries = [], opts = {}) {
  const items = Array.isArray(entries)
    ? entries.filter(e => e && e.filePath && e.digest && Number.isFinite(Number(e.size)) && Number.isFinite(Number(e.mtimeMs)))
    : [];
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
          ORDER BY updated_at DESC, rowid DESC
          LIMIT ?
        )
    `);
    let upserted = 0;
    let pruned = 0;
    db.exec('BEGIN IMMEDIATE;');
    try {
      for (const item of items) {
        const fp = path.resolve(String(item.filePath));
        upsertStmt.run(
          fp,
          wsHash,
          Math.trunc(Number(item.size)),
          Number(item.mtimeMs),
          String(item.digest),
          String(item.updatedAt || nowIso)
        );
        upserted++;
      }
      const cntRow = countStmt.get(wsHash);
      if (cntRow && Number(cntRow.cnt) > maxRows) {
        const delInfo = pruneStmt.run(wsHash, wsHash, maxRows);
        pruned = Number(delInfo && delInfo.changes) || 0;
      }
      db.exec('COMMIT;');
    } catch (txErr) {
      try { db.exec('ROLLBACK;'); } catch (_) {}
      throw txErr;
    }
    return {
      ok: true,
      available: true,
      workspaceHash: wsHash,
      upserted,
      pruned
    };
  } catch (_) {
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
  } catch (_) {
    return { ok: false, available: false, deleted: 0 };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

if (pgState && typeof pgState.registerSqliteStateLoader === 'function') {
  pgState.registerSqliteStateLoader(loadWorkspaceStateFromSqlite);
}

if (pgState && typeof pgState.registerFileHashCacheBackend === 'function') {
  pgState.registerFileHashCacheBackend({
    loadForWorkspace: loadFileHashCacheForWorkspaceInSqlite,
    upsertBatch: upsertCachedFileHashesInSqlite,
    invalidateWorkspace: invalidateFileHashCacheInSqlite
  });
}

module.exports = {
  PLANS_DB_SCHEMA_VERSION,
  SHARED_ADVERSARIAL_DOM_AUDIT_VIEWPORTS,
  SHARED_ADVERSARIAL_DOM_AUDIT_RUBRIC,
  SHARED_ADVERSARIAL_DOM_AUDIT_PROBE,
  getDatabaseSync,
  getPlansDbPath,
  openPlansDb,
  closePlansDb,
  closeAllPlansDbs,
  ensurePlansDbMigrated,
  syncPlanToSqlite,
  renderPlanViewMarkdown,
  getStepMicroPayload,
  syncDefectsToSqlite,
  upsertDefectHistoryEntry,
  linkDefectToOp,
  countOpenDefectsInSqlite,
  markStepStatusInSqlite,
  markWaveStatusInSqlite,
  captureStepSnapshotsToSqlite,
  restoreStepSnapshotsFromSqlite,
  auditPlanCollisionsInSqlite,
  hasSliceInCache,
  recordSliceInCache,
  clearSliceCacheInSqlite,
  recordReceiptInSqlite,
  cleanupCompletedJob,
  saveWorkspaceStateToSqlite,
  loadWorkspaceStateFromSqlite,
  detectStepCyclesInSqlite,
  invalidateDownstreamStepsInSqlite,
  getReadyStepsInSqlite,
  queryHistoricalDefectMemory,
  queryCrossMcpEncyclopediaAttach,
  ingestIrOpsToSqlite,
  recordJobMetricsInSqlite,
  queryJobMetricsInSqlite,
  recordFileRiskEventInSqlite,
  queryFileHotspotsInSqlite,
  compressArchivePayload,
  decompressArchivePayload,
  upgradeCollectionToBrotliInSqlite,
  purgeExpiredRollingArchives,
  archiveActivePlanInSqlite,
  listPlanArchivesInSqlite,
  getPlanArchiveInSqlite,
  pinPlanArchiveInSqlite,
  deletePlanArchiveInSqlite,
  exportPlanArchiveMarkdown,
  saveModuleInvariantInSqlite,
  listModuleInvariantsInSqlite,
  deleteModuleInvariantInSqlite,
  queryMatchingInvariantsInSqlite,
  recordUiBaselineInSqlite,
  listUiBaselinesInSqlite,
  diffUiBaselineInSqlite,
  buildPrecisionBrowserPlanInSqlite,
  loadFileHashCacheForWorkspaceInSqlite,
  upsertCachedFileHashesInSqlite,
  invalidateFileHashCacheInSqlite
};
