'use strict';

/**
 * planning-guard v7.0.1 - L3 Step-Complete & Auto-Verify Facade (pg_handler_step.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_state + 13 active ./pg_step_* modules)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const { normaliseStepNumber } = require('./pg_state');
const {
  MAX_AUTO_VERIFY_TIMEOUT_MS,
  buildDeclaredStepOpLineRanges,
  clearStepGateBlocks,
  extractAddedLinesFromBaseline,
  findStepBaselineEntry,
  isMinifyScriptCmd,
  recordStepGateBlock,
  resolveStepMicroBanner
} = require('./pg_step_helpers');
const {
  capStepCompleteOutput,
  formatAutoVerifyFailureDiagnostic,
  formatCompactVerifySummary,
  truncateUtf8ToBytes
} = require('./pg_step_output');
const {
  extractParallelNodeScriptJob,
  isRedundantNodeCheckSubCmd,
  normaliseCheckedTargetKey,
  parseVerifyArgvTokens,
  runParallelNodeVerifyBatch,
  splitSafeVerifyAndChain
} = require('./pg_step_verify_cmd');
const {
  checkGhostEditAndTreeState,
  validateStepEntryAndBounds
} = require('./pg_step_entry_gates');
const {
  enforceFastPathStepGuardrails,
  enforceStage2ModelSentry,
  enforceTranscriptSubagentAndSvnGates,
  resolveStepSubagentTelemetry
} = require('./pg_step_telemetry_gates');
const {
  enforceRootPollutionAndScopeFence,
  enforceStepAssertionsAndHygiene,
  enforceStepPolicyPredicates,
  enforceStepSweepsAndPostChecks
} = require('./pg_step_scope_gates');
const { runShiftLeftQualityGate } = require('./pg_step_shift_left');
const { enforceCompanionBundleFreshness } = require('./pg_step_bundles');
const { runStepAutoVerify } = require('./pg_step_auto_verify_exec');
const { enforceExecutionReceiptGate } = require('./pg_step_receipt_gate');
const {
  appendStepContextHudBanners,
  buildStepTransitionBanners,
  recordCompletedStepsAndSnapshots
} = require('./pg_step_progress');
const {
  persistSprintManifestAndWaveArchive,
  syncStepDefectsSqliteAndXplanGate
} = require('./pg_step_manifest');
const { finaliseStepStageTransition, stageBoundaryBannerSafe } = require('./pg_step_finalise');

function handleStepComplete(args, entry, state, deps = {}) {
  const stepRef = { stepNum: null };
  const res = executeStepCompleteCore(args, entry, state, stepRef, deps);
  const effectiveStepNum = stepRef.stepNum || normaliseStepNumber(args.step_number !== undefined ? args.step_number : args.step, 1);
  if (res && res.isError && res.content && res.content[0] && typeof res.content[0].text === 'string') {
    const m = res.content[0].text.match(/\*\*(BLOCKED_BY_[A-Z0-9_]+)\*\*/);
    if (m && m[1] && m[1] !== 'BLOCKED_BY_KERNEL_TRIGGER_TAMPERED' && m[1] !== 'BLOCKED_BY_AUDIT_CHAIN_TAMPERED') {
      const diagLine = recordStepGateBlock(state, effectiveStepNum, m[1], res.content[0].text);
      if (typeof deps.saveWorkspaceState === 'function') deps.saveWorkspaceState(entry);
      if (diagLine) {
        return {
          ...res,
          content: [{ ...res.content[0], text: `${res.content[0].text}\n\n${diagLine}` }, ...res.content.slice(1)]
        };
      }
    }
  }
  return res;
}

function finaliseStepOutputWithRadarHandoff(outputText, entry, state, prog, deps) {
  let finalOut = appendStepContextHudBanners(outputText, prog.stepTelemetry, prog.stepBloat, prog.activeProfile, prog.currentTier);
  if (finalOut.includes('[CONTEXT_RADAR: PAUSE_SPRINT_NOW') && !finalOut.includes('[HANDOFF_STAGED|')) {
    finalOut += stageBoundaryBannerSafe(deps, entry, state, {
      boundary: 'PAUSE_SPRINT_NOW',
      nextStepNum: state.next_step,
      nextTier: state.next_step_model
    });
  }
  return finalOut;
}

