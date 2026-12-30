'use strict';

/**
 * planning-guard v7.0.1 - L3 Step Amendment Application & Persistence (pg_handler_amend_apply.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:fs, node:path, ./pg_state, ./pg_compiler, ./pg_defects, ./pg_verifier, ./pg_db, ./pg_handler_common, ./pg_handler_lanes, ./pg_handler_amend_validate)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  MAX_AMENDED_FILES_PER_SPRINT,
  MAX_AMENDMENTS_PER_SPRINT,
  QUICK_FIX_DESTRUCTIVE_REGEX,
  initSprintManifest,
  readSprintManifest,
  snapshotStepTargetFiles,
  writeSprintManifest
} = require('./pg_state');
const {
  normalizeVerifyCmd,
  parseHygieneDirective,
  parseMachineAssertionsFromLine,
  parseSweepDirective
} = require('./pg_compiler');
const pgDefects = require('./pg_defects');
const pgVerifier = require('./pg_verifier');
const pgDb = require('./pg_db');
const {
  extractTargetFilesForStep,
  saveWorkspaceState
} = require('./pg_handler_common');
const {
  collectStateTargetFiles,
  formatTargetFileConflictError
} = require('./pg_handler_lanes');
const {
  mergeStepBaselinesPreservingExisting,
  normaliseAmendRelLower,
  pruneTargetsFromStepState,
  validateAmendAddAndRemovePaths,
  validateAmendEntryAndInputs
} = require('./pg_handler_amend_validate');

function validateAmendSweepAndVerify(inputCtx) {
  const { stepNum, rawReplaceSweeps, rawReplaceVerify } = inputCtx;
  let parsedSweeps = null;
  if (rawReplaceSweeps) {
    parsedSweeps = [];
    for (const swRaw of rawReplaceSweeps) {
      const rule = (swRaw && typeof swRaw === 'object') ? { ...swRaw, stepNum } : parseSweepDirective(String(swRaw || ''), stepNum);
      if (!rule || !rule.pattern) {
        return { errorResult: { isError: true, content: [{ type: 'text', text: `[BLOCKED] **BLOCKED_BY_INVALID_SWEEP_DIRECTIVE**: Replacement SWEEP for Step ${stepNum} is missing a valid \`pattern\`.` }] } };
      }
      try {
        new RegExp(rule.pattern, rule.flags || '');
      } catch (rxErr) {
        return { errorResult: { isError: true, content: [{ type: 'text', text: `[BLOCKED] **BLOCKED_BY_INVALID_SWEEP_DIRECTIVE**: Replacement SWEEP regex \`${rule.pattern}\` failed to compile (${rxErr.message}).` }] } };
      }
      if (rule.expectMin !== null && rule.expectMax !== null && rule.expectMin > rule.expectMax) {
        return { errorResult: { isError: true, content: [{ type: 'text', text: `[BLOCKED] **BLOCKED_BY_INVALID_SWEEP_DIRECTIVE**: Replacement SWEEP has contradictory bounds (\`expect_min=${rule.expectMin}\` > \`expect_max=${rule.expectMax}\`).` }] } };
      }
      parsedSweeps.push(rule);
    }
  }
  let normalisedVerifyCmd = null;
  if (rawReplaceVerify !== null) {
    normalisedVerifyCmd = normalizeVerifyCmd(rawReplaceVerify);
    if (!normalisedVerifyCmd || QUICK_FIX_DESTRUCTIVE_REGEX.test(normalisedVerifyCmd)) {
      return { errorResult: { isError: true, content: [{ type: 'text', text: `[BLOCKED] **BLOCKED_BY_INVALID_VERIFY_CMD**: Replacement \`replace_verify_cmd\` is empty or matches destructive command guardrails.` }] } };
    }
    if (/\bmcps[\\\/]planning-guard[\\\/]install\.js\b/i.test(normalisedVerifyCmd) && !/AGY_SKIP_MCP_REFRESH\s*=\s*['"]?1['"]?/i.test(normalisedVerifyCmd)) {
      return { errorResult: { isError: true, content: [{ type: 'text', text: `[BLOCKED] **BLOCKED_BY_MCP_DEPLOY_ORDER_HAZARD**: Replacement \`replace_verify_cmd\` invokes \`mcps/planning-guard/install.js\` without \`AGY_SKIP_MCP_REFRESH=1\`.` }] } };
    }
  }
  return { parsedSweeps, normalisedVerifyCmd };
}

function validateAmendHygieneAndAsserts(inputCtx) {
  const { stepNum, rawReplaceHygiene, rawReplaceAsserts } = inputCtx;
  let parsedHygiene = null;
  if (rawReplaceHygiene) {
    parsedHygiene = [];
    for (const hRaw of rawReplaceHygiene) {
      const hBody = (hRaw && typeof hRaw === 'object') ? String(hRaw.raw || '') : String(hRaw || '');
      const strictH = pgVerifier.validateHygieneDirectiveStrict(hBody, stepNum);
      if (!strictH.ok) {
        return { errorResult: { isError: true, content: [{ type: 'text', text: `[BLOCKED] **BLOCKED_BY_INVALID_HYGIENE_DIRECTIVE**: ${strictH.errors.join('; ')}` }] } };
      }
      parsedHygiene.push(parseHygieneDirective(hBody, stepNum));
    }
  }
  let parsedAsserts = null;
  if (rawReplaceAsserts) {
    parsedAsserts = [];
    for (const aRaw of rawReplaceAsserts) {
      if (aRaw && typeof aRaw === 'object') parsedAsserts.push({ ...aRaw, stepNum });
      else parsedAsserts.push(...parseMachineAssertionsFromLine(String(aRaw || ''), stepNum));
    }
  }
  return { parsedHygiene, parsedAsserts };
}

function appendAmendedStepTarget(entry, state, stepNum, relNorm, existingAfterPruneLower, stepObjForAdd, trackInAddedFiles) {
  const relLower = normaliseAmendRelLower(relNorm, entry.workspaceRoot);
  if (!relLower) return;
  const fullTarget = path.resolve(entry.workspaceRoot, relNorm);
  const amendVerb = fs.existsSync(fullTarget) ? 'EDIT' : 'WRITE';
  if (!existingAfterPruneLower.has(relLower)) {
    state.plan.anir_ops_by_step[stepNum].push(`[OP_${stepNum}.amend:${amendVerb}:${relNorm}]`);
    existingAfterPruneLower.add(relLower);
  }
  if (!state.blast_radius.affected_files.some(f => normaliseAmendRelLower(f, entry.workspaceRoot) === relLower)) {
    state.blast_radius.affected_files.push(relNorm);
  }
  if (!Array.isArray(state.plan.target_files)) state.plan.target_files = [];
  if (!state.plan.target_files.some(f => normaliseAmendRelLower(f, entry.workspaceRoot) === relLower)) {
    state.plan.target_files.push(relNorm);
  }
  if (!Array.isArray(state.leased_files)) state.leased_files = [];
  if (!state.leased_files.some(f => normaliseAmendRelLower(f, entry.workspaceRoot) === relLower)) {
    state.leased_files.push(relNorm);
  }
  if (stepObjForAdd && typeof stepObjForAdd === 'object' && Array.isArray(stepObjForAdd.target_files)) {
    if (!stepObjForAdd.target_files.some(f => normaliseAmendRelLower(f, entry.workspaceRoot) === relLower)) {
      stepObjForAdd.target_files.push(relNorm);
    }
  }
  if (trackInAddedFiles && !state.sprint_amendments.added_files.some(f => normaliseAmendRelLower(f, entry.workspaceRoot) === relLower)) {
    state.sprint_amendments.added_files.push(relNorm);
  }
}

function applyAmendPlanAndTargetMutations(entry, state, stepNum, pathCtx) {
  const { validatedAddedFiles, validatedRemoveFiles, validatedReplaceFiles, replaceNetExpansion } = pathCtx;
  if (!state.plan.anir_ops_by_step) state.plan.anir_ops_by_step = {};
  if (!Array.isArray(state.plan.anir_ops_by_step[stepNum])) state.plan.anir_ops_by_step[stepNum] = [];

  const existingBeforeReplaceLower = new Set(
    extractTargetFilesForStep(state, stepNum).map(f => normaliseAmendRelLower(f, entry.workspaceRoot)).filter(Boolean)
  );
  const removeSetLower = new Set(validatedRemoveFiles.map(f => normaliseAmendRelLower(f, entry.workspaceRoot)).filter(Boolean));
  const removedTargetsList = [...validatedRemoveFiles];
  if (validatedReplaceFiles.length > 0) {
    const replaceSetLower = new Set(validatedReplaceFiles.map(f => normaliseAmendRelLower(f, entry.workspaceRoot)).filter(Boolean));
    for (const existingTf of extractTargetFilesForStep(state, stepNum)) {
      const existingLower = normaliseAmendRelLower(existingTf, entry.workspaceRoot);
      if (existingLower && !replaceSetLower.has(existingLower)) {
        removeSetLower.add(existingLower);
        if (!removedTargetsList.some(r => normaliseAmendRelLower(r, entry.workspaceRoot) === existingLower)) {
          removedTargetsList.push(existingTf);
        }
      }
    }
  }
  if (removeSetLower.size > 0) {
    pruneTargetsFromStepState(state, stepNum, removeSetLower, entry.workspaceRoot);
  }

  if (validatedAddedFiles.length > 0 || validatedReplaceFiles.length > 0) {
    if (!state.blast_radius || typeof state.blast_radius !== 'object') {
      state.blast_radius = { affected_files: [], risk_level: 'MEDIUM', rollback_strategy: 'svn revert -R .' };
    }
    if (!Array.isArray(state.blast_radius.affected_files)) state.blast_radius.affected_files = [];
    const existingAfterPruneLower = new Set(
      extractTargetFilesForStep(state, stepNum).map(f => normaliseAmendRelLower(f, entry.workspaceRoot)).filter(Boolean)
    );
    const stepObjForAdd = Array.isArray(state.plan.steps) ? state.plan.steps[stepNum - 1] : null;
    for (const relNorm of validatedAddedFiles) {
      appendAmendedStepTarget(entry, state, stepNum, relNorm, existingAfterPruneLower, stepObjForAdd, true);
    }
    let remainingReplaceBudgetTrack = replaceNetExpansion;
    for (const relNorm of validatedReplaceFiles) {
      const relLower = normaliseAmendRelLower(relNorm, entry.workspaceRoot);
      const isNewNetExpansion = remainingReplaceBudgetTrack > 0 && Boolean(relLower) && !existingBeforeReplaceLower.has(relLower);
      appendAmendedStepTarget(entry, state, stepNum, relNorm, existingAfterPruneLower, stepObjForAdd, isNewNetExpansion);
      if (isNewNetExpansion) remainingReplaceBudgetTrack -= 1;
    }

    const refreshedStepBaseline = snapshotStepTargetFiles(entry.workspaceRoot, state.plan.anir_ops_by_step[stepNum]);
    if (!state.step_file_baselines) state.step_file_baselines = {};
    state.step_file_baselines[stepNum] = mergeStepBaselinesPreservingExisting(state.step_file_baselines[stepNum], refreshedStepBaseline);
    if (state.cplan_file_baselines) {
      state.cplan_file_baselines[stepNum] = mergeStepBaselinesPreservingExisting(state.cplan_file_baselines[stepNum], refreshedStepBaseline);
    }
  }
  return { removedTargetsList };
}

function syncAmendStateAndDefects(args, entry, state, inputCtx, pathCtx, directiveCtx, removedTargetsList) {
  const { stepNum, reason, isStructuralScopeChange } = inputCtx;
  const { parsedSweeps, normalisedVerifyCmd, parsedHygiene, parsedAsserts } = directiveCtx;
  if (parsedSweeps) {
    if (!state.plan.step_sweeps) state.plan.step_sweeps = {};
    state.plan.step_sweeps[stepNum] = parsedSweeps;
  }
  if (parsedHygiene) {
    if (!state.plan.step_hygiene) state.plan.step_hygiene = {};
    state.plan.step_hygiene[stepNum] = parsedHygiene;
  }
  if (parsedAsserts) {
    if (!state.plan.step_machine_asserts) state.plan.step_machine_asserts = {};
    state.plan.step_machine_asserts[stepNum] = parsedAsserts;
  }
  if (normalisedVerifyCmd) {
    if (!state.plan.verify_cmd_by_step) state.plan.verify_cmd_by_step = {};
    state.plan.verify_cmd_by_step[stepNum] = normalisedVerifyCmd;
  }
  if (args.defects_observed) {
    pgDefects.recordDefects(args.defects_observed, {
      workspaceRoot: entry.workspaceRoot,
      laneId: entry.laneId,
      step: stepNum,
      source: 'planning_amend_step'
    });
  }
  const amendTs = new Date().toISOString();
  if (isStructuralScopeChange) state.sprint_amendments.count += 1;
  const amendRecord = {
    step: stepNum,
    status: 'AMENDED',
    reason,
    structural: isStructuralScopeChange,
    added_files: pathCtx.validatedAddedFiles,
    removed_files: removedTargetsList,
    replaced_files: pathCtx.validatedReplaceFiles,
    replace_sweeps: parsedSweeps ? parsedSweeps.map(s => s.raw) : null,
    replace_hygiene: parsedHygiene ? parsedHygiene.map(h => h.raw) : null,
    replace_asserts: parsedAsserts ? parsedAsserts.length : null,
    replace_verify_cmd: normalisedVerifyCmd,
    timestamp: amendTs
  };
  state.sprint_amendments.history.push(amendRecord);
  state.leased_files = collectStateTargetFiles(state, entry.workspaceRoot);
  saveWorkspaceState(entry);

  let amManifest = readSprintManifest(entry.workspaceRoot, { laneId: entry.laneId });
  if (!amManifest) amManifest = initSprintManifest(entry.workspaceRoot, state, { laneId: entry.laneId }).manifest;
  if (!Array.isArray(amManifest.steps)) amManifest.steps = [];
  amManifest.steps.push(amendRecord);
  amManifest.amendments = (amManifest.amendments || 0) + 1;
  writeSprintManifest(entry.workspaceRoot, amManifest, { laneId: entry.laneId });
}

function buildAmendSuccessOutput(state, stepNum, reason, isStructuralScopeChange) {
  return {
    content: [{
      type: 'text',
      text: `[OK] **Step ${stepNum} Amended** [AMENDED | scope=${isStructuralScopeChange ? 'STRUCTURAL' : 'METADATA_EXEMPT'} | amendments=${state.sprint_amendments.count}/${MAX_AMENDMENTS_PER_SPRINT} | added_files=${state.sprint_amendments.added_files.length}/${MAX_AMENDED_FILES_PER_SPRINT} | ccplan_nonce=${state.ccplan_passed_nonce || 'none'}]: ${reason}`
    }]
  };
}

function handleAmendStep(args, entry, state) {
  const inputCtx = validateAmendEntryAndInputs(args, state);
  if (inputCtx.errorResult) return inputCtx.errorResult;

  const pathCtx = validateAmendAddAndRemovePaths(entry, state, inputCtx);
  if (pathCtx.errorResult) return pathCtx.errorResult;

  const filesToConflictCheck = Array.from(new Set([...pathCtx.validatedAddedFiles, ...pathCtx.validatedReplaceFiles]));
  if (filesToConflictCheck.length > 0 && pgDb && typeof pgDb.findTargetFileConflictsInSqlite === 'function') {
    const amendConf = pgDb.findTargetFileConflictsInSqlite(entry.workspaceRoot, entry.laneId, filesToConflictCheck);
    if (amendConf && Array.isArray(amendConf.hardConflicts) && amendConf.hardConflicts.length > 0) {
      return formatTargetFileConflictError(amendConf.hardConflicts);
    }
  }

  const swCtx = validateAmendSweepAndVerify(inputCtx);
  if (swCtx.errorResult) return swCtx.errorResult;

  const haCtx = validateAmendHygieneAndAsserts(inputCtx);
  if (haCtx.errorResult) return haCtx.errorResult;

  const directiveCtx = { ...swCtx, ...haCtx };
  const { removedTargetsList } = applyAmendPlanAndTargetMutations(entry, state, inputCtx.stepNum, pathCtx);
  syncAmendStateAndDefects(args, entry, state, inputCtx, pathCtx, directiveCtx, removedTargetsList);
  return buildAmendSuccessOutput(state, inputCtx.stepNum, inputCtx.reason, inputCtx.isStructuralScopeChange);
}

module.exports = {
  handleAmendStep
};
