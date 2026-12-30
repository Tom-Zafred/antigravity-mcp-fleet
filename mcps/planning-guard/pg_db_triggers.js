/**
 * planning-guard v7.0.1 - L1a Kernel SQLite Triggers & Integrity Audit (pg_db_triggers.js)
 * Architecture: Acyclic leaf module (imports strictly ./pg_db_core and ./pg_db_predicates)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const { prep } = require('./pg_db_core');
const { hasV4ManifestTables, hasV5AuditChain } = require('./pg_db_predicates');

function ensureStepReceiptTrigger(db, tblSet, trigMap) {
  if (!tblSet.has('steps') || !tblSet.has('receipts')) return;
  const trgSql = trigMap.get('trg_step_require_receipt') || '';
  if (
    trigMap.has('trg_step_require_receipt') &&
    /ERR_KERNEL_RECEIPT_REQUIRED/i.test(trgSql) &&
    /r\.step_id\s*=\s*NEW\.step_id/i.test(trgSql) &&
    !/\br\.step_num\s*=\s*NEW\.step_num\b/i.test(trgSql)
  ) {
    return;
  }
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

function ensureWaveZeroNitTrigger(db, tblSet, trigMap) {
  if (!tblSet.has('waves') || !tblSet.has('defects')) return;
  const waveTrgSql = trigMap.get('trg_wave_zero_nit_xplan') || '';
  if (
    trigMap.has('trg_wave_zero_nit_xplan') &&
    /ERR_KERNEL_OPEN_DEFECTS/i.test(waveTrgSql) &&
    /d\.status\s*=\s*'OPEN'/i.test(waveTrgSql) &&
    /OLD\.status\s*(?:!=|<>)\s*'XPLAN_PASSED'/i.test(waveTrgSql) &&
    !/remediation_pass_count/i.test(waveTrgSql)
  ) {
    return;
  }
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

function ensureReceiptImmutabilityTriggers(db, tblSet, trigMap) {
  if (!tblSet.has('receipts')) return;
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

function buildStepDepCycleTriggerSql(triggerName, eventClause, excludeOld) {
  const selfGuard = excludeOld
    ? 'WHERE NOT (d.step_id = OLD.step_id AND d.depends_on_step_id = OLD.depends_on_step_id)\n                   AND '
    : 'WHERE ';
  return `
    DROP TRIGGER IF EXISTS ${triggerName};
    CREATE TRIGGER ${triggerName}
    ${eventClause} ON step_deps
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
             ${selfGuard}r.depth < 64
               AND INSTR(r.path, ',' || d.depends_on_step_id || ',') = 0
           )
           SELECT 1 FROM reach WHERE node_id = NEW.step_id
         );
    END;
  `;
}

function ensureStepDepsDagTriggers(db, tblSet, trigMap) {
  if (!tblSet.has('steps') || !tblSet.has('step_deps')) return;
  const insCycSql = trigMap.get('trg_step_deps_no_cycle') || '';
  if (
    !trigMap.has('trg_step_deps_no_cycle') ||
    !/ERR_KERNEL_DAG_CYCLE/i.test(insCycSql) ||
    !/WITH\s+RECURSIVE/i.test(insCycSql) ||
    !/BEFORE\s+INSERT\s+ON\s+step_deps/i.test(insCycSql)
  ) {
    db.exec(buildStepDepCycleTriggerSql('trg_step_deps_no_cycle', 'BEFORE INSERT', false));
  }
  const updCycSql = trigMap.get('trg_step_deps_no_update_cycle') || '';
  if (
    !trigMap.has('trg_step_deps_no_update_cycle') ||
    !/ERR_KERNEL_DAG_CYCLE/i.test(updCycSql) ||
    !/WITH\s+RECURSIVE/i.test(updCycSql) ||
    !/BEFORE\s+UPDATE\s+ON\s+step_deps/i.test(updCycSql)
  ) {
    db.exec(buildStepDepCycleTriggerSql('trg_step_deps_no_update_cycle', 'BEFORE UPDATE', true));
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

function ensureAuditChainTriggers(db, tblSet, trigMap) {
  if (!tblSet.has('audit_chain')) return;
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

function ensureAllKernelTriggers(db) {
  const tblRows = prep(db,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('programs', 'waves', 'steps', 'step_deps', 'defects', 'receipts', 'audit_chain')"
  ).all();
  const tblSet = new Set(tblRows.map(r => String(r.name)));
  const trigRows = prep(db, "SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").all();
  const trigMap = new Map();
  for (const r of trigRows) {
    if (r && r.name) trigMap.set(String(r.name), String(r.sql || ''));
  }
  ensureStepReceiptTrigger(db, tblSet, trigMap);
  ensureWaveZeroNitTrigger(db, tblSet, trigMap);
  ensureReceiptImmutabilityTriggers(db, tblSet, trigMap);
  ensureStepDepsDagTriggers(db, tblSet, trigMap);
  ensureAuditChainTriggers(db, tblSet, trigMap);
}

function buildKernelTriggerChecks(manifestsReady, isV5Kernel) {
  const checks = [
    {
      name: 'trg_step_require_receipt',
      validate: (sql) => /ERR_KERNEL_RECEIPT_REQUIRED/i.test(sql) && /r\.step_id\s*=\s*NEW\.step_id/i.test(sql) && !/\br\.step_num\s*=\s*NEW\.step_num\b/i.test(sql)
    },
    {
      name: 'trg_wave_zero_nit_xplan',
      validate: (sql) => /ERR_KERNEL_OPEN_DEFECTS/i.test(sql) && /d\.status\s*=\s*'OPEN'/i.test(sql) && !/remediation_pass_count/i.test(sql)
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
  return checks;
}

function inspectKernelTriggersOnDb(db) {
  if (!db) {
    return { ok: true, available: false, intact: true, missing: [], altered: [] };
  }
  try {
    const coreTbl = prep(db,
      "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name IN ('programs', 'steps', 'receipts')"
    ).get();
    if (!coreTbl || Number(coreTbl.cnt) === 0) {
      return { ok: true, available: true, intact: true, uninitialized: true, missing: [], altered: [] };
    }
    const trigRows = prep(db, "SELECT name, sql FROM sqlite_master WHERE type = 'trigger'").all();
    const trigMap = new Map();
    for (const r of trigRows) {
      if (r && r.name) trigMap.set(String(r.name), String(r.sql || ''));
    }
    const manifestsReady = hasV4ManifestTables(db);
    const verRow = prep(db, 'PRAGMA user_version').get();
    const dbVer = verRow ? Number(verRow.user_version) : 0;
    const checks = buildKernelTriggerChecks(manifestsReady, dbVer >= 5 || hasV5AuditChain(db));
    const missing = [];
    const altered = [];
    for (const chk of checks) {
      if (!trigMap.has(chk.name)) {
        missing.push(chk.name);
      } else if (!chk.validate(trigMap.get(chk.name))) {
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
  }
}

module.exports = {
  ensureStepReceiptTrigger,
  ensureWaveZeroNitTrigger,
  ensureReceiptImmutabilityTriggers,
  ensureStepDepsDagTriggers,
  ensureAuditChainTriggers,
  ensureAllKernelTriggers,
  inspectKernelTriggersOnDb
};
