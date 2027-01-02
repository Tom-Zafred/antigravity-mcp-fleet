/**
 * planning-guard v7.0.1 - L1a Core SQLite Helpers & Connection State (pg_db_core.js)
 * Architecture: Acyclic leaf module (imports strictly ./pg_state, ./plans_db_contract + Node builtins)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const pgState = require('./pg_state');
const plansDbContract = require('./plans_db_contract');

const PLANS_DB_SCHEMA_VERSION = 8;
const MAX_ACTIVE_LANES_PER_WORKSPACE = 12;
const STALE_LANE_IDLE_MS = 30 * 60 * 1000;
const AUDIT_CHAIN_GENESIS_HASH = '0'.repeat(64);
const openConnPool = new Map();
const pooledDbSet = new WeakSet();
const readonlyDbSet = new WeakSet();
const stmtCache = new WeakMap();
const part2Hooks = new Map();
let cachedDatabaseSync = undefined;

function prep(db, sql) {
  if (!db || typeof db.prepare !== 'function') return null;
  let cacheMap = stmtCache.get(db);
  if (!cacheMap) { cacheMap = new Map(); stmtCache.set(db, cacheMap); }
  let stmt = cacheMap.get(sql);
  if (!stmt) { stmt = db.prepare(sql); cacheMap.set(sql, stmt); }
  return stmt;
}

function clearStmtCache(db) {
  if (db) stmtCache.delete(db);
}

function getDatabaseSync() {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  try {
    const sqliteMod = require('node:sqlite');
    cachedDatabaseSync = (sqliteMod && typeof sqliteMod.DatabaseSync === 'function') ? sqliteMod.DatabaseSync : null;
  } catch (err) {
    void err;
    cachedDatabaseSync = null;
  }
  return cachedDatabaseSync;
}

function getPlansDbPath(dbPathOverride) {
  if (dbPathOverride && String(dbPathOverride).trim()) return path.resolve(String(dbPathOverride).trim());
  const envOverride = process.env.PLANNING_GUARD_PLANS_DB;
  if (envOverride && String(envOverride).trim()) return path.resolve(String(envOverride).trim());
  return pgState.PLANS_DB_FILE || '';
}

function closePlansDb(db, opts = {}) {
  if (!db || typeof db.close !== 'function') return false;
  const force = Boolean(opts === true || (opts && opts.force === true));
  if (!force && pooledDbSet.has(db)) return true;
  try {
    if (pooledDbSet.has(db)) {
      pooledDbSet.delete(db);
      for (const [k, v] of openConnPool.entries()) {
        if (v === db) openConnPool.delete(k);
      }
    }
    if (!readonlyDbSet.has(db)) {
      try { db.exec('PRAGMA optimize;'); } catch (optErr) { void optErr; }
    }
    db.close();
    clearStmtCache(db);
    return true;
  } catch (closeErr) {
    void closeErr;
    clearStmtCache(db);
    return false;
  }
}

function closeAllPlansDbs() {
  let closed = 0;
  for (const [key, db] of Array.from(openConnPool.entries())) {
    openConnPool.delete(key);
    if (db) { pooledDbSet.delete(db); clearStmtCache(db); }
    if (db && typeof db.close === 'function') {
      try {
        if (!readonlyDbSet.has(db)) {
          try { db.exec('PRAGMA optimize;'); } catch (optErr) { void optErr; }
        }
        db.close();
        closed++;
      } catch (closeErr) { void closeErr; }
    }
  }
  openConnPool.clear();
  return closed;
}

function normaliseWorkspaceRoot(workspaceRoot) {
  return plansDbContract.normaliseWorkspaceRoot(workspaceRoot);
}

function computeWorkspaceHash(workspaceRoot) {
  if (workspaceRoot && typeof workspaceRoot === 'string' && workspaceRoot.trim()) {
    return plansDbContract.computeWorkspaceHash(workspaceRoot);
  }
  const norm = normaliseWorkspaceRoot(workspaceRoot).toLowerCase();
  return crypto.createHash('sha256').update(norm).digest('hex').slice(0, 16);
}

function normalizeLaneId(raw) {
  return plansDbContract.normalizeLaneId(raw);
}

function sanitiseAscii(str) {
  return String(str == null ? '' : str)
    .replace(/\uFEFF/g, '')
    .replace(/\u2014/g, '-')
    .replace(/\u2013/g, '-')
    .replace(/[^\x09\x0A\x0D\x20-\x7E]/g, '-');
}

function deriveReadableLaneId(feature, convId) {
  const slug = sanitiseAscii(feature || 'lane').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36).replace(/-+$/g, '') || 'lane';
  const rawConv = String(convId || '').trim().toLowerCase();
  const alnum = rawConv.replace(/[^a-z0-9]/g, '');
  let conv4 = '';
  if (!alnum) conv4 = crypto.randomBytes(2).toString('hex');
  else if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(rawConv)) conv4 = alnum.slice(0, 4);
  else conv4 = alnum.slice(-4);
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

function addColumnIfMissing(db, tableName, colName, colDef) {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
  if (!cols.some(c => String(c && c.name).toLowerCase() === String(colName).toLowerCase())) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${colDef};`);
  }
}

function isExcludedRiskTargetFile(rawFile, normFile) {
  const norm = String(normFile || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();
  const raw = String(rawFile || '').replace(/\\/g, '/').trim();
  if (!norm) return true;
  const lower = norm.toLowerCase();
  const rawLower = raw.toLowerCase();
  if (/^[a-z]:\//i.test(norm) || norm.startsWith('/') || norm.startsWith('//')) return true;
  if (lower === '..' || lower.startsWith('../') || lower.includes('/../') || lower.endsWith('/..')) return true;
  if (lower === 'scratch' || lower.startsWith('scratch/') || lower.includes('/scratch/')) return true;
  if (lower.includes('.gemini/antigravity/brain/') && lower.includes('/scratch/')) return true;
  if (lower.startsWith('.gemini/config') || lower.includes('/.gemini/config')) return true;
  if (lower.startsWith('.gemini/') || lower.includes('/.gemini/')) return true;
  if (lower.startsWith('tmp/') || lower.includes('/appdata/local/temp/') || lower.includes('/var/tmp/')) return true;
  try {
    const tmpBase = path.resolve(os.tmpdir()).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    if (tmpBase && (rawLower === tmpBase || rawLower.startsWith(`${tmpBase}/`))) return true;
  } catch (tmpErr) {
    void tmpErr;
  }
  return false;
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
        const cleanRel = sanitiseAscii(rel).trim();
        return isExcludedRiskTargetFile(cleanRel, cleanRel) ? '' : cleanRel;
      }
    } catch (normErr) {
      void normErr;
    }
  }
  const fallbackNorm = sanitiseAscii(rawStr.replace(/\\/g, '/').replace(/^\.\//, '')).trim();
  return isExcludedRiskTargetFile(rawStr, fallbackNorm) ? '' : fallbackNorm;
}

function purgeExcludedFileRiskStats(db) {
  if (!db) return { ok: false, deleted: 0 };
  try {
    const tbl = prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'file_risk_stats'").get();
    if (!tbl) return { ok: true, deleted: 0 };
    const info = prep(db, `
      DELETE FROM file_risk_stats
      WHERE TRIM(target_file) = '' OR LOWER(target_file) = 'scratch' OR LOWER(target_file) LIKE 'scratch/%'
         OR LOWER(target_file) LIKE '%/scratch/%' OR LOWER(target_file) LIKE '.gemini/%' OR LOWER(target_file) LIKE '%/.gemini/%'
         OR LOWER(target_file) LIKE 'tmp/%' OR LOWER(target_file) LIKE '%/appdata/local/temp/%' OR LOWER(target_file) LIKE '%/var/tmp/%'
         OR target_file GLOB '[A-Za-z]:*' OR target_file LIKE '/%' OR target_file LIKE '\\%'
         OR target_file = '..' OR target_file LIKE '../%' OR target_file LIKE '%/../%' OR target_file LIKE '%/..'
    `).run();
    return { ok: true, deleted: Number((info && info.changes) || 0) };
  } catch (purgeErr) {
    void purgeErr;
    return { ok: false, deleted: 0 };
  }
}

function collectBaselineEntries(desired, bucketName, bucketObj) {
  if (!bucketObj || typeof bucketObj !== 'object') return;
  for (const [sKey, fileMap] of Object.entries(bucketObj)) {
    const stepNum = parseInt(sKey, 10);
    if (!Number.isFinite(stepNum) || stepNum < 0 || !fileMap || typeof fileMap !== 'object') continue;
    for (const [relPath, val] of Object.entries(fileMap)) {
      if (!relPath) continue;
      desired.set(`${bucketName}\0${stepNum}\0${relPath}`, {
        bucket: bucketName, stepNum, relPath, baselineJson: JSON.stringify(val)
      });
    }
  }
}

function saveStepBaselinesToSqlite(db, wsHash, stepBaselines, cplanBaselines, updatedAt) {
  if (!db || !wsHash) return { ok: false, insertedOrUpdated: 0, deleted: 0, skippedUnchanged: 0 };
  const touchStep = stepBaselines !== undefined;
  const touchCplan = cplanBaselines !== undefined;
  if (!touchStep && !touchCplan) return { ok: true, insertedOrUpdated: 0, deleted: 0, skippedUnchanged: 0 };
  const nowIso = updatedAt || new Date().toISOString();
  const desired = new Map();
  if (touchStep) collectBaselineEntries(desired, 'step', stepBaselines);
  if (touchCplan) collectBaselineEntries(desired, 'cplan', cplanBaselines);
  const existingRows = prep(db, 'SELECT bucket, step_num, rel_path, baseline_json FROM step_baselines WHERE workspace_hash = ?').all(wsHash);
  const existing = new Map();
  for (const r of existingRows) {
    if ((r.bucket === 'step' && !touchStep) || (r.bucket === 'cplan' && !touchCplan)) continue;
    existing.set(`${r.bucket}\0${Number(r.step_num)}\0${r.rel_path}`, String(r.baseline_json));
  }
  const delStmt = prep(db, 'DELETE FROM step_baselines WHERE workspace_hash = ? AND bucket = ? AND step_num = ? AND rel_path = ?');
  const upsStmt = prep(db, `
    INSERT INTO step_baselines (workspace_hash, bucket, step_num, rel_path, baseline_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(workspace_hash, bucket, step_num, rel_path) DO UPDATE SET
      baseline_json = excluded.baseline_json, updated_at = excluded.updated_at
  `);
  let deleted = 0;
  let insertedOrUpdated = 0;
  let skippedUnchanged = 0;
  for (const key of existing.keys()) {
    if (desired.has(key)) continue;
    const firstSep = key.indexOf('\0');
    const secondSep = key.indexOf('\0', firstSep + 1);
    delStmt.run(wsHash, key.slice(0, firstSep), parseInt(key.slice(firstSep + 1, secondSep), 10), key.slice(secondSep + 1));
    deleted++;
  }
  for (const [key, item] of desired.entries()) {
    if (existing.has(key) && existing.get(key) === item.baselineJson) { skippedUnchanged++; continue; }
    upsStmt.run(wsHash, item.bucket, item.stepNum, item.relPath, item.baselineJson, nowIso);
    insertedOrUpdated++;
  }
  return { ok: true, insertedOrUpdated, deleted, skippedUnchanged };
}

function loadStepBaselinesFromSqlite(db, wsHash) {
  const out = { step_file_baselines: {}, cplan_file_baselines: {} };
  if (!db || !wsHash) return out;
  try {
    const rows = prep(db, `
      SELECT bucket, step_num, rel_path, baseline_json FROM step_baselines
      WHERE workspace_hash = ? ORDER BY bucket ASC, step_num ASC, rel_path ASC
    `).all(wsHash);
    for (const r of rows) {
      const targetBucket = r.bucket === 'cplan' ? out.cplan_file_baselines : out.step_file_baselines;
      const stepKey = String(r.step_num);
      if (!targetBucket[stepKey]) targetBucket[stepKey] = {};
      try { targetBucket[stepKey][r.rel_path] = JSON.parse(r.baseline_json); } catch (parseErr) { void parseErr; }
    }
  } catch (loadErr) { void loadErr; }
  return out;
}

function runFkOffTransaction(db, fn) {
  if (db && db.isTransaction) {
    db.exec('SAVEPOINT sp_fk_off;');
    try {
      const result = fn();
      db.exec('RELEASE SAVEPOINT sp_fk_off;');
      return result;
    } catch (err) {
      try { db.exec('ROLLBACK TO SAVEPOINT sp_fk_off; RELEASE SAVEPOINT sp_fk_off;'); } catch (rbErr) { void rbErr; }
      throw err;
    }
  }
  const fkRow = db.prepare('PRAGMA foreign_keys').get();
  const prevFk = fkRow ? Number(fkRow.foreign_keys) : 1;
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.exec('BEGIN IMMEDIATE;');
    const result = fn();
    db.exec('COMMIT;');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch (rbErr) { void rbErr; }
    throw err;
  } finally {
    db.exec(`PRAGMA foreign_keys = ${prevFk ? 'ON' : 'OFF'};`);
  }
}

function registerPart2Hooks(hooks) {
  if (!hooks || typeof hooks !== 'object') return;
  for (const [key, fn] of Object.entries(hooks)) {
    if (typeof fn === 'function') part2Hooks.set(key, fn);
  }
}

function getPart2Hook(name) {
  return part2Hooks.get(name) || null;
}

if (typeof global.__pgDbActiveCloseAll__ === 'function') {
  try { global.__pgDbActiveCloseAll__(); } catch (closeErr) { void closeErr; }
  try { process.removeListener('exit', global.__pgDbActiveCloseAll__); } catch (rmErr) { void rmErr; }
}
global.__pgDbActiveCloseAll__ = closeAllPlansDbs;
process.on('exit', closeAllPlansDbs);

module.exports = {
  PLANS_DB_SCHEMA_VERSION, MAX_ACTIVE_LANES_PER_WORKSPACE, STALE_LANE_IDLE_MS, AUDIT_CHAIN_GENESIS_HASH,
  openConnPool, pooledDbSet, readonlyDbSet, prep, clearStmtCache, getDatabaseSync, getPlansDbPath,
  closePlansDb, closeAllPlansDbs, normaliseWorkspaceRoot, computeWorkspaceHash, normalizeLaneId,
  deriveReadableLaneId, resolveLaneOpt, computeLanePartitionKey, computeProgramId, sanitiseAscii,
  addColumnIfMissing, isExcludedRiskTargetFile, normaliseRiskTargetFile, purgeExcludedFileRiskStats,
  saveStepBaselinesToSqlite, loadStepBaselinesFromSqlite, runFkOffTransaction,
  registerPart2Hooks, getPart2Hook
};
