/**
 * planning-guard v7.0.1 - L1c Workspace State & HUD Store (pg_db_state.js)
 * Architecture: Acyclic module (imports strictly builtins, pg_state, pg_db_core, pg_db_predicates, pg_db_conn, pg_db_state_maint)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const pgState = require('./pg_state');
const {
  prep,
  normaliseWorkspaceRoot,
  resolveLaneOpt,
  computeLanePartitionKey,
  computeProgramId,
  sanitiseAscii,
  saveStepBaselinesToSqlite,
  getPart2Hook,
  closePlansDb
} = require('./pg_db_core');
const { hasWorkspaceHudVirtualCols } = require('./pg_db_predicates');
const { openPlansDb } = require('./pg_db_conn');
const { loadWorkspaceStateFromSqlite, bumpWorkspaceStateCacheEpoch } = require('./pg_db_state_maint');

const ALLOWED_PROGRAM_PHASES = new Set([
  'DISCUSSION', 'PLAN_LOCKED', 'CCPLAN_PASSED', 'AWAITING_APPROVAL',
  'EXECUTING', 'STEP_FAILED', 'ROLLED_BACK', 'CROSS_FAMILY_PAUSE',
  'AWAITING_XPLAN', 'XPLAN_REMEDIATE', 'XPLAN_PASSED', 'FAILED'
]);

function syncWaveProgramIfNeeded(db, wsNorm, laneId, rawState, progPhase, opts) {
  const hasWaveProgram = Boolean(
    rawState.wave_program &&
    typeof rawState.wave_program === 'object' &&
    Array.isArray(rawState.wave_program.waves) &&
    rawState.wave_program.waves.length > 0
  );
  if (!hasWaveProgram || opts.skipWaveProgramSync === true) return;
  const syncWaveProgramToSqlite = getPart2Hook('syncWaveProgramToSqlite');
  if (!syncWaveProgramToSqlite) return;
  const progId = computeProgramId(wsNorm, laneId);
  try {
    const existingProgRow = prep(db, 'SELECT program_id FROM programs WHERE program_id = ? LIMIT 1').get(progId);
    const allIncomingDone = rawState.wave_program.waves.every(w => {
      const st = String((w && w.status) || '').toUpperCase();
      return st === 'XPLAN_PASSED' || st === 'SKIPPED';
    });
    const skipPostCleanupResurrect = Boolean(
      !existingProgRow &&
      progPhase === 'XPLAN_PASSED' &&
      String(rawState.lane_status || '').toUpperCase() === 'RELEASED' &&
      allIncomingDone
    );
    if (skipPostCleanupResurrect) return;
    let isRollover = Boolean(opts.resetWaves === true || rawState.reset_waves === true || rawState.wave_program.reset_waves === true);
    if (!isRollover && existingProgRow && !allIncomingDone) {
      const existingWaves = prep(db, 'SELECT status FROM waves WHERE program_id = ?').all(progId);
      if (existingWaves.length > 0 && existingWaves.every(w => {
        const st = String((w && w.status) || '').toUpperCase();
        return st === 'XPLAN_PASSED' || st === 'SKIPPED';
      })) {
        isRollover = true;
      }
    }
    syncWaveProgramToSqlite(wsNorm, rawState.wave_program, {
      db,
      laneId,
      feature: rawState.active_feature || undefined,
      resetWaves: isRollover,
      preserveWavePlanNonce: true
    });
  } catch (wpErr) {
    void wpErr;
  }
}

function buildSanitisedStatePayload(rawState, wsNorm, laneId, updatedAt) {
  const completedStepsCount = Array.isArray(rawState.completed_steps)
    ? rawState.completed_steps.filter(s => s && s.status !== 'FAILED').length
    : 0;
  const stateToPersist = {
    ...rawState,
    lane_id: laneId,
    stage: String(rawState.stage || 'STAGE_1_DISCUSSION'),
    workflow_phase: String(rawState.workflow_phase || 'DISCUSSION'),
    workspace_root: wsNorm,
    completed_steps_count: completedStepsCount,
    updated_at: updatedAt
  };
  delete stateToPersist.step_file_baselines;
  delete stateToPersist.cplan_file_baselines;
  delete stateToPersist.wave_program;
  return JSON.stringify(stateToPersist);
}

function upsertWorkspaceStateRow(db, wsHash, wsNorm, rawState, stateJson, updatedAt) {
  if (hasWorkspaceHudVirtualCols(db, false)) {
    prep(db, `
      INSERT INTO workspace_state (
        workspace_hash, workspace_root, next_step_model, execution_mode, working_tree_hash,
        state_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_hash) DO UPDATE SET
        workspace_root = excluded.workspace_root,
        next_step_model = excluded.next_step_model,
        execution_mode = excluded.execution_mode,
        working_tree_hash = excluded.working_tree_hash,
        state_json = excluded.state_json,
        updated_at = excluded.updated_at
    `).run(
      wsHash,
      wsNorm,
      rawState.next_step_model ? String(rawState.next_step_model) : null,
      rawState.execution_mode ? String(rawState.execution_mode) : null,
      rawState.working_tree_hash ? String(rawState.working_tree_hash) : null,
      stateJson,
      updatedAt
    );
    return;
  }
  prep(db, `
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
}

function updateProgramPhaseFromState(db, progId, progPhase, rawState, updatedAt) {
  try {
    const treeHashVal = rawState.working_tree_hash ? String(rawState.working_tree_hash) : null;
    if (ALLOWED_PROGRAM_PHASES.has(progPhase)) {
      prep(db, `
        UPDATE programs
        SET workflow_phase = ?,
            working_tree_hash = COALESCE(?, working_tree_hash),
            updated_at = ?
        WHERE program_id = ?
      `).run(progPhase, treeHashVal, updatedAt, progId);
    } else if (treeHashVal) {
      prep(db, `
        UPDATE programs
        SET working_tree_hash = ?,
            updated_at = ?
        WHERE program_id = ?
      `).run(treeHashVal, updatedAt, progId);
    }
  } catch (progUpdErr) {
    void progUpdErr;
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
    const laneId = resolveLaneOpt(opts, rawState);
    const wsHash = computeLanePartitionKey(wsRootRaw, laneId);
    const updatedAt = rawState.updated_at || new Date().toISOString();
    const progPhase = String(rawState.workflow_phase || '').toUpperCase();
    const progId = computeProgramId(wsNorm, laneId);
    syncWaveProgramIfNeeded(db, wsNorm, laneId, rawState, progPhase, opts);
    const stateJson = buildSanitisedStatePayload(rawState, wsNorm, laneId, updatedAt);
    const hasStepBaselines = Object.prototype.hasOwnProperty.call(rawState, 'step_file_baselines');
    const hasCplanBaselines = Object.prototype.hasOwnProperty.call(rawState, 'cplan_file_baselines');
    db.exec('SAVEPOINT pg_save_ws_state;');
    try {
      if (hasStepBaselines || hasCplanBaselines) {
        saveStepBaselinesToSqlite(
          db, wsHash,
          hasStepBaselines ? (rawState.step_file_baselines || {}) : undefined,
          hasCplanBaselines ? (rawState.cplan_file_baselines || {}) : undefined,
          updatedAt
        );
      }
      upsertWorkspaceStateRow(db, wsHash, wsNorm, rawState, stateJson, updatedAt);
      updateProgramPhaseFromState(db, progId, progPhase, rawState, updatedAt);
      db.exec('RELEASE SAVEPOINT pg_save_ws_state;');
      bumpWorkspaceStateCacheEpoch();
    } catch (spErr) {
      try { db.exec('ROLLBACK TO SAVEPOINT pg_save_ws_state; RELEASE SAVEPOINT pg_save_ws_state;'); } catch (rbErr) { void rbErr; }
      throw spErr;
    }
    return { ok: true, available: true, workspaceHash: wsHash, laneId, workspaceRoot: wsNorm, updatedAt };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function loadHudFromVirtualCols(db, workspaceRoot, hasStepCountCols, opts) {
  const wsNormLower = normaliseWorkspaceRoot(workspaceRoot).toLowerCase();
  const laneId = resolveLaneOpt(opts);
  const wsHash = computeLanePartitionKey(workspaceRoot, laneId);
  const stepCountSelect = hasStepCountCols ? ', total_steps, completed_steps_count' : '';
  const selectSql = `
    SELECT
      workspace_hash, workspace_root, stage, workflow_phase, active_feature,
      plan_nonce, next_step, next_step_model, execution_mode, working_tree_hash, updated_at${stepCountSelect}
    FROM workspace_state
  `;
  let row = prep(db, `${selectSql} WHERE workspace_hash = ? LIMIT 1`).get(wsHash);
  if (!row && laneId === 'default') {
    row = prep(db, `${selectSql} WHERE LOWER(REPLACE(workspace_root, '\\', '/')) = ? AND INSTR(workspace_hash, '--') = 0 LIMIT 1`).get(wsNormLower);
  }
  if (!row) return { ok: true, available: true, found: false, hud: null, source: 'sqlite_hud', laneId };
  return {
    ok: true,
    available: true,
    found: true,
    source: 'sqlite_hud',
    laneId,
    workspaceHash: row.workspace_hash,
    workspaceRoot: row.workspace_root,
    updatedAt: row.updated_at,
    hud: {
      lane_id: laneId,
      stage: row.stage || 'STAGE_1_DISCUSSION',
      workflow_phase: row.workflow_phase || 'DISCUSSION',
      active_feature: row.active_feature || null,
      plan_nonce: row.plan_nonce || null,
      next_step: row.next_step != null ? Number(row.next_step) : null,
      total_steps: row.total_steps != null ? Number(row.total_steps) : null,
      completed_steps_count: row.completed_steps_count != null ? Number(row.completed_steps_count) : null,
      next_step_model: row.next_step_model || null,
      execution_mode: row.execution_mode || null,
      working_tree_hash: row.working_tree_hash || null,
      updated_at: row.updated_at
    }
  };
}

function loadHudFromPreV5Fallback(db, workspaceRoot, opts) {
  const fb = loadWorkspaceStateFromSqlite(workspaceRoot, { ...opts, db });
  if (!fb || !fb.found || !fb.state) {
    return { ok: true, available: true, found: false, hud: null, source: 'pre_v5_fallback' };
  }
  const st = fb.state;
  return {
    ok: true,
    available: true,
    found: true,
    source: 'pre_v5_fallback',
    laneId: fb.laneId || resolveLaneOpt(opts),
    workspaceHash: fb.workspaceHash,
    workspaceRoot: fb.workspaceRoot,
    updatedAt: fb.updatedAt,
    hud: {
      lane_id: fb.laneId || st.lane_id || 'default',
      stage: st.stage || 'STAGE_1_DISCUSSION',
      workflow_phase: st.workflow_phase || 'DISCUSSION',
      active_feature: st.active_feature || null,
      plan_nonce: st.plan_nonce || null,
      next_step: st.next_step != null ? Number(st.next_step) : null,
      total_steps: (st.plan && Array.isArray(st.plan.steps)) ? st.plan.steps.length : 0,
      completed_steps_count: Array.isArray(st.completed_steps)
        ? st.completed_steps.filter(s => s && s.status !== 'FAILED').length
        : 0,
      next_step_model: st.next_step_model || null,
      execution_mode: st.execution_mode || null,
      working_tree_hash: st.working_tree_hash || null,
      updated_at: fb.updatedAt
    }
  };
}

function loadWorkspaceHudFromSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: false, available: false, found: false, hud: null, source: 'none' };
  try {
    const tbl = prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_state'").get();
    if (!tbl) return { ok: true, available: true, found: false, hud: null, source: 'none' };
    const cols = db.prepare('PRAGMA table_xinfo(workspace_state)').all();
    const colSet = new Set(cols.map(c => String(c && c.name).toLowerCase()));
    const hasHudCols = ['stage', 'workflow_phase', 'active_feature', 'plan_nonce', 'next_step'].every(k => colSet.has(k));
    if (hasHudCols) {
      const hasStepCountCols = colSet.has('total_steps') && colSet.has('completed_steps_count');
      return loadHudFromVirtualCols(db, workspaceRoot, hasStepCountCols, opts);
    }
    return loadHudFromPreV5Fallback(db, workspaceRoot, opts);
  } catch (err) {
    void err;
    return { ok: true, available: false, found: false, hud: null, source: 'error' };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function getLatestWorkspaceRootFromSqlite(opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return null;
  try {
    const tbl = prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_state'").get();
    if (!tbl) return null;
    const rows = prep(db, 'SELECT workspace_root FROM workspace_state ORDER BY updated_at DESC LIMIT 10').all();
    for (const r of rows) {
      const wr = r && r.workspace_root ? String(r.workspace_root).trim() : '';
      if (!wr) continue;
      if (opts.excludeMock !== false && /__mock/i.test(wr)) continue;
      if (opts.excludeIdeBinary !== false && pgState && typeof pgState.isIdeBinaryDirectory === 'function' && pgState.isIdeBinaryDirectory(wr)) continue;
      if (fs.existsSync(wr)) return path.resolve(wr);
    }
    return null;
  } catch (err) {
    void err;
    return null;
  } finally {
    if (localDb) closePlansDb(db);
  }
}

module.exports = {
  saveWorkspaceStateToSqlite,
  loadWorkspaceHudFromSqlite,
  getLatestWorkspaceRootFromSqlite
};
