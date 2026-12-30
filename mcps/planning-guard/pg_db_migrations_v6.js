/**
 * planning-guard v7.0.1 - L1b v5/v6/v7 Turbo & Helium Profile Migrations (pg_db_migrations_v6.js)
 * Architecture: Acyclic module (imports strictly ./pg_db_core, ./pg_db_predicates, ./pg_db_triggers, ./pg_db_schema, ./pg_db_migrations_v5)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const { clearStmtCache, prep, runFkOffTransaction } = require('./pg_db_core');
const {
  hasTableStrict,
  hasTableStrictWithoutRowid,
  hasWorkspaceHudVirtualCols,
  hasV5EngineTurbo
} = require('./pg_db_predicates');
const { ensureAllKernelTriggers } = require('./pg_db_triggers');
const { buildWorkspaceStateV5Ddl } = require('./pg_db_schema');
const { buildCoreStrictRebuildSpecs } = require('./pg_db_migrations_v5');

function buildAuxiliaryStrictSpecs() {
  return [
    {
      name: 'file_hash_cache',
      cols: ['file_path', 'workspace_hash', 'size_bytes', 'mtime_ms', 'sha256_16', 'updated_at'],
      ddl: (t) => `CREATE TABLE ${t} (file_path TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, size_bytes INTEGER NOT NULL, mtime_ms REAL NOT NULL, sha256_16 TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT, WITHOUT ROWID`,
      postIndexSql: 'CREATE INDEX IF NOT EXISTS idx_file_hash_cache_ws ON file_hash_cache(workspace_hash, updated_at DESC);'
    },
    {
      name: 'ir_blobs',
      cols: ['blob_hash', 'encoding', 'raw_bytes', 'payload', 'created_at'],
      ddl: (t) => `CREATE TABLE ${t} (blob_hash TEXT PRIMARY KEY, encoding TEXT NOT NULL DEFAULT 'zlib' CHECK (encoding IN ('zlib', 'raw')), raw_bytes INTEGER NOT NULL, payload BLOB NOT NULL, created_at TEXT NOT NULL) STRICT, WITHOUT ROWID`,
      postIndexSql: ''
    },
    {
      name: 'sprint_manifests',
      cols: ['workspace_hash', 'workspace_root', 'feature', 'plan_nonce', 'manifest_json', 'updated_at'],
      ddl: (t) => `CREATE TABLE ${t} (workspace_hash TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, feature TEXT, plan_nonce TEXT, manifest_json TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT, WITHOUT ROWID`,
      postIndexSql: 'CREATE INDEX IF NOT EXISTS idx_sprint_manifests_root ON sprint_manifests(workspace_root);'
    },
    {
      name: 'wave_manifests',
      cols: ['workspace_hash', 'wave_num', 'workspace_root', 'plan_nonce', 'xplan_verdict', 'manifest_json', 'archived_at'],
      ddl: (t) => `CREATE TABLE ${t} (workspace_hash TEXT NOT NULL, wave_num INTEGER NOT NULL, workspace_root TEXT NOT NULL, plan_nonce TEXT, xplan_verdict TEXT, manifest_json TEXT NOT NULL, archived_at TEXT NOT NULL, PRIMARY KEY (workspace_hash, wave_num)) STRICT, WITHOUT ROWID`,
      postIndexSql: 'CREATE INDEX IF NOT EXISTS idx_wave_manifests_ws ON wave_manifests(workspace_hash, wave_num);'
    }
  ];
}

function rebuildCoreStrictTables(db) {
  const coreRebuildSpecs = buildCoreStrictRebuildSpecs();
  const needsRebuild = coreRebuildSpecs.some((spec) => {
    const tblExists = prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(spec.name);
    return Boolean(tblExists && !hasTableStrict(db, spec.name));
  });
  if (needsRebuild) {
    db.exec(`
      DROP TRIGGER IF EXISTS trg_step_require_receipt;
      DROP TRIGGER IF EXISTS trg_wave_zero_nit_xplan;
      DROP TRIGGER IF EXISTS trg_receipts_step_immutable;
      DROP TRIGGER IF EXISTS trg_receipts_no_delete;
    `);
  }
  for (const spec of coreRebuildSpecs) {
    const tblExists = prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(spec.name);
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
}

function rebuildAuxiliaryStrictTables(db) {
  for (const spec of buildAuxiliaryStrictSpecs()) {
    const tblExists = prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(spec.name);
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
}

function rebuildWorkspaceStateHudTable(db) {
  const wsExists = prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_state'").get();
  if (!wsExists) {
    db.exec(`
      ${buildWorkspaceStateV5Ddl('workspace_state')};
      CREATE INDEX IF NOT EXISTS idx_workspace_state_root ON workspace_state(workspace_root);
    `);
    return;
  }
  if (hasTableStrictWithoutRowid(db, 'workspace_state') && hasWorkspaceHudVirtualCols(db)) return;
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

function ensureV5EngineTurboAndMigrations(db) {
  if (hasV5EngineTurbo(db)) return;
  runFkOffTransaction(db, () => {
    rebuildCoreStrictTables(db);
    rebuildAuxiliaryStrictTables(db);
    rebuildWorkspaceStateHudTable(db);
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
    clearStmtCache(db);
  });
}

function buildHeliumProgramsTargetSpec() {
  return {
    name: 'programs',
    token: "'helium_xhigh'",
    ddl: (t) => `
      CREATE TABLE ${t} (
        program_id TEXT PRIMARY KEY,
        workspace_hash TEXT NOT NULL UNIQUE,
        workspace_root TEXT NOT NULL,
        feature TEXT NOT NULL,
        plan_path TEXT, plan_view_path TEXT, plan_nonce TEXT,
        plan_version TEXT DEFAULT '4.2',
        executor_profile TEXT DEFAULT 'helium' CHECK (executor_profile IN ('helium', 'helium_high', 'helium_xhigh', 'hydrogen', 'neon_high')),
        working_tree_hash TEXT,
        workflow_phase TEXT DEFAULT 'PLAN_LOCKED' CHECK (workflow_phase IN ('DISCUSSION', 'PLAN_LOCKED', 'CCPLAN_PASSED', 'AWAITING_APPROVAL', 'EXECUTING', 'STEP_FAILED', 'ROLLED_BACK', 'CROSS_FAMILY_PAUSE', 'AWAITING_XPLAN', 'XPLAN_REMEDIATE', 'XPLAN_PASSED', 'FAILED')),
        active_wave INTEGER DEFAULT 1,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      ) STRICT`
  };
}

function buildHeliumProfileTargetSpecs() {
  return [
    buildHeliumProgramsTargetSpec(),
    {
      name: 'workspace_defaults',
      token: "'helium_xhigh'",
      ddl: (t) => `
        CREATE TABLE ${t} (
          workspace_hash TEXT PRIMARY KEY, workspace_root TEXT NOT NULL,
          default_hygiene_json TEXT, default_sweep_json TEXT, default_complete_json TEXT,
          default_verify_timeout_ms INTEGER NOT NULL DEFAULT 60000 CHECK (default_verify_timeout_ms BETWEEN 5000 AND 240000),
          default_executor_profile TEXT NOT NULL DEFAULT 'helium' CHECK (default_executor_profile IN ('helium', 'helium_high', 'helium_xhigh', 'hydrogen', 'neon_high')),
          extras_json TEXT, updated_at TEXT NOT NULL
        ) STRICT`
    },
    {
      name: 'plan_drafts',
      token: "'helium_xhigh'",
      ddl: (t) => `
        CREATE TABLE ${t} (
          workspace_hash TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, draft_id TEXT NOT NULL,
          feature TEXT NOT NULL, wave_num INTEGER NOT NULL DEFAULT 1,
          executor_profile TEXT NOT NULL DEFAULT 'helium' CHECK (executor_profile IN ('helium', 'helium_high', 'helium_xhigh', 'hydrogen', 'neon_high')),
          wave_program_json TEXT, blind_spots_json TEXT, workspace_defaults_json TEXT,
          step_deps_json TEXT, steps_json TEXT NOT NULL, ir_ops_json TEXT NOT NULL,
          compiled_patches_json TEXT, meta_json TEXT,
          chunk_count INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
        ) STRICT`
    },
    {
      name: 'steps',
      token: "'HELIUM_HIGH'",
      ddl: (t) => `
        CREATE TABLE ${t} (
          step_id TEXT PRIMARY KEY,
          wave_id TEXT NOT NULL REFERENCES waves(wave_id) ON DELETE CASCADE,
          program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
          step_num INTEGER NOT NULL, title TEXT NOT NULL,
          model_tier TEXT NOT NULL DEFAULT 'HELIUM_HIGH' CHECK (model_tier IN ('HELIUM', 'HELIUM_HIGH', 'HELIUM_XHIGH', 'HYDROGEN', 'NEON', 'HYDROGEN_HIGH', 'HYDROGEN_XHIGH', 'NEON_HIGH', 'NEON_XHIGH')),
          status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'IN_PROGRESS', 'COMPLETED', 'FAILED', 'SKIPPED')),
          require_receipt INTEGER NOT NULL DEFAULT 0 CHECK (require_receipt IN (0, 1)),
          tree_hash_after TEXT, verify_cmd TEXT, fast_verify_cmd TEXT,
          contract_text TEXT, assert_text TEXT, probe_text TEXT, hygiene_text TEXT,
          sweep_text TEXT, complete_flags_json TEXT, cmds_json TEXT, post_checks_json TEXT,
          is_stale INTEGER NOT NULL DEFAULT 0 CHECK (is_stale IN (0, 1)),
          stale_reason TEXT, summary TEXT, completed_at TEXT,
          UNIQUE(wave_id, step_num)
        ) STRICT`
    }
  ];
}

function rebuildHeliumTargetTable(db, target) {
  const idxRows = prep(db, "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL").all(target.name);
  const cols = db.prepare(`PRAGMA table_info(${target.name})`).all().map((c) => c.name);
  const tmpName = `${target.name}__helium_mig_tmp`;
  db.exec(`DROP TABLE IF EXISTS ${tmpName};`);
  db.exec(`${target.ddl(tmpName)};`);
  const targetSet = new Set(db.prepare(`PRAGMA table_info(${tmpName})`).all().map((c) => c.name));
  const copyCols = cols.filter((c) => targetSet.has(c));
  if (copyCols.length > 0) {
    const list = copyCols.map((c) => `"${c}"`).join(', ');
    const selectList = copyCols.map((c) => (
      target.name === 'programs' && c === 'workflow_phase'
        ? `CASE WHEN UPPER(CAST("workflow_phase" AS TEXT)) = 'SELF_HEAL_RETRY' THEN 'STEP_FAILED' ELSE "workflow_phase" END`
        : `"${c}"`
    )).join(', ');
    db.exec(`INSERT INTO ${tmpName} (${list}) SELECT ${selectList} FROM ${target.name};`);
  }
  db.exec(`DROP TABLE ${target.name};`);
  db.exec(`ALTER TABLE ${tmpName} RENAME TO ${target.name};`);
  for (const ir of idxRows) {
    if (ir && ir.sql) {
      try { db.exec(`${ir.sql};`); } catch (idxErr) { void idxErr; }
    }
  }
}

function ensureHeliumExecutorProfileMigration(db) {
  if (!db) return { migrated: [] };
  const migrated = [];
  const pending = buildHeliumProfileTargetSpecs().filter((t) => {
    try {
      const row = prep(db, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(t.name);
      return Boolean(row && row.sql && !String(row.sql).includes(t.token));
    } catch (chkErr) {
      void chkErr;
      return false;
    }
  });
  if (pending.length === 0) return { migrated };
  runFkOffTransaction(db, () => {
    const savedTriggers = prep(db, "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND sql IS NOT NULL").all();
    for (const tr of savedTriggers) {
      if (tr && tr.name) {
        try { db.exec(`DROP TRIGGER IF EXISTS "${String(tr.name).replace(/"/g, '""')}";`); } catch (dropErr) { void dropErr; }
      }
    }
    for (const t of pending) {
      rebuildHeliumTargetTable(db, t);
      migrated.push(t.name);
    }
    for (const tr of savedTriggers) {
      if (tr && tr.sql) {
        try { db.exec(`${tr.sql};`); } catch (reErr) { void reErr; }
      }
    }
    ensureAllKernelTriggers(db);
    const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
    if (fkViolations.length > 0) {
      throw new Error(`ERR_HELIUM_MIGRATION_FK_CHECK: ${JSON.stringify(fkViolations.slice(0, 3))}`);
    }
    clearStmtCache(db);
  });
  return { migrated };
}

module.exports = {
  ensureV5EngineTurboAndMigrations,
  ensureHeliumExecutorProfileMigration
};
