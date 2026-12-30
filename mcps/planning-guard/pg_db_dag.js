/**
 * planning-guard v7.0.1 - L1c Step DAG Cycle & Downstream Invalidation (pg_db_dag.js)
 * Architecture: Acyclic module (imports strictly ./pg_db_core, ./pg_db_conn)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const { resolveLaneOpt, computeProgramId, sanitiseAscii, closePlansDb } = require('./pg_db_core');
const { openPlansDb } = require('./pg_db_conn');

function resolveDagTargetWave(db, workspaceRoot, opts) {
  const programId = computeProgramId(workspaceRoot, resolveLaneOpt(opts));
  const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
  const hasWaveOpt = opts.waveNum !== undefined && opts.waveNum !== null && String(opts.waveNum).trim() !== '' && Number.isFinite(Number(opts.waveNum));
  const targetWave = hasWaveOpt ? Math.max(1, parseInt(opts.waveNum, 10) || 1) : (prog ? Number(prog.active_wave || 1) : 1);
  return { programId, targetWave, waveId: `${programId}:W${targetWave}` };
}

function formatCycleRow(r) {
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
}

function detectStepCyclesInSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: true, available: false, hasCycle: false, cycles: [] };
  try {
    const { targetWave, waveId } = resolveDagTargetWave(db, workspaceRoot, opts);
    const depTbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'step_deps'").get();
    if (!depTbl) return { ok: true, available: true, hasCycle: false, waveNum: targetWave, cycles: [] };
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
    const cycles = cycleRows.map(formatCycleRow);
    return { ok: cycles.length === 0, available: true, hasCycle: cycles.length > 0, waveNum: targetWave, cycles };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function queryDownstreamStepRows(db, originStepId) {
  return db.prepare(`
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
}

function applyDownstreamInvalidation(db, downstreamRows, reason, localDb) {
  const runUpdates = () => {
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
  if (!localDb) {
    runUpdates();
    return;
  }
  db.exec('BEGIN IMMEDIATE;');
  try {
    runUpdates();
    db.exec('COMMIT;');
  } catch (txErr) {
    try { db.exec('ROLLBACK;'); } catch (rbErr) { void rbErr; }
    throw txErr;
  }
}

function invalidateDownstreamStepsInSqlite(workspaceRoot, originStepNum, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, invalidatedSteps: [], invalidatedStepIds: [] };
  try {
    const sNum = Math.max(1, parseInt(originStepNum, 10) || 1);
    const { targetWave, waveId } = resolveDagTargetWave(db, workspaceRoot, opts);
    const originStepId = `${waveId}:S${sNum}`;
    const reason = sanitiseAscii(opts.reason || `Upstream S${sNum} rolled back`);
    const downstreamRows = queryDownstreamStepRows(db, originStepId);
    if (downstreamRows.length > 0) applyDownstreamInvalidation(db, downstreamRows, reason, localDb);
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

module.exports = {
  detectStepCyclesInSqlite,
  invalidateDownstreamStepsInSqlite
};
