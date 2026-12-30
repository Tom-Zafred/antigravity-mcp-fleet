'use strict';

/**
 * plans_db_contract.js
 * Pure L0 zero-dependency plans.db WAL read-view, path/hash/lane normalisation,
 * and schema contract shared across planning-guard, session-guard, and workbench-guard.
 *
 * Strict invariants:
 *   - Pure Node.js built-ins only (zero external runtime dependencies).
 *   - Read-only opens strictly use { readOnly: true } + PRAGMA busy_timeout = 2000 + PRAGMA query_only = ON.
 *   - Zero WAL mutation on read-only opens.
 *   - Pure 7-bit ASCII, LF line endings, no BOM.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const PLANS_DB_CONTRACT_VERSION = '1.0.0';

const PLANS_DB_TABLES = Object.freeze({
  WORKSPACE_STATE: 'workspace_state',
  PROGRAMS: 'programs',
  WAVES: 'waves',
  STEPS: 'steps',
  OPS: 'ops',
  STEP_COMPANIONS: 'step_companions',
  STEP_DEPS: 'step_deps',
  STEP_BASELINES: 'step_baselines',
  DEFECTS: 'defects',
  DEFECT_HISTORY: 'defect_history',
  RECEIPTS: 'receipts',
  IR_BLOBS: 'ir_blobs',
  OP_SNAPSHOTS: 'op_snapshots',
  SLICE_CACHE: 'slice_cache',
  JOB_METRICS: 'job_metrics',
  FILE_RISK_STATS: 'file_risk_stats',
  FILE_HASH_CACHE: 'file_hash_cache',
  SPRINT_MANIFESTS: 'sprint_manifests',
  WAVE_MANIFESTS: 'wave_manifests',
  AUDIT_CHAIN: 'audit_chain',
  PLAN_ARCHIVES: 'plan_archives',
  WORKSPACE_DEFAULTS: 'workspace_defaults',
  VERIFY_TIMINGS: 'verify_timings',
  PLAN_DRAFTS: 'plan_drafts',
  WORKSPACE_LANES: 'workspace_lanes',
  CONVERSATION_LANES: 'conversation_lanes',
  SESSION_HANDOFFS: 'session_handoffs',
  SESSION_LINEAGE: 'session_lineage',
  SESSION_HEALTH_CACHE: 'session_health_cache',
});

const WAVE_KPI_COLUMNS = Object.freeze([
  Object.freeze({ name: 'turn1_tokens', type: 'INTEGER', ddl: 'INTEGER NOT NULL DEFAULT 0', defaultValue: 0 }),
  Object.freeze({ name: 'tokens_total', type: 'INTEGER', ddl: 'INTEGER NOT NULL DEFAULT 0', defaultValue: 0 }),
  Object.freeze({ name: 'tokens_per_step', type: 'REAL', ddl: 'REAL NOT NULL DEFAULT 0', defaultValue: 0 }),
  Object.freeze({ name: 'self_heal_count', type: 'INTEGER', ddl: 'INTEGER NOT NULL DEFAULT 0', defaultValue: 0 }),
  Object.freeze({ name: 'phase_transitions', type: 'INTEGER', ddl: 'INTEGER NOT NULL DEFAULT 0', defaultValue: 0 }),
  Object.freeze({ name: 'plan_bytes', type: 'INTEGER', ddl: 'INTEGER NOT NULL DEFAULT 0', defaultValue: 0 }),
  Object.freeze({ name: 'verify_ms_total', type: 'INTEGER', ddl: 'INTEGER NOT NULL DEFAULT 0', defaultValue: 0 }),
  Object.freeze({ name: 'xplan_verdict', type: 'TEXT', ddl: 'TEXT', defaultValue: null }),
]);

let cachedDatabaseSync = undefined;
function getNodeDatabaseSync() {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  try {
    const mod = require('node:sqlite');
    cachedDatabaseSync = (mod && typeof mod.DatabaseSync === 'function') ? mod.DatabaseSync : null;
  } catch (_) {
    cachedDatabaseSync = null;
  }
  return cachedDatabaseSync;
}

function normaliseWorkspaceRoot(workspaceRoot) {
  return path.resolve(String(workspaceRoot || '.')).replace(/\\/g, '/').replace(/^[A-Za-z]:\//, (m) => m.toLowerCase());
}

function computeWorkspaceHash(workspaceRoot) {
  if (!workspaceRoot || typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) return '';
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

function computeLanePartitionKey(workspaceRoot, laneIdOrOpts) {
  if (!workspaceRoot) return '';
  const baseHash = computeWorkspaceHash(workspaceRoot);
  if (!baseHash) return '';
  const rawLane = (laneIdOrOpts && typeof laneIdOrOpts === 'object')
    ? (laneIdOrOpts.laneId || laneIdOrOpts.lane_id || laneIdOrOpts.lane || laneIdOrOpts.channel_name)
    : laneIdOrOpts;
  const safeLane = normalizeLaneId(rawLane);
  return safeLane === 'default' ? baseHash : `${baseHash}--${safeLane}`;
}

function resolvePlansDbPath(optsOrPath = {}) {
  if (typeof optsOrPath === 'string') {
    if (optsOrPath.trim()) return path.resolve(optsOrPath.trim());
  }
  const opts = (optsOrPath && typeof optsOrPath === 'object') ? optsOrPath : {};
  const explicitOverride = opts.plansDbPath || opts.dbPath || process.env.PLANNING_GUARD_PLANS_DB;
  if (explicitOverride && String(explicitOverride).trim()) {
    return path.resolve(String(explicitOverride).trim());
  }
  const homeOverride = opts.planningGuardHomeDir || process.env.PLANNING_GUARD_HOME_DIR;
  if (homeOverride && String(homeOverride).trim()) {
    return path.join(path.resolve(String(homeOverride).trim()), 'plans.db');
  }
  const userHome = (opts.userHome !== undefined)
    ? String(opts.userHome || '')
    : (process.env.USERPROFILE || process.env.HOME || '');
  return userHome ? path.join(userHome, '.gemini', 'antigravity', 'planning-guard', 'plans.db') : '';
}

function getPlansDbStatSignature(optsOrPath = {}) {
  try {
    const plansDbPath = resolvePlansDbPath(optsOrPath);
    if (!plansDbPath) return 'no_db_path';
    let dbPart = 'missing';
    if (fs.existsSync(plansDbPath)) {
      const st = fs.statSync(plansDbPath);
      dbPart = `${st.mtimeMs}:${st.size}`;
    }
    const walPath = `${plansDbPath}-wal`;
    let walPart = 'no_wal';
    if (fs.existsSync(walPath)) {
      const wst = fs.statSync(walPath);
      walPart = `${wst.mtimeMs}:${wst.size}`;
    }
    return `${dbPart}|${walPart}`;
  } catch (_) {
    return 'stat_error';
  }
}

function openPlansDbReadOnly(plansDbPath, opts = {}) {
  const targetPath = (typeof plansDbPath === 'string' && plansDbPath.trim())
    ? path.resolve(plansDbPath.trim())
    : resolvePlansDbPath(opts);
  const DatabaseSync = getNodeDatabaseSync();
  if (!DatabaseSync || !targetPath || !fs.existsSync(targetPath)) {
    return null;
  }
  const db = new DatabaseSync(targetPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 2000; PRAGMA query_only = ON;');
  } catch (err) {
    void err; // Best-effort read-only pragmas; connection is already { readOnly: true }
  }
  return db;
}

function sha256FileOrEmpty(filePath) {
  if (!fs.existsSync(filePath)) return 'MISSING';
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function runSelfTest() {
  const assert = require('node:assert');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-plans-db-contract-'));
  let rwDb = null;
  let roDb = null;
  try {
    assert.strictEqual(PLANS_DB_CONTRACT_VERSION, '1.0.0', 'Contract version must be 1.0.0');
    assert.strictEqual(PLANS_DB_TABLES.JOB_METRICS, 'job_metrics', 'PLANS_DB_TABLES.JOB_METRICS must match');
    assert.strictEqual(PLANS_DB_TABLES.STEP_BASELINES, 'step_baselines', 'PLANS_DB_TABLES.STEP_BASELINES must match');
    assert.strictEqual(PLANS_DB_TABLES.MODULE_INVARIANTS, undefined, 'PLANS_DB_TABLES.MODULE_INVARIANTS must be removed in v7');
    assert.strictEqual(PLANS_DB_TABLES.UI_BASELINES, undefined, 'PLANS_DB_TABLES.UI_BASELINES must be removed in v7');
    assert.strictEqual(WAVE_KPI_COLUMNS.length, 8, 'WAVE_KPI_COLUMNS must define 8 KPI columns');

    if (process.platform === 'win32') {
      const upperDrivePath = ['D', ':/Workspace/SampleRepo'].join('');
      const lowerDrivePath = ['d', ':/Workspace/SampleRepo'].join('');
      assert.strictEqual(normaliseWorkspaceRoot(upperDrivePath), lowerDrivePath, 'normaliseWorkspaceRoot must lowercase Windows drive letters');
      assert.strictEqual(normaliseWorkspaceRoot(upperDrivePath), normaliseWorkspaceRoot(lowerDrivePath), 'D:/ and d:/ must produce identical normalised roots');
    }

    const driveRoot = ['X', ':'].join('');
    const sampleWinPath = [driveRoot, 'Workspace', 'SampleRepo'].join('\\');
    const samplePosixPath = [driveRoot.toLowerCase(), 'workspace', 'samplerepo'].join('/');
    const hWin = computeWorkspaceHash(sampleWinPath);
    const hPosix = computeWorkspaceHash(samplePosixPath);
    assert.strictEqual(hWin, hPosix, 'Workspace hash must match across Windows backslashes and POSIX slashes');
    assert.ok(/^[0-9a-f]{16}$/.test(hWin), 'Workspace hash must be 16-char lowercase hex');

    assert.strictEqual(normalizeLaneId(null), 'default', 'Null lane must normalise to default');
    assert.strictEqual(normalizeLaneId('  Wave 5A!  '), 'wave-5a', 'Lane normalisation must slugify safely');
    assert.strictEqual(computeLanePartitionKey(sampleWinPath, 'default'), hWin, 'Default lane partition must equal base hash');
    assert.strictEqual(computeLanePartitionKey(sampleWinPath, 'Wave 5A'), `${hWin}--wave-5a`, 'Named lane partition must append --lane');

    const DatabaseSync = getNodeDatabaseSync();
    assert.ok(DatabaseSync, 'node:sqlite DatabaseSync must be available');
    const dbPath = path.join(tmpDir, 'plans.db');
    rwDb = new DatabaseSync(dbPath);
    rwDb.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    rwDb.exec('CREATE TABLE IF NOT EXISTS workspace_lanes (workspace_hash TEXT NOT NULL, lane_id TEXT NOT NULL, PRIMARY KEY (workspace_hash, lane_id)) STRICT;');
    rwDb.prepare('INSERT INTO workspace_lanes (workspace_hash, lane_id) VALUES (?, ?)').run(hWin, 'default');

    // Keep writerDb open (active WAL mode) while reading via openPlansDbReadOnly
    const walPath = `${dbPath}-wal`;
    const beforeDbSha = sha256FileOrEmpty(dbPath);
    const beforeWalSha = sha256FileOrEmpty(walPath);
    const beforeWalSize = fs.existsSync(walPath) ? fs.statSync(walPath).size : 0;
    assert.ok(beforeWalSize > 0, 'Active WAL writer must produce non-empty -wal file');
    const sigBefore = getPlansDbStatSignature({ plansDbPath: dbPath });
    assert.ok(sigBefore.includes('|') && !sigBefore.startsWith('missing'), 'Stat signature must reflect created plans.db');

    roDb = openPlansDbReadOnly(dbPath);
    assert.ok(roDb, 'openPlansDbReadOnly must open existing plans.db');
    const queryOnlyRow = roDb.prepare('PRAGMA query_only').get();
    assert.strictEqual(Number(queryOnlyRow && queryOnlyRow.query_only), 1, 'PRAGMA query_only must be 1');
    const rows = roDb.prepare('SELECT workspace_hash, lane_id FROM workspace_lanes').all();
    assert.strictEqual(rows.length, 1, 'Read-only open must read active WAL row');
    assert.throws(() => {
      roDb.exec("INSERT INTO workspace_lanes (workspace_hash, lane_id) VALUES ('bad', 'mut')");
    }, 'Read-only handle must reject writes');
    roDb.close();
    roDb = null;

    const afterDbSha = sha256FileOrEmpty(dbPath);
    const afterWalSha = sha256FileOrEmpty(walPath);
    assert.strictEqual(afterDbSha, beforeDbSha, 'Read-only open must preserve main .db bytes');
    assert.strictEqual(afterWalSha, beforeWalSha, 'Read-only open must cause zero WAL mutation');

    rwDb.close();
    rwDb = null;

    assert.strictEqual(resolvePlansDbPath({ plansDbPath: dbPath }), path.resolve(dbPath), 'resolvePlansDbPath must respect explicit path');
    console.log('[PLANS_DB_CONTRACT_SELF_TEST|PASS|VER:1.0.0|WAL_IMMUTABLE:TRUE|CHECKS:5]');
  } finally {
    if (roDb) { try { roDb.close(); } catch (err) { void err; } }
    if (rwDb) { try { rwDb.close(); } catch (err) { void err; } }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (err) { void err; }
  }
}

if (require.main === module && process.argv.includes('--self-test')) {
  runSelfTest();
}

module.exports = {
  PLANS_DB_CONTRACT_VERSION,
  PLANS_DB_TABLES,
  WAVE_KPI_COLUMNS,
  getNodeDatabaseSync,
  normaliseWorkspaceRoot,
  computeWorkspaceHash,
  normalizeLaneId,
  computeLanePartitionKey,
  resolvePlansDbPath,
  getPlansDbStatSignature,
  openPlansDbReadOnly,
};
