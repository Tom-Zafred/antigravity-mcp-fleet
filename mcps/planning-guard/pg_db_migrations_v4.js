/**
 * planning-guard v7.0.1 - L1b v3/v4 Schema Migrations (pg_db_migrations_v4.js)
 * Architecture: Acyclic module (imports strictly ./pg_db_core and ./pg_db_triggers)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const {
  addColumnIfMissing,
  clearStmtCache,
  prep,
  runFkOffTransaction
} = require('./pg_db_core');
const { ensureAllKernelTriggers } = require('./pg_db_triggers');

function ensureReceiptsStatusCheck(db) {
  const rcpRow = prep(db, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'receipts'").get();
  if (!rcpRow || !rcpRow.sql) return;
  const sql = String(rcpRow.sql);
  if (/'SYNTAX_ONLY'/i.test(sql) && /'PARTIAL'/i.test(sql)) return;
  runFkOffTransaction(db, () => {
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
  });
}

function runMigrationTx(db, spName, fn) {
  const inTx = Boolean(db && db.isTransaction);
  db.exec(inTx ? `SAVEPOINT ${spName};` : 'BEGIN IMMEDIATE;');
  try {
    const res = fn();
    db.exec(inTx ? `RELEASE SAVEPOINT ${spName};` : 'COMMIT;');
    return res;
  } catch (err) {
    try { db.exec(inTx ? `ROLLBACK TO SAVEPOINT ${spName}; RELEASE SAVEPOINT ${spName};` : 'ROLLBACK;'); } catch (rbErr) { void rbErr; }
    throw err;
  }
}

function ensureWaveScopedSnapshotsAndTriggers(db) {
  const snapTable = prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'op_snapshots'").get();
  if (snapTable) {
    const snapCols = db.prepare('PRAGMA table_info(op_snapshots)').all();
    const hasWaveNum = snapCols.some(c => String(c && c.name).toLowerCase() === 'wave_num');
    if (!hasWaveNum) {
      runMigrationTx(db, 'sp_mig_op_snapshots', () => {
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
      });
    }
  }
  ensureReceiptsStatusCheck(db);
  ensureAllKernelTriggers(db);
}

function ensureV3DagStateAndFts(db) {
  const stepsTbl = prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get();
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

function rebuildOrCreateDefectHistoryTable(db, dhTbl, hasIdPk) {
  const tableCols = `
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
  `;
  if (dhTbl && !hasIdPk) {
    db.exec(`
      CREATE TABLE defect_history_v4_mig (${tableCols}) STRICT;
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
    return true;
  }
  if (!dhTbl) {
    db.exec(`CREATE TABLE defect_history (${tableCols}) STRICT;`);
    return true;
  }
  return false;
}

function ensureDefectHistoryFtsAndTriggers(db, shouldRebuildFts) {
  if (shouldRebuildFts) {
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
}

function ensureMetricsAndFileRiskTables(db) {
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

function ensureV4MetricsHotspotsAndExternalFts(db) {
  const dhTbl = prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'defect_history'").get();
  const dhCols = dhTbl ? db.prepare('PRAGMA table_info(defect_history)').all() : [];
  const hasIdPk = dhCols.some(c => String(c && c.name).toLowerCase() === 'id' && Number(c.pk) > 0);
  const ftsRow = prep(db, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'defect_history_fts'").get();
  const ftsSql = ftsRow && ftsRow.sql ? String(ftsRow.sql) : '';
  const ftsIsExternal = /content\s*=\s*['"]?defect_history['"]?/i.test(ftsSql) && /content_rowid\s*=\s*['"]?id['"]?/i.test(ftsSql);
  const trgCountRow = prep(db, "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'trigger' AND name IN ('trg_defect_history_ai', 'trg_defect_history_ad', 'trg_defect_history_au')").get();
  const hasAllFtsTrg = trgCountRow && Number(trgCountRow.cnt) === 3;
  if (!dhTbl || !hasIdPk || !ftsIsExternal || !hasAllFtsTrg) {
    runMigrationTx(db, 'sp_mig_v4_fts', () => {
      const recreatedTable = rebuildOrCreateDefectHistoryTable(db, dhTbl, hasIdPk);
      db.exec('CREATE INDEX IF NOT EXISTS idx_defect_history_ws ON defect_history(workspace_hash, status);');
      ensureDefectHistoryFtsAndTriggers(db, recreatedTable || !ftsIsExternal);
    });
    clearStmtCache(db);
  }
  ensureMetricsAndFileRiskTables(db);
}

function ensureTwoTierProgramColumns(db) {
  if (!db) return { addedColumns: [] };
  const addedColumns = [];
  const progCols = db.prepare('PRAGMA table_info(programs)').all();
  if (Array.isArray(progCols) && progCols.length > 0) {
    const existingProg = new Set(progCols.map(c => String(c.name || '').toLowerCase()));
    const progAdds = [
      ['program_slug', 'TEXT'],
      ['program_md_path', 'TEXT'],
      ['program_dir', 'TEXT'],
      ['total_waves', 'INTEGER DEFAULT 0']
    ];
    for (const [col, def] of progAdds) {
      if (!existingProg.has(col)) {
        db.exec(`ALTER TABLE programs ADD COLUMN ${col} ${def};`);
        addedColumns.push(`programs.${col}`);
      }
    }
  }
  const waveCols = db.prepare('PRAGMA table_info(waves)').all();
  if (Array.isArray(waveCols) && waveCols.length > 0) {
    const existingWave = new Set(waveCols.map(c => String(c.name || '').toLowerCase()));
    const waveAdds = [['wave_md_path', 'TEXT'], ['phase_label', 'TEXT'], ['summary', 'TEXT']];
    for (const [col, def] of waveAdds) {
      if (!existingWave.has(col)) {
        db.exec(`ALTER TABLE waves ADD COLUMN ${col} ${def};`);
        addedColumns.push(`waves.${col}`);
      }
    }
  }
  if (addedColumns.length > 0) clearStmtCache(db);
  return { addedColumns };
}

module.exports = {
  ensureV3DagStateAndFts,
  ensureWaveScopedSnapshotsAndTriggers,
  ensureReceiptsStatusCheck,
  ensureV4MetricsHotspotsAndExternalFts,
  ensureTwoTierProgramColumns
};
