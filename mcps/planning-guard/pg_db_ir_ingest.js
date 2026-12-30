/**
 * planning-guard v7.0.1 - Structured ANIR-ISA IR Ingest (pg_db_ir_ingest.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_db_core, ./pg_db_dag, ./pg_db_plan_parse, ./pg_db_plan_norm, ./pg_db_defaults, ./pg_db_plan_sync)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const pgDbCore = require('./pg_db_core');
const pgDbDag = require('./pg_db_dag');
const pgDbPlanParse = require('./pg_db_plan_parse');
const pgDbPlanNorm = require('./pg_db_plan_norm');
const pgDbDefaults = require('./pg_db_defaults');
const pgDbPlanSync = require('./pg_db_plan_sync');

const { resolveLaneOpt } = pgDbCore;
const { detectStepCyclesInSqlite } = pgDbDag;
const { parseStepDepsTokens } = pgDbPlanParse;
const {
  normaliseIrOpsInput,
  normaliseStepDepsInput,
  normaliseGuardList,
  expandDefaultHygieneForStep
} = pgDbPlanNorm;
const { getWorkspaceDefaultsInSqlite, normaliseWorkspaceDefaultsPayload } = pgDbDefaults;
const { syncPlanToSqlite } = pgDbPlanSync;

function indexStepsAndMergeDeps(rawStepsInput, initialStepDepsRaw) {
  const stepCfgByNum = new Map();
  let maxExplicitStep = 0;
  for (let idx = 0; idx < rawStepsInput.length; idx++) {
    const entry = rawStepsInput[idx];
    if (!entry) continue;
    const explicitNum = (entry && typeof entry === 'object')
      ? parseInt(entry.step ?? entry.step_num ?? entry.stepNum, 10)
      : NaN;
    const sNum = (Number.isFinite(explicitNum) && explicitNum >= 1) ? explicitNum : (idx + 1);
    if (sNum > maxExplicitStep) maxExplicitStep = sNum;
    stepCfgByNum.set(sNum, entry);
  }
  const depsMap = normaliseStepDepsInput(initialStepDepsRaw);
  for (const [sNum, cfg] of stepCfgByNum.entries()) {
    if (cfg && typeof cfg === 'object' && (cfg.deps || cfg.depends_on || cfg.dependsOn)) {
      const rawD = cfg.deps || cfg.depends_on || cfg.dependsOn;
      const extra = parseStepDepsTokens(Array.isArray(rawD) ? rawD.join(',') : String(rawD));
      if (extra.length > 0) {
        if (!depsMap.has(sNum)) depsMap.set(sNum, []);
        const target = depsMap.get(sNum);
        for (const d of extra) {
          if (!target.includes(d)) target.push(d);
        }
      }
    }
  }
  const mergedDepsObj = {};
  for (const [sNum, arr] of depsMap.entries()) {
    if (arr.length > 0) mergedDepsObj[String(sNum)] = arr;
  }
  const stepDepsRaw = Object.keys(mergedDepsObj).length > 0 ? mergedDepsObj : initialStepDepsRaw;
  return { stepCfgByNum, maxExplicitStep, depsMap, stepDepsRaw };
}

function initIrGuardMaps(specObj, opts) {
  return {
    verifyByStep: { ...(specObj.verifyByStep || specObj.verify_by_step || opts.verifyByStep || {}) },
    fastVerifyByStep: { ...(specObj.fastVerifyByStep || specObj.fast_verify_by_step || opts.fastVerifyByStep || {}) },
    contractByStep: { ...(specObj.contractByStep || specObj.contract_by_step || opts.contractByStep || {}) },
    assertByStep: { ...(specObj.assertByStep || specObj.assert_by_step || opts.assertByStep || {}) },
    probeByStep: { ...(specObj.probeByStep || specObj.probe_by_step || opts.probeByStep || {}) },
    hygieneByStep: { ...(specObj.hygieneByStep || specObj.hygiene_by_step || opts.hygieneByStep || {}) },
    sweepByStep: { ...(specObj.sweepByStep || specObj.sweep_by_step || opts.sweepByStep || {}) },
    postCheckByStep: { ...(specObj.postCheckByStep || specObj.post_check_by_step || opts.postCheckByStep || {}) },
    cmdByStep: { ...(specObj.cmdByStep || specObj.cmd_by_step || opts.cmdByStep || {}) },
    noCollisionByStep: { ...(specObj.noCollisionByStep || specObj.no_collision_by_step || opts.noCollisionByStep || {}) },
    completeByStep: { ...(specObj.completeByStep || specObj.complete_by_step || opts.completeByStep || {}) }
  };
}

function applyCustomStepConfig(maps, i, customStep, defaultModelLabel) {
  const m = String(customStep.model || customStep.modelTier || defaultModelLabel).toUpperCase();
  const t = String(customStep.title || `Step ${i}`);
  if (customStep.verify && !maps.verifyByStep[i]) maps.verifyByStep[i] = String(customStep.verify).trim();
  const fv = customStep.fast_verify ?? customStep.fastVerify;
  if (fv && !maps.fastVerifyByStep[i]) maps.fastVerifyByStep[i] = String(fv).trim();
  if (customStep.contract && !maps.contractByStep[i]) maps.contractByStep[i] = String(customStep.contract).trim();
  if (customStep.assert && !maps.assertByStep[i]) {
    maps.assertByStep[i] = Array.isArray(customStep.assert)
      ? customStep.assert.map(v => String(v || '').trim()).filter(Boolean).join(' | ')
      : String(customStep.assert).trim();
  }
  const pr = normaliseGuardList(customStep.probe);
  if (pr.length > 0 && !maps.probeByStep[i]) maps.probeByStep[i] = pr;
  const hy = normaliseGuardList(customStep.hygiene);
  if (hy.length > 0 && !maps.hygieneByStep[i]) maps.hygieneByStep[i] = hy;
  const sw = normaliseGuardList(customStep.sweep);
  if (sw.length > 0 && !maps.sweepByStep[i]) maps.sweepByStep[i] = sw;
  const pc = normaliseGuardList(customStep.post_check ?? customStep.postCheck ?? customStep.post_checks ?? customStep.postChecks);
  if (pc.length > 0 && !maps.postCheckByStep[i]) maps.postCheckByStep[i] = pc;
  const cm = normaliseGuardList(customStep.cmd ?? customStep.cmds);
  if (cm.length > 0 && !maps.cmdByStep[i]) maps.cmdByStep[i] = cm;
  const nc = normaliseGuardList(customStep.no_collision ?? customStep.noCollision);
  if (nc.length > 0 && !maps.noCollisionByStep[i]) maps.noCollisionByStep[i] = nc;
  if (customStep.complete !== undefined && customStep.complete !== null && maps.completeByStep[i] === undefined) {
    maps.completeByStep[i] = customStep.complete;
  }
  return `Step ${i}: MODEL: ${m} | TITLE: ${t}`;
}

function applyWorkspaceDefaultGuards(maps, i, effectiveDefaults, stepOpsList) {
  if (effectiveDefaults) {
    if (!maps.hygieneByStep[i] && effectiveDefaults.hygiene) {
      const expandedHy = expandDefaultHygieneForStep(effectiveDefaults.hygiene, stepOpsList);
      if (expandedHy.length > 0) maps.hygieneByStep[i] = expandedHy;
    }
    if (!maps.sweepByStep[i] && effectiveDefaults.sweep) {
      const defSw = normaliseGuardList(effectiveDefaults.sweep);
      if (defSw.length > 0) maps.sweepByStep[i] = defSw;
    }
    if (maps.completeByStep[i] === undefined && effectiveDefaults.complete !== null && effectiveDefaults.complete !== undefined) {
      maps.completeByStep[i] = effectiveDefaults.complete;
    }
    const extras = effectiveDefaults.extras || {};
    if (!maps.probeByStep[i] && extras.probe) {
      const defPr = normaliseGuardList(extras.probe);
      if (defPr.length > 0) maps.probeByStep[i] = defPr;
    }
    if (!maps.fastVerifyByStep[i] && extras.fast_verify) maps.fastVerifyByStep[i] = String(extras.fast_verify).trim();
    if (!maps.assertByStep[i] && extras.assert) maps.assertByStep[i] = String(extras.assert).trim();
    if (!maps.noCollisionByStep[i] && extras.no_collision) {
      const defNc = normaliseGuardList(extras.no_collision);
      if (defNc.length > 0) maps.noCollisionByStep[i] = defNc;
    }
    if (!maps.postCheckByStep[i] && extras.post_check) {
      const defPc = normaliseGuardList(extras.post_check);
      if (defPc.length > 0) maps.postCheckByStep[i] = defPc;
    }
  }
  for (const key of ['probeByStep', 'hygieneByStep', 'sweepByStep', 'postCheckByStep', 'cmdByStep', 'noCollisionByStep']) {
    if (maps[key][i] && !Array.isArray(maps[key][i])) maps[key][i] = normaliseGuardList(maps[key][i]);
  }
}

function buildStepsAndGuards(totalSteps, stepCfgByNum, irOpsByStep, maps, effectiveDefaults, defaultModelLabel) {
  const stepsArr = [];
  for (let i = 1; i <= totalSteps; i++) {
    const customStep = stepCfgByNum.get(i) || null;
    const stepOpsList = irOpsByStep.get(i) || [];
    if (typeof customStep === 'string' && customStep.trim()) {
      stepsArr.push(customStep.trim());
    } else if (customStep && typeof customStep === 'object') {
      stepsArr.push(applyCustomStepConfig(maps, i, customStep, defaultModelLabel));
    } else {
      stepsArr.push(`Step ${i}: MODEL: ${defaultModelLabel} | TITLE: Step ${i}`);
    }
    applyWorkspaceDefaultGuards(maps, i, effectiveDefaults, stepOpsList);
  }
  return stepsArr;
}

function ingestIrOpsToSqlite(workspaceRoot, irSpecOrOps, opts = {}) {
  const isArr = Array.isArray(irSpecOrOps);
  const specObj = isArr ? {} : ((irSpecOrOps && typeof irSpecOrOps === 'object') ? irSpecOrOps : {});
  const rawOps = isArr ? irSpecOrOps : (specObj.irOps || specObj.ir_ops || specObj.ops || opts.irOps || []);
  const irOpsByStep = normaliseIrOpsInput(rawOps);
  const storedDefaultsRes = getWorkspaceDefaultsInSqlite(workspaceRoot, { db: opts.db, dbPath: opts.dbPath });
  const explicitDefaults = opts.workspaceDefaults || opts.workspace_defaults || specObj.workspaceDefaults || specObj.workspace_defaults || null;
  const effectiveDefaults = (explicitDefaults || (storedDefaultsRes && storedDefaultsRes.found))
    ? normaliseWorkspaceDefaultsPayload(explicitDefaults || {}, storedDefaultsRes && storedDefaultsRes.defaults)
    : null;

  const rawStepsInput = Array.isArray(specObj.steps) ? specObj.steps : (Array.isArray(opts.steps) ? opts.steps : []);
  const initialDeps = opts.stepDeps || opts.step_deps || specObj.stepDeps || specObj.step_deps || null;
  const { stepCfgByNum, maxExplicitStep, depsMap, stepDepsRaw } = indexStepsAndMergeDeps(rawStepsInput, initialDeps);
  const maxIrStep = irOpsByStep.size > 0 ? Math.max(...Array.from(irOpsByStep.keys())) : 0;
  const maxDepStep = depsMap.size > 0 ? Math.max(...Array.from(depsMap.keys())) : 0;
  const totalSteps = Math.max(rawStepsInput.length, maxExplicitStep, maxIrStep, maxDepStep);

  const maps = initIrGuardMaps(specObj, opts);
  const defaultProfile = (effectiveDefaults && effectiveDefaults.executor_profile) || 'helium';
  const resolvedProfile = opts.executorProfile || opts.executor_profile || specObj.executorProfile || specObj.executor_profile || defaultProfile;
  const resolvedLower = String(resolvedProfile).toLowerCase();
  const defaultModelLabel = resolvedLower === 'neon_high' ? 'NEON_HIGH' : (resolvedLower === 'hydrogen' ? 'HYDROGEN_HIGH' : 'HELIUM_HIGH');
  const stepsArr = buildStepsAndGuards(totalSteps, stepCfgByNum, irOpsByStep, maps, effectiveDefaults, defaultModelLabel);

  const laneId = resolveLaneOpt(opts, specObj);
  const syntheticState = {
    lane_id: laneId,
    active_feature: opts.feature || specObj.feature || 'Structured ANIR-ISA v5.0 Plan',
    plan_nonce: opts.planNonce || specObj.planNonce || null,
    workflow_phase: opts.workflowPhase || specObj.workflowPhase || 'CCPLAN_PASSED',
    working_tree_hash: opts.workingTreeHash || specObj.workingTreeHash || specObj.working_tree_hash || null,
    wave_program: opts.waveProgram || specObj.waveProgram || specObj.wave_program || null,
    plan: {
      plan_path: opts.planPath || specObj.planPath || specObj.plan_path || null,
      plan_version: '5.0',
      wave_num: opts.waveNum || specObj.waveNum || 1,
      executor_profile: resolvedProfile,
      working_tree_hash: opts.workingTreeHash || specObj.workingTreeHash || specObj.working_tree_hash || null,
      created_at: opts.createdAt || specObj.createdAt || specObj.created_at || null,
      compiled_patches: Array.isArray(specObj.compiledPatches || specObj.compiled_patches || opts.compiledPatches)
        ? (specObj.compiledPatches || specObj.compiled_patches || opts.compiledPatches)
        : [],
      steps: stepsArr, ir_ops: rawOps, step_deps: stepDepsRaw,
      verify_cmd_by_step: maps.verifyByStep, step_fast_verify: maps.fastVerifyByStep,
      step_contracts: maps.contractByStep, step_asserts: maps.assertByStep,
      step_probes: maps.probeByStep, step_hygiene: maps.hygieneByStep,
      step_sweeps: maps.sweepByStep, step_post_checks: maps.postCheckByStep,
      step_cmds: maps.cmdByStep, step_no_collisions: maps.noCollisionByStep,
      step_complete_flags: maps.completeByStep
    }
  };
  const syncRes = syncPlanToSqlite(workspaceRoot, syntheticState, {
    ...opts, laneId, planText: opts.planText || '', irOps: rawOps, stepDeps: stepDepsRaw
  });
  const cycleCheck = (syncRes && syncRes.ok)
    ? detectStepCyclesInSqlite(workspaceRoot, { db: opts.db, dbPath: opts.dbPath, waveNum: syncRes.waveNum, laneId })
    : { ok: false, hasCycle: false, cycles: [] };
  return { ...syncRes, cycleCheck };
}

module.exports = { ingestIrOpsToSqlite };
