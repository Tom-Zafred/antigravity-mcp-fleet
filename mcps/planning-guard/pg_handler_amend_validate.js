'use strict';

/**
 * planning-guard v7.0.1 - L3 Step Amendment Validation & Pruning (pg_handler_amend_validate.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:path, ./pg_state, ./pg_handler_common)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const path = require('node:path');
const {
  MAX_AMENDED_FILES_PER_SPRINT,
  MAX_AMENDMENTS_PER_SPRINT,
  extractStepTargetRelPaths,
  normaliseStepNumber
} = require('./pg_state');
const { extractTargetFilesForStep } = require('./pg_handler_common');

function mergeStepBaselinesPreservingExisting(existing, refreshed) {
  const merged = {};
  const seenLower = new Set();
  if (existing && typeof existing === 'object') {
    for (const [k, v] of Object.entries(existing)) {
      merged[k] = v;
      seenLower.add(String(k).replace(/\\/g, '/').toLowerCase());
    }
  }
  if (refreshed && typeof refreshed === 'object') {
    for (const [k, v] of Object.entries(refreshed)) {
      const norm = String(k).replace(/\\/g, '/').toLowerCase();
      if (!seenLower.has(norm)) {
        merged[k] = v;
        seenLower.add(norm);
      }
    }
  }
  return merged;
}

function normaliseAmendRelLower(rawPath, workspaceRoot) {
  const clean = String(rawPath || '').trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!clean) return '';
  if (workspaceRoot && (path.isAbsolute(clean) || /^[A-Za-z]:(?:[\\/]|$)/.test(clean))) {
    const rel = path.relative(path.resolve(workspaceRoot), path.resolve(clean)).replace(/\\/g, '/').replace(/^\.\//, '');
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) return rel.toLowerCase();
  }
  return clean.toLowerCase();
}

function validateAmendTargetPaths(rawFiles, entry, opts = {}) {
  const wsRootNorm = path.resolve(entry.workspaceRoot).replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
  const skipExistingLower = opts.skipExistingLower instanceof Set ? opts.skipExistingLower : null;
  const checkGovernance = opts.checkGovernance !== false;
  const validated = [];
  const seenLower = new Set();
  for (const fRaw of (Array.isArray(rawFiles) ? rawFiles : [])) {
    const clean = String(fRaw || '').trim();
    if (!clean) continue;
    const abs = path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(entry.workspaceRoot, clean);
    const absNorm = abs.replace(/\\/g, '/');
    const absLower = absNorm.toLowerCase();
    const baseLower = path.basename(absNorm).toLowerCase();
    if (!absLower.startsWith(wsRootNorm + '/') && absLower !== wsRootNorm) {
      return {
        error: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_AMENDMENT_PATH_FENCE**: Target file "${clean}" escapes workspace "${entry.workspaceRoot}".`
          }]
        }
      };
    }
    if (
      checkGovernance &&
      (
        /(?:^|\/)\.(?:svn|git)(?:\/|$)/i.test(absNorm) ||
        baseLower === 'gemini.md' ||
        baseLower === 'agents.md' ||
        baseLower === '.gemini-instructions.md' ||
        baseLower.endsWith('.anir')
      )
    ) {
      return {
        error: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_GOVERNANCE_LOCK**: Cannot modify protected governance or VCS metadata path "${clean}" via \`planning_amend_step\`.`
          }]
        }
      };
    }
    const relNorm = path.relative(entry.workspaceRoot, abs).replace(/\\/g, '/');
    const relLower = relNorm.toLowerCase();
    if ((!skipExistingLower || !skipExistingLower.has(relLower)) && !seenLower.has(relLower)) {
      seenLower.add(relLower);
      validated.push(relNorm);
    }
  }
  return { files: validated };
}

function pruneStepOpTargets(state, stepNum, removeSetLower, workspaceRoot) {
  const extractOpTargetRels = (opStr) => {
    const direct = extractStepTargetRelPaths([opStr], [], stepNum);
    if (direct.length > 0) return direct;
    const isaM = String(opStr || '').trim().match(/^\[ISA_OP\|[^|]+\|S?\d+\|[^|]+\|([^|\]]+)/i);
    return (isaM && isaM[1]) ? [isaM[1].trim()] : [];
  };
  if (Array.isArray(state.plan.anir_ops_by_step && state.plan.anir_ops_by_step[stepNum])) {
    const prunedOps = [];
    for (const opStr of state.plan.anir_ops_by_step[stepNum]) {
      const opPaths = extractOpTargetRels(opStr);
      if (opPaths.length === 0) {
        prunedOps.push(opStr);
        continue;
      }
      const remaining = opPaths.filter(p => !removeSetLower.has(normaliseAmendRelLower(p, workspaceRoot)));
      if (remaining.length === 0) continue;
      if (remaining.length < opPaths.length) {
        for (const rem of remaining) prunedOps.push(`[OP_${stepNum}.amend:EDIT:${rem}]`);
      } else {
        prunedOps.push(opStr);
      }
    }
    state.plan.anir_ops_by_step[stepNum] = prunedOps;
  }
  if (Array.isArray(state.plan.compiled_patches)) {
    state.plan.compiled_patches = state.plan.compiled_patches.filter(p => {
      if (!p || Number(p.stepNum) !== stepNum) return true;
      return !removeSetLower.has(normaliseAmendRelLower(p.relFile, workspaceRoot));
    });
  }
  if (Array.isArray(state.plan.ir_ops)) {
    state.plan.ir_ops = state.plan.ir_ops.filter(op => {
      if (!op || typeof op !== 'object') return true;
      if (op.step != null && Number(op.step) !== stepNum) return true;
      const opFile = op.file || op.target_file || op.targetFile;
      return !opFile || !removeSetLower.has(normaliseAmendRelLower(opFile, workspaceRoot));
    });
  }
}

function pruneTargetsFromStepState(state, stepNum, removeSetLower, workspaceRoot) {
  if (!removeSetLower || removeSetLower.size === 0 || !state || !state.plan) return;
  pruneStepOpTargets(state, stepNum, removeSetLower, workspaceRoot);
  const stepObj = Array.isArray(state.plan.steps) ? state.plan.steps[stepNum - 1] : null;
  if (stepObj && typeof stepObj === 'object' && Array.isArray(stepObj.target_files)) {
    stepObj.target_files = stepObj.target_files.filter(f => !removeSetLower.has(normaliseAmendRelLower(f, workspaceRoot)));
  }
  const pruneBaselineBucket = (bucketMap) => {
    const bucket = bucketMap && bucketMap[stepNum];
    if (!bucket || typeof bucket !== 'object') return;
    for (const key of Object.keys(bucket)) {
      if (removeSetLower.has(normaliseAmendRelLower(key, workspaceRoot))) delete bucket[key];
    }
  };
  pruneBaselineBucket(state.step_file_baselines);
  pruneBaselineBucket(state.cplan_file_baselines);

  const otherStepsTargetsLower = new Set();
  const totalSteps = Array.isArray(state.plan.steps) ? state.plan.steps.length : 0;
  const candidateStepNums = new Set();
  for (let i = 1; i <= totalSteps; i++) candidateStepNums.add(i);
  for (const sKey of Object.keys((state.plan && state.plan.anir_ops_by_step) || {})) {
    const parsedS = Number(sKey);
    if (Number.isInteger(parsedS) && parsedS >= 1) candidateStepNums.add(parsedS);
  }
  for (const sNum of candidateStepNums) {
    if (sNum === stepNum) continue;
    for (const tf of extractTargetFilesForStep(state, sNum)) {
      const tfLower = normaliseAmendRelLower(tf, workspaceRoot);
      if (tfLower) otherStepsTargetsLower.add(tfLower);
    }
  }
  const shouldKeepSharedTarget = (rawPath) => {
    const low = normaliseAmendRelLower(rawPath, workspaceRoot);
    return !low || !removeSetLower.has(low) || otherStepsTargetsLower.has(low);
  };
  if (state.blast_radius && Array.isArray(state.blast_radius.affected_files)) {
    state.blast_radius.affected_files = state.blast_radius.affected_files.filter(shouldKeepSharedTarget);
  }
  if (Array.isArray(state.plan.target_files)) {
    state.plan.target_files = state.plan.target_files.filter(shouldKeepSharedTarget);
  }
  if (Array.isArray(state.leased_files)) {
    state.leased_files = state.leased_files.filter(shouldKeepSharedTarget);
  }
}

function validateAmendEntryAndInputs(args, state) {
  if (!state.plan) {
    return { errorResult: { isError: true, content: [{ type: 'text', text: `[BLOCKED] **BLOCKED_BY_MISSING_PLAN**: No active plan is loaded for this workspace (current stage: ${state.stage}).` }] } };
  }
  if (state.stage !== 'STAGE_2_EXECUTION') {
    return { errorResult: { isError: true, content: [{ type: 'text', text: `[BLOCKED] **BLOCKED_BY_DISCUSSION_MODE**: \`planning_amend_step\` is only permitted during active \`STAGE_2_EXECUTION\` (current: ${state.stage}).` }] } };
  }
  const plannedSteps = Array.isArray(state.plan.steps) ? state.plan.steps : [];
  const stepNum = normaliseStepNumber(args.step_number || args.step, 0);
  const reason = String(args.reason || '').trim();
  if (!Number.isInteger(stepNum) || stepNum < 1 || stepNum > plannedSteps.length) {
    return { errorResult: { isError: true, content: [{ type: 'text', text: `[BLOCKED] **INVALID_STEP_NUMBER**: Step ${stepNum} is outside planned range 1..${plannedSteps.length}.` }] } };
  }
  if (!reason) {
    return { errorResult: { isError: true, content: [{ type: 'text', text: `[BLOCKED] **MISSING_AMENDMENT_REASON**: \`reason\` is required for bounded step amendments.` }] } };
  }
  if ((state.completed_steps || []).some(s => s && s.step === stepNum && s.status === 'COMPLETED')) {
    return { errorResult: { isError: true, content: [{ type: 'text', text: `[BLOCKED] **BLOCKED_BY_COMPLETED_STEP_IMMUTABLE**: Step ${stepNum} is already COMPLETED and cannot be amended. Use \`planning_step_rollback\` if a rollback is required.` }] } };
  }
  if (!state.sprint_amendments || typeof state.sprint_amendments !== 'object') {
    state.sprint_amendments = { count: 0, added_files: [], history: [] };
  }
  if (!Array.isArray(state.sprint_amendments.added_files)) state.sprint_amendments.added_files = [];
  if (!Array.isArray(state.sprint_amendments.history)) state.sprint_amendments.history = [];

  const rawAddFiles = Array.isArray(args.add_target_files) ? args.add_target_files : null;
  const rawRemoveFiles = Array.isArray(args.remove_target_files) ? args.remove_target_files : null;
  const rawReplaceFiles = Array.isArray(args.replace_target_files) ? args.replace_target_files : null;
  const rawReplaceSweeps = Array.isArray(args.replace_sweeps) ? args.replace_sweeps : null;
  const rawReplaceHygiene = Array.isArray(args.replace_hygiene) ? args.replace_hygiene : null;
  const rawReplaceAsserts = Array.isArray(args.replace_asserts) ? args.replace_asserts : null;
  const rawReplaceVerify = args.replace_verify_cmd !== undefined ? String(args.replace_verify_cmd || '').trim() : null;
  const isStructuralScopeChange = Boolean(
    (rawAddFiles && rawAddFiles.length) ||
    (rawReplaceFiles && rawReplaceFiles.length) ||
    (rawRemoveFiles && rawRemoveFiles.length)
  );
  if (!isStructuralScopeChange && !rawReplaceSweeps && !rawReplaceHygiene && !rawReplaceAsserts && !rawReplaceVerify) {
    return { errorResult: { isError: true, content: [{ type: 'text', text: `[BLOCKED] **EMPTY_AMENDMENT**: Provide at least one of \`add_target_files\`, \`remove_target_files\`, \`replace_target_files\`, \`replace_sweeps\`, \`replace_hygiene\`, \`replace_asserts\`, or \`replace_verify_cmd\`.` }] } };
  }
  if (isStructuralScopeChange && state.sprint_amendments.count >= MAX_AMENDMENTS_PER_SPRINT) {
    return { errorResult: { isError: true, content: [{ type: 'text', text: `[BLOCKED] **BLOCKED_BY_AMENDMENT_BUDGET_EXCEEDED**: Sprint has already used ${state.sprint_amendments.count}/${MAX_AMENDMENTS_PER_SPRINT} bounded structural amendments. Re-plan via \`planning_cplan\` (\`preserve_progress: true\`) for broader scope changes.` }] } };
  }
  return {
    stepNum, reason, isStructuralScopeChange,
    rawAddFiles, rawRemoveFiles, rawReplaceFiles,
    rawReplaceSweeps, rawReplaceHygiene, rawReplaceAsserts, rawReplaceVerify
  };
}

function validateAmendAddAndRemovePaths(entry, state, inputCtx) {
  const { stepNum, rawAddFiles, rawRemoveFiles, rawReplaceFiles } = inputCtx;
  let validatedAddedFiles = [];
  let netNewAddedCount = 0;
  if (rawAddFiles && rawAddFiles.length > 0) {
    const existingAddedLower = new Set(state.sprint_amendments.added_files.map(f => normaliseAmendRelLower(f, entry.workspaceRoot)).filter(Boolean));
    const addVal = validateAmendTargetPaths(rawAddFiles, entry, { checkGovernance: true });
    if (addVal.error) return { errorResult: addVal.error };
    validatedAddedFiles = addVal.files;
    netNewAddedCount = validatedAddedFiles.filter(f => !existingAddedLower.has(normaliseAmendRelLower(f, entry.workspaceRoot))).length;
    if (state.sprint_amendments.added_files.length + netNewAddedCount > MAX_AMENDED_FILES_PER_SPRINT) {
      return {
        errorResult: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_AMENDMENT_BUDGET_EXCEEDED**: Adding ${netNewAddedCount} file(s) would exceed the +${MAX_AMENDED_FILES_PER_SPRINT} added-file sprint budget (used: ${state.sprint_amendments.added_files.length}/${MAX_AMENDED_FILES_PER_SPRINT}). Re-plan via \`planning_cplan\` (\`preserve_progress: true\`).`
          }]
        }
      };
    }
  }

  let validatedRemoveFiles = [];
  if (rawRemoveFiles && rawRemoveFiles.length > 0) {
    const remVal = validateAmendTargetPaths(rawRemoveFiles, entry, { checkGovernance: false });
    if (remVal.error) return { errorResult: remVal.error };
    validatedRemoveFiles = remVal.files;
  }

  let validatedReplaceFiles = [];
  let replaceNetExpansion = 0;
  if (rawReplaceFiles && rawReplaceFiles.length > 0) {
    const repVal = validateAmendTargetPaths(rawReplaceFiles, entry, { checkGovernance: true });
    if (repVal.error) return { errorResult: repVal.error };
    validatedReplaceFiles = repVal.files;
    const existingStepTargetsCount = extractTargetFilesForStep(state, stepNum).length;
    replaceNetExpansion = Math.max(0, validatedReplaceFiles.length - existingStepTargetsCount);
    const projectedAddedCount = state.sprint_amendments.added_files.length + netNewAddedCount + replaceNetExpansion;
    if (projectedAddedCount > MAX_AMENDED_FILES_PER_SPRINT) {
      return {
        errorResult: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_AMENDMENT_BUDGET_EXCEEDED**: Replacing targets expands Step ${stepNum} by +${replaceNetExpansion} net file(s), exceeding the +${MAX_AMENDED_FILES_PER_SPRINT} added-file sprint budget (used: ${state.sprint_amendments.added_files.length + netNewAddedCount}/${MAX_AMENDED_FILES_PER_SPRINT}). Re-plan via \`planning_cplan\` (\`preserve_progress: true\`).`
          }]
        }
      };
    }
  }

  return { validatedAddedFiles, validatedRemoveFiles, validatedReplaceFiles, replaceNetExpansion };
}

module.exports = {
  mergeStepBaselinesPreservingExisting,
  normaliseAmendRelLower,
  validateAmendTargetPaths,
  pruneTargetsFromStepState,
  validateAmendEntryAndInputs,
  validateAmendAddAndRemovePaths
};
