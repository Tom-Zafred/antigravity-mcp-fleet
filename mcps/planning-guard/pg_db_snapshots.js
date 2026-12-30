/**
 * planning-guard v7.0.1 - L1c Snapshot Capture & Atomic Restore Store (pg_db_snapshots.js)
 * Architecture: Acyclic module (imports strictly builtins, pg_db_core, pg_db_conn)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { resolveLaneOpt, computeProgramId, getPart2Hook, closePlansDb } = require('./pg_db_core');
const { openPlansDb } = require('./pg_db_conn');

function collectSnapshotRelTargets(db, wsAbs, stepId, targetFiles) {
  const relList = [];
  const seenRel = new Set();
  const addRel = (rawF) => {
    if (!rawF) return;
    const absF = path.isAbsolute(String(rawF)) ? path.resolve(String(rawF)) : path.resolve(wsAbs, String(rawF));
    const rel = path.relative(wsAbs, absF).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
    const key = rel.toLowerCase();
    if (seenRel.has(key)) return;
    seenRel.add(key);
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
  return relList;
}

function captureSnapshotFiles(db, wsAbs, meta, relList, preserveExisting) {
  const { programId, targetWave, stepId, sNum, nowIso } = meta;
  const insBlob = db.prepare(`
    INSERT OR IGNORE INTO ir_blobs (blob_hash, encoding, raw_bytes, payload, created_at)
    VALUES (?, 'zlib', ?, ?, ?)
  `);
  const insSnap = preserveExisting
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
  return { captured, existedCount, missingCount };
}

function captureStepSnapshotsToSqlite(workspaceRoot, stepNum, targetFiles = [], opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, captured: 0 };
  try {
    const sNum = Math.max(1, parseInt(stepNum, 10) || 1);
    const wsAbs = path.resolve(workspaceRoot || '.');
    const laneId = resolveLaneOpt(opts);
    const upsertProgramStub = getPart2Hook('upsertProgramStub');
    const stub = upsertProgramStub
      ? upsertProgramStub(db, workspaceRoot, { feature: opts.feature, laneId })
      : { programId: computeProgramId(workspaceRoot, laneId), nowIso: new Date().toISOString() };
    const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(stub.programId);
    const activeWave = prog ? Number(prog.active_wave || 1) : 1;
    const hasWaveOpt = opts.waveNum !== null && opts.waveNum !== undefined && String(opts.waveNum).trim() !== '' && Number.isFinite(Number(opts.waveNum));
    const targetWave = hasWaveOpt ? Math.max(1, parseInt(opts.waveNum, 10) || 1) : activeWave;
    const stepRow = db.prepare(`
      SELECT s.step_id FROM steps s
      JOIN waves w ON w.wave_id = s.wave_id
      WHERE s.program_id = ? AND w.wave_num = ? AND s.step_num = ?
      LIMIT 1
    `).get(stub.programId, targetWave, sNum);
    const stepId = stepRow ? stepRow.step_id : null;
    const relList = collectSnapshotRelTargets(db, wsAbs, stepId, targetFiles);
    const meta = { programId: stub.programId, targetWave, stepId, sNum, nowIso: stub.nowIso };
    let counts;
    if (localDb) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        counts = captureSnapshotFiles(db, wsAbs, meta, relList, opts.preserveExisting === true);
        db.exec('COMMIT;');
      } catch (txErr) {
        try { db.exec('ROLLBACK;'); } catch (rbErr) { void rbErr; }
        throw txErr;
      }
    } else {
      counts = captureSnapshotFiles(db, wsAbs, meta, relList, opts.preserveExisting === true);
    }
    return { ok: true, available: true, waveNum: targetWave, stepNum: sNum, ...counts };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function sleepSyncMs(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms));
  } catch (err) {
    void err;
  }
}

function writeFileAtomicWithRetry(fullPath, rawBuf) {
  const dir = path.dirname(fullPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${fullPath}.pgtmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmpPath, rawBuf);
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.renameSync(tmpPath, fullPath);
        return;
      } catch (err) {
        const retryable = err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES');
        if (!retryable || attempt >= 4) throw err;
        sleepSyncMs(15 * (attempt + 1));
      }
    }
  } finally {
    if (fs.existsSync(tmpPath)) {
      try { fs.unlinkSync(tmpPath); } catch (rmErr) { void rmErr; }
    }
  }
}

function unlinkWithRetry(fullPath) {
  if (!fs.existsSync(fullPath)) return false;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.unlinkSync(fullPath);
      return true;
    } catch (err) {
      if (err && err.code === 'ENOENT') return false;
      const retryable = err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES');
      if (!retryable || attempt >= 4) throw err;
      sleepSyncMs(15 * (attempt + 1));
    }
  }
  return false;
}

function verifyAndDecodeSnapshotRow(wsAbs, r) {
  const fullPath = path.resolve(wsAbs, r.target_file);
  const relCheck = path.relative(wsAbs, fullPath);
  if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) return { skip: true };
  if (Number(r.existed) === 0) return { action: { kind: 'unlink', targetFile: r.target_file, fullPath } };
  if (Number(r.existed) !== 1) return { skip: true };
  const baseFail = { ok: false, available: true, hasSnapshots: true, restored: [], removed: [], restoredCount: 0 };
  if (r.payload == null) {
    return { error: { ...baseFail, code: 'ERR_ROLLBACK_BLOB_MISSING', detail: `Missing ir_blobs payload for snapshot target ${r.target_file}` } };
  }
  let rawBuf;
  try {
    const buf = Buffer.from(r.payload);
    rawBuf = r.encoding === 'zlib' ? zlib.inflateSync(buf) : buf;
  } catch (decErr) {
    return { error: { ...baseFail, code: 'ERR_ROLLBACK_SHA256_MISMATCH', detail: `Failed to decompress snapshot blob for ${r.target_file}: ${decErr.message}` } };
  }
  const actualSha = crypto.createHash('sha256').update(rawBuf).digest('hex');
  const expectedSha = r.content_sha256 ? String(r.content_sha256).toLowerCase() : null;
  if (expectedSha && actualSha !== expectedSha) {
    return {
      error: {
        ...baseFail,
        code: 'ERR_ROLLBACK_SHA256_MISMATCH',
        detail: `Snapshot SHA-256 mismatch for ${r.target_file} (expected=${expectedSha}, actual=${actualSha})`,
        expectedSha256: expectedSha,
        actualSha256: actualSha
      }
    };
  }
  return { action: { kind: 'write', targetFile: r.target_file, fullPath, rawBuf } };
}

function stageStepSnapshotsForRestore(db, wsAbs, programId, targetWave, sNum) {
  const rows = db.prepare(`
    SELECT s.*, b.encoding, b.payload
    FROM op_snapshots s
    LEFT JOIN ir_blobs b ON b.blob_hash = s.blob_hash
    WHERE s.program_id = ? AND s.wave_num = ? AND s.step_num = ?
    ORDER BY s.target_file ASC
  `).all(programId, targetWave, sNum);
  if (!rows || rows.length === 0) {
    return { ok: true, available: true, hasSnapshots: false, stagedActions: [], restored: [], removed: [], restoredCount: 0 };
  }
  const stagedActions = [];
  for (const r of rows) {
    const decoded = verifyAndDecodeSnapshotRow(wsAbs, r);
    if (decoded.error) return decoded.error;
    if (decoded.action) stagedActions.push(decoded.action);
  }
  return { ok: true, available: true, hasSnapshots: true, stagedActions };
}

function restoreStepSnapshotsFromSqlite(workspaceRoot, stepNum, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, hasSnapshots: false, restored: [], removed: [], restoredCount: 0 };
  try {
    const sNum = Math.max(1, parseInt(stepNum, 10) || 1);
    const wsAbs = path.resolve(workspaceRoot || '.');
    const laneId = resolveLaneOpt(opts);
    const programId = computeProgramId(workspaceRoot, laneId);
    const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
    const activeWave = prog ? Number(prog.active_wave || 1) : 1;
    const hasWaveOpt = opts.waveNum !== undefined && opts.waveNum !== null && String(opts.waveNum).trim() !== '' && Number.isFinite(Number(opts.waveNum));
    const targetWave = hasWaveOpt ? Math.max(1, parseInt(opts.waveNum, 10) || 1) : activeWave;
    const staged = stageStepSnapshotsForRestore(db, wsAbs, programId, targetWave, sNum);
    if (!staged.ok) return staged;
    if (!staged.hasSnapshots) {
      return { ok: true, available: true, hasSnapshots: false, restored: [], removed: [], restoredCount: 0 };
    }
    const restored = [];
    const removed = [];
    for (const act of staged.stagedActions) {
      if (act.kind === 'write') {
        writeFileAtomicWithRetry(act.fullPath, act.rawBuf);
        restored.push(act.targetFile);
      } else if (act.kind === 'unlink' && unlinkWithRetry(act.fullPath)) {
        removed.push(act.targetFile);
      }
    }
    if (opts.resetStatus !== false) {
      const markStepStatus = getPart2Hook('markStepStatusInSqlite');
      if (markStepStatus) markStepStatus(workspaceRoot, sNum, 'PENDING', { summary: null }, { db, waveNum: targetWave, laneId });
    }
    return { ok: true, available: true, hasSnapshots: true, restored, removed, restoredCount: restored.length + removed.length };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

module.exports = {
  captureStepSnapshotsToSqlite,
  sleepSyncMs,
  writeFileAtomicWithRetry,
  unlinkWithRetry,
  stageStepSnapshotsForRestore,
  restoreStepSnapshotsFromSqlite
};
