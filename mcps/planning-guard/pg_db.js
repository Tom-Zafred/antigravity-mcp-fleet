/**
 * planning-guard v5.0.0 - L1 SQLite Relational Plan Engine (pg_db.js)
 * Architecture: Flat 8-File Acyclic DAG (L1: imports strictly ./pg_state + Node builtins)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const pgState = require('./pg_state');

const PLANS_DB_SCHEMA_VERSION = 3;
const openConnPool = new Map();
const pooledDbSet = new WeakSet();
let cachedDatabaseSync = undefined;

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

    CREATE TABLE IF NOT EXISTS defect_history (
      defect_id TEXT PRIMARY KEY,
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

    CREATE VIRTUAL TABLE IF NOT EXISTS defect_history_fts USING fts5(
      defect_id UNINDEXED,
      workspace_hash UNINDEXED,
      severity UNINDEXED,
      status UNINDEXED,
      target_file,
      summary,
      resolution,
      tokenize='porter unicode61'
    );

    CREATE INDEX IF NOT EXISTS idx_step_deps_dep ON step_deps(depends_on_step_id);
    CREATE INDEX IF NOT EXISTS idx_defect_history_ws ON defect_history(workspace_hash, status);
    CREATE INDEX IF NOT EXISTS idx_workspace_state_root ON workspace_state(workspace_root);
  `);
}

function ensureSchema(db) {
  db.exec('PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY;');
  const verRow = db.prepare('PRAGMA user_version').get();
  const currentVersion = verRow ? Number(verRow.user_version) : 0;
  if (currentVersion >= PLANS_DB_SCHEMA_VERSION) {
    ensureWaveScopedSnapshotsAndTriggers(db);
    ensureV3DagStateAndFts(db);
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
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_step_deps_dep ON step_deps(depends_on_step_id);
    CREATE INDEX IF NOT EXISTS idx_defect_history_ws ON defect_history(workspace_hash, status);
    PRAGMA user_version = ${PLANS_DB_SCHEMA_VERSION};
    PRAGMA temp_store = MEMORY;
  `);

  ensureWaveScopedSnapshotsAndTriggers(db);
  db.exec('CREATE INDEX IF NOT EXISTS idx_snapshots_step ON op_snapshots(program_id, wave_num, step_num);');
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
    return true;
  } catch (_) {
    return false;
  }
}

function closeAllPlansDbs() {
  let closed = 0;
  for (const [key, db] of Array.from(openConnPool.entries())) {
    openConnPool.delete(key);
    if (db) pooledDbSet.delete(db);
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

  db.prepare(`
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

  db.prepare('DELETE FROM defect_history_fts WHERE defect_id = ?').run(String(rec.defect_id));
  db.prepare(`
    INSERT INTO defect_history_fts (
      defect_id, workspace_hash, severity, status, target_file, summary, resolution
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    String(rec.defect_id),
    wsHash,
    severity,
    status,
    targetFile || '',
    summary,
    resolution || ''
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

function cleanupCompletedJob(workspaceRoot, opts = {}) {
  const dbPath = getPlansDbPath(opts.dbPath);
  if (!dbPath || (!opts.db && !fs.existsSync(dbPath))) {
    return { ok: true, skipped: true, cleanedRows: 0, archivedDefects: 0, walTruncated: false, vacuumed: false, dbPath };
  }
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(dbPath);
  if (!db) {
    return { ok: false, available: false, cleanedRows: 0, archivedDefects: 0, walTruncated: false, vacuumed: false, dbPath };
  }
  try {
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const programId = `PRG-${wsHash}`;
    let cleanedRows = 0;
    let archivedDefects = 0;
    db.exec('BEGIN IMMEDIATE;');
    try {
      const progRow = db.prepare('SELECT workspace_root FROM programs WHERE program_id = ?').get(programId);
      const archWsRoot = (progRow && progRow.workspace_root) || normaliseWorkspaceRoot(workspaceRoot);
      const archNow = new Date().toISOString();
      const defRows = db.prepare('SELECT * FROM defects WHERE program_id = ?').all(programId);
      for (const d of defRows) {
        if (upsertDefectHistoryEntry(db, wsHash, { ...d, workspace_root: archWsRoot }, archNow)) {
          archivedDefects++;
        }
      }

      const countQuery = (tbl) => {
        const row = db.prepare(`SELECT COUNT(*) AS cnt FROM ${tbl} WHERE program_id = ?`).get(programId);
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
      db.prepare('DELETE FROM programs WHERE workspace_hash = ?').run(wsHash);
      const blobDel = db.prepare(`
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
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    db.exec('VACUUM;');
    return { ok: true, skipped: false, cleanedRows, archivedDefects, walTruncated: true, vacuumed: true, dbPath };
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

    db.prepare(`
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
    const row = db.prepare(`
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
    const ftsTbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'defect_history_fts'").get();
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

    const rows = db.prepare(`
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
      JOIN defect_history h ON h.defect_id = defect_history_fts.defect_id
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
    plan: {
      plan_path: opts.planPath || specObj.planPath || null,
      plan_version: '5.0',
      wave_num: opts.waveNum || specObj.waveNum || 1,
      executor_profile: opts.executorProfile || specObj.executorProfile || 'hydrogen',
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

module.exports = {
  PLANS_DB_SCHEMA_VERSION,
  getDatabaseSync,
  getPlansDbPath,
  openPlansDb,
  closePlansDb,
  closeAllPlansDbs,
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
  ingestIrOpsToSqlite
};
