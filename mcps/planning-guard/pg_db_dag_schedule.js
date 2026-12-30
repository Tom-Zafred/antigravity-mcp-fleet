/**
 * planning-guard v7.0.1 - L1c DAG Topological Scheduler (pg_db_dag_schedule.js)
 * Architecture: Acyclic module (imports strictly ./pg_db_core, ./pg_db_conn)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const { resolveLaneOpt, computeProgramId, closePlansDb } = require('./pg_db_core');
const { openPlansDb } = require('./pg_db_conn');

function resolveScheduleWaveContext(db, workspaceRoot, opts, stateObj) {
  const programId = computeProgramId(workspaceRoot, resolveLaneOpt(opts, stateObj));
  const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
  const hasWaveOpt = opts.waveNum !== undefined && opts.waveNum !== null && String(opts.waveNum).trim() !== '' && Number.isFinite(Number(opts.waveNum));
  const targetWave = hasWaveOpt ? Math.max(1, parseInt(opts.waveNum, 10) || 1) : (prog ? Number(prog.active_wave || 1) : 1);
  return { programId, targetWave, waveId: `${programId}:W${targetWave}` };
}

function checkExpectedPlanNonce(db, programId, waveId, targetWave, opts) {
  const expectedPlanNonce = opts.planNonce ||
    (opts.state && (opts.state.plan_nonce || (opts.state.plan && opts.state.plan.plan_nonce))) ||
    null;
  if (!expectedPlanNonce) return null;
  const progNonceRow = db.prepare('SELECT plan_nonce FROM programs WHERE program_id = ?').get(programId);
  const waveNonceRow = db.prepare('SELECT plan_nonce FROM waves WHERE wave_id = ?').get(waveId);
  const dbPlanNonce = (waveNonceRow && waveNonceRow.plan_nonce) || (progNonceRow && progNonceRow.plan_nonce) || null;
  if (!dbPlanNonce || String(dbPlanNonce) === String(expectedPlanNonce)) return null;
  return {
    ok: false,
    available: true,
    staleNonce: true,
    sqlitePlanNonce: String(dbPlanNonce),
    expectedPlanNonce: String(expectedPlanNonce),
    waveNum: targetWave,
    hasDeps: false,
    depEdgeCount: 0,
    readySteps: [],
    readyStepNums: [],
    batchableGroups: [],
    blockedSteps: [],
    anirBanner: ''
  };
}

function fetchWaveDepsAndFiles(db, waveId) {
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
  } catch (err) {
    void err;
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
    if (norm && !filesByStepId.get(r.step_id).includes(norm)) filesByStepId.get(r.step_id).push(norm);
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
  return { depEdgeCount: depRows.length, filesByStepId, depsByStepId };
}

function partitionReadyAndBlockedSteps(allSteps, depsByStepId, filesByStepId) {
  const readySteps = [];
  const blockedSteps = [];
  for (const s of allSteps) {
    const sDeps = depsByStepId.get(s.step_id) || [];
    const unmet = sDeps.filter(d => d.status !== 'COMPLETED' || d.isStale);
    const item = {
      stepNum: Number(s.step_num),
      stepId: s.step_id,
      title: s.title,
      modelTier: s.model_tier,
      status: String(s.status || 'PENDING').toUpperCase(),
      isStale: Number(s.is_stale || 0) === 1,
      targetFiles: filesByStepId.get(s.step_id) || [],
      deps: sDeps.map(d => d.stepNum)
    };
    if (item.status === 'PENDING' && unmet.length === 0) readySteps.push(item);
    else if (item.status === 'PENDING') blockedSteps.push({ ...item, blockedBy: unmet.map(d => d.stepNum) });
  }
  return { readySteps, blockedSteps };
}

function groupBatchableReadySteps(readySteps) {
  const groups = [];
  for (const st of readySteps) {
    let placed = false;
    for (const g of groups) {
      if (g.modelTier !== st.modelTier) continue;
      if (st.targetFiles.some(f => g.fileSet.has(f))) continue;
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
    if (!placed) {
      groups.push({ steps: [st.stepNum], targetFiles: [...st.targetFiles], modelTier: st.modelTier, fileSet: new Set(st.targetFiles) });
    }
  }
  return groups.map(g => ({ steps: g.steps, targetFiles: g.targetFiles, modelTier: g.modelTier }));
}

function getReadyStepsInSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  const emptyRes = (ok, available, waveNum) => ({
    ok, available, ...(waveNum != null ? { waveNum } : {}),
    hasDeps: false, depEdgeCount: 0, readySteps: [], readyStepNums: [],
    batchableGroups: [], blockedSteps: [], anirBanner: '[READY_STEPS: NONE | BATCHES: NONE]'
  });
  if (!db) return emptyRes(false, false);
  try {
    const { programId, targetWave, waveId } = resolveScheduleWaveContext(db, workspaceRoot, opts, opts.state);
    const staleRes = checkExpectedPlanNonce(db, programId, waveId, targetWave, opts);
    if (staleRes) return staleRes;
    const allSteps = db.prepare('SELECT * FROM steps WHERE wave_id = ? ORDER BY step_num ASC').all(waveId);
    if (allSteps.length === 0) return emptyRes(true, true, targetWave);
    const { depEdgeCount, filesByStepId, depsByStepId } = fetchWaveDepsAndFiles(db, waveId);
    const { readySteps, blockedSteps } = partitionReadyAndBlockedSteps(allSteps, depsByStepId, filesByStepId);
    const batchableGroups = groupBatchableReadySteps(readySteps);
    const readyStepNums = readySteps.map(r => r.stepNum);
    const readyStr = readyStepNums.length > 0 ? readyStepNums.map(n => `S${n}`).join(', ') : 'NONE';
    const batchStr = batchableGroups.length > 0
      ? batchableGroups.map(g => `[${g.steps.map(n => `S${n}`).join('+')}]`).join(', ')
      : 'NONE';
    return {
      ok: true, available: true, waveNum: targetWave,
      hasDeps: depEdgeCount > 0, depEdgeCount, readySteps, readyStepNums,
      batchableGroups, blockedSteps, anirBanner: `[READY_STEPS: ${readyStr} | BATCHES: ${batchStr}]`
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function queryDagScheduleRows(db, waveId) {
  return db.prepare(`
    WITH RECURSIVE wave_steps AS (
      SELECT step_id, step_num, title, model_tier, status, is_stale
      FROM steps
      WHERE wave_id = ?
    ),
    dag_depth(step_id, depth, path) AS (
      SELECT ws.step_id, 1, ',' || ws.step_id || ','
      FROM wave_steps ws
      WHERE NOT EXISTS (
        SELECT 1 FROM step_deps d
        JOIN wave_steps p ON p.step_id = d.depends_on_step_id
        WHERE d.step_id = ws.step_id
      )
      UNION ALL
      SELECT d.step_id, dd.depth + 1, dd.path || d.step_id || ','
      FROM dag_depth dd
      JOIN step_deps d ON d.depends_on_step_id = dd.step_id
      JOIN wave_steps ws ON ws.step_id = d.step_id
      WHERE dd.depth < 64 AND INSTR(dd.path, ',' || d.step_id || ',') = 0
    )
    SELECT
      ws.step_id, ws.step_num, ws.title, ws.model_tier, ws.status, ws.is_stale,
      COALESCE(MAX(dd.depth), 1) AS critical_depth
    FROM wave_steps ws
    LEFT JOIN dag_depth dd ON dd.step_id = ws.step_id
    GROUP BY ws.step_id
    ORDER BY critical_depth ASC, ws.step_num ASC
  `).all(waveId);
}

function buildDagScheduleSummary(rows) {
  const byLevel = new Map();
  const steps = [];
  let criticalPathDepth = 0;
  for (const r of rows) {
    const depth = Number(r.critical_depth || 1);
    if (depth > criticalPathDepth) criticalPathDepth = depth;
    const item = {
      stepNum: Number(r.step_num),
      stepId: r.step_id,
      title: r.title,
      modelTier: r.model_tier,
      status: String(r.status || 'PENDING').toUpperCase(),
      isStale: Number(r.is_stale || 0) === 1,
      depth
    };
    steps.push(item);
    if (!byLevel.has(depth)) byLevel.set(depth, []);
    byLevel.get(depth).push(item);
  }
  const batches = Array.from(byLevel.keys()).sort((a, b) => a - b).map(level => {
    const grp = byLevel.get(level);
    return { level, stepNums: grp.map(s => s.stepNum), steps: grp };
  });
  const levelsStr = batches.length > 0
    ? batches.map(b => `[${b.stepNums.map(n => `S${n}`).join(',')}]`).join('->')
    : 'NONE';
  return { criticalPathDepth, batches, steps, anirBanner: `[DAG_SCHEDULE: DEPTH=${criticalPathDepth} | LEVELS=${levelsStr}]` };
}

function getDagScheduleInSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) {
    return {
      ok: false, available: false, criticalPathDepth: 0,
      batches: [], steps: [], anirBanner: '[DAG_SCHEDULE: DEPTH=0 | LEVELS=NONE]'
    };
  }
  try {
    const { targetWave, waveId } = resolveScheduleWaveContext(db, workspaceRoot, opts, null);
    const rows = queryDagScheduleRows(db, waveId);
    const summary = buildDagScheduleSummary(rows);
    return { ok: true, available: true, waveNum: targetWave, ...summary };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

module.exports = {
  getReadyStepsInSqlite,
  getDagScheduleInSqlite
};
