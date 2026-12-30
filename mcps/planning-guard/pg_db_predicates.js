/**
 * planning-guard v7.0.1 - L1a Schema Predicates & Lightweight DDL (pg_db_predicates.js)
 * Architecture: Acyclic leaf module (imports strictly ./pg_db_core)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const { prep } = require('./pg_db_core');

const CORE_STRICT_TABLES = Object.freeze(['programs', 'waves', 'steps', 'ops', 'step_companions', 'defects']);

function hasWave2Tables(db) {
  try {
    const row = prep(db,
      "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name = 'plan_archives'"
    ).get();
    return Boolean(row && Number(row.cnt) >= 1);
  } catch (err) {
    void err;
    return false;
  }
}

function hasDroppedDeadTablesV7(db) {
  try {
    const row = prep(db,
      "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name IN ('module_invariants', 'ui_baselines')"
    ).get();
    return Boolean(row && Number(row.cnt) === 0);
  } catch (err) {
    void err;
    return false;
  }
}

function hasPendingWaveProgramStateJsonMigration(db) {
  try {
    const tbl = prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_state'").get();
    if (!tbl) return false;
    const row = prep(db, `
      SELECT 1 FROM workspace_state
      WHERE json_valid(state_json) = 1
        AND json_type(state_json, '$.wave_program') IS NOT NULL
      LIMIT 1
    `).get();
    return Boolean(row);
  } catch (err) {
    void err;
    return false;
  }
}

function hasWave3FileHashCacheTable(db) {
  try {
    const row = prep(db,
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
    const row = prep(db,
      "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name IN ('sprint_manifests', 'wave_manifests')"
    ).get();
    return Boolean(row && Number(row.cnt) >= 2);
  } catch (_) {
    return false;
  }
}

function hasHardenedReceiptStepTrigger(db) {
  try {
    const row = prep(db,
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
    const row = prep(db,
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

function hasTableStrict(db, tableName) {
  try {
    const row = prep(db, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName);
    const sql = row && row.sql ? String(row.sql) : '';
    return /\bSTRICT\b/i.test(sql);
  } catch (_) {
    return false;
  }
}

function hasTableStrictWithoutRowid(db, tableName) {
  try {
    const row = prep(db, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName);
    const sql = row && row.sql ? String(row.sql) : '';
    return /\bSTRICT\b/i.test(sql) && /\bWITHOUT\s+ROWID\b/i.test(sql);
  } catch (_) {
    return false;
  }
}

function hasWorkspaceHudVirtualCols(db, requireLatestDdl = true) {
  try {
    const cols = prep(db, 'PRAGMA table_xinfo(workspace_state)').all();
    const hiddenMap = new Map(cols.map(c => [String(c && c.name).toLowerCase(), Number(c && c.hidden)]));
    const allVirtual = ['stage', 'workflow_phase', 'active_feature', 'plan_nonce', 'next_step', 'total_steps', 'completed_steps_count']
      .every(k => hiddenMap.get(k) === 2);
    if (!allVirtual) return false;
    if (!requireLatestDdl) return true;
    const row = prep(db, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspace_state'").get();
    const ddl = row && row.sql ? String(row.sql) : '';
    return ddl.includes('$.completed_steps_count');
  } catch (_) {
    return false;
  }
}

function hasV5EngineTurbo(db) {
  try {
    if (!CORE_STRICT_TABLES.every(t => hasTableStrict(db, t))) return false;
    const tablesOk = ['file_hash_cache', 'workspace_state', 'ir_blobs', 'sprint_manifests', 'wave_manifests']
      .every(t => hasTableStrictWithoutRowid(db, t));
    if (!tablesOk || !hasWorkspaceHudVirtualCols(db)) return false;
    const idxRow = prep(db,
      "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'index' AND name IN ('idx_defects_open_only', 'idx_steps_active_only', 'idx_archives_expiring', 'idx_workspace_state_hud')"
    ).get();
    return Boolean(idxRow && Number(idxRow.cnt) >= 4);
  } catch (_) {
    return false;
  }
}

function hasV5AuditChain(db) {
  try {
    const tbl = prep(db, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'audit_chain'").get();
    if (!tbl || !/\bSTRICT\b/i.test(String(tbl.sql || ''))) return false;
    const idx = prep(db, "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_audit_chain_ws'").get();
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

function hasV6MultiChatLanes(db) {
  try {
    const wl = prep(db, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'workspace_lanes'").get();
    const cl = prep(db, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'conversation_lanes'").get();
    if (!wl || !cl) return false;
    if (!/\bSTRICT\b/i.test(String(wl.sql || '')) || !/\bSTRICT\b/i.test(String(cl.sql || ''))) return false;
    const idx = prep(db,
      "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'index' AND name IN ('idx_workspace_lanes_ws_status', 'idx_conversation_lanes_ws')"
    ).get();
    return Boolean(idx && Number(idx.cnt) >= 2);
  } catch (_) {
    return false;
  }
}

function hasStepBaselinesTable(db) {
  try {
    const tbl = prep(db, "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'step_baselines'").get();
    return Boolean(tbl && /\bSTRICT\b/i.test(String(tbl.sql || '')));
  } catch (tblErr) {
    void tblErr;
    return false;
  }
}

function hasPendingStepBaselineOrRootMigration(db) {
  try {
    const tblSet = new Set(
      prep(db, "SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => String(r.name))
    );
    if (tblSet.has('workspace_state')) {
      const legacyBlob = prep(db, `
        SELECT 1 FROM workspace_state
        WHERE json_valid(state_json) = 1
          AND (
            json_type(state_json, '$.step_file_baselines') IS NOT NULL
            OR json_type(state_json, '$.cplan_file_baselines') IS NOT NULL
          )
        LIMIT 1
      `).get();
      if (legacyBlob) return true;
    }
    const rootTables = ['workspace_state', 'programs', 'job_metrics', 'plan_archives', 'defect_history'];
    for (const tbl of rootTables) {
      if (!tblSet.has(tbl)) continue;
      const upperRow = prep(db, `SELECT 1 FROM ${tbl} WHERE workspace_root GLOB '[A-Z]:[\\\\/]*' LIMIT 1`).get();
      if (upperRow) return true;
    }
    return false;
  } catch (migErr) {
    void migErr;
    return false;
  }
}

function hasV8SessionTables(db) {
  try {
    const row = prep(db, "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name IN ('session_handoffs', 'session_lineage', 'session_health_cache')").get();
    if (!row || Number(row.cnt) < 3) return false;
    return hasTableStrict(db, 'session_handoffs') && hasTableStrict(db, 'session_lineage') && hasTableStrictWithoutRowid(db, 'session_health_cache');
  } catch (v8Err) {
    void v8Err;
    return false;
  }
}

module.exports = {
  CORE_STRICT_TABLES,
  hasWave2Tables,
  hasDroppedDeadTablesV7,
  hasPendingWaveProgramStateJsonMigration,
  hasWave3FileHashCacheTable,
  hasV4ManifestTables,
  hasHardenedReceiptStepTrigger,
  hasReceiptsSyntaxOnlyCheck,
  hasTableStrict,
  hasTableStrictWithoutRowid,
  hasWorkspaceHudVirtualCols,
  hasV5EngineTurbo,
  hasV5AuditChain,
  hasV6MultiChatLanes,
  hasStepBaselinesTable,
  hasPendingStepBaselineOrRootMigration,
  hasV8SessionTables,
  ensureV4FileHashCache,
  ensureV4ManifestTables,
  ensureV5AuditChain
};
