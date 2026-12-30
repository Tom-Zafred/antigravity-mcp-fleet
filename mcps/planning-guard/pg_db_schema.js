/**
 * planning-guard v7.0.1 - L1b Base Schema DDL Builders (pg_db_schema.js)
 * Architecture: Acyclic module (imports strictly ./pg_db_core)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const { addColumnIfMissing } = require('./pg_db_core');

function ensureCoreProgramTables(db) {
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
      executor_profile TEXT DEFAULT 'helium' CHECK (executor_profile IN ('helium', 'helium_high', 'helium_xhigh', 'hydrogen', 'neon_high')),
      working_tree_hash TEXT,
      workflow_phase TEXT DEFAULT 'PLAN_LOCKED' CHECK (workflow_phase IN ('DISCUSSION', 'PLAN_LOCKED', 'CCPLAN_PASSED', 'AWAITING_APPROVAL', 'EXECUTING', 'STEP_FAILED', 'ROLLED_BACK', 'CROSS_FAMILY_PAUSE', 'AWAITING_XPLAN', 'XPLAN_REMEDIATE', 'XPLAN_PASSED', 'FAILED')),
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
      model_tier TEXT NOT NULL DEFAULT 'HELIUM_HIGH' CHECK (model_tier IN ('HELIUM', 'HELIUM_HIGH', 'HELIUM_XHIGH', 'HYDROGEN', 'NEON', 'HYDROGEN_HIGH', 'HYDROGEN_XHIGH', 'NEON_HIGH', 'NEON_XHIGH')),
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'IN_PROGRESS', 'COMPLETED', 'FAILED', 'SKIPPED')),
      require_receipt INTEGER NOT NULL DEFAULT 0 CHECK (require_receipt IN (0, 1)),
      tree_hash_after TEXT, verify_cmd TEXT, fast_verify_cmd TEXT,
      contract_text TEXT, assert_text TEXT, probe_text TEXT, hygiene_text TEXT,
      sweep_text TEXT, complete_flags_json TEXT,
      is_stale INTEGER NOT NULL DEFAULT 0 CHECK (is_stale IN (0, 1)),
      stale_reason TEXT, summary TEXT, completed_at TEXT,
      UNIQUE(wave_id, step_num)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ops (
      op_id TEXT PRIMARY KEY,
      step_id TEXT NOT NULL REFERENCES steps(step_id) ON DELETE CASCADE,
      program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
      op_code TEXT NOT NULL,
      verb TEXT NOT NULL CHECK (verb IN ('EDIT', 'WRITE', 'CREATE', 'DELETE')),
      target_file TEXT NOT NULL,
      start_line INTEGER, end_line INTEGER,
      anchor_text TEXT, spec_text TEXT, expected_sha256 TEXT, patch_blob_hash TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'IN_PROGRESS', 'COMPLETED', 'FAILED', 'SKIPPED'))
    ) STRICT;
  `);
}

function ensureCoreSupportTables(db) {
  db.exec(`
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
      wave_num INTEGER, step_num INTEGER, target_file TEXT,
      summary TEXT NOT NULL, source TEXT DEFAULT 'planning-guard',
      remediation_op_id TEXT REFERENCES ops(op_id) ON DELETE SET NULL,
      resolution TEXT, created_at TEXT NOT NULL, resolved_at TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS receipts (
      receipt_id TEXT PRIMARY KEY,
      program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
      step_id TEXT REFERENCES steps(step_id) ON DELETE SET NULL,
      step_num INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('VERIFIED_PASS', 'VERIFIED_FAIL', 'PASS', 'FAIL', 'FAILED', 'SYNTAX_ONLY', 'PARTIAL', 'SKIPPED', 'ERROR')),
      command TEXT, passed_count INTEGER DEFAULT 0, failed_count INTEGER DEFAULT 0,
      working_tree_hash TEXT, receipt_sig TEXT, created_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ir_blobs (
      blob_hash TEXT PRIMARY KEY,
      encoding TEXT NOT NULL DEFAULT 'zlib' CHECK (encoding IN ('zlib', 'raw')),
      raw_bytes INTEGER NOT NULL, payload BLOB NOT NULL, created_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS op_snapshots (
      snapshot_id TEXT PRIMARY KEY,
      program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
      wave_num INTEGER NOT NULL DEFAULT 1,
      step_id TEXT REFERENCES steps(step_id) ON DELETE CASCADE,
      step_num INTEGER NOT NULL, target_file TEXT NOT NULL,
      existed INTEGER NOT NULL CHECK (existed IN (0, 1)),
      content_sha256 TEXT,
      blob_hash TEXT REFERENCES ir_blobs(blob_hash) ON DELETE SET NULL,
      captured_at TEXT NOT NULL,
      UNIQUE(program_id, wave_num, step_num, target_file)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS slice_cache (
      cache_key TEXT PRIMARY KEY,
      program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
      session_key TEXT NOT NULL, target_file TEXT,
      start_line INTEGER, end_line INTEGER, slice_hash TEXT, sent_at TEXT NOT NULL
    ) STRICT;
  `);
  addColumnIfMissing(db, 'steps', 'require_receipt', 'INTEGER NOT NULL DEFAULT 0 CHECK (require_receipt IN (0, 1))');
  addColumnIfMissing(db, 'steps', 'tree_hash_after', 'TEXT');
  addColumnIfMissing(db, 'ops', 'expected_sha256', 'TEXT');
  addColumnIfMissing(db, 'ops', 'patch_blob_hash', 'TEXT');
}

function ensureCoreIndexesAndBaseTriggers(db) {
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
}

function ensureCoreBaseTablesDdl(db) {
  ensureCoreProgramTables(db);
  ensureCoreSupportTables(db);
  ensureCoreIndexesAndBaseTriggers(db);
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
      executor_profile TEXT DEFAULT 'helium',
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

    CREATE INDEX IF NOT EXISTS idx_plan_archives_lookup
      ON plan_archives(workspace_hash, collection_name, retention_mode, archived_at DESC);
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
      default_executor_profile TEXT NOT NULL DEFAULT 'helium' CHECK (default_executor_profile IN ('helium', 'helium_high', 'helium_xhigh', 'hydrogen', 'neon_high')),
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
      executor_profile TEXT NOT NULL DEFAULT 'helium' CHECK (executor_profile IN ('helium', 'helium_high', 'helium_xhigh', 'hydrogen', 'neon_high')),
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
    addColumnIfMissing(db, 'steps', 'post_checks_json', 'TEXT');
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

module.exports = {
  ensureCoreProgramTables,
  ensureCoreSupportTables,
  ensureCoreIndexesAndBaseTriggers,
  ensureCoreBaseTablesDdl,
  ensureV4ArchivesInvariantsAndBaselines,
  ensureV5SqliteNativePlanningTables,
  buildWorkspaceStateV5Ddl
};