function executeStepCompleteCore(args, entry, state, stepRef = null, deps = {}) {
  const ent = validateStepEntryAndBounds(args, entry, state, stepRef, deps);
  if (ent.block) return ent.block;
  const { batchSteps, stepNum, summary } = ent;
  const tree = checkGhostEditAndTreeState(entry, state, batchSteps, stepNum, ent, deps);
  if (tree.block) return tree.block;
  const { subagentTPath, detectedSubTel, subagentTel } = resolveStepSubagentTelemetry(args, entry, state);
  const sentryBlock = enforceStage2ModelSentry(args, state, batchSteps, detectedSubTel, subagentTPath);
  if (sentryBlock) return sentryBlock;
  const txBlock = enforceTranscriptSubagentAndSvnGates(entry.workspaceRoot, state, subagentTPath, subagentTel);
  if (txBlock) return txBlock;
  const fp = enforceFastPathStepGuardrails(entry.workspaceRoot, state, args.modified_files, summary);
  if (fp.block) return fp.block;
  const scopeCtx = { ...ent, ...tree };
  const scopeBlock = enforceRootPollutionAndScopeFence(entry, state, stepNum, scopeCtx, deps);
  if (scopeBlock) return scopeBlock;
  const ah = enforceStepAssertionsAndHygiene(entry, state, batchSteps, stepNum, scopeCtx, deps);
  if (ah.block) return ah.block;
  const polBlock = enforceStepPolicyPredicates(args, entry, state, stepNum, ah.defaultRelFiles);
  if (polBlock) return polBlock;
  const sp = enforceStepSweepsAndPostChecks(entry, state, stepNum);
  if (sp.block) return sp.block;
  const sl = runShiftLeftQualityGate(args, entry, state, stepNum, { ...scopeCtx, ...ah }, deps);
  if (sl.block) return sl.block;
  const bf = enforceCompanionBundleFreshness(entry, state, batchSteps, stepNum, { ...scopeCtx, ...sl }, deps);
  if (bf.block) return bf.block;
  const treeUpdated = { ...scopeCtx, ...ah, ...sp, ...sl, ...bf };
  const av = runStepAutoVerify(args, entry, state, batchSteps, stepNum, treeUpdated, deps);
  if (av.block) return av.block;
  const rc = enforceExecutionReceiptGate(args, entry, state, batchSteps, stepNum, { ...treeUpdated, ...av });
  if (rc.block) return rc.block;
  const prog = recordCompletedStepsAndSnapshots(args, entry, state, batchSteps, stepNum, {
    ...treeUpdated, ...av, ...rc, dbHotfixNotice: fp.dbHotfixNotice, subagentTPath, detectedSubTel
  }, deps);
  const trans = buildStepTransitionBanners(
    state, stepNum, prog.plannedSteps, prog.allPlannedStepsDone,
    prog.stepTelemetry, prog.stepBloat, prog.activeProfile, prog.currentTier
  );
  const assertionsCount = batchSteps.reduce((n, bs) => {
    const arr = state.plan && state.plan.step_machine_asserts && state.plan.step_machine_asserts[bs];
    return n + (Array.isArray(arr) ? arr.length : 0);
  }, 0);
  const mf = persistSprintManifestAndWaveArchive(args, entry, state, batchSteps, stepNum, {
    ...treeUpdated, ...av, ...rc, ...prog, assertionsCount
  });
  const def = syncStepDefectsSqliteAndXplanGate(args, entry, state, batchSteps, stepNum, {
    ...treeUpdated, ...av, ...rc, ...prog, ...mf
  }, deps);
  const fin = finaliseStepStageTransition(args, entry, state, stepNum, {
    ...treeUpdated, ...av, ...rc, ...prog, ...trans, ...mf, ...def
  }, deps);
  if (fin.block) return fin.block;
  const finalOut = finaliseStepOutputWithRadarHandoff(fin.outputText, entry, state, prog, deps);
  return { content: [{ type: 'text', text: capStepCompleteOutput(finalOut, 8192) }] };
}

function createStepCompleteHandler(deps = {}) {
  const safeDeps = (deps && typeof deps === 'object') ? deps : {};
  return {
    MAX_AUTO_VERIFY_TIMEOUT_MS,
    formatAutoVerifyFailureDiagnostic,
    formatCompactVerifySummary,
    splitSafeVerifyAndChain,
    parseVerifyArgvTokens,
    normaliseCheckedTargetKey,
    isRedundantNodeCheckSubCmd,
    extractParallelNodeScriptJob,
    runParallelNodeVerifyBatch,
    truncateUtf8ToBytes,
    capStepCompleteOutput,
    buildDeclaredStepOpLineRanges,
    resolveStepMicroBanner,
    recordStepGateBlock,
    clearStepGateBlocks,
    findStepBaselineEntry,
    extractAddedLinesFromBaseline,
    isMinifyScriptCmd,
    finaliseStepOutputWithRadarHandoff,
    handleStepComplete: (args, entry, state) => handleStepComplete(args, entry, state, safeDeps),
    executeStepCompleteCore: (args, entry, state, stepRef = null) => executeStepCompleteCore(args, entry, state, stepRef, safeDeps)
  };
}

module.exports = {
  createStepCompleteHandler,
  finaliseStepOutputWithRadarHandoff,
  MAX_AUTO_VERIFY_TIMEOUT_MS
};
