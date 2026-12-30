/**
 * planning-guard v7.0.1 - Program Stubs, Status & Slice Cache (pg_db_programs.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:fs, ./pg_db_core, ./pg_db_conn)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const pgDbCore = require('./pg_db_core');
const pgDbConn = require('./pg_db_conn');

const {
  getPlansDbPath,
  closePlansDb,
  normaliseWorkspaceRoot,
  computeWorkspaceHash,
  resolveLaneOpt,
  computeLanePartitionKey,
  computeProgramId,
  sanitiseAscii
} = pgDbCore;

const { openPlansDb } = pgDbConn;

function upsertProgramStub(db, workspaceRoot, overrides = {}) {
  const nowIso = new Date().toISOString();
  const wsNorm = normaliseWorkspaceRoot(workspaceRoot);
  const laneId = resolveLaneOpt(overrides);
  const baseWsHash = computeWorkspaceHash(workspaceRoot);
  const wsHash = computeLanePartitionKey(workspaceRoot, laneId);
  const programId = `PRG-${wsHash}`;
  const existing = db.prepare('SELECT * FROM programs WHERE program_id = ?').get(programId);
  const feature = sanitiseAscii(overrides.feature || (existing && existing.feature) || 'Active Program');
  const planPath = overrides.plan_path !== undefined ? overrides.plan_path : (existing && existing.plan_path) || null;
  const planViewPath = overrides.plan_view_path !== undefined ? overrides.plan_view_path : (existing && existing.plan_view_path) || null;
  const planNonce = overrides.plan_nonce !== undefined ? overrides.plan_nonce : (existing && existing.plan_nonce) || null;
  const planVersion = overrides.plan_version !== undefined ? overrides.plan_version : (existing && existing.plan_version) || '4.2';
  const profile = overrides.executor_profile !== undefined ? overrides.executor_profile : (existing && existing.executor_profile) || 'helium';
  const treeHash = overrides.working_tree_hash !== undefined ? overrides.working_tree_hash : (existing && existing.working_tree_hash) || null;
  const phase = overrides.workflow_phase !== undefined ? overrides.workflow_phase : (existing && existing.workflow_phase) || 'PLAN_LOCKED';
  const activeWave = Number.isFinite(Number(overrides.active_wave))
    ? Number(overrides.active_wave)
    : ((existing && Number(existing.active_wave)) || 1);
  const programSlug = overrides.program_slug !== undefined ? (overrides.program_slug ? sanitiseAscii(overrides.program_slug) : null) : null;
  const programMdPath = overrides.program_md_path !== undefined ? (overrides.program_md_path ? String(overrides.program_md_path) : null) : null;
  const programDir = overrides.program_dir !== undefined ? (overrides.program_dir ? String(overrides.program_dir) : null) : null;
  const totalWaves = (overrides.total_waves !== undefined && overrides.total_waves !== null && Number.isFinite(Number(overrides.total_waves)))
    ? Math.max(0, parseInt(overrides.total_waves, 10))
    : null;
  const createdAt = (existing && existing.created_at) || overrides.created_at || nowIso;

  db.prepare(`
    INSERT INTO programs (
      program_id, workspace_hash, workspace_root, feature, plan_path, plan_view_path,
      plan_nonce, plan_version, executor_profile, working_tree_hash, workflow_phase,
      active_wave, program_slug, program_md_path, program_dir, total_waves, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 0), ?, ?)
    ON CONFLICT(program_id) DO UPDATE SET
      workspace_root = excluded.workspace_root,
      feature = excluded.feature,
      plan_path = COALESCE(excluded.plan_path, programs.plan_path),
      plan_view_path = COALESCE(excluded.plan_view_path, programs.plan_view_path),
      plan_nonce = COALESCE(excluded.plan_nonce, programs.plan_nonce),
      plan_version = COALESCE(excluded.plan_version, programs.plan_version),
      executor_profile = COALESCE(excluded.executor_profile, programs.executor_profile),
      working_tree_hash = COALESCE(excluded.working_tree_hash, programs.working_tree_hash),
      workflow_phase = COALESCE(excluded.workflow_phase, programs.workflow_phase),
      active_wave = excluded.active_wave,
      program_slug = COALESCE(excluded.program_slug, programs.program_slug),
      program_md_path = COALESCE(excluded.program_md_path, programs.program_md_path),
      program_dir = COALESCE(excluded.program_dir, programs.program_dir),
      total_waves = COALESCE(?, programs.total_waves),
      updated_at = excluded.updated_at
  `).run(
    programId, wsHash, wsNorm, feature, planPath, planViewPath,
    planNonce, planVersion, profile, treeHash, phase, activeWave,
    programSlug, programMdPath, programDir, totalWaves, createdAt, nowIso,
    totalWaves
  );
  return { programId, wsHash, baseWsHash, laneId, wsNorm, nowIso };
}

function markStepStatusInSqlite(workspaceRoot, stepNum, status, meta = {}, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false };
  try {
    const programId = computeProgramId(workspaceRoot, resolveLaneOpt(opts, meta));
    const sNum = Math.max(1, parseInt(stepNum, 10) || 1);
    const normStatus = String(status || 'COMPLETED').toUpperCase();
    const nowIso = meta.completed_at || new Date().toISOString();
    const treeHashAfter = meta.tree_hash_after || meta.treeHashAfter || null;
    const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(programId);
    const activeWave = prog ? Number(prog.active_wave || 1) : 1;
    const hasWaveOpt = opts.waveNum !== null && opts.waveNum !== undefined && String(opts.waveNum).trim() !== '' && Number.isFinite(Number(opts.waveNum));
    const targetWave = hasWaveOpt
      ? Math.max(1, parseInt(opts.waveNum, 10) || 1)
      : activeWave;
    const stepRow = db.prepare(`
      SELECT s.step_id FROM steps s
      JOIN waves w ON w.wave_id = s.wave_id
      WHERE s.program_id = ? AND w.wave_num = ? AND s.step_num = ?
      LIMIT 1
    `).get(programId, targetWave, sNum);
    if (!stepRow) return { ok: true, available: true, updated: 0 };
    const info = db.prepare(`
      UPDATE steps
      SET status = ?,
          summary = COALESCE(?, summary),
          is_stale = CASE WHEN ? = 1 THEN is_stale ELSE 0 END,
          stale_reason = CASE WHEN ? = 1 THEN stale_reason ELSE NULL END,
          tree_hash_after = CASE WHEN ? = 'PENDING' THEN NULL ELSE COALESCE(?, tree_hash_after) END,
          completed_at = ?
      WHERE step_id = ?
    `).run(
      normStatus,
      meta.summary ? sanitiseAscii(meta.summary) : null,
      opts.preserveStale ? 1 : 0,
      opts.preserveStale ? 1 : 0,
      normStatus,
      treeHashAfter,
      normStatus === 'PENDING' ? null : nowIso,
      stepRow.step_id
    );
    db.prepare('UPDATE ops SET status = ? WHERE step_id = ?').run(normStatus, stepRow.step_id);
    return { ok: true, available: true, updated: info.changes };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function markWaveStatusInSqlite(workspaceRoot, waveNum, status, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false };
  try {
    const programId = computeProgramId(workspaceRoot, resolveLaneOpt(opts));
    const wNum = Math.max(1, parseInt(waveNum, 10) || 1);
    const normStatus = String(status || 'ACTIVE').toUpperCase();
    const nowIso = new Date().toISOString();
    const remInc = opts.incrementRemediation ? 1 : 0;
    const info = db.prepare(`
      UPDATE waves
      SET status = ?,
          remediation_pass_count = remediation_pass_count + ?,
          updated_at = ?
      WHERE program_id = ? AND wave_num = ?
    `).run(normStatus, remInc, nowIso, programId, wNum);
    let advancedActiveWave = null;
    if (normStatus === 'XPLAN_PASSED' && opts.advanceActiveWave !== false) {
      const nextPending = db.prepare(`
        SELECT wave_num
        FROM waves
        WHERE program_id = ? AND wave_num > ? AND status = 'PENDING'
        ORDER BY wave_num ASC
        LIMIT 1
      `).get(programId, wNum);
      if (nextPending && Number.isFinite(Number(nextPending.wave_num))) {
        advancedActiveWave = Number(nextPending.wave_num);
        db.prepare('UPDATE programs SET active_wave = ?, updated_at = ? WHERE program_id = ?').run(advancedActiveWave, nowIso, programId);
      }
    }
    return {
      ok: true,
      available: true,
      waveNum: wNum,
      status: normStatus,
      updated: info.changes,
      activeWave: advancedActiveWave
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function readProgramOverviewFromSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, program: null, waves: [] };
  try {
    const laneId = resolveLaneOpt(opts);
    const programId = computeProgramId(workspaceRoot, laneId);
    const prog = db.prepare('SELECT * FROM programs WHERE program_id = ?').get(programId);
    if (!prog) {
      return { ok: false, available: true, programId, program: null, waves: [], activeWave: 1, totalWaves: 0, doneCount: 0, pendingCount: 0, activeWaveRow: null };
    }
    const waves = db.prepare('SELECT * FROM waves WHERE program_id = ? ORDER BY wave_num ASC').all(programId);
    const activeWave = Math.max(1, Number(prog.active_wave) || 1);
    const doneCount = waves.filter(w => {
      const st = String(w.status || '').toUpperCase();
      return st === 'XPLAN_PASSED' || st === 'SKIPPED';
    }).length;
    const pendingCount = waves.filter(w => String(w.status || 'PENDING').toUpperCase() === 'PENDING').length;
    const activeWaveRow = waves.find(w => Number(w.wave_num) === activeWave) || null;
    return {
      ok: true,
      available: true,
      programId,
      program: prog,
      waves,
      activeWave,
      totalWaves: waves.length,
      doneCount,
      pendingCount,
      activeWaveRow
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function normaliseSliceSessionScope(opts = {}, meta = {}) {
  const raw = (opts && opts.sessionScope !== undefined && opts.sessionScope !== null)
    ? opts.sessionScope
    : ((meta && meta.sessionScope !== undefined && meta.sessionScope !== null) ? meta.sessionScope : '');
  return String(raw || '').trim();
}

function hasSliceInCache(workspaceRoot, sessionKey, opts = {}) {
  const keyStr = String(sessionKey || '').trim();
  if (!keyStr) return false;
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return false;
  try {
    const programId = computeProgramId(workspaceRoot, resolveLaneOpt(opts));
    const sessionScope = normaliseSliceSessionScope(opts);
    const scopedKey = sessionScope ? `${sessionScope}::${keyStr}` : keyStr;
    const fullKey = `${programId}|${scopedKey}`;
    const row = db.prepare('SELECT 1 AS hit FROM slice_cache WHERE cache_key = ? OR (program_id = ? AND session_key = ?) LIMIT 1').get(fullKey, programId, scopedKey);
    return Boolean(row);
  } catch (_) {
    return false;
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function recordSliceInCache(workspaceRoot, metaOrKey, opts = {}) {
  const meta = (metaOrKey && typeof metaOrKey === 'object') ? metaOrKey : { sessionKey: String(metaOrKey || '') };
  const keyStr = String(meta.sessionKey || meta.cacheKey || meta.key || '').trim();
  if (!keyStr) return { ok: false, available: false };
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false };
  try {
    const laneId = resolveLaneOpt(opts, meta);
    const programId = computeProgramId(workspaceRoot, laneId);
    const existingProg = db.prepare('SELECT 1 FROM programs WHERE program_id = ?').get(programId);
    const nowIso = new Date().toISOString();
    if (!existingProg) {
      upsertProgramStub(db, workspaceRoot, { feature: opts.feature, laneId });
    }
    const sessionScope = normaliseSliceSessionScope(opts, meta);
    const scopedKey = sessionScope ? `${sessionScope}::${keyStr}` : keyStr;
    const cacheKey = `${programId}|${scopedKey}`;
    db.prepare(`
      INSERT INTO slice_cache (cache_key, program_id, session_key, target_file, start_line, end_line, slice_hash, sent_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET sent_at = excluded.sent_at
    `).run(
      cacheKey,
      programId,
      scopedKey,
      meta.targetFile || meta.relFile || null,
      Number.isFinite(Number(meta.startLine)) ? Number(meta.startLine) : null,
      Number.isFinite(Number(meta.endLine)) ? Number(meta.endLine) : null,
      meta.sliceHash || null,
      nowIso
    );
    return { ok: true, available: true, cacheKey };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function clearSliceCacheInSqlite(workspaceRoot, opts = {}) {
  const dbPath = getPlansDbPath(opts.dbPath);
  if (!dbPath || (!opts.db && !fs.existsSync(dbPath))) {
    return { ok: true, available: false, cleared: 0 };
  }
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(dbPath);
  if (!db) return { ok: false, available: false, cleared: 0 };
  try {
    const programId = computeProgramId(workspaceRoot, resolveLaneOpt(opts));
    const sessionScope = normaliseSliceSessionScope(opts);
    let info;
    if (sessionScope) {
      const likePrefix = `${sessionScope.replace(/[\\%_]/g, '\\$&')}::%`;
      info = db.prepare("DELETE FROM slice_cache WHERE program_id = ? AND session_key LIKE ? ESCAPE '\\'").run(programId, likePrefix);
    } else {
      info = db.prepare('DELETE FROM slice_cache WHERE program_id = ?').run(programId);
    }
    return { ok: true, available: true, cleared: Number(info && info.changes) || 0 };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

module.exports = {
  upsertProgramStub,
  markStepStatusInSqlite,
  markWaveStatusInSqlite,
  readProgramOverviewFromSqlite,
  normaliseSliceSessionScope,
  hasSliceInCache,
  recordSliceInCache,
  clearSliceCacheInSqlite
};
