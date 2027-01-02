'use strict';

/**
 * planning-guard v7.0.1 - CPLAN Blueprint Compile, Profile & Conflict Checks (pg_cplan_compile.js)
 * Architecture: Flat 185-File Acyclic DAG (imports strictly Node builtins, ./pg_state, ./pg_compiler, ./pg_db, ./pg_structured_plan, ./pg_cplan_norm)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  assertPlanArtifactPathAllowed,
  formatWaveFileName,
  getSanitisedTreeHash,
  invalidateTreeHashCache,
  normaliseStepsArray,
  resolvePlanDiskPath,
  resolveProgramPaths,
  resolveProgramsBaseDir
} = require('./pg_state');
const {
  compileIrOpsToAnirPlan,
  validateIrOpsDryRunInMemory,
  detectProfileFromPlanContent,
  extractStepsFromAnirContent,
  normalisePlanBritishEnglish
} = require('./pg_compiler');
const pgDb = require('./pg_db');
const {
  normaliseStructuredStepsInput,
  verifyStructuredStepsDryRun,
  renderStructuredStepsMarkdownView
} = require('./pg_structured_plan');
const {
  normaliseStructuredStepItem,
  formatStepItemDisplayText,
  normaliseIrOpsBritishEnglish,
  mergeStepDepsPayload,
  mergeWorkspaceDefaultsPayload
} = require('./pg_cplan_norm');

function resolveAutoWavePlanPath(effectiveArgs, state, entry, explicitPlanPath, hasSqliteNativeBlueprint) {
  if (explicitPlanPath || hasSqliteNativeBlueprint) return '';
  const wp = state && state.wave_program;
  if (!wp || typeof wp !== 'object') return '';
  const targetWaveNum = (effectiveArgs.wave_num !== undefined && effectiveArgs.wave_num !== null)
    ? Math.max(1, parseInt(effectiveArgs.wave_num, 10) || 1)
    : (Math.max(1, parseInt(wp.active_wave, 10) || 1));
  const matchedWave = Array.isArray(wp.waves)
    ? wp.waves.find(w => w && Number(w.wave_num) === targetWaveNum)
    : null;
  const candidates = [];
  if (matchedWave && matchedWave.wave_md_path) candidates.push(String(matchedWave.wave_md_path));
  if (wp.program_dir) candidates.push(path.join(String(wp.program_dir), formatWaveFileName(targetWaveNum)));
  if (wp.program_slug || effectiveArgs.program_slug) {
    const rp = resolveProgramPaths(entry.workspaceRoot, {
      laneId: entry.laneId,
      programSlug: effectiveArgs.program_slug || wp.program_slug,
      programMdPath: effectiveArgs.program_md_path || wp.program_md_path
    });
    if (rp && rp.waveMdPath) candidates.push(rp.waveMdPath(targetWaveNum));
  }
  const progBaseDir = resolveProgramsBaseDir({});
  const progOpts = progBaseDir ? { extraRoots: [progBaseDir] } : {};
  for (const cand of candidates) {
    if (!cand) continue;
    const chk = assertPlanArtifactPathAllowed(cand, entry.workspaceRoot, progOpts);
    if (chk.ok && fs.existsSync(chk.canonicalPath)) return chk.canonicalPath;
  }
  return '';
}

function compileSqliteNativeBlueprint(ctx) {
  const {
    effectiveArgs, entry, featureTitle, explicitPlanPath, planPath, planAlreadyExistedOnDisk,
    effectiveWsDefaults, structuredPlanBundle, structuredStepsInput, hasAnyStructuredStep, normalisedIrOpsInput
  } = ctx;
  const aggregatedDryRunBlockers = [];
  if (structuredPlanBundle && effectiveArgs.skip_preflight_audit !== true) {
    const structuredDryRun = verifyStructuredStepsDryRun(structuredPlanBundle.steps, entry.workspaceRoot);
    if (structuredDryRun && !structuredDryRun.ok && Array.isArray(structuredDryRun.blockers)) {
      for (const b of structuredDryRun.blockers) {
        if (b && !aggregatedDryRunBlockers.includes(b)) aggregatedDryRunBlockers.push(b);
      }
    }
  }
  if (!structuredPlanBundle && normalisedIrOpsInput.length > 0 && effectiveArgs.skip_preflight_audit !== true && typeof validateIrOpsDryRunInMemory === 'function') {
    const dryRun = validateIrOpsDryRunInMemory(normalisedIrOpsInput, entry.workspaceRoot);
    if (dryRun && !dryRun.ok && Array.isArray(dryRun.blockers) && dryRun.blockers.length > 0) {
      for (const b of dryRun.blockers) {
        if (b && !aggregatedDryRunBlockers.includes(b)) aggregatedDryRunBlockers.push(b);
      }
    }
  }
  const compiledIrMdRaw = structuredPlanBundle
    ? renderStructuredStepsMarkdownView(structuredPlanBundle.steps, featureTitle, {
      profile: effectiveArgs.executor_profile,
      wave: effectiveArgs.wave_num ? `W${effectiveArgs.wave_num}` : undefined,
      blindSpots: Array.isArray(effectiveArgs.blind_spots) ? effectiveArgs.blind_spots : undefined,
      waveProgram: effectiveArgs.wave_queue,
      deferGistSync: effectiveArgs.xplan_remediation === true
    })
    : compileIrOpsToAnirPlan({
      ir_ops: normalisedIrOpsInput,
      step_deps: effectiveArgs.step_deps,
      steps: hasAnyStructuredStep ? structuredStepsInput : normaliseStepsArray(effectiveArgs.action_plan).map(s => normalisePlanBritishEnglish(s)),
      blind_spots: Array.isArray(effectiveArgs.blind_spots) ? effectiveArgs.blind_spots : undefined,
      workspace_defaults: effectiveWsDefaults,
      profile: effectiveArgs.executor_profile,
      workspace: entry.workspaceRoot,
      waveProgram: effectiveArgs.wave_queue,
      deferGistSync: effectiveArgs.xplan_remediation === true
    }, featureTitle, {
      profile: effectiveArgs.executor_profile,
      workspace: entry.workspaceRoot,
      waveProgram: effectiveArgs.wave_queue,
      workspaceDefaults: effectiveWsDefaults,
      blindSpots: Array.isArray(effectiveArgs.blind_spots) ? effectiveArgs.blind_spots : undefined,
      deferGistSync: effectiveArgs.xplan_remediation === true
    });
  const inMemoryCompiledMd = normalisePlanBritishEnglish(compiledIrMdRaw);
  let pendingPlanDiskWrite = null;
  if (explicitPlanPath && !/^sqlite:\/\//i.test(String(explicitPlanPath).trim())) {
    const chk = assertPlanArtifactPathAllowed(String(planPath), entry.workspaceRoot);
    if (!chk.ok) {
      return { inMemoryCompiledMd, aggregatedDryRunBlockers, pendingPlanDiskWrite: null, pathBlockedError: chk.error };
    }
    pendingPlanDiskWrite = { path: chk.canonicalPath, content: inMemoryCompiledMd };
  }
  return { inMemoryCompiledMd, aggregatedDryRunBlockers, pendingPlanDiskWrite };
}

function makeBlockedCompileResult(featureTitle, explicitPlanPath, pathBlockedError) {
  return {
    featureTitle, explicitPlanPath, hasDirectIrOps: false, hasSqliteNativeBlueprint: false,
    planPath: String(explicitPlanPath || ''), initialTreeHash: '', planAlreadyExistedOnDisk: false,
    callerProvidedPlanContent: false, redundantPlanContentPassed: false, effectiveWsDefaults: {},
    structuredPlanBundle: null, structuredStepsInput: [], hasAnyStructuredStep: false,
    normalisedIrOpsInput: [], inMemoryCompiledMd: '', aggregatedDryRunBlockers: [],
    pendingPlanDiskWrite: null, pathBlockedError
  };
}

function preparePlanContentAndCompile(effectiveArgs, entry, state, flags) {
  const { committedFromDraft, patchedLockedPlan } = flags;
  const featureTitle = normalisePlanBritishEnglish(effectiveArgs.feature || effectiveArgs.title || effectiveArgs.name || 'Untitled Blueprint');
  const explicitPlanPath = effectiveArgs.plan_path || effectiveArgs.plan_file || effectiveArgs.artifact_path || effectiveArgs.path;
  const pathAliases = [effectiveArgs.plan_path, effectiveArgs.plan_file, effectiveArgs.artifact_path, effectiveArgs.path];
  for (const aliasVal of pathAliases) {
    if (aliasVal !== undefined && aliasVal !== null && String(aliasVal).trim() !== '' && !/^sqlite:\/\//i.test(String(aliasVal).trim())) {
      const aliasCheck = assertPlanArtifactPathAllowed(String(aliasVal), entry.workspaceRoot);
      if (!aliasCheck.ok) return makeBlockedCompileResult(featureTitle, aliasVal, aliasCheck.error);
    }
  }
  const hasDirectIrOps = Array.isArray(effectiveArgs.ir_ops) && effectiveArgs.ir_ops.length > 0;
  const hasStructuredStepObjects = Array.isArray(effectiveArgs.steps) && effectiveArgs.steps.some(st => st && typeof st === 'object');
  const hasNestedStructuredOpsEarly = Array.isArray(effectiveArgs.steps) && effectiveArgs.steps.some(st => {
    const norm = st && typeof st === 'object' ? normaliseStructuredStepItem(st) : null;
    return Boolean(norm && typeof norm === 'object' && Array.isArray(norm.ops) && norm.ops.length > 0);
  });
  const explicitDiskExists = Boolean(explicitPlanPath && !/^sqlite:\/\//i.test(String(explicitPlanPath).trim()) && resolvePlanDiskPath(explicitPlanPath, entry.workspaceRoot));
  const autoWaveDiskPath = (!explicitPlanPath && !hasDirectIrOps && !hasNestedStructuredOpsEarly && !committedFromDraft && !patchedLockedPlan)
    ? resolveAutoWavePlanPath(effectiveArgs, state, entry, explicitPlanPath, false)
    : '';
  const diskPlanExists = Boolean(explicitDiskExists || autoWaveDiskPath);
  const hasSqliteNativeBlueprint = Boolean(hasDirectIrOps || (hasStructuredStepObjects && (hasNestedStructuredOpsEarly || !diskPlanExists)) || committedFromDraft || patchedLockedPlan);
  const autoWavePlanPath = hasSqliteNativeBlueprint ? '' : (autoWaveDiskPath || resolveAutoWavePlanPath(effectiveArgs, state, entry, explicitPlanPath, hasSqliteNativeBlueprint));
  const planPath = explicitPlanPath || autoWavePlanPath || (hasSqliteNativeBlueprint ? 'sqlite://plans.db' : 'docs/Plan.md');
  invalidateTreeHashCache(entry.workspaceRoot);
  const initialTreeHash = getSanitisedTreeHash(entry.workspaceRoot);
  const planAlreadyExistedOnDisk = Boolean(resolvePlanDiskPath(planPath, entry.workspaceRoot));
  const callerProvidedPlanContent = Boolean(typeof effectiveArgs.plan_content === 'string' && effectiveArgs.plan_content.trim());
  const redundantPlanContentPassed = Boolean(planAlreadyExistedOnDisk && callerProvidedPlanContent);
  const storedWsDefaultsRes = (typeof pgDb.getWorkspaceDefaultsInSqlite === 'function') ? pgDb.getWorkspaceDefaultsInSqlite(entry.workspaceRoot) : null;
  const effectiveWsDefaults = mergeWorkspaceDefaultsPayload(
    storedWsDefaultsRes && storedWsDefaultsRes.found && storedWsDefaultsRes.defaults ? storedWsDefaultsRes.defaults : null,
    effectiveArgs.workspace_defaults && typeof effectiveArgs.workspace_defaults === 'object' ? effectiveArgs.workspace_defaults : null
  );
  const rawStructuredStepsInput = Array.isArray(effectiveArgs.steps)
    ? effectiveArgs.steps.map(st => (st === null || st === undefined ? null : normaliseStructuredStepItem(st)))
    : [];
  const hasNestedStructuredOps = !callerProvidedPlanContent &&
    rawStructuredStepsInput.some(st => st && typeof st === 'object' && Array.isArray(st.ops) && st.ops.length > 0);
  const structuredPlanBundle = hasNestedStructuredOps
    ? normaliseStructuredStepsInput(rawStructuredStepsInput.filter(Boolean), { normaliseText: normalisePlanBritishEnglish })
    : null;
  const structuredStepsInput = structuredPlanBundle ? structuredPlanBundle.steps : rawStructuredStepsInput;
  const hasAnyStructuredStep = structuredStepsInput.some(Boolean);
  const normalisedIrOpsInput = hasDirectIrOps ? normaliseIrOpsBritishEnglish(effectiveArgs.ir_ops) : [];
  if (structuredPlanBundle && structuredPlanBundle.ir_ops.length > 0) {
    for (const sOp of structuredPlanBundle.ir_ops) normalisedIrOpsInput.push(sOp);
    effectiveArgs.ir_ops = normalisedIrOpsInput;
  }
  if (structuredPlanBundle && structuredPlanBundle.step_deps) {
    effectiveArgs.step_deps = mergeStepDepsPayload(effectiveArgs.step_deps, structuredPlanBundle.step_deps);
  }
  let inMemoryCompiledMd = '';
  let aggregatedDryRunBlockers = [];
  let pendingPlanDiskWrite = null;
  let pathBlockedError = '';
  if (callerProvidedPlanContent) {
    if (global.__PLANNING_GUARD_STDIO_ACTIVE__ === true && process.env.AGY_ALLOW_TEST_PLAN_CONTENT !== '1') {
      return makeBlockedCompileResult(featureTitle, explicitPlanPath || planPath, 'PATH_TRAVERSAL_BLOCKED: Undocumented plan_content is disabled over live stdio.');
    }
    effectiveArgs.plan_content = normalisePlanBritishEnglish(effectiveArgs.plan_content);
    const stampedContent = /\[GROUNDING:\s*(?:VERIFIED|EXEMPT)/i.test(effectiveArgs.plan_content)
      ? effectiveArgs.plan_content
      : `[GROUNDING: VERIFIED ${initialTreeHash}]\n` + effectiveArgs.plan_content;
    effectiveArgs.plan_content = stampedContent;
    if (!/^sqlite:\/\//i.test(String(planPath || '').trim())) {
      const targetCheck = assertPlanArtifactPathAllowed(String(planPath), entry.workspaceRoot);
      if (!targetCheck.ok) return makeBlockedCompileResult(featureTitle, explicitPlanPath || planPath, targetCheck.error);
      pendingPlanDiskWrite = { path: targetCheck.canonicalPath, content: stampedContent };
    } else {
      inMemoryCompiledMd = stampedContent;
    }
  } else if (hasSqliteNativeBlueprint) {
    ({ inMemoryCompiledMd, aggregatedDryRunBlockers, pendingPlanDiskWrite, pathBlockedError = '' } = compileSqliteNativeBlueprint({
      effectiveArgs, entry, featureTitle, explicitPlanPath, planPath, planAlreadyExistedOnDisk,
      effectiveWsDefaults, structuredPlanBundle, structuredStepsInput, hasAnyStructuredStep, normalisedIrOpsInput
    }));
    if (pathBlockedError) return makeBlockedCompileResult(featureTitle, explicitPlanPath || planPath, pathBlockedError);
  }
  return {
    featureTitle, explicitPlanPath, hasDirectIrOps, hasSqliteNativeBlueprint, planPath, initialTreeHash,
    planAlreadyExistedOnDisk, callerProvidedPlanContent, redundantPlanContentPassed, effectiveWsDefaults,
    structuredPlanBundle, structuredStepsInput, hasAnyStructuredStep, normalisedIrOpsInput,
    inMemoryCompiledMd, aggregatedDryRunBlockers, pendingPlanDiskWrite
  };
}

function extractPlanStepsAndProfile(planPath, entry, effectiveArgs, compiled) {
  const {
    inMemoryCompiledMd, pendingPlanDiskWrite, hasAnyStructuredStep,
    structuredStepsInput, effectiveWsDefaults
  } = compiled;
  const diskPlanFile = resolvePlanDiskPath(planPath, entry.workspaceRoot);
  const planDiskText = inMemoryCompiledMd
    ? inMemoryCompiledMd
    : (pendingPlanDiskWrite
      ? pendingPlanDiskWrite.content
      : (diskPlanFile ? (() => { try { return fs.readFileSync(diskPlanFile, 'utf-8'); } catch (_) { return ''; } })() : String(effectiveArgs.plan_content || '')));
  const extractedAnirSteps = planDiskText
    ? extractStepsFromAnirContent(planDiskText).map(s => normalisePlanBritishEnglish(s))
    : [];
  let rawSteps;
  if (hasAnyStructuredStep) {
    const slotMap = new Map();
    let maxSlot = structuredStepsInput.length;
    for (let idx = 0; idx < structuredStepsInput.length; idx++) {
      const st = structuredStepsInput[idx];
      if (!st) continue;
      const explicitNum = (st && typeof st === 'object') ? parseInt(st.step ?? st.step_num ?? st.stepNum, 10) : NaN;
      const sNum = (Number.isFinite(explicitNum) && explicitNum >= 1) ? explicitNum : (idx + 1);
      if (sNum > maxSlot) maxSlot = sNum;
      slotMap.set(sNum, st);
    }
    if (extractedAnirSteps.length > maxSlot) maxSlot = extractedAnirSteps.length;
    rawSteps = [];
    for (let s = 1; s <= maxSlot; s++) {
      if (slotMap.has(s)) rawSteps.push(formatStepItemDisplayText(slotMap.get(s), s - 1));
      else if (extractedAnirSteps[s - 1]) rawSteps.push(extractedAnirSteps[s - 1]);
      else rawSteps.push(`Step ${s}`);
    }
  } else {
    rawSteps = normaliseStepsArray(effectiveArgs.steps || effectiveArgs.action_plan).map(s => normalisePlanBritishEnglish(s));
  }
  const steps = rawSteps.length > 0 ? rawSteps : extractedAnirSteps;
  let profile = detectProfileFromPlanContent(planDiskText, effectiveArgs.executor_profile || (effectiveWsDefaults && effectiveWsDefaults.executor_profile));
  if (!profile || profile === 'helium' || profile === 'hydrogen') profile = 'helium_high';
  return { diskPlanFile, planDiskText, steps, profile };
}

function resolveEffectiveBlastRadiusAndFastLane(args, entry, ctx) {
  const {
    harvestedFiles, preflight, normalisedIrOpsInput, steps,
    structuredStepsInput, extractTargetFilesForStep
  } = ctx;
  let profile = ctx.profile;
  const hasExplicitBlastRadius = Boolean(
    (args.blast_radius && Array.isArray(args.blast_radius.affected_files)) ||
    Array.isArray(args.affected_files)
  );
  const effectiveAffectedFiles = [];
  const blastTargetSeen = new Set();
  const addBlastTarget = (rawTarget) => {
    const clean = String(rawTarget || '').trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\\/g, '/');
    if (!clean) return;
    const absNorm = (path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(entry.workspaceRoot, clean)).replace(/\\/g, '/').toLowerCase();
    if (blastTargetSeen.has(absNorm)) return;
    blastTargetSeen.add(absNorm);
    effectiveAffectedFiles.push(clean);
  };
  for (const hf of harvestedFiles) addBlastTarget(hf);
  if (!hasExplicitBlastRadius) {
    const tmpPlanForTargets = {
      plan: {
        anir_ops_by_step: (preflight.anir && preflight.anir.stepOps) || {},
        compiled_patches: (preflight.anir && preflight.anir.patches) || [],
        ir_ops: normalisedIrOpsInput
      }
    };
    for (let sIdx = 1; sIdx <= steps.length; sIdx++) {
      for (const tf of extractTargetFilesForStep(tmpPlanForTargets, sIdx)) addBlastTarget(tf);
    }
  }
  const hasExplicitHeliumOrHydrogenProfileArg = Boolean(
    args.executor_profile &&
    ['helium', 'helium_high', 'helium_xhigh', 'hydrogen'].includes(String(args.executor_profile).trim().toLowerCase())
  );
  const hasExplicitXHighStep = steps.some((stepText, si) => {
    const stCfg = structuredStepsInput[si];
    const cfgModel = stCfg && typeof stCfg === 'object' ? String(stCfg.model || stCfg.modelTier || '') : '';
    return /\b(?:HELIUM|HYDROGEN)_XHIGH\b/i.test(cfgModel) || /\bMODEL:\s*(?:HELIUM|HYDROGEN)_XHIGH\b/i.test(String(stepText || ''));
  });
  const isSmallRemediationFastLane = Boolean(
    args.xplan_remediation === true && !hasExplicitHeliumOrHydrogenProfileArg && !hasExplicitXHighStep &&
    profile !== 'neon_high' && steps.length > 0 && steps.length <= 2 && effectiveAffectedFiles.length <= 4
  );
  let fastLaneBanner = '';
  const updatedSteps = steps.slice();
  if (isSmallRemediationFastLane) {
    profile = 'neon_high';
    for (let si = 0; si < updatedSteps.length; si++) {
      const stCfg = structuredStepsInput[si];
      const explicitStepModel = stCfg && typeof stCfg === 'object' && (stCfg.model || stCfg.modelTier);
      if (!explicitStepModel && /\bMODEL:\s*(?:HELIUM|HYDROGEN)_HIGH\b/i.test(updatedSteps[si])) {
        updatedSteps[si] = updatedSteps[si].replace(/\bMODEL:\s*(?:HELIUM|HYDROGEN)_HIGH\b/i, 'MODEL: NEON_HIGH');
      }
    }
    fastLaneBanner = `\n[FAST_LANE: NEON_HIGH_SMALL_REMEDIATION | STEPS=${updatedSteps.length} | FILES=${effectiveAffectedFiles.length}]`;
  }
  return { effectiveAffectedFiles, isSmallRemediationFastLane, fastLaneBanner, profile, steps: updatedSteps };
}

function checkCplanTargetFileConflicts(entry, effectiveAffectedFiles, formatTargetFileConflictError) {
  let targetOverlapWarning = '';
  if (effectiveAffectedFiles.length > 0 && pgDb && typeof pgDb.findTargetFileConflictsInSqlite === 'function') {
    const conflictRes = pgDb.findTargetFileConflictsInSqlite(entry.workspaceRoot, entry.laneId, effectiveAffectedFiles);
    if (conflictRes && Array.isArray(conflictRes.hardConflicts) && conflictRes.hardConflicts.length > 0) {
      return { ok: false, errorResult: formatTargetFileConflictError(conflictRes.hardConflicts) };
    }
    if (conflictRes && Array.isArray(conflictRes.softOverlaps) && conflictRes.softOverlaps.length > 0) {
      const warnItems = conflictRes.softOverlaps.map(c => {
        const staleTag = c.is_stale ? ',STALE' : '';
        return `lane=${c.lane_id}(${(c.overlapping_files || []).join(',')}${staleTag})`;
      });
      targetOverlapWarning = `\n[TARGET_FILE_OVERLAP_WARNING: ${warnItems.join(' ; ')}]`;
    }
  }
  return { ok: true, targetOverlapWarning };
}

module.exports = {
  resolveAutoWavePlanPath,
  compileSqliteNativeBlueprint,
  preparePlanContentAndCompile,
  extractPlanStepsAndProfile,
  resolveEffectiveBlastRadiusAndFastLane,
  checkCplanTargetFileConflicts,
  assertPlanArtifactPathAllowed,
  resolveProgramsBaseDir
};
