/**
 * planning-guard v7.0.1 - L1c Rollback & Collision Audit Store (pg_db_rollback.js)
 * Architecture: Acyclic module (imports strictly builtins, pg_state, pg_db_core, pg_db_conn, pg_db_snapshots, pg_db_dag)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const path = require('node:path');
const pgState = require('./pg_state');
const { resolveLaneOpt, computeProgramId, getPart2Hook, closePlansDb } = require('./pg_db_core');
const { openPlansDb } = require('./pg_db_conn');
const { writeFileAtomicWithRetry, unlinkWithRetry, stageStepSnapshotsForRestore } = require('./pg_db_snapshots');
const { invalidateDownstreamStepsInSqlite } = require('./pg_db_dag');

function resolveRollbackStepsDesc(db, waveId, tNum, opts) {
  const stepNumSet = new Set();
  if (Array.isArray(opts.stepNums) && opts.stepNums.length > 0) {
    for (const n of opts.stepNums) {
      const parsedN = parseInt(n, 10);
      if (Number.isFinite(parsedN) && parsedN >= 1) stepNumSet.add(parsedN);
    }
  } else {
    const stepRows = db.prepare(`
      SELECT step_id, step_num, status
      FROM steps
      WHERE wave_id = ? AND step_num >= ?
      ORDER BY step_num DESC
    `).all(waveId, tNum);
    for (const r of stepRows) {
      const st = String(r.status || 'PENDING').toUpperCase();
      if (r.step_num === tNum || st !== 'PENDING') stepNumSet.add(Number(r.step_num));
    }
    stepNumSet.add(tNum);
  }
  return Array.from(stepNumSet).sort((a, b) => b - a);
}

function stageAndApplyRollbackSnapshots(db, wsAbs, programId, targetWave, orderedStepsDesc) {
  let hasSnapshots = false;
  const stepsWithoutSnapshots = [];
  const stagedBatches = [];
  for (const sNum of orderedStepsDesc) {
    const staged = stageStepSnapshotsForRestore(db, wsAbs, programId, targetWave, sNum);
    if (!staged.ok) return { error: staged };
    if (staged.hasSnapshots) {
      hasSnapshots = true;
      stagedBatches.push(staged.stagedActions);
    } else {
      stepsWithoutSnapshots.push(sNum);
    }
  }
  const restored = [];
  const removed = [];
  for (const stagedActions of stagedBatches) {
    for (const act of stagedActions) {
      if (act.kind === 'write') {
        writeFileAtomicWithRetry(act.fullPath, act.rawBuf);
        restored.push(act.targetFile);
      } else if (act.kind === 'unlink' && unlinkWithRetry(act.fullPath)) {
        removed.push(act.targetFile);
      }
    }
  }
  return { hasSnapshots, stepsWithoutSnapshots, restored, removed };
}

function applyRollbackStatusAndInvalidation(db, workspaceRoot, orderedStepsDesc, targetWave, laneId, reasonOpt, localDb) {
  const invalidatedSet = new Set();
  const markStepStatus = getPart2Hook('markStepStatusInSqlite');
  const runUpdates = () => {
    for (const sNum of orderedStepsDesc) {
      if (markStepStatus) markStepStatus(workspaceRoot, sNum, 'PENDING', { summary: null }, { db, waveNum: targetWave, laneId });
    }
    for (const sNum of orderedStepsDesc) {
      const invRes = invalidateDownstreamStepsInSqlite(workspaceRoot, sNum, {
        db,
        waveNum: targetWave,
        laneId,
        reason: reasonOpt || `Upstream S${sNum} rolled back`
      });
      if (invRes && invRes.ok && Array.isArray(invRes.invalidatedSteps)) {
        for (const ds of invRes.invalidatedSteps) invalidatedSet.add(Number(ds));
      }
    }
  };
  if (!localDb) {
    runUpdates();
    return invalidatedSet;
  }
  db.exec('BEGIN IMMEDIATE;');
  try {
    runUpdates();
    db.exec('COMMIT;');
  } catch (txErr) {
    try { db.exec('ROLLBACK;'); } catch (rbErr) { void rbErr; }
    throw txErr;
  }
  return invalidatedSet;
}

function rollbackToStepInSqlite(workspaceRoot, targetStepNum, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) {
    return {
      ok: false, available: false, hasSnapshots: false,
      rolledBackSteps: [], invalidatedSteps: [], restored: [], removed: [], restoredCount: 0
    };
  }
  try {
    const tNum = Math.max(1, parseInt(targetStepNum, 10) || 1);
    const wsAbs = path.resolve(workspaceRoot || '.');
    const laneId = resolveLaneOpt(opts);
    const programId = computeProgramId(workspaceRoot, laneId);
    const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
    const activeWave = prog ? Number(prog.active_wave || 1) : 1;
    const hasWaveOpt = opts.waveNum !== undefined && opts.waveNum !== null && String(opts.waveNum).trim() !== '' && Number.isFinite(Number(opts.waveNum));
    const targetWave = hasWaveOpt ? Math.max(1, parseInt(opts.waveNum, 10) || 1) : activeWave;
    const orderedStepsDesc = resolveRollbackStepsDesc(db, `${programId}:W${targetWave}`, tNum, opts);
    const snapRes = stageAndApplyRollbackSnapshots(db, wsAbs, programId, targetWave, orderedStepsDesc);
    if (snapRes.error) return snapRes.error;
    const invalidatedSet = applyRollbackStatusAndInvalidation(db, workspaceRoot, orderedStepsDesc, targetWave, laneId, opts.reason, localDb);
    return {
      ok: true,
      available: true,
      waveNum: targetWave,
      targetStepNum: tNum,
      hasSnapshots: snapRes.hasSnapshots,
      rolledBackSteps: orderedStepsDesc.slice().sort((a, b) => a - b),
      stepsWithoutSnapshots: snapRes.stepsWithoutSnapshots.sort((a, b) => a - b),
      invalidatedSteps: Array.from(invalidatedSet).sort((a, b) => a - b),
      restored: snapRes.restored,
      removed: snapRes.removed,
      restoredCount: snapRes.restored.length + snapRes.removed.length
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function collectStepFileCapBreaches(stepOpRows) {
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
    if (fileSet.size > 3) fileCapBreaches.push({ stepNum: sNum, fileCount: fileSet.size, files: Array.from(fileSet) });
  }
  return fileCapBreaches;
}

function auditPlanCollisionsInSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: true, available: false, overlaps: [], fileCapBreaches: [] };
  try {
    const programId = computeProgramId(workspaceRoot, resolveLaneOpt(opts));
    const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
    const hasWaveOpt = opts.waveNum !== null && opts.waveNum !== undefined && String(opts.waveNum).trim() !== '' && Number.isFinite(Number(opts.waveNum));
    const targetWave = hasWaveOpt ? Math.max(1, parseInt(opts.waveNum, 10) || 1) : (prog ? Number(prog.active_wave || 1) : 1);
    const waveRow = db.prepare('SELECT wave_id FROM waves WHERE program_id = ? AND wave_num = ?').get(programId, targetWave);
    if (!waveRow) return { ok: true, available: true, waveNum: targetWave, overlaps: [], fileCapBreaches: [] };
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
    const fileCapBreaches = collectStepFileCapBreaches(stepOpRows);
    return { ok: overlaps.length === 0 && fileCapBreaches.length === 0, available: true, waveNum: targetWave, overlaps, fileCapBreaches };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

module.exports = {
  rollbackToStepInSqlite,
  auditPlanCollisionsInSqlite
};
