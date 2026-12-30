/**
 * planning-guard v7.0.1 - SHA-256 Audit Chain Persistence and Tamper Verification (pg_db_audit_chain.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_db_core, ./pg_db_predicates, ./pg_db_conn + Node builtins)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const crypto = require('node:crypto');
const pgDbCore = require('./pg_db_core');
const pgDbPredicates = require('./pg_db_predicates');
const pgDbConn = require('./pg_db_conn');

const {
  AUDIT_CHAIN_GENESIS_HASH,
  prep,
  getPlansDbPath,
  closePlansDb,
  normaliseWorkspaceRoot,
  computeWorkspaceHash,
  resolveLaneOpt,
  computeProgramId,
  sanitiseAscii
} = pgDbCore;

const { hasV5AuditChain, ensureV5AuditChain } = pgDbPredicates;
const { openPlansDb } = pgDbConn;

function computeAuditChainEventHash(fields) {
  const canonical = [
    String(fields.prev_hash || ''),
    String(fields.event_id || ''),
    String(fields.workspace_hash || ''),
    String(fields.program_id || ''),
    fields.wave_num != null ? String(fields.wave_num) : '',
    fields.step_num != null ? String(fields.step_num) : '',
    String(fields.event_type || ''),
    String(fields.actor || ''),
    String(fields.payload_json || ''),
    String(fields.created_at || '')
  ].join('|');
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function buildChainedAuditEntry(workspaceRoot, eventObj, opts) {
  const ev = (eventObj && typeof eventObj === 'object') ? eventObj : {};
  const wsNorm = normaliseWorkspaceRoot(workspaceRoot);
  const wsHash = computeWorkspaceHash(workspaceRoot);
  const programId = ev.programId || ev.program_id || computeProgramId(workspaceRoot, ev.laneId || ev.lane_id || resolveLaneOpt(opts));
  const rawWave = ev.waveNum ?? ev.wave_num;
  const parsedWave = (rawWave !== undefined && rawWave !== null && String(rawWave).trim() !== '') ? Number(rawWave) : NaN;
  const waveNum = Number.isFinite(parsedWave) ? Math.trunc(parsedWave) : null;
  const rawStep = ev.stepNum ?? ev.step_num;
  const parsedStep = (rawStep !== undefined && rawStep !== null && String(rawStep).trim() !== '') ? Number(rawStep) : NaN;
  const stepNum = Number.isFinite(parsedStep) ? Math.trunc(parsedStep) : null;
  const eventType = sanitiseAscii(ev.eventType || ev.event_type || 'EVENT').trim() || 'EVENT';
  const actor = ev.actor != null ? sanitiseAscii(ev.actor).trim() : null;
  const createdAt = ev.createdAt || ev.created_at || opts.nowIso || new Date().toISOString();
  const eventId = ev.eventId || ev.event_id || `AUD-${wsHash}-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  const payloadJson = ev.payload_json != null
    ? (typeof ev.payload_json === 'string' ? ev.payload_json : JSON.stringify(ev.payload_json))
    : JSON.stringify(ev.payload !== undefined ? ev.payload : {});
  return { wsNorm, wsHash, programId, waveNum, stepNum, eventType, actor, createdAt, eventId, payloadJson };
}

function insertChainedAuditRow(db, entry) {
  const lastRow = prep(db, `
    SELECT seq, event_hash FROM audit_chain WHERE workspace_hash = ? ORDER BY seq DESC LIMIT 1
  `).get(entry.wsHash);
  const prevHash = (lastRow && lastRow.event_hash) ? String(lastRow.event_hash) : AUDIT_CHAIN_GENESIS_HASH;
  const eventHash = computeAuditChainEventHash({
    prev_hash: prevHash,
    event_id: entry.eventId,
    workspace_hash: entry.wsHash,
    program_id: entry.programId,
    wave_num: entry.waveNum,
    step_num: entry.stepNum,
    event_type: entry.eventType,
    actor: entry.actor,
    payload_json: entry.payloadJson,
    created_at: entry.createdAt
  });
  const ins = prep(db, `
    INSERT INTO audit_chain (
      event_id, workspace_hash, workspace_root, program_id, wave_num, step_num,
      event_type, actor, payload_json, prev_hash, event_hash, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    entry.eventId, entry.wsHash, entry.wsNorm, entry.programId, entry.waveNum, entry.stepNum,
    entry.eventType, entry.actor, entry.payloadJson, prevHash, eventHash, entry.createdAt
  );
  return { seq: Number(ins && ins.lastInsertRowid) || 0, prevHash, eventHash };
}

function appendAuditChainEventInSqlite(workspaceRoot, eventObj = {}, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false };
  try {
    if (!hasV5AuditChain(db)) ensureV5AuditChain(db);
    const entry = buildChainedAuditEntry(workspaceRoot, eventObj, opts);
    let inserted;
    if (localDb) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        inserted = insertChainedAuditRow(db, entry);
        db.exec('COMMIT;');
      } catch (txErr) {
        try { db.exec('ROLLBACK;'); } catch (rbErr) { void rbErr; }
        throw txErr;
      }
    } else {
      inserted = insertChainedAuditRow(db, entry);
    }
    return {
      ok: true,
      available: true,
      seq: inserted.seq,
      eventId: entry.eventId,
      workspaceHash: entry.wsHash,
      eventType: entry.eventType,
      prevHash: inserted.prevHash,
      eventHash: inserted.eventHash,
      createdAt: entry.createdAt
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function validateAuditChainRows(rows) {
  const prevByWs = new Map();
  const brokenEvents = [];
  let tailHash = null;
  for (const r of rows) {
    const wsKey = String(r.workspace_hash || '');
    const expectedPrev = prevByWs.has(wsKey) ? prevByWs.get(wsKey) : AUDIT_CHAIN_GENESIS_HASH;
    if (String(r.prev_hash || '') !== expectedPrev) {
      brokenEvents.push({
        seq: Number(r.seq),
        event_id: r.event_id,
        workspace_hash: wsKey,
        reason: 'PREV_HASH_MISMATCH',
        expectedPrev,
        actualPrev: r.prev_hash
      });
    }
    const expectedHash = computeAuditChainEventHash(r);
    if (String(r.event_hash || '') !== expectedHash) {
      brokenEvents.push({
        seq: Number(r.seq),
        event_id: r.event_id,
        workspace_hash: wsKey,
        reason: 'EVENT_HASH_MISMATCH',
        expectedHash,
        actualHash: r.event_hash
      });
    }
    prevByWs.set(wsKey, String(r.event_hash || ''));
    tailHash = String(r.event_hash || '');
  }
  return { brokenEvents, tailHash };
}

function verifyAuditChainInSqlite(workspaceRoot, opts = {}) {
  const cfg = (opts && typeof opts === 'object') ? opts : {};
  const localDb = !cfg.db;
  let db = cfg.db || null;
  if (!db) {
    const dbPath = getPlansDbPath(cfg.dbPath);
    if (!dbPath || !fs.existsSync(dbPath)) {
      return { ok: true, available: false, intact: true, checkedCount: 0, brokenEvents: [], tailHash: null };
    }
    db = openPlansDb({ dbPath, readonly: true });
  }
  if (!db) {
    return { ok: true, available: false, intact: true, checkedCount: 0, brokenEvents: [], tailHash: null };
  }
  try {
    const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'audit_chain'").get();
    if (!tbl) {
      return { ok: true, available: true, intact: true, uninitialized: true, checkedCount: 0, brokenEvents: [], tailHash: null };
    }
    const useAll = cfg.allWorkspaces === true || !workspaceRoot;
    const filterWsHash = useAll ? null : computeWorkspaceHash(workspaceRoot);
    const rows = filterWsHash
      ? prep(db, 'SELECT * FROM audit_chain WHERE workspace_hash = ? ORDER BY seq ASC').all(filterWsHash)
      : prep(db, 'SELECT * FROM audit_chain ORDER BY workspace_hash ASC, seq ASC').all();
    const { brokenEvents, tailHash } = validateAuditChainRows(rows);
    if (brokenEvents.length > 0) {
      const first = brokenEvents[0];
      return {
        ok: false,
        available: true,
        intact: false,
        code: 'BLOCKED_BY_AUDIT_CHAIN_TAMPERED',
        workspaceHash: filterWsHash,
        checkedCount: rows.length,
        tailHash,
        brokenEvents,
        detail: `SQLite audit_chain integrity failure (${brokenEvents.length} broken event(s), first seq=${first.seq} ${first.reason}).`
      };
    }
    return { ok: true, available: true, intact: true, workspaceHash: filterWsHash, checkedCount: rows.length, tailHash, brokenEvents: [] };
  } catch (err) {
    return {
      ok: false,
      available: true,
      intact: false,
      code: 'BLOCKED_BY_AUDIT_CHAIN_TAMPERED',
      checkedCount: 0,
      brokenEvents: [],
      detail: String((err && err.message) || err)
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

module.exports = {
  computeAuditChainEventHash,
  appendAuditChainEventInSqlite,
  verifyAuditChainInSqlite
};
