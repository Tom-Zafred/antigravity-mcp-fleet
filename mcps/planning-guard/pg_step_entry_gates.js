'use strict';

/**
 * planning-guard v7.0.1 - Step Entry, Bounds & Tree-State Gates (pg_step_entry_gates.js)
 * Architecture: Flat 185-File Acyclic DAG (imports only node:fs, node:path, ./pg_state, ./pg_db, ./pg_step_helpers)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  UNVERIFIED_PLACEBO_REGEX,
  extractStepTargetRelPaths,
  findVcsRootUpwards,
  invalidateTreeHashCache,
  isSyntheticTestWorkspace,
  normaliseStepNumber,
  readVcsStatusRaw,
  verifyStepTargetDeltas
} = require('./pg_state');
const pgDb = require('./pg_db');
const { extractDeletedRelFilesFromOps } = require('./pg_step_helpers');

function unionBatchStepRelTargets(state, stepNumbers) {
  const out = [];
  const seen = new Set();
  const opsByStep = (state.plan && state.plan.anir_ops_by_step) || {};
  const compiledPatches = state.plan && state.plan.compiled_patches;
  for (const bs of stepNumbers) {
    const bsOps = opsByStep[bs] || [];
    for (const t of extractStepTargetRelPaths(bsOps, compiledPatches, bs)) {
      const k = String(t || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
      if (k && !seen.has(k)) {
        seen.add(k);
        out.push(t);
      }
    }
  }
  return out;
}

function validateStepBoundsAndOrder(args, plannedSteps, completedList, defaultNextStepNum) {
  const rawStepInputs = (Array.isArray(args.steps_completed) && args.steps_completed.length > 0)
    ? args.steps_completed
    : ((args.step_number !== undefined || args.step !== undefined)
      ? [args.step_number !== undefined ? args.step_number : args.step]
      : [defaultNextStepNum]);
  if (plannedSteps.length > 0) {
    const outOfRangeSteps = [];
    for (const rawStepVal of rawStepInputs) {
      const parsedStep = (typeof rawStepVal === 'number')
        ? rawStepVal
        : Number(String(rawStepVal == null ? '' : rawStepVal).trim().replace(/^S/i, ''));
      if (!Number.isInteger(parsedStep) || parsedStep < 1 || parsedStep > plannedSteps.length) {
        outOfRangeSteps.push(String(rawStepVal));
      }
    }
    if (outOfRangeSteps.length > 0) {
      return {
        block: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_STEP_OUT_OF_RANGE**: Requested step(s) [${outOfRangeSteps.join(', ')}] outside active plan bounds (1..${plannedSteps.length}).\n\n*Remediation*: Pass a valid 1-indexed step number between 1 and ${plannedSteps.length}.`
          }]
        }
      };
    }
  }
  const batchSteps = (Array.isArray(args.steps_completed) && args.steps_completed.length > 0)
    ? args.steps_completed.map(n => normaliseStepNumber(n, 1))
    : [normaliseStepNumber(args.step_number !== undefined ? args.step_number : args.step, defaultNextStepNum)];
  const completedStepNumSet = new Set(
    completedList
      .filter(s => s && s.status !== 'FAILED')
      .map(s => Number(s.step))
      .filter(n => Number.isInteger(n) && n >= 1)
  );
  const priorInBatchSet = new Set();
  for (const s of batchSteps) {
    if (!completedStepNumSet.has(s)) {
      const missingPrereqs = [];
      for (let p = 1; p < s; p++) {
        if (!completedStepNumSet.has(p) && !priorInBatchSet.has(p)) missingPrereqs.push(p);
      }
      if (missingPrereqs.length > 0) {
        const doneSorted = Array.from(completedStepNumSet).sort((a, b) => a - b);
        return {
          block: {
            isError: true,
            content: [{
              type: 'text',
              text: `[BLOCKED] **BLOCKED_BY_STEP_OUT_OF_ORDER**: Cannot complete Step ${s} before prerequisite step(s) [${missingPrereqs.join(', ')}] are completed (completed: [${doneSorted.join(', ') || 'none'}]).\n\n*Remediation*: Complete Step ${missingPrereqs[0]} first (or pass \`steps_completed: [${missingPrereqs[0]}, ..., ${s}]\`) before completing Step ${s}.`
            }]
          }
        };
      }
    }
    priorInBatchSet.add(s);
  }
  return { batchSteps };
}

function validateStepEntryAndBounds(args, entry, state, stepRef, deps) {
  if (state.stage !== 'STAGE_2_EXECUTION') {
    return {
      block: {
        isError: true,
        content: [{
          type: 'text',
          text: `[WARN] Gate is not currently in STAGE_2_EXECUTION (current: ${state.stage}).\n*Remediation*: Unlock execution via \`planning_approve_execution\` ("go", "go <N>", or "go all") before completing steps.`
        }]
      }
    };
  }
  const stepTrigBlock = deps.assertKernelTriggersIntact(entry.workspaceRoot);
  if (stepTrigBlock) return { block: stepTrigBlock };

  const completedList = state.completed_steps || [];
  const plannedStepsForBounds = (state.plan && Array.isArray(state.plan.steps)) ? state.plan.steps : [];
  const defaultNextStepNum = deps.findLowestUncompletedStepNum(plannedStepsForBounds, completedList);
  if (stepRef) stepRef.stepNum = defaultNextStepNum;

  const boundsRes = validateStepBoundsAndOrder(args, plannedStepsForBounds, completedList, defaultNextStepNum);
  if (boundsRes.block) return boundsRes;

  const batchSteps = boundsRes.batchSteps;
  const stepNum = batchSteps[batchSteps.length - 1];
  if (stepRef) stepRef.stepNum = stepNum;

  const summary = String(args.step_summary || args.summary || args.description || 'Step executed successfully').trim();
  const verificationProof = args.verification_proof ? String(args.verification_proof).trim() : null;
  const stepFlags = (state.plan && state.plan.step_complete_flags && state.plan.step_complete_flags[stepNum]) || {};
  const effectiveAutoVerify = args.auto_verify !== undefined ? (args.auto_verify === true) : (stepFlags.auto_verify === true);
  const effectiveVerifyTreeChange = args.verify_tree_change !== undefined ? (args.verify_tree_change === true) : (stepFlags.verify_tree_change === true);
  const effectiveSkipDeltaCheck = args.skip_delta_check !== undefined ? (args.skip_delta_check === true) : (stepFlags.skip_delta_check === true);

  if (UNVERIFIED_PLACEBO_REGEX.test(summary)) {
    return {
      block: {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_UNVERIFIED_STEP_COMPLETION**: Step ${stepNum} summary contains deferred or unverified placebo tokens ("${summary}").\n\n*Remediation*: Complete and verify the implementation before calling \`planning_step_complete\`, or call \`planning_step_fail\` if blocked.`
        }]
      }
    };
  }
  const currentStepOps = batchSteps.flatMap(bs => (state.plan && state.plan.anir_ops_by_step && state.plan.anir_ops_by_step[bs]) || []);
  const deletedRelFiles = extractDeletedRelFilesFromOps(currentStepOps);
  const stepRelTargetsEarly = unionBatchStepRelTargets(state, batchSteps);
  return {
    batchSteps,
    stepNum,
    summary,
    verificationProof,
    effectiveAutoVerify,
    effectiveVerifyTreeChange,
    effectiveSkipDeltaCheck,
    currentStepOps,
    deletedRelFiles,
    stepRelTargetsEarly
  };
}

function buildSiblingLeaseChecker(workspaceRoot, laneId, laneTargetLowerSet) {
  const siblingLeased = (pgDb && typeof pgDb.listSiblingLeasedFilesInSqlite === 'function')
    ? pgDb.listSiblingLeasedFilesInSqlite(workspaceRoot, laneId)
    : { files: [], laneByRelLower: Object.create(null), laneByAbsLower: Object.create(null) };
  return (rawPath) => {
    if (!rawPath || typeof rawPath !== 'string') return false;
    const cleanRel = rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    const absNorm = path.resolve(workspaceRoot, rawPath.trim()).replace(/\\/g, '/').toLowerCase();
    const relFromWs = path.relative(path.resolve(workspaceRoot), absNorm).replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    if (laneTargetLowerSet.has(cleanRel) || laneTargetLowerSet.has(relFromWs)) return false;
    return Boolean(
      (siblingLeased.laneByRelLower && (siblingLeased.laneByRelLower[cleanRel] || siblingLeased.laneByRelLower[relFromWs])) ||
      (siblingLeased.laneByAbsLower && siblingLeased.laneByAbsLower[absNorm])
    );
  };
}

function checkGhostEditAndTreeState(entry, state, batchSteps, stepNum, flags, deps) {
  const batchedBaselinesMap = {};
  for (const bs of batchSteps) {
    const bMap = state.step_file_baselines && state.step_file_baselines[bs];
    if (bMap && typeof bMap === 'object') {
      for (const [bKey, bVal] of Object.entries(bMap)) {
        if (!Object.prototype.hasOwnProperty.call(batchedBaselinesMap, bKey)) {
          batchedBaselinesMap[bKey] = bVal;
        }
      }
    }
  }
  let modifiedTargetCount = 0;
  const totalTrackedTargets = Object.keys(batchedBaselinesMap).length;
  if (totalTrackedTargets > 0) {
    const unchangedFiles = verifyStepTargetDeltas(entry.workspaceRoot, batchedBaselinesMap);
    modifiedTargetCount = Math.max(0, totalTrackedTargets - unchangedFiles.length);
    if (!flags.effectiveSkipDeltaCheck && unchangedFiles.length === totalTrackedTargets) {
      return {
        block: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_GHOST_EDIT_GATE**: Step ${stepNum} targets (${unchangedFiles.join(', ')}) have 0 byte modifications on disk since step start.\n\n*Remediation*: Apply the planned code edits before calling \`planning_step_complete\`.`
          }]
        }
      };
    }
  }
  const isMockWs = /__mock/i.test(entry.workspaceRoot) || !fs.existsSync(entry.workspaceRoot);
  const sharedVcsRoot = (!isMockWs && !isSyntheticTestWorkspace(entry.workspaceRoot))
    ? (findVcsRootUpwards(entry.workspaceRoot) || entry.workspaceRoot)
    : entry.workspaceRoot;
  invalidateTreeHashCache(entry.workspaceRoot);
  const sharedVcsStatus = isMockWs ? null : readVcsStatusRaw(sharedVcsRoot);
  const laneTargetFiles = deps.collectStateTargetFiles(state, entry.workspaceRoot);
  const laneTargetLowerSet = new Set(laneTargetFiles.map(f => String(f).replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()));
  const { fullTreeHash, currHash, acceptedHashes: acceptedReceiptHashes } = deps.computeLaneAwareTreeHash(
    entry.workspaceRoot,
    laneTargetFiles,
    sharedVcsStatus,
    isMockWs
  );
  const isSiblingLeasedPath = buildSiblingLeaseChecker(entry.workspaceRoot, entry.laneId, laneTargetLowerSet);
  if (flags.effectiveVerifyTreeChange) {
    if (state.working_tree_hash && currHash === state.working_tree_hash && modifiedTargetCount === 0) {
      return {
        block: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_PLACEBO_STEP_GATE**: Step ${stepNum} requested working-tree verification (\`verify_tree_change: true\`), but working tree hash (\`${currHash}\`) is unchanged since prior step.\n\n*Remediation*: Apply the step's code modifications before completing the step, or omit \`verify_tree_change\` for non-code verification steps.`
          }]
        }
      };
    }
    state.working_tree_hash = currHash;
    if (state.plan) state.plan.working_tree_hash = currHash;
  }
  return {
    batchedBaselinesMap,
    modifiedTargetCount,
    isMockWs,
    sharedVcsRoot,
    sharedVcsStatus,
    laneTargetFiles,
    laneTargetLowerSet,
    fullTreeHash,
    currHash,
    acceptedReceiptHashes,
    isSiblingLeasedPath
  };
}

module.exports = {
  unionBatchStepRelTargets,
  validateStepEntryAndBounds,
  checkGhostEditAndTreeState
};
