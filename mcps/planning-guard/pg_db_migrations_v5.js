/**
 * planning-guard v7.0.1 - L1b v5/v6 Strict Rebuild Specs & Baseline Migration (pg_db_migrations_v5.js)
 * Architecture: Acyclic module (imports strictly ./pg_db_core)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const { prep, saveStepBaselinesToSqlite } = require('./pg_db_core');

function buildProgramsStrictSpec() {
  return {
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
      { name: 'executor_profile', expr: (c) => c.has('executor_profile') ? "CASE WHEN LOWER(COALESCE(CAST(executor_profile AS TEXT), 'helium')) IN ('neon_high', 'hydrogen', 'helium', 'helium_high', 'helium_xhigh') THEN LOWER(COALESCE(CAST(executor_profile AS TEXT), 'helium')) ELSE 'helium' END" : "'helium'" },
      { name: 'working_tree_hash', expr: (c) => c.has('working_tree_hash') ? 'CAST(working_tree_hash AS TEXT)' : 'NULL' },
      { name: 'workflow_phase', expr: (c) => c.has('workflow_phase') ? "CASE WHEN UPPER(CAST(workflow_phase AS TEXT)) IN ('DISCUSSION','PLAN_LOCKED','CCPLAN_PASSED','AWAITING_APPROVAL','EXECUTING','STEP_FAILED','ROLLED_BACK','CROSS_FAMILY_PAUSE','AWAITING_XPLAN','XPLAN_REMEDIATE','XPLAN_PASSED','FAILED') THEN UPPER(CAST(workflow_phase AS TEXT)) ELSE 'PLAN_LOCKED' END" : "'PLAN_LOCKED'" },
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
        plan_path TEXT, plan_view_path TEXT, plan_nonce TEXT,
        plan_version TEXT DEFAULT '4.2',
        executor_profile TEXT DEFAULT 'helium' CHECK (executor_profile IN ('helium', 'helium_high', 'helium_xhigh', 'hydrogen', 'neon_high')),
        working_tree_hash TEXT,
        workflow_phase TEXT DEFAULT 'PLAN_LOCKED' CHECK (workflow_phase IN ('DISCUSSION', 'PLAN_LOCKED', 'CCPLAN_PASSED', 'AWAITING_APPROVAL', 'EXECUTING', 'STEP_FAILED', 'ROLLED_BACK', 'CROSS_FAMILY_PAUSE', 'AWAITING_XPLAN', 'XPLAN_REMEDIATE', 'XPLAN_PASSED', 'FAILED')),
        active_wave INTEGER DEFAULT 1,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      ) STRICT
    `,
    postIndexSql: ''
  };
}

function buildWavesStrictSpec() {
  return {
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
        plan_path TEXT, plan_nonce TEXT, conversation_id TEXT, updated_at TEXT NOT NULL,
        UNIQUE(program_id, wave_num)
      ) STRICT
    `,
    postIndexSql: 'CREATE INDEX IF NOT EXISTS idx_waves_program ON waves(program_id, wave_num);'
  };
}

function buildStepsStrictSpec() {
  return {
    name: 'steps',
    colSpecs: [
      { name: 'step_id', expr: () => 'CAST(step_id AS TEXT)' },
      { name: 'wave_id', expr: () => 'CAST(wave_id AS TEXT)' },
      { name: 'program_id', expr: () => 'CAST(program_id AS TEXT)' },
      { name: 'step_num', expr: () => 'CAST(COALESCE(step_num, 1) AS INTEGER)' },
      { name: 'title', expr: (c) => c.has('title') ? "COALESCE(CAST(title AS TEXT), 'Step')" : "'Step'" },
      { name: 'model_tier', expr: (c) => c.has('model_tier') ? "CASE WHEN UPPER(COALESCE(CAST(model_tier AS TEXT), 'HELIUM_HIGH')) IN ('HELIUM','HELIUM_HIGH','HELIUM_XHIGH','HYDROGEN','NEON','HYDROGEN_HIGH','HYDROGEN_XHIGH','NEON_HIGH','NEON_XHIGH') THEN UPPER(CAST(model_tier AS TEXT)) ELSE 'HELIUM_HIGH' END" : "'HELIUM_HIGH'" },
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
      { name: 'post_checks_json', expr: (c) => c.has('post_checks_json') ? 'CAST(post_checks_json AS TEXT)' : 'NULL' },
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
      ) STRICT
    `,
    postIndexSql: 'CREATE INDEX IF NOT EXISTS idx_steps_wave ON steps(wave_id, step_num);'
  };
}

function buildOpsStrictSpec() {
  return {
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
        start_line INTEGER, end_line INTEGER,
        anchor_text TEXT, spec_text TEXT, expected_sha256 TEXT, patch_blob_hash TEXT,
        status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'IN_PROGRESS', 'COMPLETED', 'FAILED', 'SKIPPED'))
      ) STRICT
    `,
    postIndexSql: 'CREATE INDEX IF NOT EXISTS idx_ops_step ON ops(step_id);'
  };
}

function buildStepCompanionsStrictSpec() {
  return {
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
  };
}

function buildDefectsStrictSpec() {
  return {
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
        wave_num INTEGER, step_num INTEGER, target_file TEXT,
        summary TEXT NOT NULL, source TEXT DEFAULT 'planning-guard',
        remediation_op_id TEXT REFERENCES ops(op_id) ON DELETE SET NULL,
        resolution TEXT, created_at TEXT NOT NULL, resolved_at TEXT
      ) STRICT
    `,
    postIndexSql: 'CREATE INDEX IF NOT EXISTS idx_defects_ws_status ON defects(workspace_hash, status);'
  };
}

function buildCoreStrictRebuildSpecs() {
  return [
    buildProgramsStrictSpec(),
    buildWavesStrictSpec(),
    buildStepsStrictSpec(),
    buildOpsStrictSpec(),
    buildStepCompanionsStrictSpec(),
    buildDefectsStrictSpec()
  ];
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

function ensureStepBaselinesAndCanonicaliseRoots(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS step_baselines (
      workspace_hash TEXT NOT NULL,
      bucket TEXT NOT NULL CHECK (bucket IN ('step', 'cplan')),
      step_num INTEGER NOT NULL,
      rel_path TEXT NOT NULL,
      baseline_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (workspace_hash, bucket, step_num, rel_path)
    ) STRICT;
  `);
  const tblSet = new Set(prep(db, "SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => String(r.name)));
  if (tblSet.has('workspace_state')) {
    let legacyRows = [];
    try {
      legacyRows = prep(db, `
        SELECT workspace_hash, state_json, updated_at FROM workspace_state
        WHERE json_valid(state_json) = 1
          AND (json_type(state_json, '$.step_file_baselines') IS NOT NULL
            OR json_type(state_json, '$.cplan_file_baselines') IS NOT NULL)
      `).all();
    } catch (legErr) {
      void legErr;
      legacyRows = [];
    }
    const updState = prep(db, 'UPDATE workspace_state SET state_json = ? WHERE workspace_hash = ?');
    for (const row of legacyRows) {
      try {
        const parsed = JSON.parse(row.state_json);
        if (!parsed || typeof parsed !== 'object') continue;
        const hasStep = Object.prototype.hasOwnProperty.call(parsed, 'step_file_baselines');
        const hasCplan = Object.prototype.hasOwnProperty.call(parsed, 'cplan_file_baselines');
        if (!hasStep && !hasCplan) continue;
        saveStepBaselinesToSqlite(
          db,
          row.workspace_hash,
          hasStep ? (parsed.step_file_baselines || {}) : undefined,
          hasCplan ? (parsed.cplan_file_baselines || {}) : undefined,
          row.updated_at || new Date().toISOString()
        );
        delete parsed.step_file_baselines;
        delete parsed.cplan_file_baselines;
        updState.run(JSON.stringify(parsed), row.workspace_hash);
      } catch (rowErr) { void rowErr; }
    }
  }
  const rootTables = ['workspace_state', 'programs', 'job_metrics', 'plan_archives', 'defect_history'];
  for (const tbl of rootTables) {
    if (!tblSet.has(tbl)) continue;
    try {
      prep(db, `
        UPDATE ${tbl}
        SET workspace_root = LOWER(SUBSTR(workspace_root, 1, 1)) || REPLACE(SUBSTR(workspace_root, 2), '\\', '/')
        WHERE workspace_root GLOB '[A-Z]:[\\\\/]*'
      `).run();
    } catch (updErr) { void updErr; }
  }
}

module.exports = {
  buildCoreStrictRebuildSpecs,
  ensureV6MultiChatLanes,
  ensureStepBaselinesAndCanonicaliseRoots
};
