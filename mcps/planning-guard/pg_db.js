/**
 * planning-guard v5.3.0 - L1 SQLite Relational Plan Engine (pg_db.js)
 * Architecture: Flat 8-File Acyclic DAG (L1: imports strictly ./pg_state + Node builtins)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const pgState = require('./pg_state');

const PLANS_DB_SCHEMA_VERSION = 6;
const MAX_ACTIVE_LANES_PER_WORKSPACE = 12;
const STALE_LANE_IDLE_MS = 30 * 60 * 1000;
const AUDIT_CHAIN_GENESIS_HASH = '0'.repeat(64);
const openConnPool = new Map();
const pooledDbSet = new WeakSet();
const readonlyDbSet = new WeakSet();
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

function normalizeLaneId(raw) {
  if (raw === null || raw === undefined) return 'default';
  const cleaned = String(raw)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 64)
    .replace(/^[-_]+|[-_]+$/g, '');
  return cleaned || 'default';
}

function deriveReadableLaneId(feature, convId) {
  const slug = sanitiseAscii(feature || 'lane')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36)
    .replace(/-+$/g, '') || 'lane';
  const rawConv = String(convId || '').trim().toLowerCase();
  const alnum = rawConv.replace(/[^a-z0-9]/g, '');
  let conv4 = '';
  if (!alnum) {
    conv4 = crypto.randomBytes(2).toString('hex');
  } else if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(rawConv)) {
    conv4 = alnum.slice(0, 4);
  } else {
    conv4 = alnum.slice(-4);
  }
  return normalizeLaneId(`${slug}-${conv4}`);
}

function resolveLaneOpt(opts, fallbackObj) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  const f = (fallbackObj && typeof fallbackObj === 'object') ? fallbackObj : {};
  const raw = o.laneId || o.lane_id || o.lane || o.channel_name || f.laneId || f.lane_id || f.lane || f.channel_name || '';
  return normalizeLaneId(raw);
}

function computeLanePartitionKey(workspaceRoot, laneId) {
  const wsHash = computeWorkspaceHash(workspaceRoot);
  const safeLane = normalizeLaneId(laneId);
  return safeLane === 'default' ? wsHash : `${wsHash}--${safeLane}`;
}

function computeProgramId(workspaceRoot, laneId) {
  return `PRG-${computeLanePartitionKey(workspaceRoot, laneId)}`;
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

  ensureReceiptsStatusCheck(db);
  ensureAllKernelTriggers(db);
}

function ensureReceiptsStatusCheck(db) {
  const rcpRow = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'receipts'").get();
  if (!rcpRow || !rcpRow.sql) return;
  const sql = String(rcpRow.sql);
  if (/'SYNTAX_ONLY'/i.test(sql) && /'PARTIAL'/i.test(sql)) return;
  const fkRow = db.prepare('PRAGMA foreign_keys').get();
  const prevFk = fkRow ? Number(fkRow.foreign_keys) : 1;
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.exec('BEGIN IMMEDIATE;');
    db.exec(`
      CREATE TABLE receipts_v4_mig (
        receipt_id TEXT PRIMARY KEY,
        program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
        step_id TEXT REFERENCES steps(step_id) ON DELETE SET NULL,
        step_num INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('VERIFIED_PASS', 'VERIFIED_FAIL', 'PASS', 'FAIL', 'FAILED', 'SYNTAX_ONLY', 'PARTIAL', 'SKIPPED', 'ERROR')),
        command TEXT,
        passed_count INTEGER DEFAULT 0,
        failed_count INTEGER DEFAULT 0,
        working_tree_hash TEXT,
        receipt_sig TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      INSERT INTO receipts_v4_mig (
        receipt_id, program_id, step_id, step_num, status, command,
        passed_count, failed_count, working_tree_hash, receipt_sig, created_at
      )
      SELECT
        receipt_id, program_id, step_id, step_num, status, command,
        passed_count, failed_count, working_tree_hash, receipt_sig, created_at
      FROM receipts;
      DROP TRIGGER IF EXISTS trg_step_require_receipt;
      DROP TABLE receipts;
      ALTER TABLE receipts_v4_mig RENAME TO receipts;
      CREATE INDEX IF NOT EXISTS idx_receipts_program ON receipts(program_id, step_num);
    `);
    db.exec('COMMIT;');
  } catch (migErr) {
    try { db.exec('ROLLBACK;'); } catch (_) {}
    throw migErr;
  } finally {
    db.exec(`PRAGMA foreign_keys = ${prevFk ? 'ON' : 'OFF'};`);
  }
}

function ensureAllKernelTriggers(db) {
  const tblRows = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('programs', 'waves', 'steps', 'step_deps', 'defects', 'receipts', 'audit_chain')"
  ).all();
  const tblSet = new Set(tblRows.map(r => String(r.name)));
  const trigRows = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").all();
  const trigMap = new Map();
  for (const r of trigRows) {
    if (r && r.name) trigMap.set(String(r.name), String(r.sql || ''));
  }

  if (tblSet.has('steps') && tblSet.has('receipts')) {
    const trgSql = trigMap.get('trg_step_require_receipt') || '';
    if (
      !trigMap.has('trg_step_require_receipt') ||
      !/ERR_KERNEL_RECEIPT_REQUIRED/i.test(trgSql) ||
      !/r\.step_id\s*=\s*NEW\.step_id/i.test(trgSql) ||
      /\br\.step_num\s*=\s*NEW\.step_num\b/i.test(trgSql)
    ) {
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

  if (tblSet.has('waves') && tblSet.has('defects')) {
    const waveTrgSql = trigMap.get('trg_wave_zero_nit_xplan') || '';
    if (
      !trigMap.has('trg_wave_zero_nit_xplan') ||
      !/ERR_KERNEL_OPEN_DEFECTS/i.test(waveTrgSql) ||
      !/d\.status\s*=\s*'OPEN'/i.test(waveTrgSql) ||
      !/OLD\.status\s*(?:!=|<>)\s*'XPLAN_PASSED'/i.test(waveTrgSql)
    ) {
      db.exec(`
        DROP TRIGGER IF EXISTS trg_wave_zero_nit_xplan;
        CREATE TRIGGER trg_wave_zero_nit_xplan
        BEFORE UPDATE OF status ON waves
        WHEN NEW.status = 'XPLAN_PASSED'
          AND OLD.status != 'XPLAN_PASSED'
          AND EXISTS (
            SELECT 1 FROM defects d
            WHERE d.program_id = NEW.program_id
              AND d.status = 'OPEN'
              AND (d.wave_num IS NULL OR d.wave_num = NEW.wave_num)
          )
        BEGIN
          SELECT RAISE(ABORT, 'ERR_KERNEL_OPEN_DEFECTS: cannot mark wave XPLAN_PASSED while OPEN defects exist');
        END;
      `);
    }
  }

  if (tblSet.has('receipts')) {
    const rcpImmSql = trigMap.get('trg_receipts_immutable') || '';
    if (
      !trigMap.has('trg_receipts_immutable') ||
      !/ERR_KERNEL_RECEIPTS_IMMUTABLE/i.test(rcpImmSql) ||
      !/\breceipt_sig\b/i.test(rcpImmSql) ||
      !/\bworking_tree_hash\b/i.test(rcpImmSql) ||
      !/\bcreated_at\b/i.test(rcpImmSql)
    ) {
      db.exec(`
        DROP TRIGGER IF EXISTS trg_receipts_immutable;
        CREATE TRIGGER trg_receipts_immutable
        BEFORE UPDATE OF receipt_id, program_id, step_num, status, command, passed_count, failed_count, working_tree_hash, receipt_sig, created_at ON receipts
        BEGIN
          SELECT RAISE(ABORT, 'ERR_KERNEL_RECEIPTS_IMMUTABLE: receipts table is append-only');
        END;
      `);
    }

    const rcpStepTrgSql = trigMap.get('trg_receipts_step_immutable') || '';
    if (
      !trigMap.has('trg_receipts_step_immutable') ||
      !/ERR_KERNEL_RECEIPTS_IMMUTABLE/i.test(rcpStepTrgSql) ||
      !/EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+steps\s+s\s+WHERE\s+s\.step_id\s*=\s*OLD\.step_id\s*\)/i.test(rcpStepTrgSql)
    ) {
      db.exec(`
        DROP TRIGGER IF EXISTS trg_receipts_step_immutable;
        CREATE TRIGGER trg_receipts_step_immutable
        BEFORE UPDATE OF step_id ON receipts
        WHEN NEW.step_id IS NOT NULL
          OR EXISTS (SELECT 1 FROM steps s WHERE s.step_id = OLD.step_id)
        BEGIN
          SELECT RAISE(ABORT, 'ERR_KERNEL_RECEIPTS_IMMUTABLE: receipts table is append-only');
        END;
      `);
    }

    const rcpNoDelSql = trigMap.get('trg_receipts_no_delete') || '';
    if (
      !trigMap.has('trg_receipts_no_delete') ||
      !/ERR_KERNEL_RECEIPTS_IMMUTABLE/i.test(rcpNoDelSql) ||
      !/BEFORE\s+DELETE\s+ON\s+receipts/i.test(rcpNoDelSql)
    ) {
      db.exec(`
        DROP TRIGGER IF EXISTS trg_receipts_no_delete;
        CREATE TRIGGER trg_receipts_no_delete
        BEFORE DELETE ON receipts
        WHEN EXISTS (SELECT 1 FROM programs p WHERE p.program_id = OLD.program_id)
        BEGIN
          SELECT RAISE(ABORT, 'ERR_KERNEL_RECEIPTS_IMMUTABLE: direct deletion from receipts is forbidden');
        END;
      `);
    }
  }

  if (tblSet.has('steps') && tblSet.has('step_deps')) {
    const insCycSql = trigMap.get('trg_step_deps_no_cycle') || '';
    if (
      !trigMap.has('trg_step_deps_no_cycle') ||
      !/ERR_KERNEL_DAG_CYCLE/i.test(insCycSql) ||
      !/WITH\s+RECURSIVE/i.test(insCycSql) ||
      !/BEFORE\s+INSERT\s+ON\s+step_deps/i.test(insCycSql)
    ) {
      db.exec(`
        DROP TRIGGER IF EXISTS trg_step_deps_no_cycle;
        CREATE TRIGGER trg_step_deps_no_cycle
        BEFORE INSERT ON step_deps
        BEGIN
          SELECT RAISE(ABORT, 'ERR_KERNEL_DAG_CYCLE: cyclic step dependency edge rejected')
          WHERE NEW.step_id = NEW.depends_on_step_id
             OR EXISTS (
               WITH RECURSIVE reach(node_id, path, depth) AS (
                 SELECT NEW.depends_on_step_id, ',' || NEW.depends_on_step_id || ',', 0
                 UNION ALL
                 SELECT d.depends_on_step_id, r.path || d.depends_on_step_id || ',', r.depth + 1
                 FROM reach r
                 JOIN step_deps d ON d.step_id = r.node_id
                 WHERE r.depth < 64
                   AND INSTR(r.path, ',' || d.depends_on_step_id || ',') = 0
               )
               SELECT 1 FROM reach WHERE node_id = NEW.step_id
             );
        END;
      `);
    }

    const updCycSql = trigMap.get('trg_step_deps_no_update_cycle') || '';
    if (
      !trigMap.has('trg_step_deps_no_update_cycle') ||
      !/ERR_KERNEL_DAG_CYCLE/i.test(updCycSql) ||
      !/WITH\s+RECURSIVE/i.test(updCycSql) ||
      !/BEFORE\s+UPDATE\s+ON\s+step_deps/i.test(updCycSql)
    ) {
      db.exec(`
        DROP TRIGGER IF EXISTS trg_step_deps_no_update_cycle;
        CREATE TRIGGER trg_step_deps_no_update_cycle
        BEFORE UPDATE ON step_deps
        BEGIN
          SELECT RAISE(ABORT, 'ERR_KERNEL_DAG_CYCLE: cyclic step dependency edge rejected')
          WHERE NEW.step_id = NEW.depends_on_step_id
             OR EXISTS (
               WITH RECURSIVE reach(node_id, path, depth) AS (
                 SELECT NEW.depends_on_step_id, ',' || NEW.depends_on_step_id || ',', 0
                 UNION ALL
                 SELECT d.depends_on_step_id, r.path || d.depends_on_step_id || ',', r.depth + 1
                 FROM reach r
                 JOIN step_deps d ON d.step_id = r.node_id
                 WHERE NOT (d.step_id = OLD.step_id AND d.depends_on_step_id = OLD.depends_on_step_id)
                   AND r.depth < 64
                   AND INSTR(r.path, ',' || d.depends_on_step_id || ',') = 0
               )
               SELECT 1 FROM reach WHERE node_id = NEW.step_id
             );
        END;
      `);
    }

    const satSql = trigMap.get('trg_step_deps_satisfied') || '';
    if (
      !trigMap.has('trg_step_deps_satisfied') ||
      !/ERR_KERNEL_UNSATISFIED_DEP/i.test(satSql) ||
      !/is_stale\s*=\s*1/i.test(satSql)
    ) {
      db.exec(`
        DROP TRIGGER IF EXISTS trg_step_deps_satisfied;
        CREATE TRIGGER trg_step_deps_satisfied
        BEFORE UPDATE OF status ON steps
        WHEN NEW.status = 'COMPLETED'
          AND EXISTS (
            SELECT 1
            FROM step_deps d
            JOIN steps prereq ON prereq.step_id = d.depends_on_step_id
            WHERE d.step_id = NEW.step_id
              AND (prereq.status != 'COMPLETED' OR prereq.is_stale = 1)
          )
        BEGIN
          SELECT RAISE(ABORT, 'ERR_KERNEL_UNSATISFIED_DEP: prerequisite step is not COMPLETED or is marked stale');
        END;
      `);
    }
  }

  if (tblSet.has('audit_chain')) {
    const acUpdSql = trigMap.get('trg_audit_chain_no_update') || '';
    if (
      !trigMap.has('trg_audit_chain_no_update') ||
      !/ERR_KERNEL_AUDIT_IMMUTABLE/i.test(acUpdSql) ||
      !/BEFORE\s+UPDATE\s+ON\s+audit_chain/i.test(acUpdSql)
    ) {
      db.exec(`
        DROP TRIGGER IF EXISTS trg_audit_chain_no_update;
        CREATE TRIGGER trg_audit_chain_no_update
        BEFORE UPDATE ON audit_chain
        BEGIN
          SELECT RAISE(ABORT, 'ERR_KERNEL_AUDIT_IMMUTABLE: audit_chain is append-only');
        END;
      `);
    }

    const acDelSql = trigMap.get('trg_audit_chain_no_delete') || '';
    if (
      !trigMap.has('trg_audit_chain_no_delete') ||
      !/ERR_KERNEL_AUDIT_IMMUTABLE/i.test(acDelSql) ||
      !/BEFORE\s+DELETE\s+ON\s+audit_chain/i.test(acDelSql)
    ) {
      db.exec(`
        DROP TRIGGER IF EXISTS trg_audit_chain_no_delete;
        CREATE TRIGGER trg_audit_chain_no_delete
        BEFORE DELETE ON audit_chain
        BEGIN
          SELECT RAISE(ABORT, 'ERR_KERNEL_AUDIT_IMMUTABLE: audit_chain deletion is forbidden');
        END;
      `);
    }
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
const DEFAULT_MAX_DEFECT_HISTORY_PER_WS = 500;
const DEFAULT_MAX_JOB_METRICS_PER_WS = 500;
const DEFAULT_MAX_WAVE_MANIFESTS_PER_WS = 100;
const DEFAULT_MAX_FILE_RISK_STATS_PER_WS = 1000;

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

function hasV4ManifestTables(db) {
  try {
    const row = db.prepare(
      "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name IN ('sprint_manifests', 'wave_manifests')"
    ).get();
    return Boolean(row && Number(row.cnt) >= 2);
  } catch (_) {
    return false;
  }
}

function hasHardenedReceiptStepTrigger(db) {
  try {
    const row = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_receipts_step_immutable'"
    ).get();
    const sql = row && row.sql ? String(row.sql) : '';
    return /EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+steps\s+s\s+WHERE\s+s\.step_id\s*=\s*OLD\.step_id\s*\)/i.test(sql);
  } catch (_) {
    return false;
  }
}

function hasReceiptsSyntaxOnlyCheck(db) {
  try {
    const row = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'receipts'"
    ).get();
    if (!row || !row.sql) return true;
    const sql = String(row.sql);
    return /'SYNTAX_ONLY'/i.test(sql) && /'PARTIAL'/i.test(sql);
  } catch (_) {
    return false;
  }
}

function ensureV4ManifestTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sprint_manifests (
      workspace_hash TEXT PRIMARY KEY,
      workspace_root TEXT NOT NULL,
      feature TEXT,
      plan_nonce TEXT,
      manifest_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT, WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS wave_manifests (
      workspace_hash TEXT NOT NULL,
      wave_num INTEGER NOT NULL,
      workspace_root TEXT NOT NULL,
      plan_nonce TEXT,
      xplan_verdict TEXT,
      manifest_json TEXT NOT NULL,
      archived_at TEXT NOT NULL,
      PRIMARY KEY (workspace_hash, wave_num)
    ) STRICT, WITHOUT ROWID;

    CREATE INDEX IF NOT EXISTS idx_sprint_manifests_root
      ON sprint_manifests(workspace_root);

    CREATE INDEX IF NOT EXISTS idx_wave_manifests_ws
      ON wave_manifests(workspace_hash, wave_num);
  `);
}

const CORE_STRICT_TABLES = Object.freeze(['programs', 'waves', 'steps', 'ops', 'step_companions', 'defects']);

function hasTableStrict(db, tableName) {
  try {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName);
    const sql = row && row.sql ? String(row.sql) : '';
    return /\bSTRICT\b/i.test(sql);
  } catch (_) {
    return false;
  }
}

function hasTableStrictWithoutRowid(db, tableName) {
  try {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName);
    const sql = row && row.sql ? String(row.sql) : '';
    return /\bSTRICT\b/i.test(sql) && /\bWITHOUT\s+ROWID\b/i.test(sql);
  } catch (_) {
    return false;
  }
}

function hasWorkspaceHudVirtualCols(db, requireLatestDdl = true) {
  try {
    const cols = db.prepare('PRAGMA table_xinfo(workspace_state)').all();
    const hiddenMap = new Map(cols.map(c => [String(c && c.name).toLowerCase(), Number(c && c.hidden)]));
    const allVirtual = ['stage', 'workflow_phase', 'active_feature', 'plan_nonce', 'next_step', 'total_steps', 'completed_steps_count']
      .every(k => hiddenMap.get(k) === 2);
    if (!allVirtual) return false;
    if (!requireLatestDdl) return true;
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspace_state'").get();
    const ddl = row && row.sql ? String(row.sql) : '';
    return ddl.includes('$.completed_steps_count');
  } catch (_) {
    return false;
  }
}

function hasV5EngineTurbo(db) {
  try {
    const coreOk = CORE_STRICT_TABLES.every(t => hasTableStrict(db, t));
    if (!coreOk) return false;
    const tablesOk = ['file_hash_cache', 'workspace_state', 'ir_blobs', 'sprint_manifests', 'wave_manifests']
      .every(t => hasTableStrictWithoutRowid(db, t));
    if (!tablesOk || !hasWorkspaceHudVirtualCols(db)) return false;
    const idxRow = db.prepare(
      "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'index' AND name IN ('idx_defects_open_only', 'idx_steps_active_only', 'idx_archives_expiring', 'idx_workspace_state_hud')"
    ).get();
    return Boolean(idxRow && Number(idxRow.cnt) >= 4);
  } catch (_) {
    return false;
  }
}

function buildWorkspaceStateV5Ddl(tableName) {
  return `
    CREATE TABLE ${tableName} (
      workspace_hash TEXT PRIMARY KEY,
      workspace_root TEXT NOT NULL,
      next_step_model TEXT,
      execution_mode TEXT,
      working_tree_hash TEXT,
      state_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      stage TEXT GENERATED ALWAYS AS (
        CASE WHEN json_valid(state_json)
          THEN COALESCE(CAST(json_extract(state_json, '$.stage') AS TEXT), 'STAGE_1_DISCUSSION')
          ELSE 'STAGE_1_DISCUSSION'
        END
      ) VIRTUAL,
      workflow_phase TEXT GENERATED ALWAYS AS (
        CASE WHEN json_valid(state_json)
          THEN COALESCE(CAST(json_extract(state_json, '$.workflow_phase') AS TEXT), 'DISCUSSION')
          ELSE 'DISCUSSION'
        END
      ) VIRTUAL,
      active_feature TEXT GENERATED ALWAYS AS (
        CASE WHEN json_valid(state_json)
          THEN CAST(json_extract(state_json, '$.active_feature') AS TEXT)
          ELSE NULL
        END
      ) VIRTUAL,
      plan_nonce TEXT GENERATED ALWAYS AS (
        CASE WHEN json_valid(state_json)
          THEN CAST(json_extract(state_json, '$.plan_nonce') AS TEXT)
          ELSE NULL
        END
      ) VIRTUAL,
      next_step INTEGER GENERATED ALWAYS AS (
        CASE WHEN json_valid(state_json) AND typeof(json_extract(state_json, '$.next_step')) = 'integer'
          THEN json_extract(state_json, '$.next_step')
          ELSE NULL
        END
      ) VIRTUAL,
      total_steps INTEGER GENERATED ALWAYS AS (
        CASE WHEN json_valid(state_json) AND json_type(state_json, '$.plan.steps') = 'array'
          THEN json_array_length(state_json, '$.plan.steps')
          ELSE 0
        END
      ) VIRTUAL,
      completed_steps_count INTEGER GENERATED ALWAYS AS (
        CASE
          WHEN json_valid(state_json) AND typeof(json_extract(state_json, '$.completed_steps_count')) = 'integer'
            THEN json_extract(state_json, '$.completed_steps_count')
          WHEN json_valid(state_json) AND json_type(state_json, '$.completed_steps') = 'array'
            THEN json_array_length(state_json, '$.completed_steps')
          ELSE 0
        END
      ) VIRTUAL
    ) STRICT, WITHOUT ROWID
  `;
}

function ensureV5EngineTurboAndMigrations(db) {
  if (hasV5EngineTurbo(db)) return;
  const fkRow = db.prepare('PRAGMA foreign_keys').get();
  const prevFk = fkRow ? Number(fkRow.foreign_keys) : 1;
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.exec('BEGIN IMMEDIATE;');
    const coreRebuildSpecs = buildCoreStrictRebuildSpecs();
    const needsCoreTableRebuild = coreRebuildSpecs.some((spec) => {
      const tblExists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(spec.name);
      return Boolean(tblExists && !hasTableStrict(db, spec.name));
    });
    if (needsCoreTableRebuild) {
      db.exec(`
        DROP TRIGGER IF EXISTS trg_step_require_receipt;
        DROP TRIGGER IF EXISTS trg_wave_zero_nit_xplan;
        DROP TRIGGER IF EXISTS trg_receipts_step_immutable;
        DROP TRIGGER IF EXISTS trg_receipts_no_delete;
      `);
    }

    for (const spec of coreRebuildSpecs) {
      const tblExists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(spec.name);
      if (!tblExists) {
        db.exec(`${spec.ddl(spec.name)}; ${spec.postIndexSql}`);
        continue;
      }
      if (!hasTableStrict(db, spec.name)) {
        const existingCols = new Set(db.prepare(`PRAGMA table_info(${spec.name})`).all().map(c => String(c && c.name).toLowerCase()));
        const tmpName = `${spec.name}_v5_mig`;
        const colList = spec.colSpecs.map(cs => cs.name).join(', ');
        const selectList = spec.colSpecs.map(cs => cs.expr(existingCols)).join(', ');
        db.exec(`
          DROP TABLE IF EXISTS ${tmpName};
          ${spec.ddl(tmpName)};
          INSERT INTO ${tmpName} (${colList}) SELECT ${selectList} FROM ${spec.name};
          DROP TABLE ${spec.name};
          ALTER TABLE ${tmpName} RENAME TO ${spec.name};
          ${spec.postIndexSql}
        `);
      }
    }

    const rebuildSpecs = [
      {
        name: 'file_hash_cache',
        cols: ['file_path', 'workspace_hash', 'size_bytes', 'mtime_ms', 'sha256_16', 'updated_at'],
        ddl: (t) => `
          CREATE TABLE ${t} (
            file_path TEXT PRIMARY KEY,
            workspace_hash TEXT NOT NULL,
            size_bytes INTEGER NOT NULL,
            mtime_ms REAL NOT NULL,
            sha256_16 TEXT NOT NULL,
            updated_at TEXT NOT NULL
          ) STRICT, WITHOUT ROWID
        `,
        postIndexSql: 'CREATE INDEX IF NOT EXISTS idx_file_hash_cache_ws ON file_hash_cache(workspace_hash, updated_at DESC);'
      },
      {
        name: 'ir_blobs',
        cols: ['blob_hash', 'encoding', 'raw_bytes', 'payload', 'created_at'],
        ddl: (t) => `
          CREATE TABLE ${t} (
            blob_hash TEXT PRIMARY KEY,
            encoding TEXT NOT NULL DEFAULT 'zlib' CHECK (encoding IN ('zlib', 'raw')),
            raw_bytes INTEGER NOT NULL,
            payload BLOB NOT NULL,
            created_at TEXT NOT NULL
          ) STRICT, WITHOUT ROWID
        `,
        postIndexSql: ''
      },
      {
        name: 'sprint_manifests',
        cols: ['workspace_hash', 'workspace_root', 'feature', 'plan_nonce', 'manifest_json', 'updated_at'],
        ddl: (t) => `
          CREATE TABLE ${t} (
            workspace_hash TEXT PRIMARY KEY,
            workspace_root TEXT NOT NULL,
            feature TEXT,
            plan_nonce TEXT,
            manifest_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
          ) STRICT, WITHOUT ROWID
        `,
        postIndexSql: 'CREATE INDEX IF NOT EXISTS idx_sprint_manifests_root ON sprint_manifests(workspace_root);'
      },
      {
        name: 'wave_manifests',
        cols: ['workspace_hash', 'wave_num', 'workspace_root', 'plan_nonce', 'xplan_verdict', 'manifest_json', 'archived_at'],
        ddl: (t) => `
          CREATE TABLE ${t} (
            workspace_hash TEXT NOT NULL,
            wave_num INTEGER NOT NULL,
            workspace_root TEXT NOT NULL,
            plan_nonce TEXT,
            xplan_verdict TEXT,
            manifest_json TEXT NOT NULL,
            archived_at TEXT NOT NULL,
            PRIMARY KEY (workspace_hash, wave_num)
          ) STRICT, WITHOUT ROWID
        `,
        postIndexSql: 'CREATE INDEX IF NOT EXISTS idx_wave_manifests_ws ON wave_manifests(workspace_hash, wave_num);'
      }
    ];

    for (const spec of rebuildSpecs) {
      const tblExists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(spec.name);
      if (!tblExists) {
        db.exec(`${spec.ddl(spec.name)}; ${spec.postIndexSql}`);
        continue;
      }
      if (!hasTableStrictWithoutRowid(db, spec.name)) {
        const tmpName = `${spec.name}_v5_mig`;
        const colList = spec.cols.join(', ');
        db.exec(`
          DROP TABLE IF EXISTS ${tmpName};
          ${spec.ddl(tmpName)};
          INSERT INTO ${tmpName} (${colList}) SELECT ${colList} FROM ${spec.name};
          DROP TABLE ${spec.name};
          ALTER TABLE ${tmpName} RENAME TO ${spec.name};
          ${spec.postIndexSql}
        `);
      }
    }

    const wsExists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_state'").get();
    if (!wsExists) {
      db.exec(`
        ${buildWorkspaceStateV5Ddl('workspace_state')};
        CREATE INDEX IF NOT EXISTS idx_workspace_state_root ON workspace_state(workspace_root);
      `);
    } else if (!hasTableStrictWithoutRowid(db, 'workspace_state') || !hasWorkspaceHudVirtualCols(db)) {
      const existingCols = new Set(db.prepare('PRAGMA table_info(workspace_state)').all().map(c => String(c.name).toLowerCase()));
      const selRoot = existingCols.has('workspace_root') ? 'workspace_root' : "''";
      const selModel = existingCols.has('next_step_model') ? 'next_step_model' : 'NULL';
      const selMode = existingCols.has('execution_mode') ? 'execution_mode' : 'NULL';
      const selTree = existingCols.has('working_tree_hash') ? 'working_tree_hash' : 'NULL';
      const selUpd = existingCols.has('updated_at') ? 'updated_at' : "''";
      db.exec(`
        DROP TABLE IF EXISTS workspace_state_v5_mig;
        ${buildWorkspaceStateV5Ddl('workspace_state_v5_mig')};
        INSERT INTO workspace_state_v5_mig (
          workspace_hash, workspace_root, next_step_model, execution_mode, working_tree_hash, state_json, updated_at
        )
        SELECT workspace_hash, ${selRoot}, ${selModel}, ${selMode}, ${selTree}, state_json, ${selUpd}
        FROM workspace_state;
        DROP TABLE workspace_state;
        ALTER TABLE workspace_state_v5_mig RENAME TO workspace_state;
        CREATE INDEX IF NOT EXISTS idx_workspace_state_root ON workspace_state(workspace_root);
      `);
    }

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_defects_open_only
        ON defects(workspace_hash, severity, created_at)
        WHERE status = 'OPEN';
      CREATE INDEX IF NOT EXISTS idx_steps_active_only
        ON steps(wave_id, step_num, status)
        WHERE status != 'COMPLETED';
      CREATE INDEX IF NOT EXISTS idx_archives_expiring
        ON plan_archives(workspace_hash, expires_at)
        WHERE retention_mode = 'rolling' AND expires_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_workspace_state_hud
        ON workspace_state(workspace_hash, stage, workflow_phase, next_step);
    `);

    ensureAllKernelTriggers(db);
    const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
    if (fkViolations.length > 0) {
      throw new Error(`ERR_MIGRATION_FK_CHECK: ${JSON.stringify(fkViolations.slice(0, 3))}`);
    }
    db.exec('COMMIT;');
    clearStmtCache(db);
  } catch (migErr) {
    try { db.exec('ROLLBACK;'); } catch (_) {}
    throw migErr;
  } finally {
    db.exec(`PRAGMA foreign_keys = ${prevFk ? 'ON' : 'OFF'};`);
  }
}

function hasV5AuditChain(db) {
  try {
    const tbl = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'audit_chain'").get();
    if (!tbl || !/\bSTRICT\b/i.test(String(tbl.sql || ''))) return false;
    const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_audit_chain_ws'").get();
    return Boolean(idx && idx.name === 'idx_audit_chain_ws');
  } catch (_) {
    return false;
  }
}

function ensureV5AuditChain(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_chain (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id TEXT NOT NULL UNIQUE,
      workspace_hash TEXT NOT NULL,
      workspace_root TEXT,
      program_id TEXT,
      wave_num INTEGER,
      step_num INTEGER,
      event_type TEXT NOT NULL,
      actor TEXT,
      payload_json TEXT NOT NULL,
      prev_hash TEXT NOT NULL,
      event_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_audit_chain_ws
      ON audit_chain(workspace_hash, seq ASC);

    CREATE TRIGGER IF NOT EXISTS trg_audit_chain_no_update
    BEFORE UPDATE ON audit_chain
    BEGIN
      SELECT RAISE(ABORT, 'ERR_KERNEL_AUDIT_IMMUTABLE: audit_chain is append-only');
    END;

    CREATE TRIGGER IF NOT EXISTS trg_audit_chain_no_delete
    BEFORE DELETE ON audit_chain
    BEGIN
      SELECT RAISE(ABORT, 'ERR_KERNEL_AUDIT_IMMUTABLE: audit_chain deletion is forbidden');
    END;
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

function ensureV5SqliteNativePlanningTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_defaults (
      workspace_hash TEXT PRIMARY KEY,
      workspace_root TEXT NOT NULL,
      default_hygiene_json TEXT,
      default_sweep_json TEXT,
      default_complete_json TEXT,
      default_verify_timeout_ms INTEGER NOT NULL DEFAULT 60000 CHECK (default_verify_timeout_ms BETWEEN 5000 AND 240000),
      default_executor_profile TEXT NOT NULL DEFAULT 'hydrogen' CHECK (default_executor_profile IN ('hydrogen', 'neon_high')),
      extras_json TEXT,
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS verify_timings (
      timing_id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_hash TEXT NOT NULL,
      cmd_hash TEXT NOT NULL,
      cmd_preview TEXT NOT NULL,
      duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
      exit_code INTEGER NOT NULL DEFAULT 0,
      recorded_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS plan_drafts (
      workspace_hash TEXT PRIMARY KEY,
      workspace_root TEXT NOT NULL,
      draft_id TEXT NOT NULL,
      feature TEXT NOT NULL,
      wave_num INTEGER NOT NULL DEFAULT 1,
      executor_profile TEXT NOT NULL DEFAULT 'hydrogen' CHECK (executor_profile IN ('hydrogen', 'neon_high')),
      wave_program_json TEXT,
      blind_spots_json TEXT,
      workspace_defaults_json TEXT,
      step_deps_json TEXT,
      steps_json TEXT NOT NULL,
      ir_ops_json TEXT NOT NULL,
      compiled_patches_json TEXT,
      meta_json TEXT,
      chunk_count INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_verify_timings_lookup
      ON verify_timings(workspace_hash, cmd_hash, recorded_at DESC);
  `);
  const stepsTbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get();
  if (stepsTbl) {
    addColumnIfMissing(db, 'steps', 'cmds_json', 'TEXT');
  }
}

function hasV6MultiChatLanes(db) {
  try {
    const wl = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspace_lanes'").get();
    const cl = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'conversation_lanes'").get();
    if (!wl || !cl) return false;
    if (!/\bSTRICT\b/i.test(String(wl.sql || '')) || !/\bSTRICT\b/i.test(String(cl.sql || ''))) return false;
    const idx = db.prepare(
      "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'index' AND name IN ('idx_workspace_lanes_ws_status', 'idx_conversation_lanes_ws')"
    ).get();
    return Boolean(idx && Number(idx.cnt) >= 2);
  } catch (_) {
    return false;
  }
}

function ensureV6MultiChatLanes(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_lanes (
      workspace_hash TEXT NOT NULL,
      lane_id TEXT NOT NULL,
      partition_key TEXT NOT NULL UNIQUE,
      workspace_root TEXT NOT NULL,
      feature TEXT,
      stage TEXT NOT NULL DEFAULT 'STAGE_1_DISCUSSION',
      workflow_phase TEXT NOT NULL DEFAULT 'DISCUSSION',
      owner_conversation_id TEXT,
      origin_conversation_id TEXT,
      plan_path TEXT,
      leased_files_json TEXT,
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'RELEASED', 'ARCHIVED')),
      last_activity_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_hash, lane_id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS conversation_lanes (
      conversation_id TEXT PRIMARY KEY,
      workspace_hash TEXT NOT NULL,
      lane_id TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_workspace_lanes_ws_status
      ON workspace_lanes(workspace_hash, status);
    CREATE INDEX IF NOT EXISTS idx_conversation_lanes_ws
      ON conversation_lanes(workspace_hash, lane_id);
  `);
}

function ensureSchema(db) {
  db.exec('PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY;');
  const verRow = db.prepare('PRAGMA user_version').get();
  const currentVersion = verRow ? Number(verRow.user_version) : 0;
  if (currentVersion >= PLANS_DB_SCHEMA_VERSION) {
    ensureV3DagStateAndFts(db);
    ensureV4MetricsHotspotsAndExternalFts(db);
    ensureV4ArchivesInvariantsAndBaselines(db);
    ensureV4FileHashCache(db);
    ensureV4ManifestTables(db);
    ensureV5EngineTurboAndMigrations(db);
    ensureV5AuditChain(db);
    ensureV5SqliteNativePlanningTables(db);
    ensureV6MultiChatLanes(db);
    ensureWaveScopedSnapshotsAndTriggers(db);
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
      status TEXT NOT NULL CHECK (status IN ('VERIFIED_PASS', 'VERIFIED_FAIL', 'PASS', 'FAIL', 'FAILED', 'SYNTAX_ONLY', 'PARTIAL', 'SKIPPED', 'ERROR')),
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
      AND OLD.status != 'XPLAN_PASSED'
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
      OR EXISTS (SELECT 1 FROM steps s WHERE s.step_id = OLD.step_id)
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
  ensureV4ManifestTables(db);
  ensureV5EngineTurboAndMigrations(db);
  ensureV5AuditChain(db);
  ensureV5SqliteNativePlanningTables(db);
  ensureV6MultiChatLanes(db);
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
  if (readonly) readonlyDbSet.add(db);
  try {
    if (!readonly) {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000; PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY; PRAGMA mmap_size = 67108864; PRAGMA cache_size = -16384; PRAGMA wal_autocheckpoint = 250; PRAGMA journal_size_limit = 2097152;');
      ensureSchema(db);
    } else {
      db.exec('PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY; PRAGMA mmap_size = 67108864; PRAGMA cache_size = -8192;');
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
    if (!readonlyDbSet.has(db)) {
      try { db.exec('PRAGMA optimize;'); } catch (_) {}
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
        if (!readonlyDbSet.has(db)) {
          try { db.exec('PRAGMA optimize;'); } catch (_) {}
        }
        db.close();
        closed++;
      } catch (_) {}
    }
  }
  openConnPool.clear();
  return closed;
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
    verifyKernelTriggersIntact({ db }).intact
  );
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
      const schemaReady = isPlansDbCurrent(roDb);
      roDb.close();
      roDb = null;
      if (schemaReady) {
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
    if (!isPlansDbCurrent(db)) {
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
            anchorText = unquoted ? unquoted.replace(/\{\{PIPE\}\}/g, '|') : null;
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
      anchorText: pipeM[4] ? pipeM[4].trim().replace(/\{\{PIPE\}\}/g, '|') : null,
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

function resolveSiblingPlanViewPath(planPath, workspaceRoot, dbPath, laneId) {
  if (planPath && typeof planPath === 'string' && planPath !== 'None') {
    const clean = planPath.trim().replace(/^file:\/\/\//i, '');
    if (clean && !/^sqlite:\/\//i.test(clean)) {
      const resolved = (typeof pgState.resolvePlanDiskPath === 'function' ? pgState.resolvePlanDiskPath(clean, workspaceRoot) : null) ||
        (path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(workspaceRoot || '.', clean));
      return path.join(path.dirname(resolved), 'plan_view.md');
    }
  }
  const resolvedDbPath = dbPath || (typeof getPlansDbPath === 'function' ? getPlansDbPath() : '');
  if (resolvedDbPath) {
    const safeLane = normalizeLaneId(laneId);
    const viewName = safeLane === 'default' ? 'plan_view.md' : `plan_view--${safeLane}.md`;
    return path.join(path.dirname(resolvedDbPath), viewName);
  }
  return '';
}

function upsertProgramStub(db, workspaceRoot, overrides = {}) {
  const nowIso = new Date().toISOString();
  const wsNorm = normaliseWorkspaceRoot(workspaceRoot);
  const laneId = resolveLaneOpt(overrides);
  const baseWsHash = computeWorkspaceHash(workspaceRoot);
  const wsHash = computeLanePartitionKey(workspaceRoot, laneId);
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
  return { programId, wsHash, baseWsHash, laneId, wsNorm, nowIso };
}

function upsertDefectHistoryEntry(db, wsHash, rec, nowIso) {
  if (!db || !rec || !rec.defect_id) return false;
  const summary = sanitiseAscii(rec.summary || '').trim();
  if (!summary) return false;
  const severity = /^P[012]$/i.test(String(rec.severity || '')) ? String(rec.severity).toUpperCase() : 'P1';
  const rawStatus = String(rec.status || 'OPEN').toUpperCase();
  const status = (rawStatus === 'RESOLVED' || rawStatus === 'WONTFIX') ? rawStatus : 'OPEN';
  const waveNum = (rec.wave_num !== null && rec.wave_num !== undefined && String(rec.wave_num).trim() !== '' && Number.isFinite(Number(rec.wave_num))) ? parseInt(rec.wave_num, 10) : null;
  const rawStepNum = rec.step_num ?? rec.step;
  const stepNum = (rawStepNum !== null && rawStepNum !== undefined && String(rawStepNum).trim() !== '' && Number.isFinite(Number(rawStepNum))) ? parseInt(rawStepNum, 10) : null;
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
    const laneId = resolveLaneOpt(opts);
    const { programId, wsHash, baseWsHash, wsNorm, nowIso } = upsertProgramStub(db, workspaceRoot, {
      feature: opts.feature,
      laneId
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
          upsertDefectHistoryEntry(db, baseWsHash, { ...r, workspace_root: wsNorm }, nowIso);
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
          upsertDefectHistoryEntry(db, baseWsHash, { ...resRow, workspace_root: wsNorm }, nowIso);
        }
      }
      let synced = 0;
      for (const item of list) {
        if (!item) continue;
        const rawObj = typeof item === 'string' ? { summary: item } : item;
        const summary = sanitiseAscii(rawObj.summary || rawObj.description || rawObj.message || '').trim();
        if (!summary) continue;
        const hashSeed = laneId === 'default'
          ? `${wsHash.slice(0, 12)}|${summary}`
          : `${wsHash}|${summary}`;
        const defectId = rawObj.id || rawObj.defect_id ||
          ('DEF-' + crypto.createHash('sha256').update(hashSeed).digest('hex').slice(0, 8));
        const severity = /^P[012]$/i.test(String(rawObj.severity || '')) ? String(rawObj.severity).toUpperCase() : 'P1';
        const status = String(rawObj.status || 'OPEN').toUpperCase() === 'RESOLVED' ? 'RESOLVED' : 'OPEN';
        const rawWaveVal = rawObj.wave_num !== undefined ? rawObj.wave_num : rawObj.waveNum;
        const waveNum = (rawWaveVal !== null && rawWaveVal !== undefined && String(rawWaveVal).trim() !== '' && Number.isFinite(Number(rawWaveVal))) ? parseInt(rawWaveVal, 10) : null;
        const rawStepVal = rawObj.step !== undefined ? rawObj.step : rawObj.step_num;
        const stepNum = (rawStepVal !== null && rawStepVal !== undefined && String(rawStepVal).trim() !== '' && Number.isFinite(Number(rawStepVal))) ? parseInt(rawStepVal, 10) : null;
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
        upsertDefectHistoryEntry(db, baseWsHash, {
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
    const programId = computeProgramId(workspaceRoot, resolveLaneOpt(opts));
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
    const wsHash = computeLanePartitionKey(workspaceRoot, resolveLaneOpt(opts));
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
    const laneId = resolveLaneOpt(opts, stateObj.lane_id ? stateObj : (planObj.lane_id ? planObj : input));
    const viewPath = opts.viewPath || resolveSiblingPlanViewPath(planPath, workspaceRoot, dbPath, laneId);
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
    let cycleBlocked = null;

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

    const runSync = () => {
      const { programId, wsHash, nowIso } = upsertProgramStub(db, workspaceRoot, {
        laneId,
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
      const hasExplicitWaveQueue = Boolean(waveProgram && Array.isArray(waveProgram.waves) && waveProgram.waves.length > 0);
      const allPriorPassed = existingWaves.length > 0 &&
        existingWaves.every(ew => String(ew.status || '').toUpperCase() === 'XPLAN_PASSED');
      const explicitResetWaves = Boolean(
        opts.resetWaves === true ||
        opts.reset_waves === true ||
        input.reset_waves === true ||
        stateObj.reset_waves === true
      );
      const shouldRollover = explicitResetWaves || (hasExplicitWaveQueue && allPriorPassed);

      if (!shouldRollover) {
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
      }
      if (hasExplicitWaveQueue) {
        for (const w of waveProgram.waves) {
          if (!w || !Number.isFinite(Number(w.wave_num))) continue;
          const wn = Math.max(1, parseInt(w.wave_num, 10));
          const prev = waveEntries.get(wn) || {};
          const passCount = shouldRollover
            ? 0
            : (Number.isFinite(Number(w.remediation_pass_count)) ? Number(w.remediation_pass_count) : (prev.remediation_pass_count || 0));
          waveEntries.set(wn, {
            wave_num: wn,
            label: sanitiseAscii(w.label || prev.label || `Wave ${wn}`),
            status: String(w.status || prev.status || 'PENDING').toUpperCase(),
            remediation_pass_count: passCount,
            plan_path: shouldRollover ? (w.plan_path || null) : (w.plan_path || prev.plan_path || null),
            plan_nonce: shouldRollover ? (w.plan_nonce || null) : (w.plan_nonce || prev.plan_nonce || null),
            conversation_id: shouldRollover ? (w.conversation_id || null) : (w.conversation_id || prev.conversation_id || null)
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
        remediation_pass_count: shouldRollover ? 0 : (prevActive.remediation_pass_count || 0),
        plan_path: planPath || prevActive.plan_path || null,
        plan_nonce: planNonce || prevActive.plan_nonce || null,
        conversation_id: stateObj.owner_conversation_id || prevActive.conversation_id || null
      });

      if (shouldRollover) {
        const keepNums = new Set(Array.from(waveEntries.keys()));
        for (const ew of existingWaves) {
          const wn = Number(ew.wave_num);
          if (!keepNums.has(wn) && ew.wave_id) {
            db.prepare('DELETE FROM waves WHERE wave_id = ?').run(ew.wave_id);
          }
        }
      }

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
          cmds_json, is_stale, stale_reason, summary, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)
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
        const rawAssertVal = (planObj.step_asserts && planObj.step_asserts[sNum]) || parsed.assertByStep.get(sNum) || null;
        const assertText = Array.isArray(rawAssertVal)
          ? rawAssertVal.map(v => String(v || '').trim()).filter(Boolean).join(' | ') || null
          : rawAssertVal;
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
        const requireReceipt = verifyCmd ? 1 : 0;
        const treeHashAfter = (doneRec && doneRec.working_tree_hash) || null;
        const rawStepCmds = (planObj.step_cmds && planObj.step_cmds[sNum]) || parsed.cmdsByStep.get(sNum) || [];
        const stepCmds = (Array.isArray(rawStepCmds) ? rawStepCmds : [rawStepCmds])
          .map(c => (typeof c === 'string' ? c : String((c && c.cmd) || '')).trim())
          .filter(Boolean);
        const cmdsJson = stepCmds.length > 0 ? JSON.stringify(stepCmds.map(c => sanitiseAscii(c))) : null;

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
          cmdsJson,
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

        const comps = collectCompanionsForStep(opsList, stepCmds);
        for (const c of comps) {
          const compId = `${stepId}:${crypto.createHash('sha1').update(c.companionFile.toLowerCase()).digest('hex').slice(0, 10)}`;
          insComp.run(compId, stepId, programId, c.companionFile, c.companionKind, c.sourceFile);
          companionCount++;
        }
      }

      const cycleBlockedEdges = [];
      const insDep = db.prepare('INSERT OR IGNORE INTO step_deps (step_id, depends_on_step_id) VALUES (?, ?)');
      for (const [sNum, depNums] of mergedDepsByStep.entries()) {
        if (sNum < 1 || sNum > totalSteps) continue;
        const stepId = `${activeWaveId}:S${sNum}`;
        for (const depNum of depNums) {
          if (depNum < 1 || depNum > totalSteps || depNum === sNum) continue;
          const depStepId = `${activeWaveId}:S${depNum}`;
          try {
            const depRes = insDep.run(stepId, depStepId);
            depCount += Number(depRes && depRes.changes) || 0;
          } catch (depErr) {
            const depMsg = String((depErr && depErr.message) || depErr);
            if (/ERR_KERNEL_DAG_CYCLE/i.test(depMsg)) {
              cycleBlockedEdges.push({
                stepNum: sNum,
                dependsOnStepNum: depNum,
                stepId,
                dependsOnStepId: depStepId,
                reason: depMsg
              });
            } else {
              throw depErr;
            }
          }
        }
      }

      if (cycleBlockedEdges.length > 0) {
        cycleBlocked = {
          blocked: true,
          count: cycleBlockedEdges.length,
          code: 'ERR_KERNEL_DAG_CYCLE',
          edges: cycleBlockedEdges
        };
      }

      if (Array.isArray(opts.openDefects) && opts.openDefects.length > 0) {
        syncDefectsToSqlite(workspaceRoot, opts.openDefects, { db, feature, laneId });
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

    const defectCount = countOpenDefectsInSqlite(workspaceRoot, { db, laneId });
    return {
      ok: true,
      available: true,
      dbPath,
      viewPath,
      laneId,
      partitionKey: computeLanePartitionKey(workspaceRoot, laneId),
      programId: computeProgramId(workspaceRoot, laneId),
      waveNum: activeWaveNum,
      stepCount,
      opCount,
      depCount,
      companionCount,
      blobCount,
      snapshotCount,
      defectCount,
      cycleBlocked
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
    const laneId = resolveLaneOpt(opts);
    const programId = computeProgramId(workspaceRoot, laneId);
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
    const viewPath = opts.viewPath || prog.plan_view_path || resolveSiblingPlanViewPath(prog.plan_path, workspaceRoot, getPlansDbPath(opts.dbPath), laneId);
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
    : 12000;
  const includePatches = opts.includePatches === true;
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });

  const formatMicro = (payload) => {
    const opsSummary = payload.ops.length > 0
      ? payload.ops.map(o => `${o.opId}:${o.verb}:${o.targetFile}${o.startLine ? `#L${o.startLine}${o.endLine ? `-${o.endLine}` : ''}` : ''}`).join('; ')
      : 'NONE';
    const buildOpSpecsSummary = (withPatches) => {
      if (payload.ops.length === 0) return 'NONE';
      return payload.ops.map(o => {
        const lineTag = o.startLine ? `#L${o.startLine}${o.endLine ? `-${o.endLine}` : ''}` : '';
        const ancTag = o.anchor ? ` | ANCHOR:${JSON.stringify(sanitiseAscii(o.anchor))}` : '';
        const specTag = o.spec ? ` | SPEC:${sanitiseAscii(o.spec)}` : '';
        const patchTag = (withPatches && o.patchPayload && payload.status !== 'COMPLETED')
          ? ` | PATCH:${sanitiseAscii(JSON.stringify(o.patchPayload))}`
          : '';
        return `${o.opId}:${o.verb}:${o.targetFile}${lineTag}${ancTag}${specTag}${patchTag}`;
      }).join(' ;; ');
    };
    const opSpecsNoPatch = buildOpSpecsSummary(false);
    const opSpecsSummary = buildOpSpecsSummary(includePatches);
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
    const riskSummary = Array.isArray(payload.stepRisks) && payload.stepRisks.length > 0
      ? payload.stepRisks.map(r => `${r.target_file}(rollbacks:${r.rollback_count},defects:${r.defect_count}${r.last_defect_severity ? `,last:${r.last_defect_severity}` : ''})`).join('; ')
      : '';

    const buildLines = (t, dp, stFlag, o, os, sg, c, a, h, cp, v, df, sr) => {
      const lines = [
        `[STEP_MICRO S${sNum} | MODEL:${payload.modelTier} | STATUS:${payload.status} | SRC:${payload.source}]`,
        `[TITLE: ${t}]`,
        `[DEPS: ${dp}]`,
        `[STALE: ${stFlag}]`,
        `[OPS: ${o}]`,
        `[OP_SPECS: ${os}]`,
        `[SHA_GUARDS: ${sg}]`,
        `[CONTRACT: ${c}]`,
        `[ASSERT: ${a}]`,
        `[HYGIENE: ${h}]`,
        `[COMPANIONS: ${cp}]`,
        `[VERIFY: ${v}]`,
        `[OPEN_DEFECTS: ${df}]`
      ];
      if (sr) lines.push(`[STEP_RISK: ${sr}]`);
      return lines.join('\n');
    };

    let activeOpSpecs = opSpecsSummary;
    let text = buildLines(titleVal, depsVal, staleVal, opsSummary, activeOpSpecs, shaGuardsSummary, contractVal, assertVal, hygieneVal, compSummary, vText, defSummary, riskSummary);
    if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
      return text;
    }
    if (activeOpSpecs !== opSpecsNoPatch) {
      activeOpSpecs = opSpecsNoPatch;
      text = buildLines(titleVal, depsVal, staleVal, opsSummary, activeOpSpecs, shaGuardsSummary, contractVal, assertVal, hygieneVal, compSummary, vText, defSummary, riskSummary);
      if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
        return text;
      }
    }
    const fields = { t: titleVal, dp: depsVal, st: staleVal, o: opsSummary, os: activeOpSpecs, sg: shaGuardsSummary, c: contractVal, a: assertVal, h: hygieneVal, cp: compSummary, v: vText, df: defSummary, sr: riskSummary };
    const trimOrder = ['os', 't', 'st', 'dp', 'sr', 'h', 'cp', 'c', 'a', 'o', 'sg', 'v', 'df'];
    for (const k of trimOrder) {
      const over = Buffer.byteLength(text, 'utf8') - maxBytes;
      if (over <= 0) break;
      if (fields[k].length > 64) {
        const targetLen = Math.max(48, fields[k].length - over - 3);
        fields[k] = `${fields[k].slice(0, targetLen)}...`;
        text = buildLines(fields.t, fields.dp, fields.st, fields.o, fields.os, fields.sg, fields.c, fields.a, fields.h, fields.cp, fields.v, fields.df, fields.sr);
      }
    }
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      text = text.slice(0, Math.max(0, maxBytes));
    }
    return text;
  };

  const expectedPlanNonce = opts.planNonce ||
    (opts.state && (opts.state.plan_nonce || (opts.state.plan && opts.state.plan.plan_nonce))) ||
    null;
  let sqliteNonceMismatch = false;
  let sqlitePlanNonce = null;

  try {
    if (db) {
      const laneId = resolveLaneOpt(opts, opts.state);
      const programId = computeProgramId(workspaceRoot, laneId);
      const prog = db.prepare('SELECT active_wave, plan_nonce FROM programs WHERE program_id = ?').get(programId);
      const activeWave = prog ? Number(prog.active_wave || 1) : 1;
      const stateWaveRaw = opts.state && opts.state.plan && opts.state.plan.wave_num;
      const hasOptWave = opts.waveNum !== null && opts.waveNum !== undefined && String(opts.waveNum).trim() !== '' && Number.isFinite(Number(opts.waveNum));
      const hasStateWave = stateWaveRaw !== null && stateWaveRaw !== undefined && String(stateWaveRaw).trim() !== '' && Number.isFinite(Number(stateWaveRaw));
      const targetWave = hasOptWave
        ? Math.max(1, parseInt(opts.waveNum, 10) || 1)
        : (hasStateWave ? Math.max(1, parseInt(stateWaveRaw, 10) || 1) : activeWave);
      const stepRow = db.prepare(`
        SELECT s.*, w.plan_nonce AS wave_plan_nonce FROM steps s
        JOIN waves w ON w.wave_id = s.wave_id
        WHERE s.program_id = ? AND w.wave_num = ? AND s.step_num = ?
        LIMIT 1
      `).get(programId, targetWave, sNum);

      const dbPlanNonce = (stepRow && stepRow.wave_plan_nonce) || (prog && prog.plan_nonce) || null;
      if (expectedPlanNonce && dbPlanNonce && String(dbPlanNonce) !== String(expectedPlanNonce)) {
        sqliteNonceMismatch = true;
        sqlitePlanNonce = String(dbPlanNonce);
      }

      if (stepRow && !sqliteNonceMismatch) {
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
        let stepRiskRows = [];
        try {
          const frsTbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'file_risk_stats'").get();
          if (frsTbl) {
            const wsHashForRisk = computeWorkspaceHash(workspaceRoot);
            stepRiskRows = db.prepare(`
              SELECT DISTINCT
                frs.target_file,
                frs.rollback_count,
                frs.defect_count,
                frs.retry_count,
                frs.last_defect_severity
              FROM ops o
              JOIN file_risk_stats frs
                ON frs.workspace_hash = ?
               AND LOWER(frs.target_file) = LOWER(
                 CASE WHEN SUBSTR(REPLACE(o.target_file, '\\', '/'), 1, 2) = './'
                   THEN SUBSTR(REPLACE(o.target_file, '\\', '/'), 3)
                   ELSE REPLACE(o.target_file, '\\', '/')
                 END
               )
              WHERE o.step_id = ?
                AND (
                  frs.rollback_count > 0
                  OR (frs.defect_count > 0 AND COALESCE(UPPER(frs.last_defect_severity), 'P1') IN ('P0', 'P1'))
                )
              ORDER BY frs.defect_count DESC, frs.rollback_count DESC, frs.retry_count DESC
              LIMIT 4
            `).all(wsHashForRisk, stepRow.step_id);
          }
        } catch (_) {
          stepRiskRows = [];
        }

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
          ops: opsRows.map(o => {
            let patchPayload = null;
            if (includePatches && o.patch_blob_hash && String(stepRow.status || '').toUpperCase() !== 'COMPLETED') {
              try {
                const blobRow = db.prepare('SELECT encoding, payload FROM ir_blobs WHERE blob_hash = ?').get(o.patch_blob_hash);
                if (blobRow && blobRow.payload != null) {
                  const buf = Buffer.from(blobRow.payload);
                  const rawBuf = blobRow.encoding === 'zlib' ? zlib.inflateSync(buf) : buf;
                  const parsedBlob = JSON.parse(rawBuf.toString('utf8'));
                  if (parsedBlob && typeof parsedBlob === 'object') {
                    patchPayload = {};
                    if (typeof parsedBlob.targetSlice === 'string') patchPayload.targetSlice = parsedBlob.targetSlice;
                    if (typeof parsedBlob.replacement === 'string') patchPayload.replacement = parsedBlob.replacement;
                    if (typeof parsedBlob.content === 'string') patchPayload.content = parsedBlob.content;
                    if (Object.keys(patchPayload).length === 0) patchPayload = null;
                  }
                }
              } catch (_) {
                patchPayload = null;
              }
            }
            return {
              opId: o.op_code,
              verb: o.verb,
              targetFile: o.target_file,
              startLine: o.start_line,
              endLine: o.end_line,
              anchor: o.anchor_text,
              spec: o.spec_text,
              expectedSha256: o.expected_sha256 || null,
              patchBlobHash: o.patch_blob_hash || null,
              ...(patchPayload ? { patchPayload } : {})
            };
          }),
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
          })),
          stepRisks: stepRiskRows.map(r => ({
            target_file: r.target_file,
            rollback_count: Number(r.rollback_count || 0),
            defect_count: Number(r.defect_count || 0),
            retry_count: Number(r.retry_count || 0),
            last_defect_severity: r.last_defect_severity || null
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
  const rawFallbackAssert = (plan.step_asserts && plan.step_asserts[sNum]) || null;
  const fallbackAssertText = Array.isArray(rawFallbackAssert)
    ? rawFallbackAssert.map(v => String(v || '').trim()).filter(Boolean).join(' | ') || null
    : rawFallbackAssert;
  const payload = {
    ok: true,
    source: 'state_fallback',
    sqliteNonceMismatch,
    sqlitePlanNonce,
    expectedPlanNonce: expectedPlanNonce ? String(expectedPlanNonce) : null,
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
    assertText: fallbackAssertText,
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
    const programId = computeProgramId(workspaceRoot, resolveLaneOpt(opts, meta));
    const sNum = Math.max(1, parseInt(stepNum, 10) || 1);
    const normStatus = String(status || 'COMPLETED').toUpperCase();
    const nowIso = meta.completed_at || new Date().toISOString();
    const treeHashAfter = meta.tree_hash_after || meta.treeHashAfter || null;
    const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
    const activeWave = prog ? Number(prog.active_wave || 1) : 1;
    const hasWaveOpt = opts.waveNum !== null && opts.waveNum !== undefined && String(opts.waveNum).trim() !== '' && Number.isFinite(Number(opts.waveNum));
    const targetWave = hasWaveOpt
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
    const programId = computeProgramId(workspaceRoot, resolveLaneOpt(opts));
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

function syncWaveProgramToSqlite(workspaceRoot, waveProgram, opts = {}) {
  if (!waveProgram || typeof waveProgram !== 'object' || !Array.isArray(waveProgram.waves) || waveProgram.waves.length === 0) {
    return { ok: true, available: true, synced: 0 };
  }
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, synced: 0 };
  const validStatuses = new Set(['PENDING', 'ACTIVE', 'REMEDIATING', 'EXECUTED_UNAUDITED', 'XPLAN_PASSED', 'FAILED', 'SKIPPED']);
  const resetWaves = Boolean(opts.resetWaves === true || opts.reset_waves === true || waveProgram.reset_waves === true);
  try {
    const laneId = resolveLaneOpt(opts, waveProgram);
    const { programId, nowIso } = upsertProgramStub(db, workspaceRoot, { feature: opts.feature, laneId });
    const activeWave = Math.max(1, parseInt(waveProgram.active_wave, 10) || 1);
    let synced = 0;
    let pruned = 0;
    const normalizedWaves = [];
    const keepNums = new Set();
    for (const w of waveProgram.waves) {
      if (!w || typeof w !== 'object') continue;
      const wNum = Math.max(1, parseInt(w.wave_num, 10) || 1);
      const rawStatus = String(w.status || 'PENDING').toUpperCase();
      const status = validStatuses.has(rawStatus) ? rawStatus : 'PENDING';
      const label = sanitiseAscii(w.label || `Wave ${wNum}`);
      const passCount = resetWaves
        ? 0
        : (Number.isFinite(Number(w.remediation_pass_count)) ? Math.max(0, parseInt(w.remediation_pass_count, 10)) : 0);
      keepNums.add(wNum);
      normalizedWaves.push({
        wId: `${programId}:W${wNum}`,
        wNum,
        label,
        status,
        passCount,
        planPath: w.plan_path ? String(w.plan_path) : null,
        planNonce: w.plan_nonce ? String(w.plan_nonce) : null,
        conversationId: w.conversation_id ? String(w.conversation_id) : null
      });
    }
    db.exec('BEGIN IMMEDIATE;');
    try {
      db.prepare('UPDATE programs SET active_wave = ?, updated_at = ? WHERE program_id = ?').run(activeWave, nowIso, programId);
      if (resetWaves && normalizedWaves.length > 0) {
        const existingWaves = db.prepare('SELECT wave_id, wave_num FROM waves WHERE program_id = ?').all(programId);
        const delWave = db.prepare('DELETE FROM waves WHERE wave_id = ?');
        for (const ew of existingWaves) {
          const wn = Number(ew.wave_num);
          if (!keepNums.has(wn) && ew.wave_id) {
            const info = delWave.run(ew.wave_id);
            pruned += Number(info && info.changes) || 0;
          }
        }
      }
      const insWave = resetWaves
        ? db.prepare(`
          INSERT INTO waves (wave_id, program_id, wave_num, label, status, remediation_pass_count, plan_path, plan_nonce, conversation_id, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(program_id, wave_num) DO UPDATE SET
            label = excluded.label,
            status = excluded.status,
            remediation_pass_count = excluded.remediation_pass_count,
            plan_path = excluded.plan_path,
            plan_nonce = excluded.plan_nonce,
            conversation_id = excluded.conversation_id,
            updated_at = excluded.updated_at
        `)
        : db.prepare(`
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
      for (const nw of normalizedWaves) {
        insWave.run(
          nw.wId,
          programId,
          nw.wNum,
          nw.label,
          nw.status,
          nw.passCount,
          nw.planPath,
          nw.planNonce,
          nw.conversationId,
          nowIso
        );
        synced++;
      }
      db.exec('COMMIT;');
    } catch (txErr) {
      try { db.exec('ROLLBACK;'); } catch (_) {}
      throw txErr;
    }
    return { ok: true, available: true, programId, activeWave, synced, pruned };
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
    const laneId = resolveLaneOpt(opts);
    const { programId, nowIso } = upsertProgramStub(db, workspaceRoot, { feature: opts.feature, laneId });
    const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
    const activeWave = prog ? Number(prog.active_wave || 1) : 1;
    const hasWaveOpt = opts.waveNum !== null && opts.waveNum !== undefined && String(opts.waveNum).trim() !== '' && Number.isFinite(Number(opts.waveNum));
    const targetWave = hasWaveOpt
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

function sleepSyncMs(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms));
  } catch (_) {}
}

function writeFileAtomicWithRetry(fullPath, rawBuf) {
  const dir = path.dirname(fullPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${fullPath}.pgtmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, rawBuf);
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.renameSync(tmpPath, fullPath);
        return;
      } catch (err) {
        const retryable = err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES');
        if (!retryable || attempt >= 4) throw err;
        sleepSyncMs(15 * (attempt + 1));
      }
    }
  } finally {
    if (fs.existsSync(tmpPath)) {
      try { fs.unlinkSync(tmpPath); } catch (_) {}
    }
  }
}

function unlinkWithRetry(fullPath) {
  if (!fs.existsSync(fullPath)) return false;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.unlinkSync(fullPath);
      return true;
    } catch (err) {
      if (err && err.code === 'ENOENT') return false;
      const retryable = err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES');
      if (!retryable || attempt >= 4) throw err;
      sleepSyncMs(15 * (attempt + 1));
    }
  }
  return false;
}

function stageStepSnapshotsForRestore(db, wsAbs, programId, targetWave, sNum) {
  const rows = db.prepare(`
    SELECT s.*, b.encoding, b.payload
    FROM op_snapshots s
    LEFT JOIN ir_blobs b ON b.blob_hash = s.blob_hash
    WHERE s.program_id = ? AND s.wave_num = ? AND s.step_num = ?
    ORDER BY s.target_file ASC
  `).all(programId, targetWave, sNum);

  if (!rows || rows.length === 0) {
    return { ok: true, available: true, hasSnapshots: false, stagedActions: [], restored: [], removed: [], restoredCount: 0 };
  }

  // Phase 1: pre-decompress and verify SHA-256 digests in memory before touching disk
  const stagedActions = [];
  for (const r of rows) {
    const fullPath = path.resolve(wsAbs, r.target_file);
    const relCheck = path.relative(wsAbs, fullPath);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) continue;
    if (Number(r.existed) === 1) {
      if (r.payload == null) {
        return {
          ok: false,
          available: true,
          hasSnapshots: true,
          code: 'ERR_ROLLBACK_BLOB_MISSING',
          detail: `Missing ir_blobs payload for snapshot target ${r.target_file}`,
          restored: [],
          removed: [],
          restoredCount: 0
        };
      }
      let rawBuf;
      try {
        const buf = Buffer.from(r.payload);
        rawBuf = r.encoding === 'zlib' ? zlib.inflateSync(buf) : buf;
      } catch (decErr) {
        return {
          ok: false,
          available: true,
          hasSnapshots: true,
          code: 'ERR_ROLLBACK_SHA256_MISMATCH',
          detail: `Failed to decompress snapshot blob for ${r.target_file}: ${decErr.message}`,
          restored: [],
          removed: [],
          restoredCount: 0
        };
      }
      const actualSha = crypto.createHash('sha256').update(rawBuf).digest('hex');
      const expectedSha = r.content_sha256 ? String(r.content_sha256).toLowerCase() : null;
      if (expectedSha && actualSha !== expectedSha) {
        return {
          ok: false,
          available: true,
          hasSnapshots: true,
          code: 'ERR_ROLLBACK_SHA256_MISMATCH',
          detail: `Snapshot SHA-256 mismatch for ${r.target_file} (expected=${expectedSha}, actual=${actualSha})`,
          expectedSha256: expectedSha,
          actualSha256: actualSha,
          restored: [],
          removed: [],
          restoredCount: 0
        };
      }
      stagedActions.push({ kind: 'write', targetFile: r.target_file, fullPath, rawBuf });
    } else if (Number(r.existed) === 0) {
      stagedActions.push({ kind: 'unlink', targetFile: r.target_file, fullPath });
    }
  }

  return { ok: true, available: true, hasSnapshots: true, stagedActions };
}

function restoreStepSnapshotsFromSqlite(workspaceRoot, stepNum, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, hasSnapshots: false, restored: [], removed: [], restoredCount: 0 };
  try {
    const sNum = Math.max(1, parseInt(stepNum, 10) || 1);
    const wsAbs = path.resolve(workspaceRoot || '.');
    const laneId = resolveLaneOpt(opts);
    const programId = computeProgramId(workspaceRoot, laneId);
    const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
    const activeWave = prog ? Number(prog.active_wave || 1) : 1;
    const hasWaveOpt = opts.waveNum !== undefined && opts.waveNum !== null && String(opts.waveNum).trim() !== '' && Number.isFinite(Number(opts.waveNum));
    const targetWave = hasWaveOpt
      ? Math.max(1, parseInt(opts.waveNum, 10) || 1)
      : activeWave;

    const staged = stageStepSnapshotsForRestore(db, wsAbs, programId, targetWave, sNum);
    if (!staged.ok) return staged;
    if (!staged.hasSnapshots) {
      return { ok: true, available: true, hasSnapshots: false, restored: [], removed: [], restoredCount: 0 };
    }

    // Phase 2: atomic temp-file + renameSync swap (with EBUSY retry)
    const restored = [];
    const removed = [];
    for (const act of staged.stagedActions) {
      if (act.kind === 'write') {
        writeFileAtomicWithRetry(act.fullPath, act.rawBuf);
        restored.push(act.targetFile);
      } else if (act.kind === 'unlink') {
        if (unlinkWithRetry(act.fullPath)) {
          removed.push(act.targetFile);
        }
      }
    }

    if (opts.resetStatus !== false) {
      markStepStatusInSqlite(workspaceRoot, sNum, 'PENDING', { summary: null }, { db, waveNum: targetWave, laneId });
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

function rollbackToStepInSqlite(workspaceRoot, targetStepNum, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) {
    return {
      ok: false,
      available: false,
      hasSnapshots: false,
      rolledBackSteps: [],
      invalidatedSteps: [],
      restored: [],
      removed: [],
      restoredCount: 0
    };
  }
  try {
    const tNum = Math.max(1, parseInt(targetStepNum, 10) || 1);
    const wsAbs = path.resolve(workspaceRoot || '.');
    const laneId = resolveLaneOpt(opts);
    const programId = computeProgramId(workspaceRoot, laneId);
    const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
    const activeWave = prog ? Number(prog.active_wave || 1) : 1;
    const hasWaveOpt = opts.waveNum !== undefined && opts.waveNum !== null && String(opts.waveNum).trim() !== '' && Number.isFinite(Number(opts.waveNum));
    const targetWave = hasWaveOpt
      ? Math.max(1, parseInt(opts.waveNum, 10) || 1)
      : activeWave;
    const waveId = `${programId}:W${targetWave}`;

    const stepRows = db.prepare(`
      SELECT step_id, step_num, status
      FROM steps
      WHERE wave_id = ? AND step_num >= ?
      ORDER BY step_num DESC
    `).all(waveId, tNum);

    const stepNumSet = new Set();
    if (Array.isArray(opts.stepNums) && opts.stepNums.length > 0) {
      for (const n of opts.stepNums) {
        const parsedN = parseInt(n, 10);
        if (Number.isFinite(parsedN) && parsedN >= 1) stepNumSet.add(parsedN);
      }
    } else {
      for (const r of stepRows) {
        const st = String(r.status || 'PENDING').toUpperCase();
        if (r.step_num === tNum || st !== 'PENDING') {
          stepNumSet.add(Number(r.step_num));
        }
      }
      stepNumSet.add(tNum);
    }

    const orderedStepsDesc = Array.from(stepNumSet).sort((a, b) => b - a);
    const restored = [];
    const removed = [];
    let hasSnapshots = false;
    const stepsWithoutSnapshots = [];
    const stagedBatches = [];

    // Phase 1: verify and decompress snapshots across all rollback steps in memory before any disk write
    for (const sNum of orderedStepsDesc) {
      const staged = stageStepSnapshotsForRestore(db, wsAbs, programId, targetWave, sNum);
      if (!staged.ok) {
        return staged;
      }
      if (staged.hasSnapshots) {
        hasSnapshots = true;
        stagedBatches.push(staged.stagedActions);
      } else {
        stepsWithoutSnapshots.push(sNum);
      }
    }

    // Phase 2: apply verified atomic disk swaps across all staged steps in descending order
    for (const stagedActions of stagedBatches) {
      for (const act of stagedActions) {
        if (act.kind === 'write') {
          writeFileAtomicWithRetry(act.fullPath, act.rawBuf);
          restored.push(act.targetFile);
        } else if (act.kind === 'unlink') {
          if (unlinkWithRetry(act.fullPath)) {
            removed.push(act.targetFile);
          }
        }
      }
    }

    const invalidatedSet = new Set();
    const applyResetAndInvalidate = () => {
      for (const sNum of orderedStepsDesc) {
        markStepStatusInSqlite(workspaceRoot, sNum, 'PENDING', { summary: null }, { db, waveNum: targetWave, laneId });
      }
      for (const sNum of orderedStepsDesc) {
        const invRes = invalidateDownstreamStepsInSqlite(workspaceRoot, sNum, {
          db,
          waveNum: targetWave,
          laneId,
          reason: opts.reason || `Upstream S${sNum} rolled back`
        });
        if (invRes && invRes.ok && Array.isArray(invRes.invalidatedSteps)) {
          for (const ds of invRes.invalidatedSteps) invalidatedSet.add(Number(ds));
        }
      }
    };

    if (localDb) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        applyResetAndInvalidate();
        db.exec('COMMIT;');
      } catch (txErr) {
        try { db.exec('ROLLBACK;'); } catch (_) {}
        throw txErr;
      }
    } else {
      applyResetAndInvalidate();
    }

    return {
      ok: true,
      available: true,
      waveNum: targetWave,
      targetStepNum: tNum,
      hasSnapshots,
      rolledBackSteps: orderedStepsDesc.slice().sort((a, b) => a - b),
      stepsWithoutSnapshots: stepsWithoutSnapshots.sort((a, b) => a - b),
      invalidatedSteps: Array.from(invalidatedSet).sort((a, b) => a - b),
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
    const programId = computeProgramId(workspaceRoot, resolveLaneOpt(opts));
    const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
    const hasWaveOpt = opts.waveNum !== null && opts.waveNum !== undefined && String(opts.waveNum).trim() !== '' && Number.isFinite(Number(opts.waveNum));
    const targetWave = hasWaveOpt
      ? Math.max(1, parseInt(opts.waveNum, 10) || 1)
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
    const programId = computeProgramId(workspaceRoot, resolveLaneOpt(opts));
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
    const laneId = resolveLaneOpt(opts, meta);
    const programId = computeProgramId(workspaceRoot, laneId);
    const existingProg = db.prepare('SELECT 1 FROM programs WHERE program_id = ?').get(programId);
    const nowIso = new Date().toISOString();
    if (!existingProg) {
      upsertProgramStub(db, workspaceRoot, { feature: opts.feature, laneId });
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
    const programId = computeProgramId(workspaceRoot, resolveLaneOpt(opts));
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
    const laneId = resolveLaneOpt(opts, receiptObj);
    const { programId, nowIso } = upsertProgramStub(db, workspaceRoot, { laneId });
    const sNum = Math.max(1, parseInt(receiptObj.step_num ?? receiptObj.step ?? 1, 10) || 1);
    const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
    const activeWave = prog ? Number(prog.active_wave || 1) : 1;
    const rawWave = opts.waveNum !== undefined && opts.waveNum !== null ? opts.waveNum : receiptObj.wave_num;
    const hasWaveVal = rawWave !== null && rawWave !== undefined && String(rawWave).trim() !== '' && Number.isFinite(Number(rawWave));
    const targetWave = hasWaveVal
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
    const wsHash = computeLanePartitionKey(workspaceRoot, resolveLaneOpt(opts));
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
      const wsHash = computeLanePartitionKey(workspaceRoot, resolveLaneOpt(opts));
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
    const snap = (opts.stateSnapshot && typeof opts.stateSnapshot === 'object') ? opts.stateSnapshot : null;
    const laneId = resolveLaneOpt(opts, snap);
    const wsHash = computeLanePartitionKey(wsRoot, laneId);
    const programId = `PRG-${wsHash}`;
    const nowIso = opts.nowIso || new Date().toISOString();
    const nowMs = Date.parse(nowIso) || Date.now();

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
      brotliUpgrade = upgradeCollectionToBrotliInSqlite(wsRoot, collectionName, { db, nowIso, laneId });
    }
    const purgeRes = purgeExpiredRollingArchives(wsRoot, { db, nowIso, laneId });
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

function cleanupCompletedJob(workspaceRoot, opts = {}) {
  const dbPath = getPlansDbPath(opts.dbPath);
  if (!dbPath || (!opts.db && !fs.existsSync(dbPath))) {
    return {
      ok: true,
      skipped: true,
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
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(dbPath);
  if (!db) {
    return {
      ok: false,
      available: false,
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
  try {
    const laneId = resolveLaneOpt(opts, opts.stateSnapshot);
    const baseWsHash = computeWorkspaceHash(workspaceRoot);
    const wsHash = computeLanePartitionKey(workspaceRoot, laneId);
    const programId = `PRG-${wsHash}`;
    let cleanedRows = 0;
    let gcBlobsDeleted = 0;
    let archivedDefects = 0;
    let prunedHistoryRows = 0;
    let syntheticPurgedWorkspaces = 0;
    let metricsSaved = false;
    let archivedPlan = null;
    let archWsRoot = normaliseWorkspaceRoot(workspaceRoot);
    db.exec('BEGIN IMMEDIATE;');
    try {
      const progRow = prep(db, 'SELECT workspace_root, feature, active_wave, executor_profile, created_at FROM programs WHERE program_id = ?').get(programId);
      if (progRow && progRow.workspace_root) {
        archWsRoot = progRow.workspace_root;
      }
      const archNow = new Date().toISOString();
      const defRows = prep(db, 'SELECT * FROM defects WHERE program_id = ?').all(programId);
      for (const d of defRows) {
        if (upsertDefectHistoryEntry(db, baseWsHash, { ...d, workspace_root: archWsRoot }, archNow)) {
          archivedDefects++;
        }
      }

      if (opts.skipArchive !== true && (progRow || opts.stateSnapshot || opts.planContent)) {
        const snapColl = opts.stateSnapshot && (opts.stateSnapshot.collection || opts.stateSnapshot.collection_name);
        archivedPlan = archiveActivePlanInSqlite(archWsRoot, {
          db,
          laneId,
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
      const gcRes = gcOrphanIrBlobsInSqlite(db);
      gcBlobsDeleted = Number(gcRes && gcRes.deleted) || 0;
      cleanedRows += gcBlobsDeleted;

      const existingTables = new Set(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => String(r.name))
      );
      if (existingTables.has('plan_drafts')) {
        const draftDel = prep(db, 'DELETE FROM plan_drafts WHERE workspace_hash = ?').run(wsHash);
        cleanedRows += Number(draftDel && draftDel.changes) || 0;
      }

      const resolveRetentionCap = (val, fallback) => (
        val != null && Number.isFinite(Number(val)) && Number(val) >= 0
          ? Math.floor(Number(val))
          : fallback
      );
      const retentionSpecs = [
        {
          table: 'defect_history',
          pkCol: 'id',
          orderBy: 'archived_at DESC, id DESC',
          capWsHash: baseWsHash,
          cap: resolveRetentionCap(opts.maxDefectHistory, DEFAULT_MAX_DEFECT_HISTORY_PER_WS)
        },
        {
          table: 'job_metrics',
          pkCol: 'metric_id',
          orderBy: 'completed_at DESC, metric_id DESC',
          capWsHash: baseWsHash,
          cap: resolveRetentionCap(opts.maxJobMetrics, DEFAULT_MAX_JOB_METRICS_PER_WS)
        },
        {
          table: 'wave_manifests',
          pkCol: 'wave_num',
          orderBy: 'archived_at DESC, wave_num DESC',
          capWsHash: wsHash,
          cap: resolveRetentionCap(opts.maxWaveManifests, DEFAULT_MAX_WAVE_MANIFESTS_PER_WS)
        },
        {
          table: 'file_risk_stats',
          pkCol: 'target_file',
          orderBy: 'last_event_at DESC, target_file DESC',
          capWsHash: baseWsHash,
          cap: resolveRetentionCap(opts.maxFileRiskStats, DEFAULT_MAX_FILE_RISK_STATS_PER_WS)
        }
      ];
      for (const spec of retentionSpecs) {
        if (!existingTables.has(spec.table)) continue;
        const capDel = prep(db, `
          DELETE FROM ${spec.table}
          WHERE workspace_hash = ?
            AND ${spec.pkCol} IN (
              SELECT ${spec.pkCol}
              FROM ${spec.table}
              WHERE workspace_hash = ?
              ORDER BY ${spec.orderBy}
              LIMIT -1 OFFSET ?
            )
        `).run(spec.capWsHash, spec.capWsHash, spec.cap);
        const deleted = Number(capDel && capDel.changes) || 0;
        prunedHistoryRows += deleted;
        cleanedRows += deleted;
      }
      db.exec('COMMIT;');
    } catch (txErr) {
      try { db.exec('ROLLBACK;'); } catch (_) {}
      throw txErr;
    }
    if (opts.skipSyntheticPurge !== true) {
      const synthRes = purgeSyntheticTestWorkspacesInSqlite({
        db,
        keepWorkspaceRoot: archWsRoot,
        skipVacuum: true
      });
      if (synthRes && synthRes.ok && !synthRes.skipped) {
        syntheticPurgedWorkspaces = Number(synthRes.purgedWorkspaces) || 0;
        cleanedRows += Number(synthRes.deletedRows) || 0;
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
    return {
      ok: true,
      skipped: false,
      cleanedRows,
      gcBlobsDeleted,
      archivedDefects,
      prunedHistoryRows,
      syntheticPurgedWorkspaces,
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
    const laneId = resolveLaneOpt(opts, rawState);
    const wsHash = computeLanePartitionKey(wsRootRaw, laneId);
    const updatedAt = rawState.updated_at || new Date().toISOString();
    const completedStepsCount = Array.isArray(rawState.completed_steps)
      ? rawState.completed_steps.filter(s => s && s.status !== 'FAILED').length
      : 0;
    const stateToPersist = {
      ...rawState,
      lane_id: laneId,
      stage: String(rawState.stage || 'STAGE_1_DISCUSSION'),
      workflow_phase: String(rawState.workflow_phase || 'DISCUSSION'),
      workspace_root: rawState.workspace_root || path.resolve(String(wsRootRaw || '.')),
      completed_steps_count: completedStepsCount,
      updated_at: updatedAt
    };
    const stateJson = JSON.stringify(stateToPersist);

    if (hasWorkspaceHudVirtualCols(db, false)) {
      prep(db, `
        INSERT INTO workspace_state (
          workspace_hash, workspace_root, next_step_model, execution_mode, working_tree_hash,
          state_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_hash) DO UPDATE SET
          workspace_root = excluded.workspace_root,
          next_step_model = excluded.next_step_model,
          execution_mode = excluded.execution_mode,
          working_tree_hash = excluded.working_tree_hash,
          state_json = excluded.state_json,
          updated_at = excluded.updated_at
      `).run(
        wsHash,
        wsNorm,
        rawState.next_step_model ? String(rawState.next_step_model) : null,
        rawState.execution_mode ? String(rawState.execution_mode) : null,
        rawState.working_tree_hash ? String(rawState.working_tree_hash) : null,
        stateJson,
        updatedAt
      );
    } else {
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
    }
    return { ok: true, available: true, workspaceHash: wsHash, laneId, workspaceRoot: wsNorm, updatedAt };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function isSyntheticTestWorkspaceRow(wsRoot) {
  const norm = String(wsRoot || '').trim().replace(/\\/g, '/');
  if (!norm) return false;
  return (
    /(?:^|\/)(?:StressRepo|SimulatedProjects|ProjectAlpha)(?:\/|$)/i.test(norm) ||
    /(?:^|\/)__mock_planning_guard_test_client_ws__(?:\/|$)/i.test(norm) ||
    /(?:^|\/)(?:Temp|tmp)\/(?:rfc003-|test_compaction_|agy-audit)/i.test(norm) ||
    /(?:^|\/)__(?:mock_verify_|v\d+_|svn_worktree_)[A-Za-z0-9_.-]+__(?:\/|$)/i.test(norm)
  );
}

function purgeSyntheticTestWorkspacesInSqlite(opts = {}) {
  const dbPath = getPlansDbPath(opts.dbPath);
  if (!dbPath || (!opts.db && !fs.existsSync(dbPath))) {
    return {
      ok: true,
      skipped: true,
      purgedWorkspaces: 0,
      deletedRows: 0,
      gcBlobsDeleted: 0,
      walTruncated: false,
      vacuumed: false,
      dbPath
    };
  }
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(dbPath);
  if (!db) {
    return {
      ok: false,
      available: false,
      purgedWorkspaces: 0,
      deletedRows: 0,
      gcBlobsDeleted: 0,
      walTruncated: false,
      vacuumed: false,
      dbPath
    };
  }
  try {
    const existingTables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => String(r.name))
    );
    const rootBearingTables = [
      'workspace_state',
      'workspace_lanes',
      'programs',
      'plan_archives',
      'sprint_manifests',
      'wave_manifests',
      'job_metrics',
      'plan_drafts',
      'workspace_defaults',
      'defect_history',
      'module_invariants',
      'ui_baselines'
    ];
    const hashOnlyTables = ['file_hash_cache', 'file_risk_stats', 'verify_timings', 'conversation_lanes'];
    const purgeHashTables = [
      ...rootBearingTables.filter(t => t !== 'programs'),
      ...hashOnlyTables,
      'programs'
    ];
    const syntheticHashes = new Set();
    const syntheticRoots = new Set();
    const keepNorm = opts.keepWorkspaceRoot ? normaliseWorkspaceRoot(opts.keepWorkspaceRoot).toLowerCase() : '';

    for (const tbl of rootBearingTables) {
      if (!existingTables.has(tbl)) continue;
      const rows = db.prepare(`SELECT DISTINCT workspace_hash, workspace_root FROM ${tbl}`).all();
      for (const r of rows) {
        const wsRoot = r && r.workspace_root ? String(r.workspace_root) : '';
        const wsNormLower = normaliseWorkspaceRoot(wsRoot).toLowerCase();
        if (keepNorm && wsNormLower === keepNorm) continue;
        if (isSyntheticTestWorkspaceRow(wsRoot)) {
          if (r.workspace_hash) {
            const hStr = String(r.workspace_hash);
            syntheticHashes.add(hStr);
            if (hStr.includes('--')) syntheticHashes.add(hStr.split('--')[0]);
          }
          if (wsRoot) syntheticRoots.add(wsRoot);
        }
      }
    }

    let deletedRows = 0;
    let gcBlobsDeleted = 0;
    if (syntheticHashes.size > 0 || syntheticRoots.size > 0) {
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
          for (const tbl of rootBearingTables) {
            if (!existingTables.has(tbl)) continue;
            const delRes = prep(db, `DELETE FROM ${tbl} WHERE workspace_root = ?`).run(wsRoot);
            deletedRows += Number(delRes && delRes.changes) || 0;
          }
        }
        const gcRes = gcOrphanIrBlobsInSqlite(db);
        gcBlobsDeleted = Number(gcRes && gcRes.deleted) || 0;
        deletedRows += gcBlobsDeleted;
        db.exec('COMMIT;');
        clearStmtCache(db);
      } catch (txErr) {
        try { db.exec('ROLLBACK;'); } catch (_) {}
        throw txErr;
      }
    }

    db.exec('PRAGMA optimize;');
    const ckpt = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    const walTruncated = Boolean(!ckpt || Number(ckpt.busy || 0) === 0);
    let vacuumed = false;
    if (opts.skipVacuum !== true) {
      db.exec('VACUUM;');
      vacuumed = true;
    }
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

function loadWorkspaceHudFromSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: false, available: false, found: false, hud: null, source: 'none' };
  try {
    const tbl = prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_state'").get();
    if (!tbl) return { ok: true, available: true, found: false, hud: null, source: 'none' };

    const cols = db.prepare('PRAGMA table_xinfo(workspace_state)').all();
    const colSet = new Set(cols.map(c => String(c && c.name).toLowerCase()));
    const hasHudCols = ['stage', 'workflow_phase', 'active_feature', 'plan_nonce', 'next_step'].every(k => colSet.has(k));
    const hasStepCountCols = colSet.has('total_steps') && colSet.has('completed_steps_count');

    if (hasHudCols) {
      const wsNormLower = normaliseWorkspaceRoot(workspaceRoot).toLowerCase();
      const laneId = resolveLaneOpt(opts);
      const wsHash = computeLanePartitionKey(workspaceRoot, laneId);
      const stepCountSelect = hasStepCountCols ? ', total_steps, completed_steps_count' : '';
      const selectSql = `
        SELECT
          workspace_hash, workspace_root, stage, workflow_phase, active_feature,
          plan_nonce, next_step, next_step_model, execution_mode, working_tree_hash, updated_at${stepCountSelect}
        FROM workspace_state
      `;
      let row = prep(db, `${selectSql} WHERE workspace_hash = ? LIMIT 1`).get(wsHash);
      if (!row && laneId === 'default') {
        row = prep(db, `${selectSql} WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ? AND INSTR(workspace_hash, '--') = 0 LIMIT 1`).get(wsNormLower);
      }
      if (!row) {
        return { ok: true, available: true, found: false, hud: null, source: 'sqlite_hud', laneId };
      }
      return {
        ok: true,
        available: true,
        found: true,
        source: 'sqlite_hud',
        laneId,
        workspaceHash: row.workspace_hash,
        workspaceRoot: row.workspace_root,
        updatedAt: row.updated_at,
        hud: {
          lane_id: laneId,
          stage: row.stage || 'STAGE_1_DISCUSSION',
          workflow_phase: row.workflow_phase || 'DISCUSSION',
          active_feature: row.active_feature || null,
          plan_nonce: row.plan_nonce || null,
          next_step: row.next_step != null ? Number(row.next_step) : null,
          total_steps: row.total_steps != null ? Number(row.total_steps) : null,
          completed_steps_count: row.completed_steps_count != null ? Number(row.completed_steps_count) : null,
          next_step_model: row.next_step_model || null,
          execution_mode: row.execution_mode || null,
          working_tree_hash: row.working_tree_hash || null,
          updated_at: row.updated_at
        }
      };
    }

    const fb = loadWorkspaceStateFromSqlite(workspaceRoot, { ...opts, db });
    if (!fb || !fb.found || !fb.state) {
      return { ok: true, available: true, found: false, hud: null, source: 'pre_v5_fallback' };
    }
    const st = fb.state;
    return {
      ok: true,
      available: true,
      found: true,
      source: 'pre_v5_fallback',
      laneId: fb.laneId || resolveLaneOpt(opts),
      workspaceHash: fb.workspaceHash,
      workspaceRoot: fb.workspaceRoot,
      updatedAt: fb.updatedAt,
      hud: {
        lane_id: fb.laneId || st.lane_id || 'default',
        stage: st.stage || 'STAGE_1_DISCUSSION',
        workflow_phase: st.workflow_phase || 'DISCUSSION',
        active_feature: st.active_feature || null,
        plan_nonce: st.plan_nonce || null,
        next_step: st.next_step != null ? Number(st.next_step) : null,
        total_steps: (st.plan && Array.isArray(st.plan.steps)) ? st.plan.steps.length : 0,
        completed_steps_count: Array.isArray(st.completed_steps)
          ? st.completed_steps.filter(s => s && s.status !== 'FAILED').length
          : 0,
        next_step_model: st.next_step_model || null,
        execution_mode: st.execution_mode || null,
        working_tree_hash: st.working_tree_hash || null,
        updated_at: fb.updatedAt
      }
    };
  } catch (_) {
    return { ok: true, available: false, found: false, hud: null, source: 'error' };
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
    const laneId = resolveLaneOpt(opts);
    const wsHash = computeLanePartitionKey(workspaceRoot, laneId);
    let row = prep(db, `
      SELECT * FROM workspace_state
      WHERE workspace_hash = ?
      LIMIT 1
    `).get(wsHash);
    if (!row && laneId === 'default') {
      row = prep(db, `
        SELECT * FROM workspace_state
        WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ?
          AND INSTR(workspace_hash, '--') = 0
        LIMIT 1
      `).get(wsNormLower);
    }
    if (!row || !row.state_json) {
      return { ok: true, available: true, found: false, laneId, state: null };
    }
    const parsed = JSON.parse(row.state_json);
    if (parsed && parsed.allowed_steps === null && parsed.execution_mode === 'BATCH_EXECUTION') {
      parsed.allowed_steps = Infinity;
    }
    if (parsed && typeof parsed === 'object' && !parsed.lane_id) {
      parsed.lane_id = laneId;
    }
    return {
      ok: true,
      available: true,
      found: true,
      laneId,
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
    const programId = computeProgramId(workspaceRoot, resolveLaneOpt(opts));
    const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
    const hasWaveOpt = opts.waveNum !== undefined && opts.waveNum !== null && String(opts.waveNum).trim() !== '' && Number.isFinite(Number(opts.waveNum));
    const targetWave = hasWaveOpt
      ? Math.max(1, parseInt(opts.waveNum, 10) || 1)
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
    const programId = computeProgramId(workspaceRoot, resolveLaneOpt(opts));
    const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
    const hasWaveOpt = opts.waveNum !== undefined && opts.waveNum !== null && String(opts.waveNum).trim() !== '' && Number.isFinite(Number(opts.waveNum));
    const targetWave = hasWaveOpt
      ? Math.max(1, parseInt(opts.waveNum, 10) || 1)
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
    const programId = computeProgramId(workspaceRoot, resolveLaneOpt(opts, opts.state));
    const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
    const hasWaveOpt = opts.waveNum !== undefined && opts.waveNum !== null && String(opts.waveNum).trim() !== '' && Number.isFinite(Number(opts.waveNum));
    const targetWave = hasWaveOpt
      ? Math.max(1, parseInt(opts.waveNum, 10) || 1)
      : (prog ? Number(prog.active_wave || 1) : 1);
    const waveId = `${programId}:W${targetWave}`;

    const expectedPlanNonce = opts.planNonce ||
      (opts.state && (opts.state.plan_nonce || (opts.state.plan && opts.state.plan.plan_nonce))) ||
      null;
    if (expectedPlanNonce) {
      const progNonceRow = db.prepare('SELECT plan_nonce FROM programs WHERE program_id = ?').get(programId);
      const waveNonceRow = db.prepare('SELECT plan_nonce FROM waves WHERE wave_id = ?').get(waveId);
      const dbPlanNonce = (waveNonceRow && waveNonceRow.plan_nonce) || (progNonceRow && progNonceRow.plan_nonce) || null;
      if (dbPlanNonce && String(dbPlanNonce) !== String(expectedPlanNonce)) {
        return {
          ok: false,
          available: true,
          staleNonce: true,
          sqlitePlanNonce: String(dbPlanNonce),
          expectedPlanNonce: String(expectedPlanNonce),
          waveNum: targetWave,
          hasDeps: false,
          depEdgeCount: 0,
          readySteps: [],
          readyStepNums: [],
          batchableGroups: [],
          blockedSteps: [],
          anirBanner: ''
        };
      }
    }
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

function getDagScheduleInSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) {
    return {
      ok: false,
      available: false,
      criticalPathDepth: 0,
      batches: [],
      steps: [],
      anirBanner: '[DAG_SCHEDULE: DEPTH=0 | LEVELS=NONE]'
    };
  }
  try {
    const programId = computeProgramId(workspaceRoot, resolveLaneOpt(opts));
    const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
    const hasWaveOpt = opts.waveNum !== undefined && opts.waveNum !== null && String(opts.waveNum).trim() !== '' && Number.isFinite(Number(opts.waveNum));
    const targetWave = hasWaveOpt
      ? Math.max(1, parseInt(opts.waveNum, 10) || 1)
      : (prog ? Number(prog.active_wave || 1) : 1);
    const waveId = `${programId}:W${targetWave}`;

    const rows = db.prepare(`
      WITH RECURSIVE wave_steps AS (
        SELECT step_id, step_num, title, model_tier, status, is_stale
        FROM steps
        WHERE wave_id = ?
      ),
      dag_depth(step_id, depth, path) AS (
        SELECT
          ws.step_id,
          1,
          ',' || ws.step_id || ','
        FROM wave_steps ws
        WHERE NOT EXISTS (
          SELECT 1 FROM step_deps d
          JOIN wave_steps p ON p.step_id = d.depends_on_step_id
          WHERE d.step_id = ws.step_id
        )
        UNION ALL
        SELECT
          d.step_id,
          dd.depth + 1,
          dd.path || d.step_id || ','
        FROM dag_depth dd
        JOIN step_deps d ON d.depends_on_step_id = dd.step_id
        JOIN wave_steps ws ON ws.step_id = d.step_id
        WHERE dd.depth < 64
          AND INSTR(dd.path, ',' || d.step_id || ',') = 0
      )
      SELECT
        ws.step_id,
        ws.step_num,
        ws.title,
        ws.model_tier,
        ws.status,
        ws.is_stale,
        COALESCE(MAX(dd.depth), 1) AS critical_depth
      FROM wave_steps ws
      LEFT JOIN dag_depth dd ON dd.step_id = ws.step_id
      GROUP BY ws.step_id
      ORDER BY critical_depth ASC, ws.step_num ASC
    `).all(waveId);

    const byLevel = new Map();
    const steps = [];
    let criticalPathDepth = 0;
    for (const r of rows) {
      const depth = Number(r.critical_depth || 1);
      if (depth > criticalPathDepth) criticalPathDepth = depth;
      const item = {
        stepNum: Number(r.step_num),
        stepId: r.step_id,
        title: r.title,
        modelTier: r.model_tier,
        status: String(r.status || 'PENDING').toUpperCase(),
        isStale: Number(r.is_stale || 0) === 1,
        depth
      };
      steps.push(item);
      if (!byLevel.has(depth)) byLevel.set(depth, []);
      byLevel.get(depth).push(item);
    }

    const batches = Array.from(byLevel.keys())
      .sort((a, b) => a - b)
      .map(level => {
        const grp = byLevel.get(level);
        return {
          level,
          stepNums: grp.map(s => s.stepNum),
          steps: grp
        };
      });
    const levelsStr = batches.length > 0
      ? batches.map(b => `[${b.stepNums.map(n => `S${n}`).join(',')}]`).join('->')
      : 'NONE';

    return {
      ok: true,
      available: true,
      waveNum: targetWave,
      criticalPathDepth,
      batches,
      steps,
      anirBanner: `[DAG_SCHEDULE: DEPTH=${criticalPathDepth} | LEVELS=${levelsStr}]`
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

function safeJsonParseOrNull(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch (_) { return null; }
}

function computeVerifyCmdHash(verifyCmd) {
  const norm = sanitiseAscii(String(verifyCmd || '').replace(/\s+/g, ' ').trim()).toLowerCase();
  return crypto.createHash('sha256').update(norm, 'utf8').digest('hex').slice(0, 24);
}

function normaliseWorkspaceDefaultsPayload(rawDefaults = {}, prevDefaults = null) {
  const src = (rawDefaults && typeof rawDefaults === 'object') ? rawDefaults : {};
  const prev = (prevDefaults && typeof prevDefaults === 'object') ? prevDefaults : {};
  const pick = (a, b, fallback) => {
    if (a !== undefined) return a;
    if (b !== undefined) return b;
    return fallback;
  };
  const hygieneVal = pick(src.hygiene, src.default_hygiene, prev.hygiene !== undefined ? prev.hygiene : null);
  const sweepVal = pick(src.sweep, src.default_sweep, prev.sweep !== undefined ? prev.sweep : null);
  const completeVal = pick(src.complete, src.default_complete, prev.complete !== undefined ? prev.complete : null);
  const rawTimeout = pick(src.verify_timeout_ms, src.default_verify_timeout_ms, prev.verify_timeout_ms !== undefined ? prev.verify_timeout_ms : 60000);
  const parsedTimeout = Number(rawTimeout);
  const verifyTimeoutMs = Number.isFinite(parsedTimeout)
    ? Math.max(5000, Math.min(240000, Math.trunc(parsedTimeout)))
    : 60000;
  const rawProfile = String(pick(src.executor_profile, src.default_executor_profile, prev.executor_profile || 'hydrogen')).toLowerCase();
  const executorProfile = rawProfile === 'neon_high' ? 'neon_high' : 'hydrogen';
  const extras = { ...(prev.extras && typeof prev.extras === 'object' ? prev.extras : {}) };
  for (const k of ['probe', 'fast_verify', 'assert', 'vcs', 'contract', 'no_collision', 'defer_gist_sync']) {
    if (src[k] !== undefined) extras[k] = src[k];
  }
  if (src.extras && typeof src.extras === 'object') {
    Object.assign(extras, src.extras);
  }
  return {
    hygiene: hygieneVal,
    sweep: sweepVal,
    complete: completeVal,
    verify_timeout_ms: verifyTimeoutMs,
    executor_profile: executorProfile,
    extras
  };
}

function getWorkspaceDefaultsInSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: true, available: false, found: false, defaults: null };
  try {
    const tbl = prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_defaults'").get();
    if (!tbl) return { ok: true, available: true, found: false, defaults: null };
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const row = prep(db, 'SELECT * FROM workspace_defaults WHERE workspace_hash = ?').get(wsHash);
    if (!row) return { ok: true, available: true, found: false, defaults: null };
    return {
      ok: true,
      available: true,
      found: true,
      workspaceHash: wsHash,
      defaults: {
        hygiene: safeJsonParseOrNull(row.default_hygiene_json),
        sweep: safeJsonParseOrNull(row.default_sweep_json),
        complete: safeJsonParseOrNull(row.default_complete_json),
        verify_timeout_ms: Number(row.default_verify_timeout_ms) || 60000,
        executor_profile: row.default_executor_profile || 'hydrogen',
        extras: safeJsonParseOrNull(row.extras_json) || {},
        updated_at: row.updated_at
      }
    };
  } catch (_) {
    return { ok: false, available: false, found: false, defaults: null };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function upsertWorkspaceDefaultsInSqlite(workspaceRoot, defaultsObj = {}, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, saved: false, defaults: null };
  try {
    ensureV5SqliteNativePlanningTables(db);
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const wsNorm = normaliseWorkspaceRoot(workspaceRoot);
    const nowIso = opts.nowIso || new Date().toISOString();
    const prev = (opts.merge !== false)
      ? (getWorkspaceDefaultsInSqlite(workspaceRoot, { db }).defaults || null)
      : null;
    const norm = normaliseWorkspaceDefaultsPayload(defaultsObj, prev);
    prep(db, `
      INSERT INTO workspace_defaults (
        workspace_hash, workspace_root, default_hygiene_json, default_sweep_json,
        default_complete_json, default_verify_timeout_ms, default_executor_profile,
        extras_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_hash) DO UPDATE SET
        workspace_root = excluded.workspace_root,
        default_hygiene_json = excluded.default_hygiene_json,
        default_sweep_json = excluded.default_sweep_json,
        default_complete_json = excluded.default_complete_json,
        default_verify_timeout_ms = excluded.default_verify_timeout_ms,
        default_executor_profile = excluded.default_executor_profile,
        extras_json = excluded.extras_json,
        updated_at = excluded.updated_at
    `).run(
      wsHash,
      wsNorm,
      norm.hygiene !== null && norm.hygiene !== undefined ? JSON.stringify(norm.hygiene) : null,
      norm.sweep !== null && norm.sweep !== undefined ? JSON.stringify(norm.sweep) : null,
      norm.complete !== null && norm.complete !== undefined ? JSON.stringify(norm.complete) : null,
      norm.verify_timeout_ms,
      norm.executor_profile,
      Object.keys(norm.extras || {}).length > 0 ? JSON.stringify(norm.extras) : null,
      nowIso
    );
    return { ok: true, available: true, saved: true, workspaceHash: wsHash, defaults: norm };
  } catch (err) {
    return { ok: false, available: false, saved: false, error: String((err && err.message) || err) };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function recordVerifyTimingInSqlite(workspaceRoot, verifyCmd, durationMs, opts = {}) {
  const cmdStr = sanitiseAscii(String(verifyCmd || '').trim());
  if (!cmdStr) return { ok: false, available: false, recorded: false };
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, recorded: false };
  try {
    ensureV5SqliteNativePlanningTables(db);
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const cmdHash = computeVerifyCmdHash(cmdStr);
    const preview = cmdStr.slice(0, 200);
    const dur = Math.max(0, Math.trunc(Number(durationMs) || 0));
    const exitCode = Number.isFinite(Number(opts.exitCode)) ? Math.trunc(Number(opts.exitCode)) : 0;
    const nowIso = opts.nowIso || new Date().toISOString();
    prep(db, `
      INSERT INTO verify_timings (workspace_hash, cmd_hash, cmd_preview, duration_ms, exit_code, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(wsHash, cmdHash, preview, dur, exitCode, nowIso);
    // Keep last 50 samples per (workspace_hash, cmd_hash)
    prep(db, `
      DELETE FROM verify_timings
      WHERE workspace_hash = ? AND cmd_hash = ?
        AND timing_id NOT IN (
          SELECT timing_id FROM verify_timings
          WHERE workspace_hash = ? AND cmd_hash = ?
          ORDER BY recorded_at DESC, timing_id DESC
          LIMIT 50
        )
    `).run(wsHash, cmdHash, wsHash, cmdHash);
    return { ok: true, available: true, recorded: true, workspaceHash: wsHash, cmdHash, durationMs: dur };
  } catch (err) {
    return { ok: false, available: false, recorded: false, error: String((err && err.message) || err) };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function getAdaptiveVerifyTimeoutMs(workspaceRoot, verifyCmd, opts = {}) {
  const minFloor = Number.isFinite(Number(opts.minMs))
    ? Math.max(5000, Math.min(240000, Math.trunc(Number(opts.minMs))))
    : 60000;
  const maxCeil = Number.isFinite(Number(opts.maxMs))
    ? Math.max(minFloor, Math.min(240000, Math.trunc(Number(opts.maxMs))))
    : 240000;
  const reqRaw = opts.requestedTimeoutMs !== undefined ? Number(opts.requestedTimeoutMs) : NaN;
  const hasExplicit = Number.isFinite(reqRaw);
  const clampedReq = hasExplicit ? Math.max(5000, Math.min(240000, Math.trunc(reqRaw))) : null;

  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) {
    return {
      ok: true,
      available: false,
      timeoutMs: clampedReq !== null ? clampedReq : minFloor,
      p95Ms: null,
      sampleCount: 0,
      source: clampedReq !== null ? 'explicit' : 'default'
    };
  }
  try {
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const cmdStr = sanitiseAscii(String(verifyCmd || '').trim());
    let wsDefaultMs = null;
    try {
      const defRes = getWorkspaceDefaultsInSqlite(workspaceRoot, { db });
      if (defRes && defRes.found && defRes.defaults && Number.isFinite(Number(defRes.defaults.verify_timeout_ms))) {
        wsDefaultMs = Math.max(5000, Math.min(240000, Math.trunc(Number(defRes.defaults.verify_timeout_ms))));
      }
    } catch (_) {}

    const tbl = prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'verify_timings'").get();
    let samples = [];
    if (tbl && cmdStr) {
      const cmdHash = computeVerifyCmdHash(cmdStr);
      const rows = prep(db, `
        SELECT duration_ms FROM verify_timings
        WHERE workspace_hash = ? AND cmd_hash = ?
        ORDER BY recorded_at DESC, timing_id DESC
        LIMIT 30
      `).all(wsHash, cmdHash);
      samples = rows.map(r => Number(r.duration_ms)).filter(n => Number.isFinite(n) && n >= 0);
    }

    if (samples.length > 0) {
      const sorted = samples.slice().sort((a, b) => a - b);
      const p95Idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
      const p95Ms = sorted[p95Idx];
      const adaptiveMs = Math.max(minFloor, Math.min(maxCeil, Math.ceil(p95Ms * 1.5)));
      // Respect explicit sub-60s caller overrides (e.g. fast timeout tests); otherwise scale upward via adaptive p95*1.5
      let finalMs = adaptiveMs;
      let source = 'adaptive_p95';
      if (clampedReq !== null) {
        if (clampedReq < 60000 && opts.overrideExplicit !== true) {
          finalMs = clampedReq;
          source = 'explicit_low';
        } else {
          finalMs = Math.max(clampedReq, adaptiveMs);
          source = finalMs > clampedReq ? 'adaptive_p95' : 'explicit';
        }
      } else if (wsDefaultMs !== null && wsDefaultMs > finalMs) {
        finalMs = Math.min(maxCeil, wsDefaultMs);
        source = 'workspace_default';
      }
      return {
        ok: true,
        available: true,
        timeoutMs: finalMs,
        p95Ms,
        adaptiveMs,
        sampleCount: samples.length,
        workspaceDefaultMs: wsDefaultMs,
        source
      };
    }

    if (clampedReq !== null) {
      return {
        ok: true,
        available: true,
        timeoutMs: clampedReq,
        p95Ms: null,
        sampleCount: 0,
        workspaceDefaultMs: wsDefaultMs,
        source: 'explicit'
      };
    }
    if (wsDefaultMs !== null) {
      return {
        ok: true,
        available: true,
        timeoutMs: wsDefaultMs,
        p95Ms: null,
        sampleCount: 0,
        workspaceDefaultMs: wsDefaultMs,
        source: 'workspace_default'
      };
    }
    return {
      ok: true,
      available: true,
      timeoutMs: minFloor,
      p95Ms: null,
      sampleCount: 0,
      workspaceDefaultMs: null,
      source: 'default'
    };
  } catch (_) {
    return {
      ok: true,
      available: false,
      timeoutMs: clampedReq !== null ? clampedReq : minFloor,
      p95Ms: null,
      sampleCount: 0,
      source: 'fallback'
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function mergeStepDepsObjects(baseDeps, incomingDeps) {
  const out = {};
  const addFrom = (src) => {
    if (!src) return;
    const m = normaliseStepDepsInput(src);
    for (const [sNum, arr] of m.entries()) {
      const k = String(sNum);
      if (!out[k]) out[k] = [];
      for (const d of arr) {
        if (!out[k].includes(d)) out[k].push(d);
      }
    }
  };
  addFrom(baseDeps);
  addFrom(incomingDeps);
  return out;
}

function loadPlanDraftFromSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: true, available: false, found: false, draft: null };
  try {
    const tbl = prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'plan_drafts'").get();
    if (!tbl) return { ok: true, available: true, found: false, draft: null };
    const laneId = resolveLaneOpt(opts);
    const wsHash = computeLanePartitionKey(workspaceRoot, laneId);
    const row = prep(db, 'SELECT * FROM plan_drafts WHERE workspace_hash = ?').get(wsHash);
    if (!row) return { ok: true, available: true, found: false, draft: null, laneId };
    return {
      ok: true,
      available: true,
      found: true,
      laneId,
      workspaceHash: wsHash,
      draft: {
        draft_id: row.draft_id,
        workspace_hash: row.workspace_hash,
        workspace_root: row.workspace_root,
        feature: row.feature,
        wave_num: Number(row.wave_num) || 1,
        executor_profile: row.executor_profile || 'hydrogen',
        wave_program: safeJsonParseOrNull(row.wave_program_json),
        blind_spots: safeJsonParseOrNull(row.blind_spots_json) || [],
        workspace_defaults: safeJsonParseOrNull(row.workspace_defaults_json),
        step_deps: safeJsonParseOrNull(row.step_deps_json) || {},
        steps: safeJsonParseOrNull(row.steps_json) || [],
        ir_ops: safeJsonParseOrNull(row.ir_ops_json) || [],
        compiled_patches: safeJsonParseOrNull(row.compiled_patches_json) || [],
        meta: safeJsonParseOrNull(row.meta_json) || {},
        chunk_count: Number(row.chunk_count) || 1,
        created_at: row.created_at,
        updated_at: row.updated_at
      }
    };
  } catch (err) {
    return { ok: false, available: false, found: false, draft: null, error: String((err && err.message) || err) };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function deletePlanDraftFromSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, deleted: false };
  try {
    ensureV5SqliteNativePlanningTables(db);
    const laneId = resolveLaneOpt(opts);
    const wsHash = computeLanePartitionKey(workspaceRoot, laneId);
    const info = prep(db, 'DELETE FROM plan_drafts WHERE workspace_hash = ?').run(wsHash);
    return { ok: true, available: true, deleted: Number(info && info.changes) > 0, workspaceHash: wsHash, laneId };
  } catch (err) {
    return { ok: false, available: false, deleted: false, error: String((err && err.message) || err) };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function savePlanDraftInSqlite(workspaceRoot, payload = {}, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, error: 'SQLite DatabaseSync unavailable' };
  try {
    ensureV5SqliteNativePlanningTables(db);
    const laneId = resolveLaneOpt(opts, payload);
    const wsHash = computeLanePartitionKey(workspaceRoot, laneId);
    const wsNorm = normaliseWorkspaceRoot(workspaceRoot);
    const nowIso = opts.nowIso || new Date().toISOString();
    const mode = String(opts.mode || payload.mode || 'draft_start').toLowerCase();
    const existingRes = loadPlanDraftFromSqlite(workspaceRoot, { db, laneId });
    const prev = (existingRes && existingRes.found) ? existingRes.draft : null;

    if ((mode === 'draft_append' || mode === 'patch_step' || mode === 'patch_op') && !prev) {
      return {
        ok: false,
        available: true,
        code: 'DRAFT_NOT_FOUND',
        error: `No active plan draft found for workspace; invoke mode="draft_start" before "${mode}".`
      };
    }

    const normProfile = (raw, fallback) => {
      if (!raw) return fallback || 'hydrogen';
      return String(raw).toLowerCase() === 'neon_high' ? 'neon_high' : 'hydrogen';
    };
    const stripUndefined = (obj) => {
      const out = {};
      if (obj && typeof obj === 'object') {
        for (const [k, v] of Object.entries(obj)) {
          if (v !== undefined) out[k] = v;
        }
      }
      return out;
    };

    let nextDraft;
    if (mode === 'draft_start') {
      const stepsIn = Array.isArray(payload.steps) ? payload.steps.slice() : [];
      const opsIn = Array.isArray(payload.ir_ops || payload.irOps) ? (payload.ir_ops || payload.irOps).slice() : [];
      const bsIn = Array.isArray(payload.blind_spots || payload.blindSpots)
        ? (payload.blind_spots || payload.blindSpots).slice()
        : [];
      const patchesIn = Array.isArray(payload.compiled_patches || payload.compiledPatches)
        ? (payload.compiled_patches || payload.compiledPatches).slice()
        : [];
      nextDraft = {
        draft_id: `DRF-${wsHash}-${Date.now().toString(36)}`,
        workspace_hash: wsHash,
        workspace_root: wsNorm,
        feature: sanitiseAscii(String(payload.feature || 'Untitled SQLite Blueprint').trim()).slice(0, 240),
        wave_num: Math.max(1, parseInt(payload.wave_num ?? payload.waveNum ?? 1, 10) || 1),
        executor_profile: normProfile(payload.executor_profile || payload.executorProfile, 'hydrogen'),
        wave_program: payload.wave_queue || payload.wave_program || payload.waveProgram || null,
        blind_spots: bsIn,
        workspace_defaults: payload.workspace_defaults || payload.workspaceDefaults || null,
        step_deps: mergeStepDepsObjects(null, payload.step_deps || payload.stepDeps || null),
        steps: stepsIn,
        ir_ops: opsIn,
        compiled_patches: patchesIn,
        meta: stripUndefined(payload.meta),
        chunk_count: 1,
        created_at: nowIso,
        updated_at: nowIso
      };
    } else if (mode === 'draft_append') {
      const mergedSteps = Array.isArray(prev.steps) ? prev.steps.slice() : [];
      const incSteps = Array.isArray(payload.steps) ? payload.steps : [];
      for (const st of incSteps) {
        const explicitStepNum = (st && typeof st === 'object')
          ? parseInt(st.step ?? st.step_num ?? st.stepNum, 10)
          : NaN;
        if (Number.isFinite(explicitStepNum) && explicitStepNum >= 1) {
          while (mergedSteps.length < explicitStepNum - 1) mergedSteps.push(null);
          mergedSteps[explicitStepNum - 1] = st;
        } else {
          mergedSteps.push(st);
        }
      }
      const mergedOps = Array.isArray(prev.ir_ops) ? prev.ir_ops.slice() : [];
      const incOps = Array.isArray(payload.ir_ops || payload.irOps) ? (payload.ir_ops || payload.irOps) : [];
      for (const op of incOps) {
        if (op && typeof op === 'object') mergedOps.push(op);
      }
      const mergedBs = Array.isArray(prev.blind_spots) ? prev.blind_spots.slice() : [];
      const incBs = Array.isArray(payload.blind_spots || payload.blindSpots) ? (payload.blind_spots || payload.blindSpots) : [];
      for (const b of incBs) {
        const s = String(b || '').trim();
        if (s && !mergedBs.includes(s)) mergedBs.push(s);
      }
      const mergedPatches = Array.isArray(prev.compiled_patches) ? prev.compiled_patches.slice() : [];
      const incPatches = Array.isArray(payload.compiled_patches || payload.compiledPatches)
        ? (payload.compiled_patches || payload.compiledPatches)
        : [];
      for (const p of incPatches) {
        if (p && typeof p === 'object') mergedPatches.push(p);
      }
      const incWsDef = payload.workspace_defaults || payload.workspaceDefaults || null;
      const mergedWsDef = incWsDef
        ? { ...(prev.workspace_defaults && typeof prev.workspace_defaults === 'object' ? prev.workspace_defaults : {}), ...incWsDef }
        : prev.workspace_defaults;

      nextDraft = {
        ...prev,
        feature: (payload.feature && String(payload.feature).trim())
          ? sanitiseAscii(String(payload.feature).trim()).slice(0, 240)
          : prev.feature,
        wave_num: (payload.wave_num !== undefined || payload.waveNum !== undefined)
          ? Math.max(1, parseInt(payload.wave_num ?? payload.waveNum, 10) || prev.wave_num)
          : prev.wave_num,
        executor_profile: (payload.executor_profile || payload.executorProfile)
          ? normProfile(payload.executor_profile || payload.executorProfile, prev.executor_profile)
          : prev.executor_profile,
        wave_program: (payload.wave_queue || payload.wave_program || payload.waveProgram) || prev.wave_program,
        blind_spots: mergedBs,
        workspace_defaults: mergedWsDef,
        step_deps: mergeStepDepsObjects(prev.step_deps, payload.step_deps || payload.stepDeps || null),
        steps: mergedSteps,
        ir_ops: mergedOps,
        compiled_patches: mergedPatches,
        meta: { ...stripUndefined(prev.meta), ...stripUndefined(payload.meta) },
        chunk_count: (Number(prev.chunk_count) || 1) + 1,
        updated_at: nowIso
      };
    } else if (mode === 'patch_step') {
      const targetStepNum = parseInt(opts.stepNumber ?? payload.step_number ?? payload.step, 10);
      if (!Number.isFinite(targetStepNum) || targetStepNum < 1) {
        return {
          ok: false,
          available: true,
          code: 'INVALID_STEP_NUMBER',
          error: 'mode="patch_step" requires a positive integer step_number.'
        };
      }
      const mergedSteps = Array.isArray(prev.steps) ? prev.steps.slice() : [];
      const incSteps = Array.isArray(payload.steps) ? payload.steps : [];
      if (incSteps.length > 0) {
        const replacementStep = incSteps.find(st => st && typeof st === 'object' && parseInt(st.step ?? st.step_num ?? st.stepNum, 10) === targetStepNum)
          || incSteps[0];
        while (mergedSteps.length < targetStepNum - 1) mergedSteps.push(null);
        mergedSteps[targetStepNum - 1] = replacementStep;
      }
      let mergedOps = Array.isArray(prev.ir_ops) ? prev.ir_ops.slice() : [];
      const hasIncOps = Array.isArray(payload.ir_ops || payload.irOps);
      if (hasIncOps) {
        const incOps = (payload.ir_ops || payload.irOps).map(op => {
          if (!op || typeof op !== 'object') return null;
          const opStep = parseInt(String(op.step ?? op.stepNum ?? op.step_num ?? targetStepNum).replace(/^S/i, ''), 10) || targetStepNum;
          return { ...op, step: opStep };
        }).filter(Boolean);
        mergedOps = mergedOps.filter(op => {
          if (!op || typeof op !== 'object') return false;
          const opStep = parseInt(String(op.step ?? op.stepNum ?? op.step_num ?? 1).replace(/^S/i, ''), 10) || 1;
          return opStep !== targetStepNum;
        }).concat(incOps);
      }
      const mergedDeps = { ...(prev.step_deps || {}) };
      if (payload.step_deps || payload.stepDeps) {
        const incDepsMap = normaliseStepDepsInput(payload.step_deps || payload.stepDeps);
        if (incDepsMap.has(targetStepNum)) {
          mergedDeps[String(targetStepNum)] = incDepsMap.get(targetStepNum);
        } else {
          for (const [sNum, arr] of incDepsMap.entries()) {
            mergedDeps[String(sNum)] = arr;
          }
        }
      }
      const mergedBs = Array.isArray(prev.blind_spots) ? prev.blind_spots.slice() : [];
      const incBs = Array.isArray(payload.blind_spots || payload.blindSpots) ? (payload.blind_spots || payload.blindSpots) : [];
      for (const b of incBs) {
        const s = String(b || '').trim();
        if (s && !mergedBs.includes(s)) mergedBs.push(s);
      }
      const incWsDef = payload.workspace_defaults || payload.workspaceDefaults || null;
      const mergedWsDef = incWsDef
        ? { ...(prev.workspace_defaults && typeof prev.workspace_defaults === 'object' ? prev.workspace_defaults : {}), ...incWsDef }
        : prev.workspace_defaults;

      nextDraft = {
        ...prev,
        blind_spots: mergedBs,
        workspace_defaults: mergedWsDef,
        step_deps: mergedDeps,
        steps: mergedSteps,
        ir_ops: mergedOps,
        meta: { ...stripUndefined(prev.meta), ...stripUndefined(payload.meta) },
        chunk_count: (Number(prev.chunk_count) || 1) + 1,
        updated_at: nowIso
      };
    } else if (mode === 'patch_op') {
      const incOps = Array.isArray(payload.ir_ops || payload.irOps)
        ? (payload.ir_ops || payload.irOps).filter(op => op && typeof op === 'object')
        : [];
      const directPatch = {};
      for (const k of ['step', 'seq', 'verb', 'file', 'targetFile', 'target_file', 'locator', 'anchor', 'anchorText', 'anchor_text', 'lines', 'startLine', 'start_line', 'endLine', 'end_line', 'sha', 'expectedSha256', 'expected_sha256', 'spec', 'specText', 'spec_text', 'title', 'target', 'old_text', 'replacement', 'new_text', 'patch', 'content']) {
        if (payload[k] !== undefined) directPatch[k] = payload[k];
      }

      const prevOps = Array.isArray(prev.ir_ops) ? prev.ir_ops.slice() : [];
      const stepSeqCounter = new Map();
      const seqToIdx = new Map();
      const idxToCanonical = new Map();
      for (let idx = 0; idx < prevOps.length; idx++) {
        const cur = prevOps[idx];
        if (!cur || typeof cur !== 'object') continue;
        const curStep = Math.max(1, parseInt(String(cur.step ?? cur.stepNum ?? cur.step_num ?? 1).replace(/^S/i, ''), 10) || 1);
        const nextCount = (stepSeqCounter.get(curStep) || 0) + 1;
        stepSeqCounter.set(curStep, nextCount);
        const rawCurSeq = cur.seq ?? cur.opId ?? cur.op_id ?? cur.opCode ?? cur.op_code;
        let canonicalSeq = rawCurSeq !== undefined && rawCurSeq !== null && String(rawCurSeq).trim()
          ? String(rawCurSeq).replace(/^OP_/i, '').trim()
          : `${curStep}.${nextCount}`;
        if (!canonicalSeq.includes('.')) canonicalSeq = `${curStep}.${canonicalSeq}`;
        const key = canonicalSeq.toLowerCase();
        if (!seqToIdx.has(key)) seqToIdx.set(key, idx);
        idxToCanonical.set(idx, canonicalSeq);
      }

      const patchItems = [];
      if (incOps.length > 1) {
        for (const incItem of incOps) {
          const rawTargetOpId = incItem.seq ?? incItem.opId ?? incItem.op_id ?? incItem.opCode ?? incItem.op_code ?? '';
          const normTargetOpId = String(rawTargetOpId).replace(/^OP_/i, '').trim().toLowerCase();
          if (!normTargetOpId) {
            return {
              ok: false,
              available: true,
              code: 'INVALID_OP_ID',
              error: 'Batched mode="patch_op" requires every entry in ir_ops to specify seq or op_id (e.g. "1.4").'
            };
          }
          patchItems.push({ rawTargetOpId, normTargetOpId, opPatch: incItem });
        }
      } else {
        const singleIncOp = incOps[0] || (payload.op && typeof payload.op === 'object' ? payload.op : null);
        const opPatch = { ...(singleIncOp || {}), ...directPatch };
        const rawTargetOpId = opts.opId ?? opts.op_id ?? payload.op_id ?? payload.opId ?? opPatch.seq ?? opPatch.opId ?? opPatch.op_id ?? opPatch.opCode ?? opPatch.op_code ?? '';
        const normTargetOpId = String(rawTargetOpId).replace(/^OP_/i, '').trim().toLowerCase();
        if (!normTargetOpId) {
          return {
            ok: false,
            available: true,
            code: 'INVALID_OP_ID',
            error: 'mode="patch_op" requires a valid op_id (e.g. "1.4" or "OP_1.4").'
          };
        }
        patchItems.push({ rawTargetOpId, normTargetOpId, opPatch });
      }

      const resolvedMatches = [];
      for (const item of patchItems) {
        if (!seqToIdx.has(item.normTargetOpId)) {
          return {
            ok: false,
            available: true,
            code: 'OP_NOT_FOUND',
            error: `Op "${String(item.rawTargetOpId).trim()}" not found in active plan draft.`
          };
        }
        const matchIdx = seqToIdx.get(item.normTargetOpId);
        resolvedMatches.push({ matchIdx, canonicalSeq: idxToCanonical.get(matchIdx), opPatch: item.opPatch });
      }

      for (const { matchIdx, canonicalSeq, opPatch } of resolvedMatches) {
        const patchedOp = { ...prevOps[matchIdx] };
        if (opPatch.locator !== undefined) {
          delete patchedOp.anchor; delete patchedOp.anchorText; delete patchedOp.anchor_text;
        } else if (opPatch.anchor !== undefined || opPatch.anchorText !== undefined || opPatch.anchor_text !== undefined) {
          delete patchedOp.locator; delete patchedOp.anchor; delete patchedOp.anchorText; delete patchedOp.anchor_text;
        }
        if (opPatch.lines !== undefined) {
          delete patchedOp.startLine; delete patchedOp.start_line; delete patchedOp.endLine; delete patchedOp.end_line;
        } else if (opPatch.startLine !== undefined || opPatch.start_line !== undefined || opPatch.endLine !== undefined || opPatch.end_line !== undefined) {
          delete patchedOp.lines;
          if (opPatch.startLine !== undefined || opPatch.start_line !== undefined) {
            delete patchedOp.startLine; delete patchedOp.start_line;
          }
          if (opPatch.endLine !== undefined || opPatch.end_line !== undefined) {
            delete patchedOp.endLine; delete patchedOp.end_line;
          }
        }
        if (opPatch.sha !== undefined || opPatch.expectedSha256 !== undefined || opPatch.expected_sha256 !== undefined) {
          delete patchedOp.sha; delete patchedOp.expectedSha256; delete patchedOp.expected_sha256;
        }
        if (opPatch.spec !== undefined || opPatch.specText !== undefined || opPatch.spec_text !== undefined) {
          delete patchedOp.spec; delete patchedOp.specText; delete patchedOp.spec_text;
        }
        if (opPatch.file !== undefined || opPatch.targetFile !== undefined || opPatch.target_file !== undefined) {
          delete patchedOp.file; delete patchedOp.targetFile; delete patchedOp.target_file;
        }
        if (opPatch.target !== undefined || opPatch.old_text !== undefined) {
          delete patchedOp.target; delete patchedOp.old_text; delete patchedOp.patch;
        }
        if (opPatch.replacement !== undefined || opPatch.new_text !== undefined) {
          delete patchedOp.replacement; delete patchedOp.new_text; delete patchedOp.patch;
        }
        if (opPatch.patch !== undefined) {
          delete patchedOp.target; delete patchedOp.old_text; delete patchedOp.replacement; delete patchedOp.new_text;
        }
        for (const [k, v] of Object.entries(opPatch)) {
          if (v !== undefined) patchedOp[k] = v;
        }
        if (!patchedOp.seq && !patchedOp.opCode && !patchedOp.op_code) {
          patchedOp.seq = canonicalSeq;
        }
        prevOps[matchIdx] = patchedOp;
      }
      const mergedBs = Array.isArray(prev.blind_spots) ? prev.blind_spots.slice() : [];
      const incBs = Array.isArray(payload.blind_spots || payload.blindSpots) ? (payload.blind_spots || payload.blindSpots) : [];
      for (const b of incBs) {
        const s = String(b || '').trim();
        if (s && !mergedBs.includes(s)) mergedBs.push(s);
      }
      const incWsDef = payload.workspace_defaults || payload.workspaceDefaults || null;
      const mergedWsDef = incWsDef
        ? { ...(prev.workspace_defaults && typeof prev.workspace_defaults === 'object' ? prev.workspace_defaults : {}), ...incWsDef }
        : prev.workspace_defaults;
      nextDraft = {
        ...prev,
        blind_spots: mergedBs,
        workspace_defaults: mergedWsDef,
        ir_ops: prevOps,
        meta: { ...stripUndefined(prev.meta), ...stripUndefined(payload.meta) },
        chunk_count: (Number(prev.chunk_count) || 1) + 1,
        updated_at: nowIso
      };
    } else {
      return { ok: false, available: true, code: 'INVALID_DRAFT_MODE', error: `Unsupported draft mode "${mode}".` };
    }

    prep(db, `
      INSERT INTO plan_drafts (
        workspace_hash, workspace_root, draft_id, feature, wave_num, executor_profile,
        wave_program_json, blind_spots_json, workspace_defaults_json, step_deps_json,
        steps_json, ir_ops_json, compiled_patches_json, meta_json, chunk_count,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_hash) DO UPDATE SET
        workspace_root = excluded.workspace_root,
        draft_id = excluded.draft_id,
        feature = excluded.feature,
        wave_num = excluded.wave_num,
        executor_profile = excluded.executor_profile,
        wave_program_json = excluded.wave_program_json,
        blind_spots_json = excluded.blind_spots_json,
        workspace_defaults_json = excluded.workspace_defaults_json,
        step_deps_json = excluded.step_deps_json,
        steps_json = excluded.steps_json,
        ir_ops_json = excluded.ir_ops_json,
        compiled_patches_json = excluded.compiled_patches_json,
        meta_json = excluded.meta_json,
        chunk_count = excluded.chunk_count,
        updated_at = excluded.updated_at
    `).run(
      wsHash,
      wsNorm,
      nextDraft.draft_id,
      nextDraft.feature,
      nextDraft.wave_num,
      nextDraft.executor_profile,
      nextDraft.wave_program !== null && nextDraft.wave_program !== undefined ? JSON.stringify(nextDraft.wave_program) : null,
      JSON.stringify(nextDraft.blind_spots || []),
      nextDraft.workspace_defaults !== null && nextDraft.workspace_defaults !== undefined ? JSON.stringify(nextDraft.workspace_defaults) : null,
      JSON.stringify(nextDraft.step_deps || {}),
      JSON.stringify(nextDraft.steps || []),
      JSON.stringify(nextDraft.ir_ops || []),
      JSON.stringify(nextDraft.compiled_patches || []),
      JSON.stringify(nextDraft.meta || {}),
      nextDraft.chunk_count,
      nextDraft.created_at,
      nextDraft.updated_at
    );

    return {
      ok: true,
      available: true,
      draftId: nextDraft.draft_id,
      workspaceHash: wsHash,
      laneId,
      mode,
      chunkCount: nextDraft.chunk_count,
      stepCount: nextDraft.steps.filter(Boolean).length,
      opCount: nextDraft.ir_ops.length,
      draft: nextDraft
    };
  } catch (err) {
    return { ok: false, available: false, error: String((err && err.message) || err) };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function normaliseGuardList(val) {
  if (val === null || val === undefined) return [];
  const arr = Array.isArray(val) ? val : [val];
  return arr
    .map(item => {
      if (item === null || item === undefined) return '';
      if (typeof item === 'string') return item.trim();
      if (typeof item === 'object' && item.raw) return String(item.raw).trim();
      return String(item).trim();
    })
    .filter(Boolean);
}

function expandDefaultHygieneForStep(defaultHygiene, stepOpsList) {
  const rawList = normaliseGuardList(defaultHygiene);
  if (rawList.length === 0) return [];
  const out = [];
  const nonDeleteFiles = [];
  const seenFiles = new Set();
  for (const op of (Array.isArray(stepOpsList) ? stepOpsList : [])) {
    if (!op || String(op.verb || '').toUpperCase() === 'DELETE') continue;
    const f = String(op.targetFile || op.file || '').trim();
    if (!f) continue;
    const k = f.toLowerCase();
    if (seenFiles.has(k)) continue;
    seenFiles.add(k);
    nonDeleteFiles.push(f);
  }
  for (const rule of rawList) {
    if (/\bfile\s*=/i.test(rule)) {
      out.push(rule);
    } else if (nonDeleteFiles.length > 0) {
      for (const f of nonDeleteFiles) {
        out.push(`file="${f}" | ${rule}`);
      }
    }
  }
  return out;
}

function ingestIrOpsToSqlite(workspaceRoot, irSpecOrOps, opts = {}) {
  const isArr = Array.isArray(irSpecOrOps);
  const specObj = isArr ? {} : ((irSpecOrOps && typeof irSpecOrOps === 'object') ? irSpecOrOps : {});
  const rawOps = isArr ? irSpecOrOps : (specObj.irOps || specObj.ir_ops || specObj.ops || opts.irOps || []);
  const irOpsByStep = normaliseIrOpsInput(rawOps);
  const storedDefaultsRes = getWorkspaceDefaultsInSqlite(workspaceRoot, { db: opts.db, dbPath: opts.dbPath });
  const explicitDefaults = opts.workspaceDefaults || opts.workspace_defaults || specObj.workspaceDefaults || specObj.workspace_defaults || null;
  const effectiveDefaults = (explicitDefaults || (storedDefaultsRes && storedDefaultsRes.found))
    ? normaliseWorkspaceDefaultsPayload(explicitDefaults || {}, storedDefaultsRes && storedDefaultsRes.defaults)
    : null;

  const rawStepsInput = Array.isArray(specObj.steps) ? specObj.steps : (Array.isArray(opts.steps) ? opts.steps : []);
  const stepCfgByNum = new Map();
  let maxExplicitStep = 0;
  for (let idx = 0; idx < rawStepsInput.length; idx++) {
    const entry = rawStepsInput[idx];
    if (!entry) continue;
    const explicitNum = (entry && typeof entry === 'object')
      ? parseInt(entry.step ?? entry.step_num ?? entry.stepNum, 10)
      : NaN;
    const sNum = (Number.isFinite(explicitNum) && explicitNum >= 1) ? explicitNum : (idx + 1);
    if (sNum > maxExplicitStep) maxExplicitStep = sNum;
    stepCfgByNum.set(sNum, entry);
  }

  let stepDepsRaw = opts.stepDeps || opts.step_deps || specObj.stepDeps || specObj.step_deps || null;
  const depsMap = normaliseStepDepsInput(stepDepsRaw);
  for (const [sNum, cfg] of stepCfgByNum.entries()) {
    if (cfg && typeof cfg === 'object' && (cfg.deps || cfg.depends_on || cfg.dependsOn)) {
      const extra = parseStepDepsTokens(Array.isArray(cfg.deps || cfg.depends_on || cfg.dependsOn)
        ? (cfg.deps || cfg.depends_on || cfg.dependsOn).join(',')
        : String(cfg.deps || cfg.depends_on || cfg.dependsOn));
      if (extra.length > 0) {
        if (!depsMap.has(sNum)) depsMap.set(sNum, []);
        const target = depsMap.get(sNum);
        for (const d of extra) {
          if (!target.includes(d)) target.push(d);
        }
      }
    }
  }
  const mergedDepsObj = {};
  for (const [sNum, arr] of depsMap.entries()) {
    if (arr.length > 0) mergedDepsObj[String(sNum)] = arr;
  }
  if (Object.keys(mergedDepsObj).length > 0) {
    stepDepsRaw = mergedDepsObj;
  }

  const maxIrStep = irOpsByStep.size > 0 ? Math.max(...Array.from(irOpsByStep.keys())) : 0;
  const maxDepStep = depsMap.size > 0 ? Math.max(...Array.from(depsMap.keys())) : 0;
  const totalSteps = Math.max(rawStepsInput.length, maxExplicitStep, maxIrStep, maxDepStep);

  const verifyByStep = { ...(specObj.verifyByStep || specObj.verify_by_step || opts.verifyByStep || {}) };
  const fastVerifyByStep = { ...(specObj.fastVerifyByStep || specObj.fast_verify_by_step || opts.fastVerifyByStep || {}) };
  const contractByStep = { ...(specObj.contractByStep || specObj.contract_by_step || opts.contractByStep || {}) };
  const assertByStep = { ...(specObj.assertByStep || specObj.assert_by_step || opts.assertByStep || {}) };
  const probeByStep = { ...(specObj.probeByStep || specObj.probe_by_step || opts.probeByStep || {}) };
  const hygieneByStep = { ...(specObj.hygieneByStep || specObj.hygiene_by_step || opts.hygieneByStep || {}) };
  const sweepByStep = { ...(specObj.sweepByStep || specObj.sweep_by_step || opts.sweepByStep || {}) };
  const cmdByStep = { ...(specObj.cmdByStep || specObj.cmd_by_step || opts.cmdByStep || {}) };
  const noCollisionByStep = { ...(specObj.noCollisionByStep || specObj.no_collision_by_step || opts.noCollisionByStep || {}) };
  const completeByStep = { ...(specObj.completeByStep || specObj.complete_by_step || opts.completeByStep || {}) };

  const defaultProfile = effectiveDefaults && effectiveDefaults.executor_profile
    ? effectiveDefaults.executor_profile
    : 'hydrogen';
  const resolvedProfile = opts.executorProfile || opts.executor_profile || specObj.executorProfile || specObj.executor_profile || defaultProfile;
  const defaultModelLabel = String(resolvedProfile).toLowerCase() === 'neon_high' ? 'NEON_HIGH' : 'HYDROGEN_HIGH';

  const stepsArr = [];
  for (let i = 1; i <= totalSteps; i++) {
    const customStep = stepCfgByNum.get(i) || null;
    const stepOpsList = irOpsByStep.get(i) || [];
    if (typeof customStep === 'string' && customStep.trim()) {
      stepsArr.push(customStep.trim());
    } else if (customStep && typeof customStep === 'object') {
      const m = String(customStep.model || customStep.modelTier || defaultModelLabel).toUpperCase();
      const t = String(customStep.title || `Step ${i}`);
      stepsArr.push(`Step ${i}: MODEL: ${m} | TITLE: ${t}`);
      if (customStep.verify && !verifyByStep[i]) verifyByStep[i] = String(customStep.verify).trim();
      const fv = customStep.fast_verify ?? customStep.fastVerify;
      if (fv && !fastVerifyByStep[i]) fastVerifyByStep[i] = String(fv).trim();
      if (customStep.contract && !contractByStep[i]) contractByStep[i] = String(customStep.contract).trim();
      if (customStep.assert && !assertByStep[i]) {
        assertByStep[i] = Array.isArray(customStep.assert)
          ? customStep.assert.map(v => String(v || '').trim()).filter(Boolean).join(' | ')
          : String(customStep.assert).trim();
      }
      const pr = normaliseGuardList(customStep.probe);
      if (pr.length > 0 && !probeByStep[i]) probeByStep[i] = pr;
      const hy = normaliseGuardList(customStep.hygiene);
      if (hy.length > 0 && !hygieneByStep[i]) hygieneByStep[i] = hy;
      const sw = normaliseGuardList(customStep.sweep);
      if (sw.length > 0 && !sweepByStep[i]) sweepByStep[i] = sw;
      const cm = normaliseGuardList(customStep.cmd ?? customStep.cmds);
      if (cm.length > 0 && !cmdByStep[i]) cmdByStep[i] = cm;
      const nc = normaliseGuardList(customStep.no_collision ?? customStep.noCollision);
      if (nc.length > 0 && !noCollisionByStep[i]) noCollisionByStep[i] = nc;
      if (customStep.complete !== undefined && customStep.complete !== null && completeByStep[i] === undefined) {
        completeByStep[i] = customStep.complete;
      }
    } else {
      stepsArr.push(`Step ${i}: MODEL: ${defaultModelLabel} | TITLE: Step ${i}`);
    }

    // Inherit workspace_defaults when omitted per step
    if (effectiveDefaults) {
      if (!hygieneByStep[i] && effectiveDefaults.hygiene) {
        const expandedHy = expandDefaultHygieneForStep(effectiveDefaults.hygiene, stepOpsList);
        if (expandedHy.length > 0) hygieneByStep[i] = expandedHy;
      }
      if (!sweepByStep[i] && effectiveDefaults.sweep) {
        const defSw = normaliseGuardList(effectiveDefaults.sweep);
        if (defSw.length > 0) sweepByStep[i] = defSw;
      }
      if (completeByStep[i] === undefined && effectiveDefaults.complete !== null && effectiveDefaults.complete !== undefined) {
        completeByStep[i] = effectiveDefaults.complete;
      }
      if (!probeByStep[i] && effectiveDefaults.extras && effectiveDefaults.extras.probe) {
        const defPr = normaliseGuardList(effectiveDefaults.extras.probe);
        if (defPr.length > 0) probeByStep[i] = defPr;
      }
      if (!fastVerifyByStep[i] && effectiveDefaults.extras && effectiveDefaults.extras.fast_verify) {
        fastVerifyByStep[i] = String(effectiveDefaults.extras.fast_verify).trim();
      }
      if (!assertByStep[i] && effectiveDefaults.extras && effectiveDefaults.extras.assert) {
        assertByStep[i] = String(effectiveDefaults.extras.assert).trim();
      }
      if (!noCollisionByStep[i] && effectiveDefaults.extras && effectiveDefaults.extras.no_collision) {
        const defNc = normaliseGuardList(effectiveDefaults.extras.no_collision);
        if (defNc.length > 0) noCollisionByStep[i] = defNc;
      }
    }
    // Normalise array-typed guard maps so syncPlanToSqlite persists them uniformly
    if (probeByStep[i] && !Array.isArray(probeByStep[i])) probeByStep[i] = normaliseGuardList(probeByStep[i]);
    if (hygieneByStep[i] && !Array.isArray(hygieneByStep[i])) hygieneByStep[i] = normaliseGuardList(hygieneByStep[i]);
    if (sweepByStep[i] && !Array.isArray(sweepByStep[i])) sweepByStep[i] = normaliseGuardList(sweepByStep[i]);
    if (cmdByStep[i] && !Array.isArray(cmdByStep[i])) cmdByStep[i] = normaliseGuardList(cmdByStep[i]);
    if (noCollisionByStep[i] && !Array.isArray(noCollisionByStep[i])) noCollisionByStep[i] = normaliseGuardList(noCollisionByStep[i]);
  }

  const laneId = resolveLaneOpt(opts, specObj);
  const syntheticState = {
    lane_id: laneId,
    active_feature: opts.feature || specObj.feature || 'Structured ANIR-ISA v5.0 Plan',
    plan_nonce: opts.planNonce || specObj.planNonce || null,
    workflow_phase: opts.workflowPhase || specObj.workflowPhase || 'CCPLAN_PASSED',
    working_tree_hash: opts.workingTreeHash || specObj.workingTreeHash || specObj.working_tree_hash || null,
    wave_program: opts.waveProgram || specObj.waveProgram || specObj.wave_program || null,
    plan: {
      plan_path: opts.planPath || specObj.planPath || specObj.plan_path || null,
      plan_version: '5.0',
      wave_num: opts.waveNum || specObj.waveNum || 1,
      executor_profile: resolvedProfile,
      working_tree_hash: opts.workingTreeHash || specObj.workingTreeHash || specObj.working_tree_hash || null,
      created_at: opts.createdAt || specObj.createdAt || specObj.created_at || null,
      compiled_patches: Array.isArray(specObj.compiledPatches || specObj.compiled_patches || opts.compiledPatches)
        ? (specObj.compiledPatches || specObj.compiled_patches || opts.compiledPatches)
        : [],
      steps: stepsArr,
      ir_ops: rawOps,
      step_deps: stepDepsRaw,
      verify_cmd_by_step: verifyByStep,
      step_fast_verify: fastVerifyByStep,
      step_contracts: contractByStep,
      step_asserts: assertByStep,
      step_probes: probeByStep,
      step_hygiene: hygieneByStep,
      step_sweeps: sweepByStep,
      step_cmds: cmdByStep,
      step_no_collisions: noCollisionByStep,
      step_complete_flags: completeByStep
    }
  };

  const syncRes = syncPlanToSqlite(workspaceRoot, syntheticState, {
    ...opts,
    laneId,
    planText: opts.planText || '',
    irOps: rawOps,
    stepDeps: stepDepsRaw
  });
  const cycleCheck = (syncRes && syncRes.ok)
    ? detectStepCyclesInSqlite(workspaceRoot, { db: opts.db, dbPath: opts.dbPath, waveNum: syncRes.waveNum, laneId })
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
      try { purgeExpiredRollingArchives(workspaceRoot, { db, nowIso: opts.nowIso, laneId: resolveLaneOpt(opts) }); } catch (err) { void err; }
    }
    const wsHash = computeLanePartitionKey(workspaceRoot, resolveLaneOpt(opts));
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
    const wsHash = computeLanePartitionKey(workspaceRoot, resolveLaneOpt(opts));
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
    const laneId = resolveLaneOpt(opts);
    const wsHash = computeLanePartitionKey(workspaceRoot, laneId);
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

    const brotliUpgrade = upgradeCollectionToBrotliInSqlite(workspaceRoot, cleanColl, { db, nowIso, laneId, force: opts.forceBrotli === true });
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
    const wsHash = computeLanePartitionKey(workspaceRoot, resolveLaneOpt(opts));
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
    const wsHash = computeLanePartitionKey(workspaceRoot, resolveLaneOpt(opts));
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
if (pgState && typeof pgState.registerSqliteLaneResolver === 'function') {
  pgState.registerSqliteLaneResolver((convId, wsRoot) => resolveConversationLaneInSqlite(convId, wsRoot));
}
if (pgState && typeof pgState.registerSqliteLaneUpserter === 'function') {
  pgState.registerSqliteLaneUpserter((wsRoot, laneInfo, opts) => upsertWorkspaceLaneInSqlite(wsRoot, laneInfo, opts));
}

if (pgState && typeof pgState.registerFileHashCacheBackend === 'function') {
  pgState.registerFileHashCacheBackend({
    loadForWorkspace: loadFileHashCacheForWorkspaceInSqlite,
    upsertBatch: upsertCachedFileHashesInSqlite,
    invalidateWorkspace: invalidateFileHashCacheInSqlite
  });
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
  if (!db) {
    return { ok: true, available: false, intact: true, missing: [], altered: [] };
  }
  try {
    const coreTbl = db.prepare(
      "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name IN ('programs', 'steps', 'receipts')"
    ).get();
    if (!coreTbl || Number(coreTbl.cnt) === 0) {
      return { ok: true, available: true, intact: true, uninitialized: true, missing: [], altered: [] };
    }
    const trigRows = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").all();
    const trigMap = new Map();
    for (const r of trigRows) {
      if (r && r.name) trigMap.set(String(r.name), String(r.sql || ''));
    }
    const manifestsReady = hasV4ManifestTables(db);
    const verRow = db.prepare('PRAGMA user_version').get();
    const dbVer = verRow ? Number(verRow.user_version) : 0;
    const isV5Kernel = dbVer >= 5 || hasV5AuditChain(db);
    const checks = [
      {
        name: 'trg_step_require_receipt',
        validate: (sql) => /ERR_KERNEL_RECEIPT_REQUIRED/i.test(sql) && /r\.step_id\s*=\s*NEW\.step_id/i.test(sql) && !/\br\.step_num\s*=\s*NEW\.step_num\b/i.test(sql)
      },
      {
        name: 'trg_wave_zero_nit_xplan',
        validate: (sql) => /ERR_KERNEL_OPEN_DEFECTS/i.test(sql) && /d\.status\s*=\s*'OPEN'/i.test(sql)
      },
      {
        name: 'trg_receipts_immutable',
        validate: (sql) => /ERR_KERNEL_RECEIPTS_IMMUTABLE/i.test(sql) && /\breceipt_sig\b/i.test(sql) && /\bworking_tree_hash\b/i.test(sql) && /\bcreated_at\b/i.test(sql)
      },
      {
        name: 'trg_receipts_step_immutable',
        validate: (sql) => /ERR_KERNEL_RECEIPTS_IMMUTABLE/i.test(sql) && (
          manifestsReady
            ? /EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+steps\s+s\s+WHERE\s+s\.step_id\s*=\s*OLD\.step_id\s*\)/i.test(sql)
            : /NEW\.step_id\s+IS\s+NOT\s+NULL/i.test(sql)
        )
      },
      {
        name: 'trg_receipts_no_delete',
        validate: (sql) => /ERR_KERNEL_RECEIPTS_IMMUTABLE/i.test(sql) && /BEFORE\s+DELETE\s+ON\s+receipts/i.test(sql)
      }
    ];
    if (isV5Kernel) {
      checks.push(
        {
          name: 'trg_step_deps_no_cycle',
          validate: (sql) => /ERR_KERNEL_DAG_CYCLE/i.test(sql) && /WITH\s+RECURSIVE/i.test(sql) && /BEFORE\s+INSERT\s+ON\s+step_deps/i.test(sql)
        },
        {
          name: 'trg_step_deps_no_update_cycle',
          validate: (sql) => /ERR_KERNEL_DAG_CYCLE/i.test(sql) && /WITH\s+RECURSIVE/i.test(sql) && /BEFORE\s+UPDATE\s+ON\s+step_deps/i.test(sql)
        },
        {
          name: 'trg_step_deps_satisfied',
          validate: (sql) => /ERR_KERNEL_UNSATISFIED_DEP/i.test(sql) && /is_stale\s*=\s*1/i.test(sql)
        },
        {
          name: 'trg_audit_chain_no_update',
          validate: (sql) => /ERR_KERNEL_AUDIT_IMMUTABLE/i.test(sql) && /BEFORE\s+UPDATE\s+ON\s+audit_chain/i.test(sql)
        },
        {
          name: 'trg_audit_chain_no_delete',
          validate: (sql) => /ERR_KERNEL_AUDIT_IMMUTABLE/i.test(sql) && /BEFORE\s+DELETE\s+ON\s+audit_chain/i.test(sql)
        }
      );
    }
    const missing = [];
    const altered = [];
    for (const chk of checks) {
      if (!trigMap.has(chk.name)) {
        missing.push(chk.name);
        continue;
      }
      const sql = trigMap.get(chk.name);
      if (!chk.validate(sql)) {
        altered.push(chk.name);
      }
    }
    if (missing.length > 0 || altered.length > 0) {
      const parts = [];
      if (missing.length > 0) parts.push(`missing=[${missing.join(', ')}]`);
      if (altered.length > 0) parts.push(`altered=[${altered.join(', ')}]`);
      return {
        ok: false,
        available: true,
        intact: false,
        code: 'BLOCKED_BY_KERNEL_TRIGGER_TAMPERED',
        missing,
        altered,
        detail: `SQLite kernel triggers tampered (${parts.join('; ')}).`
      };
    }
    return { ok: true, available: true, intact: true, missing: [], altered: [] };
  } catch (err) {
    return {
      ok: false,
      available: true,
      intact: false,
      code: 'BLOCKED_BY_KERNEL_TRIGGER_TAMPERED',
      missing: [],
      altered: [],
      detail: String((err && err.message) || err)
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function verifySqliteReceiptHmac(wsKeyOrKeys, receiptRow, opts = {}) {
  if (!receiptRow || typeof receiptRow !== 'object') return false;
  if (typeof receiptRow.receipt_sig !== 'string' || !receiptRow.receipt_sig) return false;
  const rawKeys = Array.isArray(wsKeyOrKeys) ? wsKeyOrKeys : [wsKeyOrKeys];
  const candidates = [];
  const addKey = (k) => {
    if (!k || typeof k !== 'string') return;
    const norm = k.trim().toLowerCase().replace(/\\/g, '/');
    if (norm && !candidates.includes(norm)) candidates.push(norm);
  };
  for (const k of rawKeys) {
    addKey(k);
    if (k && typeof k === 'string') {
      try { addKey(normaliseWorkspaceRoot(k)); } catch (_) {}
    }
  }
  if (opts && opts.workspaceRoot) addKey(normaliseWorkspaceRoot(opts.workspaceRoot));
  if (receiptRow.workspace_root) addKey(normaliseWorkspaceRoot(receiptRow.workspace_root));
  if (opts && Array.isArray(opts.candidateKeys)) {
    for (const ck of opts.candidateKeys) addKey(ck);
  }
  if (candidates.length === 0) return false;

  const status = String(receiptRow.status || '').trim();
  const exitCode = receiptRow.exit_code !== undefined && receiptRow.exit_code !== null
    ? Number(receiptRow.exit_code)
    : ((status === 'VERIFIED_PASS' || status === 'PASS' || status === 'SYNTAX_ONLY') ? 0 : 1);
  let overrides = [];
  if (Array.isArray(receiptRow.overrides_used)) {
    overrides = receiptRow.overrides_used;
  } else if (typeof receiptRow.overrides_used === 'string' && receiptRow.overrides_used.trim()) {
    try {
      const parsedOv = JSON.parse(receiptRow.overrides_used);
      if (Array.isArray(parsedOv)) overrides = parsedOv;
    } catch (_) {}
  }
  const ts = receiptRow.timestamp !== undefined && receiptRow.timestamp !== null
    ? String(receiptRow.timestamp).trim()
    : String(receiptRow.created_at || '').trim();
  const normReceipt = {
    ...receiptRow,
    status,
    exit_code: exitCode,
    passed_count: Number(receiptRow.passed_count || 0),
    failed_count: Number(receiptRow.failed_count || 0),
    command: String(receiptRow.command || 'default').trim(),
    working_tree_hash: String(receiptRow.working_tree_hash || ''),
    overrides_used: overrides,
    timestamp: ts
  };
  for (const key of candidates) {
    if (pgState.verifyReceiptSignature(key, normReceipt)) {
      return true;
    }
  }
  return false;
}

function getLatestReceiptFromSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return null;
  try {
    const rcpTbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'receipts'").get();
    if (!rcpTbl) return null;
    const roots = Array.isArray(opts.candidateRoots) && opts.candidateRoots.length > 0
      ? opts.candidateRoots
      : [workspaceRoot];
    const laneId = resolveLaneOpt(opts);
    const progIds = [];
    for (const r of roots) {
      if (!r) continue;
      const pid = computeProgramId(r, laneId);
      if (!progIds.includes(pid)) progIds.push(pid);
    }
    for (const pid of progIds) {
      const row = prep(db, `
        SELECT r.*, p.workspace_root
        FROM receipts r
        JOIN programs p ON p.program_id = r.program_id
        WHERE r.program_id = ?
        ORDER BY r.created_at DESC, r.rowid DESC
        LIMIT 1
      `).get(pid);
      if (row) {
        return {
          receipt_id: row.receipt_id,
          program_id: row.program_id,
          step_id: row.step_id || null,
          step_num: Number(row.step_num),
          status: row.status,
          exit_code: (row.status === 'VERIFIED_PASS' || row.status === 'PASS' || row.status === 'SYNTAX_ONLY') ? 0 : 1,
          command: row.command || 'default',
          passed_count: Number(row.passed_count || 0),
          failed_count: Number(row.failed_count || 0),
          working_tree_hash: row.working_tree_hash || '',
          receipt_sig: row.receipt_sig || '',
          timestamp: row.created_at || '',
          created_at: row.created_at || '',
          workspace_root: row.workspace_root || null,
          _fromSqlite: true
        };
      }
    }
    return null;
  } catch (_) {
    return null;
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function listOpenDefectsFromSqlite(wsOrOpts = {}, maybeOpts = {}) {
  const isStr = typeof wsOrOpts === 'string';
  const opts = isStr ? { ...(maybeOpts || {}), workspaceRoot: wsOrOpts } : (wsOrOpts && typeof wsOrOpts === 'object' ? wsOrOpts : {});
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return [];
  try {
    const defTbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'defects'").get();
    if (!defTbl) return [];
    const laneId = resolveLaneOpt(opts);
    const filterWsHash = opts.workspaceHash || (opts.workspaceRoot ? computeLanePartitionKey(opts.workspaceRoot, laneId) : null);
    const rows = filterWsHash
      ? prep(db, `
          SELECT d.*, p.workspace_root
          FROM defects d
          LEFT JOIN programs p ON p.program_id = d.program_id
          WHERE d.status = 'OPEN' AND d.workspace_hash = ?
          ORDER BY d.created_at ASC, d.rowid ASC
        `).all(filterWsHash)
      : prep(db, `
          SELECT d.*, p.workspace_root
          FROM defects d
          LEFT JOIN programs p ON p.program_id = d.program_id
          WHERE d.status = 'OPEN'
          ORDER BY d.created_at ASC, d.rowid ASC
        `).all();
    return rows.map(r => ({
      id: r.defect_id,
      defect_id: r.defect_id,
      status: r.status,
      severity: r.severity,
      step: r.step_num != null ? Number(r.step_num) : null,
      step_num: r.step_num != null ? Number(r.step_num) : null,
      file: r.target_file || null,
      target_file: r.target_file || null,
      wave_num: r.wave_num != null ? Number(r.wave_num) : null,
      summary: r.summary,
      source: r.source || 'planning-guard',
      remediation_op_id: r.remediation_op_id || null,
      resolution: r.resolution || null,
      workspace_hash: r.workspace_hash,
      workspace_root: r.workspace_root || null,
      created_at: r.created_at
    }));
  } catch (_) {
    return [];
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function resolveDefectInSqlite(defectId, opts = {}) {
  const cleanId = String(defectId || '').trim();
  if (!cleanId) return { ok: false, available: true, resolved: false, id: cleanId, reason: 'MISSING_ID' };
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, resolved: false, id: cleanId, reason: 'DB_UNAVAILABLE' };
  try {
    const laneId = resolveLaneOpt(opts);
    const filterWsHash = opts.workspaceHash || (opts.workspaceRoot ? computeLanePartitionKey(opts.workspaceRoot, laneId) : null);
    const existing = filterWsHash
      ? prep(db, 'SELECT d.*, p.workspace_root FROM defects d LEFT JOIN programs p ON p.program_id = d.program_id WHERE d.defect_id = ? AND d.workspace_hash = ? LIMIT 1').get(cleanId, filterWsHash)
      : prep(db, 'SELECT d.*, p.workspace_root FROM defects d LEFT JOIN programs p ON p.program_id = d.program_id WHERE d.defect_id = ? LIMIT 1').get(cleanId);
    if (!existing) {
      return { ok: true, available: true, resolved: false, id: cleanId, reason: 'NOT_FOUND' };
    }
    if (existing.status === 'RESOLVED') {
      return { ok: true, available: true, resolved: true, id: cleanId, alreadyResolved: true };
    }
    const nowIso = new Date().toISOString();
    const resolution = String(opts.resolution || 'MANUAL_RESOLVE');
    prep(db, "UPDATE defects SET status = 'RESOLVED', resolution = ?, resolved_at = ? WHERE defect_id = ? AND workspace_hash = ?")
      .run(resolution, nowIso, cleanId, existing.workspace_hash);
    const updated = prep(db, 'SELECT * FROM defects WHERE defect_id = ? AND workspace_hash = ?').get(cleanId, existing.workspace_hash);
    if (updated) {
      const baseWsHash = existing.workspace_root
        ? computeWorkspaceHash(existing.workspace_root)
        : String(existing.workspace_hash || '').split('--')[0];
      upsertDefectHistoryEntry(db, baseWsHash, { ...updated, workspace_root: existing.workspace_root || null }, nowIso);
    }
    return { ok: true, available: true, resolved: true, id: cleanId, alreadyResolved: false };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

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
    let row = prep(db, `
      SELECT * FROM sprint_manifests
      WHERE workspace_hash = ?
      LIMIT 1
    `).get(wsHash);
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
  } catch (_) {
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
      } catch (_) {}
    }
    return { ok: true, available: true, manifests };
  } catch (_) {
    return { ok: true, available: false, manifests: [] };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function computeAuditChainEventHash(fields) {
  const canonical = [
    String(fields.prev_hash || ''),
    String(fields.event_id || ''),
    String(fields.workspace_hash || ''),
    String(fields.program_id || ''),
    fields.wave_num != null ? String(fields.wave_num) : '',
    fields.step_num != null ? String(fields.step_num) : '',
    String(fields.event_type || ''),
    String(fields.actor || ''),
    String(fields.payload_json || ''),
    String(fields.created_at || '')
  ].join('|');
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function appendAuditChainEventInSqlite(workspaceRoot, eventObj = {}, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false };
  try {
    if (!hasV5AuditChain(db)) ensureV5AuditChain(db);
    const ev = (eventObj && typeof eventObj === 'object') ? eventObj : {};
    const wsNorm = normaliseWorkspaceRoot(workspaceRoot);
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const programId = ev.programId || ev.program_id || computeProgramId(workspaceRoot, ev.laneId || ev.lane_id || resolveLaneOpt(opts));
    const rawWave = ev.waveNum ?? ev.wave_num;
    const parsedWave = (rawWave !== undefined && rawWave !== null && String(rawWave).trim() !== '') ? Number(rawWave) : NaN;
    const waveNum = Number.isFinite(parsedWave) ? Math.trunc(parsedWave) : null;
    const rawStep = ev.stepNum ?? ev.step_num;
    const parsedStep = (rawStep !== undefined && rawStep !== null && String(rawStep).trim() !== '') ? Number(rawStep) : NaN;
    const stepNum = Number.isFinite(parsedStep) ? Math.trunc(parsedStep) : null;
    const eventType = sanitiseAscii(ev.eventType || ev.event_type || 'EVENT').trim() || 'EVENT';
    const actor = ev.actor != null ? sanitiseAscii(ev.actor).trim() : null;
    const createdAt = ev.createdAt || ev.created_at || opts.nowIso || new Date().toISOString();
    const eventId = ev.eventId || ev.event_id || `AUD-${wsHash}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    const payloadObj = ev.payload_json != null
      ? (typeof ev.payload_json === 'string' ? ev.payload_json : JSON.stringify(ev.payload_json))
      : JSON.stringify(ev.payload !== undefined ? ev.payload : {});

    let insertedSeq = 0;
    let prevHash = AUDIT_CHAIN_GENESIS_HASH;
    let eventHash = '';
    const runAppend = () => {
      const lastRow = prep(db, `
        SELECT seq, event_hash
        FROM audit_chain
        WHERE workspace_hash = ?
        ORDER BY seq DESC
        LIMIT 1
      `).get(wsHash);
      prevHash = (lastRow && lastRow.event_hash) ? String(lastRow.event_hash) : AUDIT_CHAIN_GENESIS_HASH;
      eventHash = computeAuditChainEventHash({
        prev_hash: prevHash,
        event_id: eventId,
        workspace_hash: wsHash,
        program_id: programId,
        wave_num: waveNum,
        step_num: stepNum,
        event_type: eventType,
        actor,
        payload_json: payloadObj,
        created_at: createdAt
      });
      const ins = prep(db, `
        INSERT INTO audit_chain (
          event_id, workspace_hash, workspace_root, program_id, wave_num, step_num,
          event_type, actor, payload_json, prev_hash, event_hash, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        eventId, wsHash, wsNorm, programId, waveNum, stepNum,
        eventType, actor, payloadObj, prevHash, eventHash, createdAt
      );
      insertedSeq = Number(ins && ins.lastInsertRowid) || 0;
    };

    if (localDb) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        runAppend();
        db.exec('COMMIT;');
      } catch (txErr) {
        try { db.exec('ROLLBACK;'); } catch (_) {}
        throw txErr;
      }
    } else {
      runAppend();
    }

    return {
      ok: true,
      available: true,
      seq: insertedSeq,
      eventId,
      workspaceHash: wsHash,
      eventType,
      prevHash,
      eventHash,
      createdAt
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function verifyAuditChainInSqlite(workspaceRoot, opts = {}) {
  const cfg = (opts && typeof opts === 'object') ? opts : {};
  const localDb = !cfg.db;
  let db = cfg.db || null;
  if (!db) {
    const dbPath = getPlansDbPath(cfg.dbPath);
    if (!dbPath || !fs.existsSync(dbPath)) {
      return { ok: true, available: false, intact: true, checkedCount: 0, brokenEvents: [], tailHash: null };
    }
    db = openPlansDb({ dbPath, readonly: true });
  }
  if (!db) {
    return { ok: true, available: false, intact: true, checkedCount: 0, brokenEvents: [], tailHash: null };
  }
  try {
    const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'audit_chain'").get();
    if (!tbl) {
      return { ok: true, available: true, intact: true, uninitialized: true, checkedCount: 0, brokenEvents: [], tailHash: null };
    }
    const useAll = cfg.allWorkspaces === true || !workspaceRoot;
    const filterWsHash = useAll ? null : computeWorkspaceHash(workspaceRoot);
    const rows = filterWsHash
      ? prep(db, 'SELECT * FROM audit_chain WHERE workspace_hash = ? ORDER BY seq ASC').all(filterWsHash)
      : prep(db, 'SELECT * FROM audit_chain ORDER BY workspace_hash ASC, seq ASC').all();

    const prevByWs = new Map();
    const brokenEvents = [];
    let tailHash = null;

    for (const r of rows) {
      const wsKey = String(r.workspace_hash || '');
      const expectedPrev = prevByWs.has(wsKey) ? prevByWs.get(wsKey) : AUDIT_CHAIN_GENESIS_HASH;
      if (String(r.prev_hash || '') !== expectedPrev) {
        brokenEvents.push({
          seq: Number(r.seq),
          event_id: r.event_id,
          workspace_hash: wsKey,
          reason: 'PREV_HASH_MISMATCH',
          expectedPrev,
          actualPrev: r.prev_hash
        });
      }
      const expectedHash = computeAuditChainEventHash(r);
      if (String(r.event_hash || '') !== expectedHash) {
        brokenEvents.push({
          seq: Number(r.seq),
          event_id: r.event_id,
          workspace_hash: wsKey,
          reason: 'EVENT_HASH_MISMATCH',
          expectedHash,
          actualHash: r.event_hash
        });
      }
      prevByWs.set(wsKey, String(r.event_hash || ''));
      tailHash = String(r.event_hash || '');
    }

    if (brokenEvents.length > 0) {
      const first = brokenEvents[0];
      return {
        ok: false,
        available: true,
        intact: false,
        code: 'BLOCKED_BY_AUDIT_CHAIN_TAMPERED',
        workspaceHash: filterWsHash,
        checkedCount: rows.length,
        tailHash,
        brokenEvents,
        detail: `SQLite audit_chain integrity failure (${brokenEvents.length} broken event(s), first seq=${first.seq} ${first.reason}).`
      };
    }

    return {
      ok: true,
      available: true,
      intact: true,
      workspaceHash: filterWsHash,
      checkedCount: rows.length,
      tailHash,
      brokenEvents: []
    };
  } catch (err) {
    return {
      ok: false,
      available: true,
      intact: false,
      code: 'BLOCKED_BY_AUDIT_CHAIN_TAMPERED',
      checkedCount: 0,
      brokenEvents: [],
      detail: String((err && err.message) || err)
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function buildCoreStrictRebuildSpecs() {
  return [
    {
      name: 'programs',
      colSpecs: [
        { name: 'program_id', expr: () => 'CAST(program_id AS TEXT)' },
        { name: 'workspace_hash', expr: () => 'CAST(workspace_hash AS TEXT)' },
        { name: 'workspace_root', expr: () => "COALESCE(CAST(workspace_root AS TEXT), '')" },
        { name: 'feature', expr: () => "COALESCE(CAST(feature AS TEXT), 'Untitled Blueprint')" },
        { name: 'plan_path', expr: (c) => c.has('plan_path') ? 'CAST(plan_path AS TEXT)' : 'NULL' },
        { name: 'plan_view_path', expr: (c) => c.has('plan_view_path') ? 'CAST(plan_view_path AS TEXT)' : 'NULL' },
        { name: 'plan_nonce', expr: (c) => c.has('plan_nonce') ? 'CAST(plan_nonce AS TEXT)' : 'NULL' },
        { name: 'plan_version', expr: (c) => c.has('plan_version') ? "COALESCE(CAST(plan_version AS TEXT), '4.2')" : "'4.2'" },
        { name: 'executor_profile', expr: (c) => c.has('executor_profile') ? "CASE WHEN LOWER(COALESCE(CAST(executor_profile AS TEXT), 'hydrogen')) = 'neon_high' THEN 'neon_high' ELSE 'hydrogen' END" : "'hydrogen'" },
        { name: 'working_tree_hash', expr: (c) => c.has('working_tree_hash') ? 'CAST(working_tree_hash AS TEXT)' : 'NULL' },
        { name: 'workflow_phase', expr: (c) => c.has('workflow_phase') ? "CASE WHEN UPPER(CAST(workflow_phase AS TEXT)) IN ('DISCUSSION','PLAN_LOCKED','CCPLAN_PASSED','AWAITING_APPROVAL','EXECUTING','SELF_HEAL_RETRY','STEP_FAILED','ROLLED_BACK','CROSS_FAMILY_PAUSE','AWAITING_XPLAN','XPLAN_REMEDIATE','XPLAN_PASSED','FAILED') THEN UPPER(CAST(workflow_phase AS TEXT)) ELSE 'PLAN_LOCKED' END" : "'PLAN_LOCKED'" },
        { name: 'active_wave', expr: (c) => c.has('active_wave') ? 'CAST(COALESCE(active_wave, 1) AS INTEGER)' : '1' },
        { name: 'created_at', expr: (c) => c.has('created_at') ? "COALESCE(CAST(created_at AS TEXT), datetime('now'))" : "datetime('now')" },
        { name: 'updated_at', expr: (c) => c.has('updated_at') ? "COALESCE(CAST(updated_at AS TEXT), datetime('now'))" : "datetime('now')" }
      ],
      ddl: (t) => `
        CREATE TABLE ${t} (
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
        ) STRICT
      `,
      postIndexSql: ''
    },
    {
      name: 'waves',
      colSpecs: [
        { name: 'wave_id', expr: () => 'CAST(wave_id AS TEXT)' },
        { name: 'program_id', expr: () => 'CAST(program_id AS TEXT)' },
        { name: 'wave_num', expr: () => 'CAST(COALESCE(wave_num, 1) AS INTEGER)' },
        { name: 'label', expr: (c) => c.has('label') ? "COALESCE(CAST(label AS TEXT), 'Wave')" : "'Wave'" },
        { name: 'status', expr: (c) => c.has('status') ? "CASE WHEN UPPER(CAST(status AS TEXT)) IN ('PENDING','ACTIVE','REMEDIATING','EXECUTED_UNAUDITED','XPLAN_PASSED','FAILED','SKIPPED') THEN UPPER(CAST(status AS TEXT)) ELSE 'PENDING' END" : "'PENDING'" },
        { name: 'remediation_pass_count', expr: (c) => c.has('remediation_pass_count') ? 'CAST(COALESCE(remediation_pass_count, 0) AS INTEGER)' : '0' },
        { name: 'plan_path', expr: (c) => c.has('plan_path') ? 'CAST(plan_path AS TEXT)' : 'NULL' },
        { name: 'plan_nonce', expr: (c) => c.has('plan_nonce') ? 'CAST(plan_nonce AS TEXT)' : 'NULL' },
        { name: 'conversation_id', expr: (c) => c.has('conversation_id') ? 'CAST(conversation_id AS TEXT)' : 'NULL' },
        { name: 'updated_at', expr: (c) => c.has('updated_at') ? "COALESCE(CAST(updated_at AS TEXT), datetime('now'))" : "datetime('now')" }
      ],
      ddl: (t) => `
        CREATE TABLE ${t} (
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
        ) STRICT
      `,
      postIndexSql: 'CREATE INDEX IF NOT EXISTS idx_waves_program ON waves(program_id, wave_num);'
    },
    {
      name: 'steps',
      colSpecs: [
        { name: 'step_id', expr: () => 'CAST(step_id AS TEXT)' },
        { name: 'wave_id', expr: () => 'CAST(wave_id AS TEXT)' },
        { name: 'program_id', expr: () => 'CAST(program_id AS TEXT)' },
        { name: 'step_num', expr: () => 'CAST(COALESCE(step_num, 1) AS INTEGER)' },
        { name: 'title', expr: (c) => c.has('title') ? "COALESCE(CAST(title AS TEXT), 'Step')" : "'Step'" },
        { name: 'model_tier', expr: (c) => c.has('model_tier') ? "CASE WHEN UPPER(COALESCE(CAST(model_tier AS TEXT), 'HYDROGEN_HIGH')) IN ('HYDROGEN','NEON','HYDROGEN_HIGH','HYDROGEN_XHIGH','NEON_HIGH','NEON_XHIGH') THEN UPPER(CAST(model_tier AS TEXT)) ELSE 'HYDROGEN_HIGH' END" : "'HYDROGEN_HIGH'" },
        { name: 'status', expr: (c) => c.has('status') ? "CASE WHEN UPPER(COALESCE(CAST(status AS TEXT), 'PENDING')) IN ('PENDING','IN_PROGRESS','COMPLETED','FAILED','SKIPPED') THEN UPPER(CAST(status AS TEXT)) ELSE 'PENDING' END" : "'PENDING'" },
        { name: 'require_receipt', expr: (c) => c.has('require_receipt') ? 'CASE WHEN CAST(COALESCE(require_receipt, 0) AS INTEGER) = 1 THEN 1 ELSE 0 END' : '0' },
        { name: 'tree_hash_after', expr: (c) => c.has('tree_hash_after') ? 'CAST(tree_hash_after AS TEXT)' : 'NULL' },
        { name: 'verify_cmd', expr: (c) => c.has('verify_cmd') ? 'CAST(verify_cmd AS TEXT)' : 'NULL' },
        { name: 'fast_verify_cmd', expr: (c) => c.has('fast_verify_cmd') ? 'CAST(fast_verify_cmd AS TEXT)' : 'NULL' },
        { name: 'contract_text', expr: (c) => c.has('contract_text') ? 'CAST(contract_text AS TEXT)' : 'NULL' },
        { name: 'assert_text', expr: (c) => c.has('assert_text') ? 'CAST(assert_text AS TEXT)' : 'NULL' },
        { name: 'probe_text', expr: (c) => c.has('probe_text') ? 'CAST(probe_text AS TEXT)' : 'NULL' },
        { name: 'hygiene_text', expr: (c) => c.has('hygiene_text') ? 'CAST(hygiene_text AS TEXT)' : 'NULL' },
        { name: 'sweep_text', expr: (c) => c.has('sweep_text') ? 'CAST(sweep_text AS TEXT)' : 'NULL' },
        { name: 'complete_flags_json', expr: (c) => c.has('complete_flags_json') ? 'CAST(complete_flags_json AS TEXT)' : 'NULL' },
        { name: 'cmds_json', expr: (c) => c.has('cmds_json') ? 'CAST(cmds_json AS TEXT)' : 'NULL' },
        { name: 'is_stale', expr: (c) => c.has('is_stale') ? 'CASE WHEN CAST(COALESCE(is_stale, 0) AS INTEGER) = 1 THEN 1 ELSE 0 END' : '0' },
        { name: 'stale_reason', expr: (c) => c.has('stale_reason') ? 'CAST(stale_reason AS TEXT)' : 'NULL' },
        { name: 'summary', expr: (c) => c.has('summary') ? 'CAST(summary AS TEXT)' : 'NULL' },
        { name: 'completed_at', expr: (c) => c.has('completed_at') ? 'CAST(completed_at AS TEXT)' : 'NULL' }
      ],
      ddl: (t) => `
        CREATE TABLE ${t} (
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
          cmds_json TEXT,
          is_stale INTEGER NOT NULL DEFAULT 0 CHECK (is_stale IN (0, 1)),
          stale_reason TEXT,
          summary TEXT,
          completed_at TEXT,
          UNIQUE(wave_id, step_num)
        ) STRICT
      `,
      postIndexSql: 'CREATE INDEX IF NOT EXISTS idx_steps_wave ON steps(wave_id, step_num);'
    },
    {
      name: 'ops',
      colSpecs: [
        { name: 'op_id', expr: () => 'CAST(op_id AS TEXT)' },
        { name: 'step_id', expr: () => 'CAST(step_id AS TEXT)' },
        { name: 'program_id', expr: () => 'CAST(program_id AS TEXT)' },
        { name: 'op_code', expr: (c) => c.has('op_code') ? "COALESCE(CAST(op_code AS TEXT), 'OP_1.1')" : "'OP_1.1'" },
        { name: 'verb', expr: (c) => c.has('verb') ? "CASE WHEN UPPER(CAST(verb AS TEXT)) IN ('EDIT','WRITE','CREATE','DELETE') THEN UPPER(CAST(verb AS TEXT)) ELSE 'EDIT' END" : "'EDIT'" },
        { name: 'target_file', expr: (c) => c.has('target_file') ? "COALESCE(CAST(target_file AS TEXT), '')" : "''" },
        { name: 'start_line', expr: (c) => c.has('start_line') ? "CASE WHEN start_line IS NULL OR typeof(start_line) = 'null' THEN NULL ELSE CAST(start_line AS INTEGER) END" : 'NULL' },
        { name: 'end_line', expr: (c) => c.has('end_line') ? "CASE WHEN end_line IS NULL OR typeof(end_line) = 'null' THEN NULL ELSE CAST(end_line AS INTEGER) END" : 'NULL' },
        { name: 'anchor_text', expr: (c) => c.has('anchor_text') ? 'CAST(anchor_text AS TEXT)' : 'NULL' },
        { name: 'spec_text', expr: (c) => c.has('spec_text') ? 'CAST(spec_text AS TEXT)' : 'NULL' },
        { name: 'expected_sha256', expr: (c) => c.has('expected_sha256') ? 'CAST(expected_sha256 AS TEXT)' : 'NULL' },
        { name: 'patch_blob_hash', expr: (c) => c.has('patch_blob_hash') ? 'CAST(patch_blob_hash AS TEXT)' : 'NULL' },
        { name: 'status', expr: (c) => c.has('status') ? "CASE WHEN UPPER(COALESCE(CAST(status AS TEXT), 'PENDING')) IN ('PENDING','IN_PROGRESS','COMPLETED','FAILED','SKIPPED') THEN UPPER(CAST(status AS TEXT)) ELSE 'PENDING' END" : "'PENDING'" }
      ],
      ddl: (t) => `
        CREATE TABLE ${t} (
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
        ) STRICT
      `,
      postIndexSql: 'CREATE INDEX IF NOT EXISTS idx_ops_step ON ops(step_id);'
    },
    {
      name: 'step_companions',
      colSpecs: [
        { name: 'companion_id', expr: () => 'CAST(companion_id AS TEXT)' },
        { name: 'step_id', expr: () => 'CAST(step_id AS TEXT)' },
        { name: 'program_id', expr: () => 'CAST(program_id AS TEXT)' },
        { name: 'companion_file', expr: (c) => c.has('companion_file') ? "COALESCE(CAST(companion_file AS TEXT), '')" : "''" },
        { name: 'companion_kind', expr: (c) => c.has('companion_kind') ? "CASE WHEN UPPER(COALESCE(CAST(companion_kind AS TEXT), 'AUTO')) IN ('AUTO','MINIFIED_BUNDLE','PACKAGE_CHECKSUMS','CMD_CHECKSUMS') THEN UPPER(CAST(companion_kind AS TEXT)) ELSE 'AUTO' END" : "'AUTO'" },
        { name: 'source_file', expr: (c) => c.has('source_file') ? 'CAST(source_file AS TEXT)' : 'NULL' }
      ],
      ddl: (t) => `
        CREATE TABLE ${t} (
          companion_id TEXT PRIMARY KEY,
          step_id TEXT NOT NULL REFERENCES steps(step_id) ON DELETE CASCADE,
          program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
          companion_file TEXT NOT NULL,
          companion_kind TEXT NOT NULL DEFAULT 'AUTO' CHECK (companion_kind IN ('AUTO', 'MINIFIED_BUNDLE', 'PACKAGE_CHECKSUMS', 'CMD_CHECKSUMS')),
          source_file TEXT,
          UNIQUE(step_id, companion_file)
        ) STRICT
      `,
      postIndexSql: 'CREATE INDEX IF NOT EXISTS idx_companions_step ON step_companions(step_id);'
    },
    {
      name: 'defects',
      colSpecs: [
        { name: 'defect_id', expr: () => 'CAST(defect_id AS TEXT)' },
        { name: 'program_id', expr: () => 'CAST(program_id AS TEXT)' },
        { name: 'workspace_hash', expr: () => "COALESCE(CAST(workspace_hash AS TEXT), '')" },
        { name: 'severity', expr: (c) => c.has('severity') ? "CASE WHEN UPPER(COALESCE(CAST(severity AS TEXT), 'P1')) IN ('P0','P1','P2') THEN UPPER(CAST(severity AS TEXT)) ELSE 'P1' END" : "'P1'" },
        { name: 'status', expr: (c) => c.has('status') ? "CASE WHEN UPPER(COALESCE(CAST(status AS TEXT), 'OPEN')) IN ('OPEN','RESOLVED','WONTFIX') THEN UPPER(CAST(status AS TEXT)) ELSE 'OPEN' END" : "'OPEN'" },
        { name: 'wave_num', expr: (c) => c.has('wave_num') ? "CASE WHEN wave_num IS NULL OR typeof(wave_num) = 'null' THEN NULL ELSE CAST(wave_num AS INTEGER) END" : 'NULL' },
        { name: 'step_num', expr: (c) => c.has('step_num') ? "CASE WHEN step_num IS NULL OR typeof(step_num) = 'null' THEN NULL ELSE CAST(step_num AS INTEGER) END" : 'NULL' },
        { name: 'target_file', expr: (c) => c.has('target_file') ? 'CAST(target_file AS TEXT)' : 'NULL' },
        { name: 'summary', expr: (c) => c.has('summary') ? "COALESCE(CAST(summary AS TEXT), '')" : "''" },
        { name: 'source', expr: (c) => c.has('source') ? "COALESCE(CAST(source AS TEXT), 'planning-guard')" : "'planning-guard'" },
        { name: 'remediation_op_id', expr: (c) => c.has('remediation_op_id') ? 'CAST(remediation_op_id AS TEXT)' : 'NULL' },
        { name: 'resolution', expr: (c) => c.has('resolution') ? 'CAST(resolution AS TEXT)' : 'NULL' },
        { name: 'created_at', expr: (c) => c.has('created_at') ? "COALESCE(CAST(created_at AS TEXT), datetime('now'))" : "datetime('now')" },
        { name: 'resolved_at', expr: (c) => c.has('resolved_at') ? 'CAST(resolved_at AS TEXT)' : 'NULL' }
      ],
      ddl: (t) => `
        CREATE TABLE ${t} (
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
        ) STRICT
      `,
      postIndexSql: 'CREATE INDEX IF NOT EXISTS idx_defects_ws_status ON defects(workspace_hash, status);'
    }
  ];
}

function normalizeLaneTargetFiles(workspaceRoot, rawFiles) {
  const list = Array.isArray(rawFiles) ? rawFiles : [];
  const seen = new Set();
  const out = [];
  for (const rf of list) {
    const norm = normaliseRiskTargetFile(workspaceRoot, rf);
    if (!norm) continue;
    const key = norm.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(norm);
  }
  return out.sort();
}

function upsertWorkspaceLaneInSqlite(workspaceRoot, laneInfo = {}, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false };
  try {
    ensureV6MultiChatLanes(db);
    const wsNorm = normaliseWorkspaceRoot(workspaceRoot);
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const info = (laneInfo && typeof laneInfo === 'object') ? laneInfo : {};
    const laneId = normalizeLaneId(info.laneId || info.lane_id || info.lane || opts.laneId || opts.lane);
    const partitionKey = computeLanePartitionKey(workspaceRoot, laneId);
    const nowIso = opts.nowIso || info.updated_at || new Date().toISOString();
    const lastActivityAt = info.last_activity_at || info.lastActivityAt || nowIso;
    const rawStatus = String(info.status || info.lane_status || opts.status || 'ACTIVE').toUpperCase();
    let status = (rawStatus === 'RELEASED' || rawStatus === 'ARCHIVED') ? rawStatus : 'ACTIVE';

    if (opts.preserveTerminalStatus === true && !info.status && !opts.status) {
      const existingStatusRow = prep(db, 'SELECT status FROM workspace_lanes WHERE workspace_hash = ? AND lane_id = ?').get(wsHash, laneId);
      if (existingStatusRow && (existingStatusRow.status === 'RELEASED' || existingStatusRow.status === 'ARCHIVED')) {
        status = existingStatusRow.status;
      }
    }

    const rawFeature = info.feature !== undefined ? info.feature : info.active_feature;
    const feature = rawFeature ? sanitiseAscii(rawFeature).slice(0, 240) : null;
    const stage = String(info.stage || 'STAGE_1_DISCUSSION');
    const workflowPhase = String(info.workflow_phase || info.workflowPhase || 'DISCUSSION');
    const ownerConvId = info.owner_conversation_id || info.ownerConversationId || null;
    const originConvId = info.origin_conversation_id || info.originConversationId || null;
    const planPath = info.plan_path || info.planPath || (info.plan && info.plan.plan_path) || null;
    const rawLeased = info.leasedFiles !== undefined
      ? info.leasedFiles
      : (info.leased_files !== undefined ? info.leased_files : undefined);
    let leasedFilesJson = null;
    if (Array.isArray(rawLeased)) {
      leasedFilesJson = JSON.stringify(normalizeLaneTargetFiles(workspaceRoot, rawLeased));
    } else if (typeof info.leased_files_json === 'string') {
      leasedFilesJson = info.leased_files_json;
    }

    prep(db, `
      INSERT INTO workspace_lanes (
        workspace_hash, lane_id, partition_key, workspace_root, feature,
        stage, workflow_phase, owner_conversation_id, origin_conversation_id,
        plan_path, leased_files_json, status, last_activity_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_hash, lane_id) DO UPDATE SET
        partition_key = excluded.partition_key,
        workspace_root = excluded.workspace_root,
        feature = COALESCE(excluded.feature, workspace_lanes.feature),
        stage = excluded.stage,
        workflow_phase = excluded.workflow_phase,
        owner_conversation_id = COALESCE(excluded.owner_conversation_id, workspace_lanes.owner_conversation_id),
        origin_conversation_id = COALESCE(excluded.origin_conversation_id, workspace_lanes.origin_conversation_id),
        plan_path = COALESCE(excluded.plan_path, workspace_lanes.plan_path),
        leased_files_json = COALESCE(excluded.leased_files_json, workspace_lanes.leased_files_json),
        status = excluded.status,
        last_activity_at = excluded.last_activity_at,
        updated_at = excluded.updated_at
    `).run(
      wsHash,
      laneId,
      partitionKey,
      wsNorm,
      feature,
      stage,
      workflowPhase,
      ownerConvId ? String(ownerConvId) : null,
      originConvId ? String(originConvId) : null,
      planPath ? sanitiseAscii(planPath) : null,
      leasedFilesJson,
      status,
      lastActivityAt,
      info.created_at || nowIso,
      nowIso
    );

    return {
      ok: true,
      available: true,
      workspaceHash: wsHash,
      laneId,
      partitionKey,
      status,
      updatedAt: nowIso
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function listWorkspaceLanesInSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  const wsHash = computeWorkspaceHash(workspaceRoot);
  if (!db) {
    return {
      ok: false,
      available: false,
      workspaceHash: wsHash,
      activeCount: 0,
      maxLanes: MAX_ACTIVE_LANES_PER_WORKSPACE,
      lanes: []
    };
  }
  try {
    const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_lanes'").get();
    if (!tbl) {
      return {
        ok: true,
        available: true,
        workspaceHash: wsHash,
        activeCount: 0,
        maxLanes: MAX_ACTIVE_LANES_PER_WORKSPACE,
        lanes: []
      };
    }
    const wantAll = opts.all === true || opts.includeInactive === true || String(opts.status || '').toUpperCase() === 'ALL';
    const statusFilter = String(opts.status || 'ACTIVE').toUpperCase();
    const rows = wantAll
      ? prep(db, `
          SELECT * FROM workspace_lanes
          WHERE workspace_hash = ?
          ORDER BY CASE WHEN lane_id = 'default' THEN 0 ELSE 1 END, last_activity_at DESC, lane_id ASC
        `).all(wsHash)
      : prep(db, `
          SELECT * FROM workspace_lanes
          WHERE workspace_hash = ? AND status = ?
          ORDER BY CASE WHEN lane_id = 'default' THEN 0 ELSE 1 END, last_activity_at DESC, lane_id ASC
        `).all(wsHash, statusFilter);

    const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
    const lanes = rows.map(r => {
      let leasedFiles = [];
      if (r.leased_files_json) {
        try {
          const parsed = JSON.parse(r.leased_files_json);
          if (Array.isArray(parsed)) leasedFiles = parsed;
        } catch (err) { void err; }
      }
      const actMs = Date.parse(r.last_activity_at || r.updated_at || '');
      const idleMs = Number.isFinite(actMs) ? Math.max(0, nowMs - actMs) : 0;
      return {
        workspace_hash: r.workspace_hash,
        lane_id: r.lane_id,
        partition_key: r.partition_key,
        workspace_root: r.workspace_root,
        feature: r.feature || null,
        stage: r.stage || 'STAGE_1_DISCUSSION',
        workflow_phase: r.workflow_phase || 'DISCUSSION',
        owner_conversation_id: r.owner_conversation_id || null,
        origin_conversation_id: r.origin_conversation_id || null,
        plan_path: r.plan_path || null,
        leased_files: leasedFiles,
        status: r.status || 'ACTIVE',
        last_activity_at: r.last_activity_at,
        created_at: r.created_at,
        updated_at: r.updated_at,
        idle_ms: idleMs,
        is_stale: idleMs > STALE_LANE_IDLE_MS
      };
    });
    const activeCount = lanes.filter(l => l.status === 'ACTIVE').length;
    return {
      ok: true,
      available: true,
      workspaceHash: wsHash,
      activeCount,
      maxLanes: MAX_ACTIVE_LANES_PER_WORKSPACE,
      lanes
    };
  } catch (_) {
    return {
      ok: true,
      available: false,
      workspaceHash: wsHash,
      activeCount: 0,
      maxLanes: MAX_ACTIVE_LANES_PER_WORKSPACE,
      lanes: []
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function resolveConversationLaneInSqlite(conversationId, workspaceRoot, opts = {}) {
  const convId = String(conversationId || '').trim();
  if (!convId) {
    return { ok: true, available: true, found: false, laneId: 'default', isActive: false };
  }
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) {
    return { ok: false, available: false, found: false, laneId: 'default', isActive: false };
  }
  try {
    const clTbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversation_lanes'").get();
    if (!clTbl) {
      return { ok: true, available: true, found: false, laneId: 'default', isActive: false };
    }
    const wlTbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_lanes'").get();
    const wsHash = workspaceRoot ? computeWorkspaceHash(workspaceRoot) : null;
    let row = null;
    if (wlTbl) {
      row = wsHash
        ? prep(db, `
            SELECT cl.conversation_id, cl.workspace_hash, cl.lane_id, cl.updated_at, wl.status AS lane_status
            FROM conversation_lanes cl
            LEFT JOIN workspace_lanes wl
              ON wl.workspace_hash = cl.workspace_hash AND wl.lane_id = cl.lane_id
            WHERE cl.conversation_id = ? AND cl.workspace_hash = ?
            LIMIT 1
          `).get(convId, wsHash)
        : prep(db, `
            SELECT cl.conversation_id, cl.workspace_hash, cl.lane_id, cl.updated_at, wl.status AS lane_status
            FROM conversation_lanes cl
            LEFT JOIN workspace_lanes wl
              ON wl.workspace_hash = cl.workspace_hash AND wl.lane_id = cl.lane_id
            WHERE cl.conversation_id = ?
            LIMIT 1
          `).get(convId);
    } else {
      row = wsHash
        ? prep(db, 'SELECT conversation_id, workspace_hash, lane_id, updated_at FROM conversation_lanes WHERE conversation_id = ? AND workspace_hash = ? LIMIT 1').get(convId, wsHash)
        : prep(db, 'SELECT conversation_id, workspace_hash, lane_id, updated_at FROM conversation_lanes WHERE conversation_id = ? LIMIT 1').get(convId);
    }
    if (!row) {
      return { ok: true, available: true, found: false, laneId: 'default', isActive: false };
    }
    const laneStatus = row.lane_status ? String(row.lane_status).toUpperCase() : 'ACTIVE';
    const isActive = laneStatus === 'ACTIVE';
    return {
      ok: true,
      available: true,
      found: true,
      conversationId: row.conversation_id,
      workspaceHash: row.workspace_hash,
      laneId: normalizeLaneId(row.lane_id),
      laneStatus,
      isActive,
      updatedAt: row.updated_at
    };
  } catch (_) {
    return { ok: true, available: false, found: false, laneId: 'default', isActive: false };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function bindConversationToLaneInSqlite(conversationId, workspaceRoot, laneId, opts = {}) {
  const convId = String(conversationId || '').trim();
  if (!convId || !workspaceRoot) {
    return { ok: false, available: true, bound: false };
  }
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, bound: false };
  try {
    ensureV6MultiChatLanes(db);
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const safeLane = normalizeLaneId(laneId);
    const nowIso = opts.nowIso || new Date().toISOString();
    prep(db, `
      INSERT INTO conversation_lanes (conversation_id, workspace_hash, lane_id, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET
        workspace_hash = excluded.workspace_hash,
        lane_id = excluded.lane_id,
        updated_at = excluded.updated_at
    `).run(convId, wsHash, safeLane, nowIso);
    return {
      ok: true,
      available: true,
      bound: true,
      conversationId: convId,
      workspaceHash: wsHash,
      laneId: safeLane,
      updatedAt: nowIso
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function releaseWorkspaceLaneInSqlite(workspaceRoot, laneId, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, released: false };
  try {
    ensureV6MultiChatLanes(db);
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const safeLane = normalizeLaneId(laneId);
    const nowIso = opts.nowIso || new Date().toISOString();
    const rawStatus = String(opts.status || 'RELEASED').toUpperCase();
    const nextStatus = rawStatus === 'ARCHIVED' ? 'ARCHIVED' : 'RELEASED';
    const updInfo = prep(db, `
      UPDATE workspace_lanes
      SET status = ?, leased_files_json = '[]', updated_at = ?
      WHERE workspace_hash = ? AND lane_id = ?
    `).run(nextStatus, nowIso, wsHash, safeLane);
    const delConv = prep(db, `
      DELETE FROM conversation_lanes
      WHERE workspace_hash = ? AND lane_id = ?
    `).run(wsHash, safeLane);
    return {
      ok: true,
      available: true,
      released: Number(updInfo && updInfo.changes) > 0,
      unboundConversations: Number(delConv && delConv.changes) || 0,
      workspaceHash: wsHash,
      laneId: safeLane,
      status: nextStatus,
      updatedAt: nowIso
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function findTargetFileConflictsInSqlite(workspaceRoot, currentLaneId, targetFiles = [], opts = {}) {
  const normTargets = normalizeLaneTargetFiles(workspaceRoot, targetFiles);
  if (normTargets.length === 0) {
    return {
      ok: true,
      available: true,
      hasConflicts: false,
      hardConflicts: [],
      softOverlaps: [],
      conflicts: []
    };
  }
  const targetMap = new Map();
  for (const tf of normTargets) targetMap.set(tf.toLowerCase(), tf);

  const lanesRes = listWorkspaceLanesInSqlite(workspaceRoot, {
    db: opts.db,
    dbPath: opts.dbPath,
    status: 'ACTIVE',
    nowMs: opts.nowMs
  });
  const curLane = normalizeLaneId(currentLaneId);
  const hardConflicts = [];
  const softOverlaps = [];

  for (const lane of (lanesRes.lanes || [])) {
    if (lane.lane_id === curLane) continue;
    const laneStage = String(lane.stage || 'STAGE_1_DISCUSSION').toUpperCase();
    if (laneStage !== 'STAGE_2_EXECUTION' && laneStage !== 'AWAITING_APPROVAL') {
      if (opts.includeDiscussion !== true) continue;
    }
    const leasedNorm = normalizeLaneTargetFiles(workspaceRoot, lane.leased_files);
    const overlapFiles = [];
    for (const lf of leasedNorm) {
      const k = lf.toLowerCase();
      if (targetMap.has(k)) overlapFiles.push(targetMap.get(k));
    }
    if (overlapFiles.length === 0) continue;

    const entry = {
      lane_id: lane.lane_id,
      partition_key: lane.partition_key,
      stage: laneStage,
      workflow_phase: lane.workflow_phase,
      feature: lane.feature,
      owner_conversation_id: lane.owner_conversation_id,
      overlapping_files: overlapFiles,
      last_activity_at: lane.last_activity_at,
      idle_ms: lane.idle_ms,
      is_stale: lane.is_stale
    };
    if (laneStage === 'STAGE_2_EXECUTION') {
      hardConflicts.push(entry);
    } else {
      softOverlaps.push(entry);
    }
  }

  return {
    ok: hardConflicts.length === 0,
    available: lanesRes.available !== false,
    hasConflicts: (hardConflicts.length + softOverlaps.length) > 0,
    hardConflicts,
    softOverlaps,
    conflicts: [...hardConflicts, ...softOverlaps]
  };
}

function listSiblingLeasedFilesInSqlite(workspaceRoot, currentLaneId, opts = {}) {
  const lanesRes = listWorkspaceLanesInSqlite(workspaceRoot, {
    db: opts.db,
    dbPath: opts.dbPath,
    status: 'ACTIVE',
    nowMs: opts.nowMs
  });
  const curLane = normalizeLaneId(currentLaneId);
  const allowedStages = Array.isArray(opts.stages) && opts.stages.length > 0
    ? new Set(opts.stages.map(s => String(s).toUpperCase()))
    : null;
  const wsAbs = path.resolve(String(workspaceRoot || '.'));
  const fileSet = new Set();
  const files = [];
  const laneByRelLower = Object.create(null);
  const laneByAbsLower = Object.create(null);
  const lanes = [];

  for (const lane of (lanesRes.lanes || [])) {
    if (lane.lane_id === curLane) continue;
    const laneStage = String(lane.stage || 'STAGE_1_DISCUSSION').toUpperCase();
    if (allowedStages && !allowedStages.has(laneStage)) continue;
    const leasedNorm = normalizeLaneTargetFiles(workspaceRoot, lane.leased_files);
    if (leasedNorm.length === 0) continue;
    lanes.push({
      lane_id: lane.lane_id,
      stage: laneStage,
      is_stale: lane.is_stale,
      files: leasedNorm
    });
    for (const rel of leasedNorm) {
      const relLower = rel.toLowerCase();
      const absLower = path.resolve(wsAbs, rel).replace(/\\/g, '/').toLowerCase();
      if (!fileSet.has(relLower)) {
        fileSet.add(relLower);
        files.push(rel);
      }
      if (!laneByRelLower[relLower]) laneByRelLower[relLower] = lane.lane_id;
      if (!laneByAbsLower[absLower]) laneByAbsLower[absLower] = lane.lane_id;
    }
  }

  return {
    ok: true,
    available: lanesRes.available !== false,
    files: files.sort(),
    laneByRelLower,
    laneByAbsLower,
    lanes
  };
}

module.exports = {
  PLANS_DB_SCHEMA_VERSION,
  MAX_ACTIVE_LANES_PER_WORKSPACE,
  STALE_LANE_IDLE_MS,
  normalizeLaneId,
  deriveReadableLaneId,
  computeLanePartitionKey,
  computeWorkspaceHash,
  computeProgramId,
  upsertWorkspaceLaneInSqlite,
  listWorkspaceLanesInSqlite,
  resolveConversationLaneInSqlite,
  bindConversationToLaneInSqlite,
  releaseWorkspaceLaneInSqlite,
  findTargetFileConflictsInSqlite,
  listSiblingLeasedFilesInSqlite,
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
  syncWaveProgramToSqlite,
  captureStepSnapshotsToSqlite,
  restoreStepSnapshotsFromSqlite,
  rollbackToStepInSqlite,
  auditPlanCollisionsInSqlite,
  hasSliceInCache,
  recordSliceInCache,
  clearSliceCacheInSqlite,
  recordReceiptInSqlite,
  gcOrphanIrBlobsInSqlite,
  cleanupCompletedJob,
  purgeSyntheticTestWorkspacesInSqlite,
  saveWorkspaceStateToSqlite,
  loadWorkspaceStateFromSqlite,
  loadWorkspaceHudFromSqlite,
  detectStepCyclesInSqlite,
  invalidateDownstreamStepsInSqlite,
  getReadyStepsInSqlite,
  getDagScheduleInSqlite,
  queryHistoricalDefectMemory,
  queryCrossMcpEncyclopediaAttach,
  ensureV5SqliteNativePlanningTables,
  upsertWorkspaceDefaultsInSqlite,
  getWorkspaceDefaultsInSqlite,
  recordVerifyTimingInSqlite,
  getAdaptiveVerifyTimeoutMs,
  savePlanDraftInSqlite,
  loadPlanDraftFromSqlite,
  deletePlanDraftFromSqlite,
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
  invalidateFileHashCacheInSqlite,
  verifyKernelTriggersIntact,
  appendAuditChainEventInSqlite,
  verifyAuditChainInSqlite,
  verifySqliteReceiptHmac,
  getLatestReceiptFromSqlite,
  listOpenDefectsFromSqlite,
  resolveDefectInSqlite,
  saveSprintManifestToSqlite,
  readSprintManifestFromSqlite,
  saveWaveManifestToSqlite,
  listWaveManifestsFromSqlite
};
