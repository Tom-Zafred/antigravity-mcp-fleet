'use strict';

/**
 * planning-guard v7.0.1 - CPLAN Preflight Audit & Policy Predicates (pg_cplan_preflight.js)
 * Architecture: Flat 185-File Acyclic DAG (imports strictly Node builtins, ./policy_predicates, ./pg_state, ./pg_defects, ./pg_verifier, ./pg_compiler, ./pg_db, ./pg_cplan_norm)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const policyPredicates = require('./policy_predicates');
const {
  extractStepTargetRelPaths,
  harvestBlastRadiusFiles,
  normaliseStepsArray,
  resolvePlanDiskPath
} = require('./pg_state');
const pgDefects = require('./pg_defects');
const pgVerifier = require('./pg_verifier');
const { auditBlueprintPreflight, evaluateStepHygieneChecks, applyCompiledPatches } = require('./pg_compiler');
const pgDb = require('./pg_db');
const { readWsDefaultOpt, normaliseShiftLeftExemptList } = require('./pg_cplan_norm');
const { runModularCplanPreflightChecks } = require('./pg_cplan_preflight_checks');

function filterAutoVerBlockers(autoVer, preflight, completedStepNums) {
  if (!autoVer || autoVer.ok || !Array.isArray(autoVer.blockers) || autoVer.blockers.length === 0) {
    return autoVer;
  }
  const anirPatches = (preflight.anir && Array.isArray(preflight.anir.patches)) ? preflight.anir.patches : [];
  const anirAnchorErrs = (preflight.anir && Array.isArray(preflight.anir.anchorErrors)) ? preflight.anir.anchorErrors : [];
  const hasCleanSimulatedChain = Boolean(preflight.ok && anirPatches.length > 0 && anirAnchorErrs.length === 0);
  const normPatchFile = (f) => String(f || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  const filteredBlockers = autoVer.blockers.filter((b) => {
    const msg = String(b || '');
    const opMatch = msg.match(/^OP_(\d+)\.\d+:/i);
    const stepMatch = msg.match(/\[Step\s+(\d+)\b/i);
    const bStep = opMatch ? parseInt(opMatch[1], 10) : (stepMatch ? parseInt(stepMatch[1], 10) : null);
    if (bStep && completedStepNums.has(bStep)) return false;
    if (hasCleanSimulatedChain && opMatch && bStep && /(?:Anchor not found|Symbol anchor .* not found|Declared end line L\d+ exceeds file length)/i.test(msg)) {
      return !anirPatches.some((p) => {
        if (!p || p.stepNum >= bStep || !p.relFile) return false;
        const pf = normPatchFile(p.relFile);
        return pf && msg.toLowerCase().includes(pf);
      });
    }
    return true;
  });
  if (filteredBlockers.length === autoVer.blockers.length) return autoVer;
  const okFiltered = filteredBlockers.length === 0;
  const wCount = Array.isArray(autoVer.warnings) ? autoVer.warnings.length : 0;
  return {
    ...autoVer,
    ok: okFiltered,
    blockers: filteredBlockers,
    blockersAnir: filteredBlockers.slice(0, 12).map((b, idx) => `[BLOCKER_${idx + 1}: ${String(b || '').replace(/\s+/g, ' ').trim().slice(0, 220)}]`),
    summaryAnir: `[VERIFY_BLUEPRINT | STATUS: ${okFiltered ? 'PASS' : 'FAIL'} | OPS: ${autoVer.checkedOps || 0} | BLOCKERS: ${filteredBlockers.length} | WARNINGS: ${wCount}]`
  };
}

function checkShiftLeftAndFreshMiniParity(preflight, effectiveWsDefaults, cplanTargetFiles, completedStepNums, workspaceRoot, deps) {
  const { isShiftLeftCodeFile, isShiftLeftExemptFile, findShiftLeftQualityViolations, isMinifyScriptCmd } = deps;
  const wsShiftLeftMode = String(readWsDefaultOpt(effectiveWsDefaults, null, ['shift_left_mode', 'shiftLeftMode']) || 'diff_only').trim().toLowerCase();
  const wsShiftLeftExempt = normaliseShiftLeftExemptList(readWsDefaultOpt(effectiveWsDefaults, null, ['shift_left_exempt', 'shiftLeftExempt']));
  const parityBlockers = [];
  const parityWarnings = [];
  if (wsShiftLeftMode === 'full_file') {
    const patchesList = (preflight.anir && Array.isArray(preflight.anir.patches)) ? preflight.anir.patches : [];
    for (const rel of cplanTargetFiles) {
      if (!isShiftLeftCodeFile(rel) || isShiftLeftExemptFile(rel, wsShiftLeftExempt)) continue;
      const fullTarget = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(workspaceRoot, rel);
      if (!fs.existsSync(fullTarget) || !fs.statSync(fullTarget).isFile()) continue;
      try {
        const normRel = rel.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
        if (patchesList.some(p => p && p.relFile && p.relFile.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase() === normRel)) continue;
        const slViolations = findShiftLeftQualityViolations(rel, fs.readFileSync(fullTarget, 'utf8'));
        for (const v of slViolations) {
          parityBlockers.push(`SHIFT_LEFT_FULL_FILE_PARITY: ${v} (set workspace_defaults.shift_left_mode="diff_only" or add to shift_left_exempt)`);
        }
      } catch (parityReadErr) { void parityReadErr; }
    }
  }
  const stepHygieneMap = (preflight.anir && preflight.anir.stepHygiene) || {};
  const allPlanOpsList = Object.values((preflight.anir && preflight.anir.stepOps) || {}).flat();
  const allPlanCmdsList = Object.values((preflight.anir && preflight.anir.stepCmds) || {}).flat();
  const miniTargetRx = /(?:\.min|-mini)\.[^./\\]+$/i;
  for (const [sKey, rules] of Object.entries(stepHygieneMap)) {
    const sNum = parseInt(sKey, 10);
    if (completedStepNums.has(sNum)) continue;
    const fmRules = (Array.isArray(rules) ? rules : []).filter(r => r && r.freshMini);
    if (fmRules.length === 0) continue;
    const stepDefaultTargets = extractStepTargetRelPaths((preflight.anir && preflight.anir.stepOps && preflight.anir.stepOps[sKey]) || [], preflight.anir && preflight.anir.patches, sNum);
    const fmRes = evaluateStepHygieneChecks(fmRules.map(r => ({ ...r, bom: null, eol: null, noEmdash: false, noNonAscii: false })), workspaceRoot, stepDefaultTargets);
    if (fmRes.ok) continue;
    for (const fMsg of fmRes.failures) {
      const handledInPlan = fmRules.some((r) => {
        const rawFm = (typeof r.freshMini === 'string') ? r.freshMini.trim() : '';
        const rawFile = (typeof r.file === 'string') ? r.file.trim() : '';
        const miniPath = (rawFm && miniTargetRx.test(rawFm)) ? rawFm : ((rawFile && miniTargetRx.test(rawFile)) ? rawFile : ((r.freshMini === true && rawFile) ? rawFile : (rawFm || rawFile)));
        const targetHint = miniPath ? path.basename(miniPath).toLowerCase() : '';
        if (!targetHint) return false;
        return allPlanOpsList.some(op => /\b(?:WRITE|CREATE|EDIT)\b/i.test(String(op || '')) && String(op).toLowerCase().includes(targetHint)) ||
          allPlanCmdsList.some(c => {
            const cmdText = typeof c === 'string' ? c : String((c && (c.cmd || c.command || c.raw)) || '');
            return Boolean(cmdText) && (cmdText.toLowerCase().includes(targetHint) || isMinifyScriptCmd(cmdText));
          });
      });
      if (!handledInPlan) parityBlockers.push(`FRESH_MINI_PARITY [Step ${sNum}]: ${fMsg}`);
      else parityWarnings.push(`FRESH_MINI_PARITY [Step ${sNum}]: ${fMsg} (deferred to planned OP/CMD)`);
    }
  }
  return { parityBlockers, parityWarnings };
}

function evaluateCplanPolicyPredicates(preflight, cplanTargetFiles, completedStepNums, diskPlanFile, args, workspaceRoot) {
  const parityBlockers = [];
  const parityWarnings = [];
  try {
    const activePolicyPreds = policyPredicates.loadActivePolicyPredicates(workspaceRoot, { types: ['command_forbid', 'file_scope'] });
    if (activePolicyPreds.length === 0) return { parityBlockers, parityWarnings };
    const policyCmds = [];
    const pushPolicyCmd = (raw) => {
      const txt = typeof raw === 'string' ? raw.trim() : String((raw && (raw.cmd || raw.command || raw.raw)) || '').trim();
      if (txt && !policyCmds.includes(txt)) policyCmds.push(txt);
    };
    if (preflight.anir && preflight.anir.verifyCmd) pushPolicyCmd(preflight.anir.verifyCmd);
    for (const [sKey, vCmd] of Object.entries((preflight.anir && preflight.anir.stepVerifyCmds) || {})) {
      if (!completedStepNums.has(parseInt(sKey, 10))) pushPolicyCmd(vCmd);
    }
    for (const [sKey, sCmdList] of Object.entries((preflight.anir && preflight.anir.stepCmds) || {})) {
      if (!completedStepNums.has(parseInt(sKey, 10)) && Array.isArray(sCmdList)) {
        for (const c of sCmdList) pushPolicyCmd(c);
      }
    }
    for (const [sKey, sFlags] of Object.entries((preflight.anir && preflight.anir.stepCompleteFlags) || {})) {
      if (!completedStepNums.has(parseInt(sKey, 10)) && sFlags && sFlags.verify_cmd) pushPolicyCmd(sFlags.verify_cmd);
    }
    const policyTargets = [];
    const seen = new Set();
    const planDiskAbsLower = diskPlanFile ? path.resolve(diskPlanFile).toLowerCase() : '';
    const addTarget = (rel) => {
      const norm = String(rel || '').trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\\/g, '/').replace(/^\.\//, '');
      if (!norm) return;
      if (planDiskAbsLower && path.resolve(workspaceRoot, norm).toLowerCase() === planDiskAbsLower) return;
      const k = norm.toLowerCase();
      if (!seen.has(k)) { seen.add(k); policyTargets.push(norm); }
    };
    const stepOpsMap = (preflight.anir && preflight.anir.stepOps) || {};
    for (const [sKey, sOps] of Object.entries(stepOpsMap)) {
      const sNum = parseInt(sKey, 10);
      if (completedStepNums.has(sNum)) continue;
      for (const rel of extractStepTargetRelPaths(sOps, preflight.anir && preflight.anir.patches, sNum)) addTarget(rel);
    }
    const explicitAffected = (args.blast_radius && args.blast_radius.affected_files) || args.affected_files;
    if (Array.isArray(explicitAffected)) for (const rel of explicitAffected) addTarget(rel);
    if (Object.keys(stepOpsMap).length === 0 && completedStepNums.size === 0) {
      for (const rel of cplanTargetFiles) addTarget(rel);
    }
    const policyEval = policyPredicates.evaluatePolicyPredicates({
      predicates: activePolicyPreds,
      workspaceRoot,
      files: policyTargets,
      command: policyCmds
    });
    if (!policyEval.ok) {
      for (const v of policyEval.violations) {
        const tag = `POLICY_PREDICATE_VIOLATION [${v.predicateId}/${v.type}]: ${v.message}`;
        if ((v.severity || 'error') === 'warn') parityWarnings.push(tag);
        else parityBlockers.push(tag);
      }
    }
  } catch (policyErr) {
    parityBlockers.push(`POLICY_PREDICATE_VIOLATION [store]: ${policyErr.message}`);
  }
  return { parityBlockers, parityWarnings };
}

function stashRejectedSqliteDraft(ctx) {
  const {
    committedFromDraft, committedDraftMeta, entry, featureTitle, args, profile,
    hasAnyStructuredStep, structuredStepsInput, normalisedIrOpsInput
  } = ctx;
  let stashedDraftId = (committedFromDraft && committedDraftMeta && committedDraftMeta.draftId) ? committedDraftMeta.draftId : null;
  if (!stashedDraftId && typeof pgDb.savePlanDraftInSqlite === 'function') {
    try {
      const stashRes = pgDb.savePlanDraftInSqlite(entry.workspaceRoot, {
        feature: featureTitle,
        wave_num: args.wave_num,
        executor_profile: profile,
        wave_queue: args.wave_queue,
        blind_spots: Array.isArray(args.blind_spots) ? args.blind_spots : [],
        workspace_defaults: args.workspace_defaults,
        step_deps: args.step_deps,
        steps: hasAnyStructuredStep ? structuredStepsInput : normaliseStepsArray(args.action_plan),
        ir_ops: normalisedIrOpsInput,
        meta: Object.fromEntries(Object.entries({
          collection: args.collection,
          preserve_progress: args.preserve_progress,
          xplan_remediation: args.xplan_remediation,
          require_grounding: args.require_grounding,
          render_view: args.render_view,
          reset_waves: args.reset_waves
        }).filter(([, v]) => v !== undefined))
      }, { mode: 'draft_start', laneId: entry.laneId });
      if (stashRes && stashRes.ok && stashRes.draftId) stashedDraftId = stashRes.draftId;
    } catch (stashErr) { void stashErr; }
  }
  return stashedDraftId;
}

function formatCplanPreflightRejection(ctx) {
  const { hasSqliteNativeBlueprint, preflight, autoVer, aggregatedDryRunBlockers, cplanMode } = ctx;
  const dryRunBlockers = Array.isArray(aggregatedDryRunBlockers) ? aggregatedDryRunBlockers : [];
  const formatDetLines = (blockers) => (Array.isArray(autoVer.blockersAnir) && autoVer.blockersAnir.length > 0)
    ? autoVer.blockersAnir.join('\n')
    : blockers.slice(0, 12).map((b, idx) => `[BLOCKER_${idx + 1}: ${String(b || '').replace(/\s+/g, ' ').trim().slice(0, 220)}]`).join('\n');
  if (!hasSqliteNativeBlueprint && (!preflight.ok || dryRunBlockers.length > 0)) {
    const sections = [];
    if (dryRunBlockers.length > 0) {
      const errLines = dryRunBlockers.slice(0, 12)
        .map(b => (typeof b === 'string') ? `- [STRUCTURED_DRY_RUN] ${b}` : `- [${b.code} | S${b.step} | ${b.op}] ${b.detail}`)
        .join('\n');
      sections.push(`**BLOCKED_BY_DRY_RUN_VALIDATOR** (${dryRunBlockers.length} blocker(s)):\n${errLines}`);
    }
    if (!preflight.ok && preflight.errorText) sections.push(preflight.errorText);
    const diskBlockers = (autoVer && !autoVer.ok && Array.isArray(autoVer.blockers)) ? autoVer.blockers : [];
    if (diskBlockers.length > 0) {
      sections.push(`**BLOCKED_BY_DETERMINISTIC_VERIFIER** (${diskBlockers.length} blocker(s)):\n${formatDetLines(diskBlockers)}`);
    }
    const bodyText = sections.join('\n\n');
    return { isError: true, content: [{ type: 'text', text: bodyText.startsWith('[BLOCKED]') ? bodyText : `[BLOCKED] ${bodyText}` }] };
  }
  const autoVerBlockers = (hasSqliteNativeBlueprint && autoVer && !autoVer.ok && Array.isArray(autoVer.blockers)) ? autoVer.blockers : [];
  if (hasSqliteNativeBlueprint && (dryRunBlockers.length > 0 || !preflight.ok)) {
    const sections = [];
    if (dryRunBlockers.length > 0) {
      const errLines = dryRunBlockers.slice(0, 12)
        .map(b => (typeof b === 'string') ? `- [STRUCTURED_DRY_RUN] ${b}` : `- [${b.code} | S${b.step} | ${b.op}] ${b.detail}`)
        .join('\n');
      sections.push(`**BLOCKED_BY_DRY_RUN_VALIDATOR** (${dryRunBlockers.length} blocker(s)):\n${errLines}`);
    }
    if (!preflight.ok && preflight.errorText) sections.push(preflight.errorText);
    if (autoVerBlockers.length > 0) {
      sections.push(`**BLOCKED_BY_DETERMINISTIC_VERIFIER** (${autoVerBlockers.length} blocker(s)):\n${formatDetLines(autoVerBlockers)}`);
    }
    const stashedDraftId = stashRejectedSqliteDraft(ctx);
    const stashLine = stashedDraftId
      ? `\n[AUTO_STASHED_DRAFT: ${stashedDraftId} | MODE=${cplanMode.toUpperCase()}]\n*Remediation*: Patch only the failing op(s) directly in the stashed SQLite draft via \`planning_cplan(mode: "patch_op", op_id: "<step>.<idx>", ...)\` or \`mode: "patch_step"\`, then call \`planning_cplan(mode: "draft_commit")\`.`
      : '\n*Remediation*: Fix the flagged op(s) via `planning_cplan(mode: "patch_op")` or `mode: "patch_step"` and re-run `planning_cplan`.';
    const bodyText = sections.join('\n\n');
    return { isError: true, content: [{ type: 'text', text: bodyText.startsWith('[BLOCKED]') ? `${bodyText}${stashLine}` : `[BLOCKED] ${bodyText}${stashLine}` }] };
  }
  return null;
}

function runCplanPreflightAndAutoVerify(ctx) {
  const {
    args, entry, state, steps, planPath, diskPlanFile, planDiskText,
    hasDirectIrOps, normalisedIrOpsInput, pendingPlanDiskWrite, inMemoryCompiledMd,
    hasSqliteNativeBlueprint, effectiveWsDefaults, deps
  } = ctx;
  const irTargetFiles = hasDirectIrOps
    ? normalisedIrOpsInput.map(op => op && (op.file || op.targetFile || op.target_file)).filter(Boolean)
    : [];
  const combinedAffected = [
    ...((args.blast_radius && Array.isArray(args.blast_radius.affected_files)) ? args.blast_radius.affected_files : (Array.isArray(args.affected_files) ? args.affected_files : [])),
    ...irTargetFiles
  ];
  const harvestedFiles = harvestBlastRadiusFiles(
    pendingPlanDiskWrite ? [...steps, pendingPlanDiskWrite.content] : steps,
    resolvePlanDiskPath(planPath, entry.workspaceRoot) || (planPath.startsWith('sqlite://') ? '' : planPath.replace(/^file:\/\/\//i, '')),
    combinedAffected.length > 0 ? combinedAffected : undefined,
    entry.workspaceRoot
  );
  const completedStepNums = args.preserve_progress === true
    ? new Set((state.completed_steps || []).filter(s => s.status === 'COMPLETED').map(s => s.step))
    : new Set();
  const preflightArgs = inMemoryCompiledMd
    ? { ...args, plan_content: inMemoryCompiledMd }
    : (pendingPlanDiskWrite ? { ...args, plan_content: pendingPlanDiskWrite.content } : args);
  const preflight = auditBlueprintPreflight(steps, planPath, harvestedFiles, entry.workspaceRoot, preflightArgs, completedStepNums);
  const openDefectsForCplan = pgDefects.listOpenDefects({ workspaceRoot: entry.workspaceRoot, laneId: entry.laneId });
  const cplanTargetFiles = deps.collectBlueprintTargetFiles(planDiskText, harvestedFiles, entry.workspaceRoot);
  let historicalDefectsForCplan = [];
  try {
    if (pgDb && typeof pgDb.listHistoricalDefectsForFiles === 'function') {
      historicalDefectsForCplan = pgDb.listHistoricalDefectsForFiles(entry.workspaceRoot, cplanTargetFiles, { laneId: entry.laneId });
    }
  } catch (histErr) { void histErr; }
  const effectivePlanVer = preflight.anir ? (preflight.anir.planVersion || '4.0') : '4.0';
  const hasAnirV4PlusHeader = /\[ANIR_PLAN\s*\|\s*VER:\s*(?:4(?:\.\d+)?|5(?:\.\d+)?)\b/i.test(String(planDiskText || ''));
  const shouldAutoCcplan = args.auto_ccplan === true
    || (args.auto_ccplan !== false && args.skip_preflight_audit !== true && Boolean(planDiskText) && (hasAnirV4PlusHeader || hasSqliteNativeBlueprint));
  let autoVer = shouldAutoCcplan
    ? pgVerifier.verifyBlueprintDeterministic(planDiskText, entry.workspaceRoot, {
      openDefects: openDefectsForCplan,
      historicalDefects: historicalDefectsForCplan,
      stepDeps: args.step_deps
    })
    : null;
  autoVer = filterAutoVerBlockers(autoVer, preflight, completedStepNums);
  if (autoVer) {
    const slRes = checkShiftLeftAndFreshMiniParity(preflight, effectiveWsDefaults, cplanTargetFiles, completedStepNums, entry.workspaceRoot, deps);
    const polRes = evaluateCplanPolicyPredicates(preflight, cplanTargetFiles, completedStepNums, diskPlanFile, args, entry.workspaceRoot);
    const modRes = runModularCplanPreflightChecks({ planDiskText, workspaceRoot: entry.workspaceRoot, completedStepNums, agreedReqs: args.agreed_reqs, anirPatches: (preflight.anir && preflight.anir.patches) || [] });
    const unexecPatches = (preflight.anir && Array.isArray(preflight.anir.patches))
      ? preflight.anir.patches.filter((p) => p && !completedStepNums.has(p.stepNum))
      : [];
    const patchDryBlockers = [];
    if (unexecPatches.length > 0 && typeof applyCompiledPatches === 'function') {
      const dryRes = applyCompiledPatches(unexecPatches, entry.workspaceRoot, null, { dryRun: true });
      if (!dryRes.ok && dryRes.error) patchDryBlockers.push(dryRes.error);
    }
    const parityBlockers = [...slRes.parityBlockers, ...polRes.parityBlockers, ...modRes.parityBlockers, ...patchDryBlockers];
    const parityWarnings = [...slRes.parityWarnings, ...polRes.parityWarnings, ...modRes.parityWarnings];
    if (parityBlockers.length > 0 || parityWarnings.length > 0) {
      const nextBlockers = [...(Array.isArray(autoVer.blockers) ? autoVer.blockers : []), ...parityBlockers];
      const nextWarnings = [...(Array.isArray(autoVer.warnings) ? autoVer.warnings : []), ...parityWarnings];
      const okNext = nextBlockers.length === 0;
      autoVer = {
        ...autoVer,
        ok: okNext,
        blockers: nextBlockers,
        warnings: nextWarnings,
        blockersAnir: nextBlockers.slice(0, 12).map((b, idx) => `[BLOCKER_${idx + 1}: ${String(b || '').replace(/\s+/g, ' ').trim().slice(0, 220)}]`),
        summaryAnir: `[VERIFY_BLUEPRINT | STATUS: ${okNext ? 'PASS' : 'FAIL'} | OPS: ${autoVer.checkedOps || 0} | BLOCKERS: ${nextBlockers.length} | WARNINGS: ${nextWarnings.length}]`
      };
    }
  }
  const rejection = formatCplanPreflightRejection({ ...ctx, preflight, autoVer });
  if (rejection) return { ok: false, errorResult: rejection };
  return { ok: true, harvestedFiles, completedStepNums, preflight, openDefectsForCplan, cplanTargetFiles, historicalDefectsForCplan, effectivePlanVer, autoVer };
}

module.exports = {
  runCplanPreflightAndAutoVerify
};
