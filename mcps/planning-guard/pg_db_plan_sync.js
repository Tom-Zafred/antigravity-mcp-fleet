/**
 * planning-guard v7.0.1 - Plan Sync Transaction Orchestrator (pg_db_plan_sync.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_db_core, ./pg_db_conn, ./pg_db_plan_parse, ./pg_db_plan_norm, ./pg_db_programs, ./pg_db_defects_write, ./pg_db_plan_sync_ops)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const pgDbCore = require('./pg_db_core');
const pgDbConn = require('./pg_db_conn');
const pgDbPlanParse = require('./pg_db_plan_parse');
const pgDbPlanNorm = require('./pg_db_plan_norm');
const pgDbPrograms = require('./pg_db_programs');
const pgDbDefectsWrite = require('./pg_db_defects_write');
const pgDbPlanSyncOps = require('./pg_db_plan_sync_ops');

const {
  getPlansDbPath,
  closePlansDb,
  resolveLaneOpt,
  computeLanePartitionKey,
  computeProgramId,
  sanitiseAscii
} = pgDbCore;

const { openPlansDb } = pgDbConn;
const { parsePlanMarkdownLightweight } = pgDbPlanParse;
const { resolveSiblingPlanViewPath, normaliseIrOpsInput, normaliseStepDepsInput } = pgDbPlanNorm;
const { upsertProgramStub } = pgDbPrograms;
const { syncDefectsToSqlite, countOpenDefectsInSqlite } = pgDbDefectsWrite;
const {
  loadPlanTextFromDisk,
  persistCompiledPatchBlobs,
  persistStepsAndOps,
  persistStepDependencies
} = pgDbPlanSyncOps;

function mergeStepDepsMaps(...maps) {
  const merged = new Map();
  for (const m of maps) {
    if (!(m instanceof Map)) continue;
    for (const [sNum, deps] of m.entries()) {
      if (!merged.has(sNum)) merged.set(sNum, []);
      const target = merged.get(sNum);
      for (const d of deps) {
        if (!target.includes(d)) target.push(d);
      }
    }
  }
  return merged;
}

function buildSyncWaveEntries(db, programId, ctx) {
  const { waveProgram, opts, input, stateObj, activeWaveNum, workflowPhase, feature, planPath, planNonce } = ctx;
  const waveEntries = new Map();
  const existingWaves = db.prepare('SELECT * FROM waves WHERE program_id = ?').all(programId);
  const hasExplicitWaveQueue = Boolean(waveProgram && Array.isArray(waveProgram.waves) && waveProgram.waves.length > 0);
  const allPriorPassed = existingWaves.length > 0 &&
    existingWaves.every(ew => String(ew.status || '').toUpperCase() === 'XPLAN_PASSED');
  const explicitResetWaves = Boolean(
    opts.resetWaves === true || opts.reset_waves === true || input.reset_waves === true || stateObj.reset_waves === true
  );
  const shouldRollover = explicitResetWaves || (hasExplicitWaveQueue && allPriorPassed);

  if (!shouldRollover) {
    for (const ew of existingWaves) {
      const wn = Number(ew.wave_num);
      if (!Number.isFinite(wn)) continue;
      waveEntries.set(wn, {
        wave_num: wn,
        label: ew.label || `Wave ${wn}`,
        status: ew.status || 'PENDING',
        remediation_pass_count: Number(ew.remediation_pass_count) || 0,
        plan_path: ew.plan_path || null,
        plan_nonce: ew.plan_nonce || null,
        conversation_id: ew.conversation_id || null,
        wave_md_path: ew.wave_md_path || null,
        phase_label: ew.phase_label || null,
        summary: ew.summary || null
      });
    }
  }
  if (hasExplicitWaveQueue) {
    for (const w of waveProgram.waves) {
      if (!w || !Number.isFinite(Number(w.wave_num))) continue;
      const wn = Math.max(1, parseInt(w.wave_num, 10));
      const prev = waveEntries.get(wn) || {};
      const passCount = shouldRollover
        ? 0
        : (Number.isFinite(Number(w.remediation_pass_count)) ? Number(w.remediation_pass_count) : (prev.remediation_pass_count || 0));
      waveEntries.set(wn, {
        wave_num: wn,
        label: sanitiseAscii(w.label || prev.label || `Wave ${wn}`),
        status: String(w.status || prev.status || 'PENDING').toUpperCase(),
        remediation_pass_count: passCount,
        plan_path: shouldRollover ? (w.plan_path || null) : (w.plan_path || prev.plan_path || null),
        plan_nonce: shouldRollover ? (w.plan_nonce || null) : (w.plan_nonce || prev.plan_nonce || null),
        conversation_id: shouldRollover ? (w.conversation_id || null) : (w.conversation_id || prev.conversation_id || null),
        wave_md_path: w.wave_md_path || prev.wave_md_path || null,
        phase_label: w.phase_label || w.phase ? sanitiseAscii(w.phase_label || w.phase) : (prev.phase_label || null),
        summary: w.summary ? sanitiseAscii(w.summary) : (prev.summary || null)
      });
    }
  }
  const prevActive = waveEntries.get(activeWaveNum) || {};
  const derivedActiveStatus = workflowPhase === 'XPLAN_REMEDIATE'
    ? 'REMEDIATING'
    : (workflowPhase === 'XPLAN_PASSED'
      ? 'XPLAN_PASSED'
      : (workflowPhase === 'AWAITING_XPLAN'
        ? 'EXECUTED_UNAUDITED'
        : (String(prevActive.status || '').toUpperCase() === 'REMEDIATING' ? 'REMEDIATING' : 'ACTIVE')));
  waveEntries.set(activeWaveNum, {
    wave_num: activeWaveNum,
    label: sanitiseAscii(feature || prevActive.label || `Wave ${activeWaveNum}`),
    status: derivedActiveStatus,
    remediation_pass_count: shouldRollover ? 0 : (prevActive.remediation_pass_count || 0),
    plan_path: planPath || prevActive.plan_path || null,
    plan_nonce: planNonce || prevActive.plan_nonce || null,
    conversation_id: stateObj.owner_conversation_id || prevActive.conversation_id || null,
    wave_md_path: (opts.wave_md_path || opts.waveMdPath || prevActive.wave_md_path || null),
    phase_label: prevActive.phase_label || null,
    summary: prevActive.summary || null
  });
  return { waveEntries, existingWaves, shouldRollover };
}

function upsertWaveEntries(db, programId, existingWaves, waveEntries, shouldRollover, nowIso) {
  if (shouldRollover) {
    const keepNums = new Set(Array.from(waveEntries.keys()));
    for (const ew of existingWaves) {
      if (!keepNums.has(Number(ew.wave_num)) && ew.wave_id) {
        db.prepare('DELETE FROM waves WHERE wave_id = ?').run(ew.wave_id);
      }
    }
  }
  const insWave = db.prepare(`
    INSERT INTO waves (wave_id, program_id, wave_num, label, status, remediation_pass_count, plan_path, plan_nonce, conversation_id, wave_md_path, phase_label, summary, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(program_id, wave_num) DO UPDATE SET
      label = excluded.label,
      status = excluded.status,
      remediation_pass_count = excluded.remediation_pass_count,
      plan_path = COALESCE(excluded.plan_path, waves.plan_path),
      plan_nonce = COALESCE(excluded.plan_nonce, waves.plan_nonce),
      conversation_id = COALESCE(excluded.conversation_id, waves.conversation_id),
      wave_md_path = COALESCE(excluded.wave_md_path, waves.wave_md_path),
      phase_label = COALESCE(excluded.phase_label, waves.phase_label),
      summary = COALESCE(excluded.summary, waves.summary),
      updated_at = excluded.updated_at
  `);
  for (const w of Array.from(waveEntries.values()).sort((a, b) => a.wave_num - b.wave_num)) {
    insWave.run(
      `${programId}:W${w.wave_num}`, programId, w.wave_num, w.label, w.status,
      w.remediation_pass_count, w.plan_path, w.plan_nonce, w.conversation_id,
      w.wave_md_path || null, w.phase_label || null, w.summary || null, nowIso
    );
  }
  db.prepare('UPDATE programs SET total_waves = ?, updated_at = ? WHERE program_id = ?').run(waveEntries.size, nowIso, programId);
}

function relinkOpenDefectsToOps(db, wsHash, insertedOps) {
  const openDefRows = db.prepare("SELECT defect_id, step_num, target_file, summary FROM defects WHERE workspace_hash = ? AND status = 'OPEN'").all(wsHash);
  for (const dRow of openDefRows) {
    const dFile = dRow.target_file ? String(dRow.target_file).replace(/\\/g, '/').toLowerCase() : '';
    const matchOp = insertedOps.find(op =>
      op.specText.includes(dRow.defect_id) ||
      (dFile && op.targetFile.toLowerCase() === dFile) ||
      (dRow.step_num != null && Number(dRow.step_num) === op.stepNum)
    );
    if (matchOp) {
      db.prepare('UPDATE defects SET remediation_op_id = ? WHERE defect_id = ?').run(matchOp.opId, dRow.defect_id);
    }
  }
}

function executeSyncPlanTransaction(db, workspaceRoot, ctx) {
  const {
    waveProgram, opts, laneId, feature, planPath, viewPath, planNonce, planVersion,
    profile, workingTreeHash, workflowPhase, activeWaveNum, planObj, stateObj,
    compiledPatches, parsed, irOpsByStep, mergedDepsByStep
  } = ctx;
  const { programId, wsHash, nowIso } = upsertProgramStub(db, workspaceRoot, {
    laneId, feature, plan_path: planPath, plan_view_path: viewPath || null,
    plan_nonce: planNonce, plan_version: planVersion, executor_profile: profile,
    working_tree_hash: workingTreeHash, workflow_phase: workflowPhase, active_wave: activeWaveNum,
    program_slug: (waveProgram && waveProgram.program_slug) || opts.program_slug || opts.programSlug || undefined,
    program_md_path: (waveProgram && waveProgram.program_md_path) || opts.program_md_path || opts.programMdPath || undefined,
    program_dir: (waveProgram && waveProgram.program_dir) || opts.program_dir || opts.programDir || undefined,
    total_waves: (waveProgram && Array.isArray(waveProgram.waves) && waveProgram.waves.length > 0) ? waveProgram.waves.length : undefined,
    created_at: planObj.created_at
  });
  const { blobCount, patchMetaByStepOp, patchMetaByStepFile } = persistCompiledPatchBlobs(db, compiledPatches, nowIso);
  const { waveEntries, existingWaves, shouldRollover } = buildSyncWaveEntries(db, programId, ctx);
  upsertWaveEntries(db, programId, existingWaves, waveEntries, shouldRollover, nowIso);

  const activeWaveId = `${programId}:W${activeWaveNum}`;
  db.prepare('DELETE FROM slice_cache WHERE program_id = ?').run(programId);
  db.prepare('DELETE FROM steps WHERE wave_id = ?').run(activeWaveId);
  const completedMap = new Map();
  for (const cs of (Array.isArray(stateObj.completed_steps) ? stateObj.completed_steps : [])) {
    if (cs && Number.isFinite(Number(cs.step))) completedMap.set(Number(cs.step), cs);
  }
  const plannedStepsArr = Array.isArray(planObj.steps) ? planObj.steps : [];
  const maxIrStep = irOpsByStep.size > 0 ? Math.max(...Array.from(irOpsByStep.keys())) : 0;
  const maxDepStep = mergedDepsByStep.size > 0 ? Math.max(...Array.from(mergedDepsByStep.keys())) : 0;
  const totalSteps = Math.max(plannedStepsArr.length, parsed.stepsMeta.size, parsed.opsByStep.size, maxIrStep, maxDepStep);

  const stepRes = persistStepsAndOps(db, {
    programId, activeWaveId, totalSteps, plannedStepsArr, parsed, irOpsByStep,
    planObj, profile, completedMap, patchMetaByStepOp, patchMetaByStepFile
  });
  const depRes = persistStepDependencies(db, activeWaveId, totalSteps, mergedDepsByStep);
  if (Array.isArray(opts.openDefects) && opts.openDefects.length > 0) {
    syncDefectsToSqlite(workspaceRoot, opts.openDefects, { db, feature, laneId });
  }
  relinkOpenDefectsToOps(db, wsHash, stepRes.insertedOps);
  const snapRow = db.prepare('SELECT COUNT(*) AS cnt FROM op_snapshots WHERE program_id = ?').get(programId);
  return {
    stepCount: stepRes.stepCount,
    opCount: stepRes.opCount,
    depCount: depRes.depCount,
    companionCount: stepRes.companionCount,
    blobCount,
    snapshotCount: snapRow ? Number(snapRow.cnt) : 0,
    cycleBlocked: depRes.cycleBlocked
  };
}

function syncPlanToSqlite(workspaceRoot, stateOrPlan, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, reason: 'SQLite DatabaseSync unavailable' };

  try {
    const input = (stateOrPlan && typeof stateOrPlan === 'object') ? stateOrPlan : {};
    const stateObj = (input.state && typeof input.state === 'object') ? input.state : input;
    const planObj = (stateObj.plan && typeof stateObj.plan === 'object') ? stateObj.plan : input;
    const planPath = planObj.plan_path || input.planPath || null;
    const rawPlanText = typeof opts.planText === 'string'
      ? opts.planText
      : (typeof input.planText === 'string' ? input.planText : '');
    const planText = rawPlanText || loadPlanTextFromDisk(planPath, workspaceRoot);
    const profile = planObj.executor_profile || input.executorProfile || 'helium';
    const parsed = parsePlanMarkdownLightweight(planText, profile);
    const dbPath = getPlansDbPath(opts.dbPath);
    const laneId = resolveLaneOpt(opts, stateObj.lane_id ? stateObj : (planObj.lane_id ? planObj : input));
    const viewPath = opts.viewPath || resolveSiblingPlanViewPath(planPath, workspaceRoot, dbPath, laneId);
    const waveProgram = stateObj.wave_program || input.wave_program || null;
    const activeWaveNum = Number(planObj.wave_num || (waveProgram && waveProgram.active_wave) || input.waveNum || 1) || 1;
    const ctx = {
      input, stateObj, planObj, waveProgram, opts, laneId, planPath, viewPath, profile, parsed, activeWaveNum,
      feature: stateObj.active_feature || input.feature || 'Untitled Blueprint',
      planNonce: stateObj.plan_nonce || planObj.plan_nonce || input.planNonce || null,
      planVersion: planObj.plan_version || parsed.planVersion || '4.2',
      workingTreeHash: stateObj.working_tree_hash || planObj.working_tree_hash || null,
      workflowPhase: stateObj.workflow_phase || 'CCPLAN_PASSED',
      compiledPatches: Array.isArray(planObj.compiled_patches)
        ? planObj.compiled_patches
        : (Array.isArray(input.compiledPatches) ? input.compiledPatches : []),
      irOpsByStep: normaliseIrOpsInput(opts.irOps || planObj.ir_ops || input.irOps),
      mergedDepsByStep: mergeStepDepsMaps(
        parsed.depsByStep,
        normaliseStepDepsInput(planObj.step_deps),
        normaliseStepDepsInput(input.stepDeps),
        normaliseStepDepsInput(opts.stepDeps)
      )
    };

    let stats;
    if (localDb) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        stats = executeSyncPlanTransaction(db, workspaceRoot, ctx);
        db.exec('COMMIT;');
      } catch (txErr) {
        try { db.exec('ROLLBACK;'); } catch (rbErr) { void rbErr; }
        throw txErr;
      }
    } else {
      stats = executeSyncPlanTransaction(db, workspaceRoot, ctx);
    }

    const defectCount = countOpenDefectsInSqlite(workspaceRoot, { db, laneId });
    return {
      ok: true, available: true, dbPath, viewPath, laneId,
      partitionKey: computeLanePartitionKey(workspaceRoot, laneId),
      programId: computeProgramId(workspaceRoot, laneId),
      waveNum: activeWaveNum,
      ...stats,
      defectCount
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

module.exports = { syncPlanToSqlite };
