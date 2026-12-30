/**
 * planning-guard v7.0.1 - Receipt SQLite Persistence and HMAC Verification (pg_db_receipts.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_state, ./pg_db_core, ./pg_db_conn, ./pg_db_programs + Node builtins)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const crypto = require('node:crypto');
const pgState = require('./pg_state');
const pgDbCore = require('./pg_db_core');
const pgDbConn = require('./pg_db_conn');
const pgDbPrograms = require('./pg_db_programs');

const {
  prep,
  closePlansDb,
  normaliseWorkspaceRoot,
  resolveLaneOpt,
  computeProgramId,
  sanitiseAscii
} = pgDbCore;

const { openPlansDb } = pgDbConn;
const { upsertProgramStub } = pgDbPrograms;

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
      try { addKey(normaliseWorkspaceRoot(k)); } catch (normErr) { void normErr; }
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
    } catch (parseErr) { void parseErr; }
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

module.exports = {
  recordReceiptInSqlite,
  verifySqliteReceiptHmac,
  getLatestReceiptFromSqlite
};
