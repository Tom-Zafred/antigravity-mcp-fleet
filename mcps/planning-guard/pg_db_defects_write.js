/**
 * planning-guard v7.0.1 - Defect Write & History Ledger (pg_db_defects_write.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:crypto, ./pg_db_core, ./pg_db_conn, ./pg_db_programs)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const crypto = require('node:crypto');
const pgDbCore = require('./pg_db_core');
const pgDbConn = require('./pg_db_conn');
const pgDbPrograms = require('./pg_db_programs');

const {
  prep,
  closePlansDb,
  normaliseWorkspaceRoot,
  computeWorkspaceHash,
  resolveLaneOpt,
  computeLanePartitionKey,
  computeProgramId,
  sanitiseAscii
} = pgDbCore;

const { openPlansDb } = pgDbConn;
const { upsertProgramStub } = pgDbPrograms;

function upsertDefectHistoryEntry(db, wsHash, rec, nowIso) {
  if (!db || !rec || !rec.defect_id) return false;
  const summary = sanitiseAscii(rec.summary || '').trim();
  if (!summary) return false;
  const severity = /^P[012]$/i.test(String(rec.severity || '')) ? String(rec.severity).toUpperCase() : 'P1';
  const rawStatus = String(rec.status || 'OPEN').toUpperCase();
  const status = (rawStatus === 'RESOLVED' || rawStatus === 'WONTFIX') ? rawStatus : 'OPEN';
  const waveNum = (rec.wave_num !== null && rec.wave_num !== undefined && String(rec.wave_num).trim() !== '' && Number.isFinite(Number(rec.wave_num))) ? parseInt(rec.wave_num, 10) : null;
  const rawStepNum = rec.step_num ?? rec.step;
  const stepNum = (rawStepNum !== null && rawStepNum !== undefined && String(rawStepNum).trim() !== '' && Number.isFinite(Number(rawStepNum))) ? parseInt(rawStepNum, 10) : null;
  const targetFile = rec.target_file || rec.file ? sanitiseAscii(rec.target_file || rec.file) : null;
  const source = sanitiseAscii(rec.source || 'planning-guard');
  const resolution = rec.resolution ? sanitiseAscii(rec.resolution) : null;
  const createdAt = rec.created_at || nowIso;
  const resolvedAt = status === 'RESOLVED' ? (rec.resolved_at || nowIso) : (rec.resolved_at || null);
  const archivedAt = nowIso || new Date().toISOString();
  const wsRoot = rec.workspace_root ? normaliseWorkspaceRoot(rec.workspace_root) : null;

  prep(db, `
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
    String(rec.defect_id), wsHash, wsRoot, severity, status, waveNum, stepNum,
    targetFile, summary, source, resolution, createdAt, resolvedAt, archivedAt
  );
  return true;
}

function applyDefectResolutionOpts(db, ctx, opts) {
  const { programId, wsHash, baseWsHash, wsNorm, nowIso } = ctx;
  if (opts.resolveAll === true) {
    db.prepare(`
      UPDATE defects SET status = 'RESOLVED', resolution = COALESCE(?, resolution, 'XPLAN_PASS'), resolved_at = COALESCE(resolved_at, ?)
      WHERE program_id = ? AND status != 'RESOLVED'
    `).run(opts.resolution || 'XPLAN_PASS', nowIso, programId);
    const resolvedRows = db.prepare("SELECT * FROM defects WHERE program_id = ? AND status = 'RESOLVED'").all(programId);
    for (const r of resolvedRows) {
      upsertDefectHistoryEntry(db, baseWsHash, { ...r, workspace_root: wsNorm }, nowIso);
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
      upsertDefectHistoryEntry(db, baseWsHash, { ...resRow, workspace_root: wsNorm }, nowIso);
    }
  }
}

function upsertSingleDefectItem(db, stmt, item, ctx, opts) {
  if (!item) return false;
  const { programId, wsHash, baseWsHash, wsNorm, laneId, nowIso } = ctx;
  const rawObj = typeof item === 'string' ? { summary: item } : item;
  const summary = sanitiseAscii(rawObj.summary || rawObj.description || rawObj.message || '').trim();
  if (!summary) return false;
  const hashSeed = laneId === 'default'
    ? `${wsHash.slice(0, 12)}|${summary}`
    : `${wsHash}|${summary}`;
  const defectId = rawObj.id || rawObj.defect_id ||
    ('DEF-' + crypto.createHash('sha256').update(hashSeed).digest('hex').slice(0, 8));
  const severity = /^P[012]$/i.test(String(rawObj.severity || '')) ? String(rawObj.severity).toUpperCase() : 'P1';
  const status = String(rawObj.status || 'OPEN').toUpperCase() === 'RESOLVED' ? 'RESOLVED' : 'OPEN';
  const rawWaveVal = rawObj.wave_num !== undefined ? rawObj.wave_num : rawObj.waveNum;
  const waveNum = (rawWaveVal !== null && rawWaveVal !== undefined && String(rawWaveVal).trim() !== '' && Number.isFinite(Number(rawWaveVal))) ? parseInt(rawWaveVal, 10) : null;
  const rawStepVal = rawObj.step !== undefined ? rawObj.step : rawObj.step_num;
  const stepNum = (rawStepVal !== null && rawStepVal !== undefined && String(rawStepVal).trim() !== '' && Number.isFinite(Number(rawStepVal))) ? parseInt(rawStepVal, 10) : null;
  const targetFile = rawObj.file || rawObj.target_file || null;
  const source = rawObj.source || opts.source || 'planning-guard';
  const remOpId = rawObj.remediation_op_id || null;
  let validRemOpId = remOpId;
  if (validRemOpId) {
    const opExists = db.prepare('SELECT 1 FROM ops WHERE op_id = ? LIMIT 1').get(validRemOpId);
    if (!opExists) validRemOpId = null;
  }
  const resolution = rawObj.resolution || null;
  const createdAt = rawObj.created_at || nowIso;
  const resolvedAt = status === 'RESOLVED' ? (rawObj.resolved_at || nowIso) : null;

  stmt.run(
    defectId, programId, wsHash, severity, status, waveNum, stepNum,
    targetFile, summary, source, validRemOpId, resolution, createdAt, resolvedAt
  );
  upsertDefectHistoryEntry(db, baseWsHash, {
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
  return true;
}

function syncDefectsToSqlite(workspaceRoot, defectsList = [], opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, synced: 0, openCount: 0 };

  try {
    const laneId = resolveLaneOpt(opts);
    const ctx = { ...upsertProgramStub(db, workspaceRoot, { feature: opts.feature, laneId }), laneId };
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
      applyDefectResolutionOpts(db, ctx, opts);
      let synced = 0;
      for (const item of list) {
        if (upsertSingleDefectItem(db, stmt, item, ctx, opts)) synced++;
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
        try { db.exec('ROLLBACK;'); } catch (rbErr) { void rbErr; }
        throw txErr;
      }
    } else {
      synced = runSync();
    }

    const row = db.prepare("SELECT COUNT(*) AS cnt FROM defects WHERE workspace_hash = ? AND status = 'OPEN'").get(ctx.wsHash);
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
    const programId = computeProgramId(workspaceRoot, resolveLaneOpt(opts));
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
    const wsHash = computeLanePartitionKey(workspaceRoot, resolveLaneOpt(opts));
    const row = db.prepare("SELECT COUNT(*) AS cnt FROM defects WHERE workspace_hash = ? AND status = 'OPEN'").get(wsHash);
    return row ? Number(row.cnt) : 0;
  } catch (_) {
    return 0;
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function resolveDefectInSqlite(defectId, opts = {}) {
  const cleanId = String(defectId || '').trim();
  if (!cleanId) return { ok: false, available: true, resolved: false, id: cleanId, reason: 'MISSING_ID' };
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, resolved: false, id: cleanId, reason: 'DB_UNAVAILABLE' };
  try {
    const laneId = resolveLaneOpt(opts);
    const filterWsHash = opts.workspaceHash || (opts.workspaceRoot ? computeLanePartitionKey(opts.workspaceRoot, laneId) : null);
    const existing = filterWsHash
      ? prep(db, 'SELECT d.*, p.workspace_root FROM defects d LEFT JOIN programs p ON p.program_id = d.program_id WHERE d.defect_id = ? AND d.workspace_hash = ? LIMIT 1').get(cleanId, filterWsHash)
      : prep(db, 'SELECT d.*, p.workspace_root FROM defects d LEFT JOIN programs p ON p.program_id = d.program_id WHERE d.defect_id = ? LIMIT 1').get(cleanId);
    if (!existing) {
      return { ok: true, available: true, resolved: false, id: cleanId, reason: 'NOT_FOUND' };
    }
    if (existing.status === 'RESOLVED') {
      return { ok: true, available: true, resolved: true, id: cleanId, alreadyResolved: true };
    }
    const nowIso = new Date().toISOString();
    const resolution = String(opts.resolution || 'MANUAL_RESOLVE');
    prep(db, "UPDATE defects SET status = 'RESOLVED', resolution = ?, resolved_at = ? WHERE defect_id = ? AND workspace_hash = ?")
      .run(resolution, nowIso, cleanId, existing.workspace_hash);
    const updated = prep(db, 'SELECT * FROM defects WHERE defect_id = ? AND workspace_hash = ?').get(cleanId, existing.workspace_hash);
    if (updated) {
      const baseWsHash = existing.workspace_root
        ? computeWorkspaceHash(existing.workspace_root)
        : String(existing.workspace_hash || '').split('--')[0];
      upsertDefectHistoryEntry(db, baseWsHash, { ...updated, workspace_root: existing.workspace_root || null }, nowIso);
    }
    return { ok: true, available: true, resolved: true, id: cleanId, alreadyResolved: false };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

module.exports = {
  upsertDefectHistoryEntry,
  syncDefectsToSqlite,
  linkDefectToOp,
  countOpenDefectsInSqlite,
  resolveDefectInSqlite
};
