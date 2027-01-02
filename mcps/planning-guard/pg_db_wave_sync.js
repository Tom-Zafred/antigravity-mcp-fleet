/**
 * planning-guard v7.0.1 - Wave Program SQLite Sync (pg_db_wave_sync.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:path, ./pg_state, ./pg_db_core, ./pg_db_conn, ./pg_db_programs)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const path = require('node:path');
const pgState = require('./pg_state');
const pgDbCore = require('./pg_db_core');
const pgDbConn = require('./pg_db_conn');
const pgDbPrograms = require('./pg_db_programs');

const {
  prep,
  closePlansDb,
  resolveLaneOpt,
  computeProgramId,
  sanitiseAscii
} = pgDbCore;

const { openPlansDb } = pgDbConn;
const { upsertProgramStub } = pgDbPrograms;

const VALID_WAVE_STATUSES = new Set([
  'PENDING', 'ACTIVE', 'REMEDIATING', 'EXECUTED_UNAUDITED', 'XPLAN_PASSED', 'FAILED', 'SKIPPED'
]);

function normaliseWaveEntries(waveProgram, programId, resetWaves) {
  const normalizedWaves = [];
  const keepNums = new Set();
  for (const w of waveProgram.waves) {
    if (!w || typeof w !== 'object') continue;
    const wNum = Math.max(1, parseInt(w.wave_num, 10) || 1);
    const rawStatus = String(w.status || 'PENDING').toUpperCase();
    const status = VALID_WAVE_STATUSES.has(rawStatus) ? rawStatus : 'PENDING';
    const label = sanitiseAscii(w.label || `Wave ${wNum}`);
    const passCount = resetWaves
      ? 0
      : (Number.isFinite(Number(w.remediation_pass_count)) ? Math.max(0, parseInt(w.remediation_pass_count, 10)) : 0);
    keepNums.add(wNum);
    normalizedWaves.push({
      wId: `${programId}:W${wNum}`,
      wNum,
      label,
      status,
      passCount,
      planPath: w.plan_path ? String(w.plan_path) : null,
      planNonce: w.plan_nonce ? String(w.plan_nonce) : null,
      conversationId: w.conversation_id ? String(w.conversation_id) : null,
      waveMdPath: w.wave_md_path ? String(w.wave_md_path) : null,
      phaseLabel: (w.phase_label || w.phase) ? sanitiseAscii(w.phase_label || w.phase) : null,
      summary: w.summary ? sanitiseAscii(w.summary) : null
    });
  }
  return { normalizedWaves, keepNums };
}

function buildWaveUpsertStatement(db, resetWaves, preserveWavePlanNonce) {
  if (resetWaves) {
    return db.prepare(`
      INSERT INTO waves (wave_id, program_id, wave_num, label, status, remediation_pass_count, plan_path, plan_nonce, conversation_id, wave_md_path, phase_label, summary, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(program_id, wave_num) DO UPDATE SET
        label = excluded.label,
        status = excluded.status,
        remediation_pass_count = excluded.remediation_pass_count,
        plan_path = excluded.plan_path,
        plan_nonce = excluded.plan_nonce,
        conversation_id = excluded.conversation_id,
        wave_md_path = excluded.wave_md_path,
        phase_label = excluded.phase_label,
        summary = excluded.summary,
        updated_at = excluded.updated_at
    `);
  }
  const nonceExpr = preserveWavePlanNonce
    ? 'COALESCE(waves.plan_nonce, excluded.plan_nonce)'
    : 'COALESCE(excluded.plan_nonce, waves.plan_nonce)';
  return db.prepare(`
    INSERT INTO waves (wave_id, program_id, wave_num, label, status, remediation_pass_count, plan_path, plan_nonce, conversation_id, wave_md_path, phase_label, summary, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(program_id, wave_num) DO UPDATE SET
      label = excluded.label,
      status = excluded.status,
      remediation_pass_count = excluded.remediation_pass_count,
      plan_path = COALESCE(excluded.plan_path, waves.plan_path),
      plan_nonce = ${nonceExpr},
      conversation_id = COALESCE(excluded.conversation_id, waves.conversation_id),
      wave_md_path = COALESCE(excluded.wave_md_path, waves.wave_md_path),
      phase_label = COALESCE(excluded.phase_label, waves.phase_label),
      summary = COALESCE(excluded.summary, waves.summary),
      updated_at = excluded.updated_at
  `);
}

function persistWaveRowsInTx(db, params) {
  const {
    programId, activeWave, progSlug, progMdPath, progDir, nowIso,
    resetWaves, preserveWavePlanNonce, normalizedWaves, keepNums
  } = params;
  let synced = 0;
  let pruned = 0;
  db.exec('BEGIN IMMEDIATE;');
  try {
    db.prepare(`
      UPDATE programs
      SET active_wave = ?,
          program_slug = COALESCE(?, program_slug),
          program_md_path = COALESCE(?, program_md_path),
          program_dir = COALESCE(?, program_dir),
          updated_at = ?
      WHERE program_id = ?
    `).run(
      activeWave,
      progSlug ? sanitiseAscii(progSlug) : null,
      progMdPath ? String(progMdPath) : null,
      progDir ? String(progDir) : null,
      nowIso,
      programId
    );
    if (resetWaves && normalizedWaves.length > 0) {
      const existingWaves = db.prepare('SELECT wave_id, wave_num FROM waves WHERE program_id = ?').all(programId);
      const delWave = db.prepare('DELETE FROM waves WHERE wave_id = ?');
      for (const ew of existingWaves) {
        if (!keepNums.has(Number(ew.wave_num)) && ew.wave_id) {
          const info = delWave.run(ew.wave_id);
          pruned += Number(info && info.changes) || 0;
        }
      }
    }
    const insWave = buildWaveUpsertStatement(db, resetWaves, preserveWavePlanNonce);
    for (const nw of normalizedWaves) {
      insWave.run(
        nw.wId, programId, nw.wNum, nw.label, nw.status, nw.passCount,
        nw.planPath, nw.planNonce, nw.conversationId, nw.waveMdPath,
        nw.phaseLabel, nw.summary, nowIso
      );
      synced++;
    }
    db.prepare(`
      UPDATE programs
      SET total_waves = (SELECT COUNT(*) FROM waves WHERE program_id = ?),
          updated_at = ?
      WHERE program_id = ?
    `).run(programId, nowIso, programId);
    db.exec('COMMIT;');
    return { synced, pruned };
  } catch (txErr) {
    try { db.exec('ROLLBACK;'); } catch (rbErr) { void rbErr; }
    throw txErr;
  }
}

function maybeMaterialiseProgramMd(db, workspaceRoot, opts, ctx) {
  if (opts.materialiseProgramMd !== true || typeof pgState.writeProgramMasterMarkdown !== 'function') {
    return null;
  }
  const { programId, laneId, progSlug, progMdPath, activeWave, nowIso } = ctx;
  const progRow = db.prepare('SELECT * FROM programs WHERE program_id = ?').get(programId);
  const explicitOrSavedMd = progMdPath || (progRow && progRow.program_md_path) || '';
  const derivedProgramsDir = opts.programsDir || (
    opts.dbPath ? path.join(path.dirname(path.resolve(opts.dbPath)), 'programs') : undefined
  );
  let fallbackResolved = null;
  if (!explicitOrSavedMd && typeof pgState.resolveProgramPaths === 'function') {
    fallbackResolved = pgState.resolveProgramPaths(workspaceRoot, {
      laneId,
      programsDir: derivedProgramsDir,
      programSlug: progSlug || (progRow && progRow.program_slug) || opts.feature
    });
  }
  const mdTarget = explicitOrSavedMd || (fallbackResolved ? fallbackResolved.programMdPath : '');
  if (!mdTarget) return null;
  const allWaves = db.prepare('SELECT * FROM waves WHERE program_id = ? ORDER BY wave_num ASC').all(programId);
  const programMdWrite = pgState.writeProgramMasterMarkdown(mdTarget, {
    title: opts.feature || (progRow && progRow.feature) || progSlug || 'Program Roadmap',
    program_slug: progSlug || (progRow && progRow.program_slug) || (fallbackResolved ? fallbackResolved.slug : undefined),
    workspace_root: workspaceRoot,
    programsDir: derivedProgramsDir,
    active_wave: activeWave,
    total_waves: allWaves.length,
    waves: allWaves,
    updated_at: nowIso
  });
  if (fallbackResolved && programMdWrite && programMdWrite.ok) {
    db.prepare(`
      UPDATE programs
      SET program_slug = COALESCE(program_slug, ?),
          program_md_path = COALESCE(program_md_path, ?),
          program_dir = COALESCE(program_dir, ?),
          updated_at = ?
      WHERE program_id = ?
    `).run(
      fallbackResolved.slug ? sanitiseAscii(fallbackResolved.slug) : null,
      fallbackResolved.programMdPath ? String(fallbackResolved.programMdPath) : null,
      fallbackResolved.programDir ? String(fallbackResolved.programDir) : null,
      nowIso,
      programId
    );
  }
  return programMdWrite;
}

function validateWaveProgramPaths(workspaceRoot, progMdPath, normalizedWaves, derivedProgramsDir) {
  if (typeof pgState.assertPlanArtifactPathAllowed !== 'function') {
    return { ok: true, progMdPath, waves: normalizedWaves };
  }
  const extraRoots = derivedProgramsDir ? [derivedProgramsDir] : [];
  const checkOpts = extraRoots.length > 0 ? { extraRoots } : {};
  let safeProgMdPath = progMdPath;
  if (progMdPath) {
    const chk = pgState.assertPlanArtifactPathAllowed(String(progMdPath), workspaceRoot, checkOpts);
    if (!chk || !chk.ok) {
      return {
        ok: false,
        code: (chk && chk.code) || 'PATH_TRAVERSAL_BLOCKED',
        error: (chk && chk.error) || 'PATH_TRAVERSAL_BLOCKED: Invalid program_md_path.'
      };
    }
    safeProgMdPath = chk.canonicalPath;
  }
  const safeWaves = [];
  for (const nw of normalizedWaves) {
    if (nw && nw.waveMdPath) {
      const wChk = pgState.assertPlanArtifactPathAllowed(String(nw.waveMdPath), workspaceRoot, checkOpts);
      if (!wChk || !wChk.ok) {
        return {
          ok: false,
          code: (wChk && wChk.code) || 'PATH_TRAVERSAL_BLOCKED',
          error: (wChk && wChk.error) || `PATH_TRAVERSAL_BLOCKED: Invalid wave_md_path for wave ${nw.wNum}.`
        };
      }
      safeWaves.push({ ...nw, waveMdPath: wChk.canonicalPath });
    } else {
      safeWaves.push(nw);
    }
  }
  return { ok: true, progMdPath: safeProgMdPath, waves: safeWaves };
}

function syncWaveProgramToSqlite(workspaceRoot, waveProgram, opts = {}) {
  if (!waveProgram || typeof waveProgram !== 'object' || !Array.isArray(waveProgram.waves) || waveProgram.waves.length === 0) {
    return { ok: true, available: true, synced: 0 };
  }
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, synced: 0 };
  const resetWaves = Boolean(opts.resetWaves === true || opts.reset_waves === true || waveProgram.reset_waves === true);
  try {
    const laneId = resolveLaneOpt(opts, waveProgram);
    const progSlug = waveProgram.program_slug || opts.programSlug || opts.program_slug || undefined;
    const rawProgMdPath = waveProgram.program_md_path || opts.programMdPath || opts.program_md_path || undefined;
    const progDir = waveProgram.program_dir || opts.programDir || opts.program_dir || undefined;
    const derivedProgramsDir = opts.programsDir || (
      opts.dbPath ? path.join(path.dirname(path.resolve(opts.dbPath)), 'programs') : undefined
    );
    const provisionalProgramId = computeProgramId(workspaceRoot, laneId);
    const preNormalized = normaliseWaveEntries(waveProgram, provisionalProgramId, resetWaves);
    const pathCheck = validateWaveProgramPaths(workspaceRoot, rawProgMdPath, preNormalized.normalizedWaves, derivedProgramsDir);
    if (!pathCheck.ok) {
      return {
        ok: false,
        available: true,
        synced: 0,
        code: pathCheck.code || 'PATH_TRAVERSAL_BLOCKED',
        error: pathCheck.error
      };
    }
    const progMdPath = pathCheck.progMdPath;
    const { programId, nowIso } = upsertProgramStub(db, workspaceRoot, {
      feature: opts.feature,
      laneId,
      program_slug: progSlug,
      program_md_path: progMdPath,
      program_dir: progDir,
      total_waves: waveProgram.waves.length
    });
    const activeWave = Math.max(1, parseInt(waveProgram.active_wave, 10) || 1);
    const normalizedWaves = programId === provisionalProgramId
      ? pathCheck.waves
      : pathCheck.waves.map((nw) => ({ ...nw, wId: `${programId}:W${nw.wNum}` }));
    const keepNums = preNormalized.keepNums;
    const { synced, pruned } = persistWaveRowsInTx(db, {
      programId, activeWave, progSlug, progMdPath, progDir, nowIso,
      resetWaves, preserveWavePlanNonce: opts.preserveWavePlanNonce === true,
      normalizedWaves, keepNums
    });
    const programMdWrite = maybeMaterialiseProgramMd(db, workspaceRoot, opts, {
      programId, laneId, progSlug, progMdPath, activeWave, nowIso
    });
    return {
      ok: true,
      available: true,
      programId,
      activeWave,
      synced,
      pruned,
      programMdPath: programMdWrite && programMdWrite.ok ? programMdWrite.path : (progMdPath || null)
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function loadWaveProgramFromSqlite(db, workspaceRoot, laneId = 'default') {
  if (!db || !workspaceRoot) return null;
  try {
    const programId = computeProgramId(workspaceRoot, laneId);
    const prog = prep(db, 'SELECT * FROM programs WHERE program_id = ?').get(programId);
    if (!prog) return null;
    const waveRows = prep(db, 'SELECT * FROM waves WHERE program_id = ? ORDER BY wave_num ASC').all(programId);
    if (!waveRows || waveRows.length === 0) return null;
    return {
      active_wave: Math.max(1, Number(prog.active_wave) || 1),
      ...(prog.program_slug ? { program_slug: prog.program_slug } : {}),
      ...(prog.program_md_path ? { program_md_path: prog.program_md_path } : {}),
      ...(prog.program_dir ? { program_dir: prog.program_dir } : {}),
      waves: waveRows.map(w => ({
        wave_num: Number(w.wave_num) || 1,
        label: w.label || `Wave ${w.wave_num}`,
        status: String(w.status || 'PENDING').toUpperCase(),
        remediation_pass_count: Number(w.remediation_pass_count) || 0,
        ...(w.plan_path ? { plan_path: w.plan_path } : {}),
        ...(w.plan_nonce ? { plan_nonce: w.plan_nonce } : {}),
        ...(w.conversation_id ? { conversation_id: w.conversation_id } : {}),
        ...(w.wave_md_path ? { wave_md_path: w.wave_md_path } : {}),
        ...(w.phase_label ? { phase: w.phase_label } : {}),
        ...(w.summary ? { summary: w.summary } : {})
      }))
    };
  } catch (err) {
    void err;
    return null;
  }
}

module.exports = {
  syncWaveProgramToSqlite,
  loadWaveProgramFromSqlite
};
