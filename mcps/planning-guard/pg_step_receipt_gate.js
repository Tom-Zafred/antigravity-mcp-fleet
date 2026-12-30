'use strict';

/**
 * planning-guard v7.0.1 - Execution Receipt Gate & Causal Test Order (pg_step_receipt_gate.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:fs, node:path, pg_state, pg_telemetry, pg_db, pg_step_receipt_lookup)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  PROSE_TEST_CLAIM_REGEX,
  findVcsRootUpwards,
  isSyntheticTestWorkspace,
  verifyReceiptSignature
} = require('./pg_state');
const { resolveLiveOrExplicitTranscript } = require('./pg_telemetry');
const pgDb = require('./pg_db');
const { resolveActiveStepReceipt } = require('./pg_step_receipt_lookup');

function validateActiveReceiptFreshness(args, entry, state, batchSteps, stepNum, activeReceipt, receiptKey, ctx) {
  if (activeReceipt.status === 'VERIFIED_FAIL' || activeReceipt.status === 'PARTIAL') {
    const reason = (activeReceipt.falsification_flags && activeReceipt.falsification_flags.length > 0)
      ? activeReceipt.falsification_flags.join(', ')
      : `Receipt status is ${activeReceipt.status} (exit ${activeReceipt.exit_code})`;
    return {
      isError: true,
      content: [{
        type: 'text',
        text: `[BLOCKED] **BLOCKED_BY_ANTI_FALSIFICATION_GATE**: Step ${stepNum} failed verification receipt audit (${reason}).\n\n*Remediation*: Fix failing tests or reset baseline with reset_baseline: true, then re-run test suite.`
      }]
    };
  }
  const completedList = state.completed_steps || [];
  const totalSteps = state.plan ? (state.plan.total_steps || state.plan.steps.length) : 1;
  const mustCheckFreshness = args.ignore_stale_receipt !== true || (completedList.length + batchSteps.length >= totalSteps);
  if (!mustCheckFreshness || !(args.require_verified_receipt === true || ctx.claimsTestSuccess)) return null;

  const exactKey = entry.workspaceRoot.toLowerCase().replace(/\\/g, '/');
  const vcsRoot = (ctx.isMockWs || isSyntheticTestWorkspace(entry.workspaceRoot))
    ? entry.workspaceRoot
    : (findVcsRootUpwards(entry.workspaceRoot) || entry.workspaceRoot);
  const vcsKey = vcsRoot.toLowerCase().replace(/\\/g, '/');
  const receiptSigValid = activeReceipt._fromSqlite
    ? pgDb.verifySqliteReceiptHmac([receiptKey, exactKey, vcsKey], activeReceipt, { workspaceRoot: entry.workspaceRoot })
    : verifyReceiptSignature(receiptKey, activeReceipt);
  if (activeReceipt.status === 'VERIFIED_PASS' && !receiptSigValid) {
    return {
      isError: true,
      content: [{
        type: 'text',
        text: `[BLOCKED] **BLOCKED_BY_FORGED_RECEIPT_SIGNATURE**: Step ${stepNum} cites a VERIFIED_PASS receipt whose cryptographic HMAC signature is missing or invalid.\n\n*Remediation*: Execute tests via \`workbench_run_tests\` to generate an authentic v2 signed receipt.`
      }]
    };
  }
  if (activeReceipt.working_tree_hash && ctx.currHash !== 'untracked' && !ctx.acceptedReceiptHashes.has(activeReceipt.working_tree_hash)) {
    return {
      isError: true,
      content: [{
        type: 'text',
        text: `[BLOCKED] **BLOCKED_BY_STALE_RECEIPT_GATE**: Step ${stepNum} cites test verification, but workspace receipt hash (${activeReceipt.working_tree_hash}) is stale vs current tree (${ctx.currHash}). Code was modified after the last test run.\n\n*Remediation*: Re-run \`workbench_run_tests\` on the current working tree before completing this step.`
      }]
    };
  }
  const untrackedBlock = checkUntrackedReceiptStaleness(entry, state, stepNum, activeReceipt, ctx);
  if (untrackedBlock) return untrackedBlock;
  const planCreatedTs = state.plan && state.plan.created_at ? Date.parse(state.plan.created_at) : 0;
  const recTs = activeReceipt.timestamp ? Date.parse(activeReceipt.timestamp) : 0;
  if (!ctx.isMockWs && planCreatedTs > 0 && recTs > 0 && recTs + 2000 < planCreatedTs) {
    return {
      isError: true,
      content: [{
        type: 'text',
        text: `[BLOCKED] **BLOCKED_BY_PRE_PLAN_RECEIPT**: Step ${stepNum} cites test verification, but the workspace receipt (${activeReceipt.timestamp}) predates the active blueprint (${state.plan.created_at}).\n\n*Remediation*: Run \`workbench_run_tests\` during the current execution session before claiming test completion.`
      }]
    };
  }
  return null;
}

function checkUntrackedReceiptStaleness(entry, state, stepNum, activeReceipt, ctx) {
  const untrackedRecTs = activeReceipt.timestamp ? Date.parse(activeReceipt.timestamp) : 0;
  if (activeReceipt.working_tree_hash !== 'untracked' || untrackedRecTs <= 0 || ctx.isMockWs) return null;
  const currentStepObj = (state.plan && Array.isArray(state.plan.steps)) ? state.plan.steps[stepNum - 1] : null;
  const stepBaselineKeys = (state.step_file_baselines && state.step_file_baselines[stepNum])
    ? Object.keys(state.step_file_baselines[stepNum])
    : [];
  const declaredTargets = Array.from(new Set([
    ...ctx.stepRelTargetsEarly,
    ...((currentStepObj && Array.isArray(currentStepObj.target_files)) ? currentStepObj.target_files : []),
    ...((state.plan && Array.isArray(state.plan.target_files)) ? state.plan.target_files : []),
    ...stepBaselineKeys
  ].map(f => String(f || '').trim()).filter(Boolean)));
  const staleUntrackedTargets = [];
  for (const relTarget of declaredTargets) {
    const fullTarget = path.isAbsolute(relTarget) ? path.resolve(relTarget) : path.resolve(entry.workspaceRoot, relTarget);
    try {
      const targetStat = fs.statSync(fullTarget);
      if (targetStat.isFile() && targetStat.mtimeMs > untrackedRecTs + 250) staleUntrackedTargets.push(relTarget);
    } catch (statErr) { void statErr; }
  }
  if (staleUntrackedTargets.length === 0) return null;
  return {
    isError: true,
    content: [{
      type: 'text',
      text: `[BLOCKED] **BLOCKED_BY_STALE_EXECUTION_RECEIPT**: Step ${stepNum} cites a non-VCS (\`untracked\`) receipt (${activeReceipt.timestamp}), but declared target file(s) were modified after the receipt (${staleUntrackedTargets.join(', ')}).\n\n*Remediation*: Re-run \`workbench_run_tests\` after final target edits before completing Step ${stepNum}.`
    }]
  };
}

function checkCausalTestOrderFromTranscript(args, entry, state, stepNum, autoVerifyExecuted, claimsTestSuccess) {
  const transcriptPath = resolveLiveOrExplicitTranscript(args, entry.workspaceRoot, state && state.plan && state.plan.plan_path);
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
  try {
    const stat = fs.statSync(transcriptPath);
    const readSize = Math.min(stat.size, 128 * 1024);
    const buf = Buffer.alloc(readSize);
    const fd = fs.openSync(transcriptPath, 'r');
    fs.readSync(fd, buf, 0, readSize, Math.max(0, stat.size - readSize));
    fs.closeSync(fd);
    const chunkLines = buf.toString('utf8').split(/\r?\n/).filter(l => l.trim().length > 0);
    let lastTestStep = -1;
    let lastWriteStep = -1;
    for (const cl of chunkLines) {
      try {
        const obj = JSON.parse(cl);
        const idx = typeof obj.step_index === 'number' ? obj.step_index : 0;
        if (!Array.isArray(obj.tool_calls)) continue;
        for (const tc of obj.tool_calls) {
          const name = tc.name || (tc.function && tc.function.name) || '';
          if (name === 'workbench_run_tests') {
            if (idx > lastTestStep) lastTestStep = idx;
          } else if (name === 'edit_file' || name === 'write_file' || name === 'planning_safe_write_file') {
            const rawP = String((tc.args && (tc.args.Path || tc.args.file_path || tc.args.target_file)) || '');
            const normWs = String(entry.workspaceRoot || '').replace(/\\/g, '/').replace(/\/+$/, '');
            const normP = rawP.replace(/\\/g, '/');
            const relP = (normWs && normP.toLowerCase().startsWith((normWs + '/').toLowerCase())) ? normP.slice(normWs.length + 1) : normP;
            if (!/(?:(?:^|\/)(?:scratch\/|temp\/|\.system_generated)|\.tmp)/i.test(relP) && idx > lastWriteStep) {
              lastWriteStep = idx;
            }
          }
        }
      } catch (lineParseErr) { void lineParseErr; }
    }
    if (!autoVerifyExecuted && lastTestStep !== -1 && lastWriteStep !== -1 && lastWriteStep > lastTestStep && claimsTestSuccess) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_CAUSAL_TEST_ORDER_GATE**: Step ${stepNum} claims test verification, but transcript records a repository file edit (step ${lastWriteStep}) occurring AFTER the latest test execution (step ${lastTestStep}).\n\n*Remediation*: Re-run \`workbench_run_tests\` on the current working tree before completing this step.`
        }]
      };
    }
  } catch (txCausalErr) { void txCausalErr; }
  return null;
}

function enforceExecutionReceiptGate(args, entry, state, batchSteps, stepNum, ctx) {
  const combinedClaimText = `${ctx.summary} ${ctx.verificationProof || ''}`;
  const claimsTestSuccess = PROSE_TEST_CLAIM_REGEX.test(combinedClaimText);
  const { activeReceipt, receiptKey } = resolveActiveStepReceipt(
    entry,
    ctx.isMockWs,
    ctx.acceptedReceiptHashes,
    ctx.autoVerifiedReceipt,
    ctx.autoVerifiedKey
  );
  if (activeReceipt) {
    const freshBlock = validateActiveReceiptFreshness(args, entry, state, batchSteps, stepNum, activeReceipt, receiptKey, {
      ...ctx,
      claimsTestSuccess
    });
    if (freshBlock) return { block: freshBlock };
  }
  const completedList = state.completed_steps || [];
  const planTargets = (state.plan && (state.plan.blast_radius || state.plan.target_files || (state.plan.steps && state.plan.steps.flatMap(s => s.target_files || [])))) || [];
  const hasCodeTargets = planTargets.some(f => /\.(?:js|py|ts|cs|sql)$/i.test(f));
  const newCount = batchSteps.filter(s => !completedList.some(c => c.step === s)).length;
  const totalSteps = state.plan ? (state.plan.total_steps || state.plan.steps.length) : 1;
  const willBeAllDone = (completedList.length + newCount) >= totalSteps;
  const isFinalCodeStep = hasCodeTargets && willBeAllDone && state.require_grounding !== false && ctx.currHash !== 'untracked' && !ctx.isMockWs;
  const needsReceipt = args.require_verified_receipt === true || claimsTestSuccess || isFinalCodeStep;
  if (needsReceipt && activeReceipt && Array.isArray(activeReceipt.overrides_used) &&
      (activeReceipt.overrides_used.includes('allow_test_edits') || activeReceipt.overrides_used.includes('allow_empty_tests') || activeReceipt.overrides_used.includes('reset_baseline'))) {
    return {
      block: {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_RECEIPT_OVERRIDE_TAINT**: Step ${stepNum} cites a receipt generated with permissive override flags (${activeReceipt.overrides_used.join(', ')}).\n\n*Remediation*: Re-run \`workbench_run_tests\` without \`allow_test_edits\`, \`allow_empty_tests\`, or \`reset_baseline\` before completing verification.`
        }]
      }
    };
  }
  if (needsReceipt) {
    const treeMatches = !activeReceipt || !activeReceipt.working_tree_hash || ctx.currHash === 'untracked' || ctx.acceptedReceiptHashes.has(activeReceipt.working_tree_hash);
    if (!activeReceipt || activeReceipt.status !== 'VERIFIED_PASS' || !treeMatches) {
      const errCode = isFinalCodeStep && !claimsTestSuccess && args.require_verified_receipt !== true
        ? 'BLOCKED_BY_MISSING_FINAL_CODE_RECEIPT'
        : (claimsTestSuccess && args.require_verified_receipt !== true ? 'BLOCKED_BY_UNBACKED_VERIFICATION_CLAIM' : 'BLOCKED_BY_ANTI_FALSIFICATION_GATE');
      return {
        block: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **${errCode}**: Step ${stepNum} claims verification success ("${combinedClaimText.trim()}"), but no active VERIFIED_PASS receipt matches working tree ${ctx.currHash} (current receipt status: ${activeReceipt ? activeReceipt.status : 'NONE'}).\n\n*Remediation*: Execute tests via \`workbench_run_tests\` so a signed VERIFIED_PASS receipt is recorded before claiming test completion.`
          }]
        }
      };
    }
    const causalBlock = checkCausalTestOrderFromTranscript(args, entry, state, stepNum, ctx.autoVerifyExecuted, claimsTestSuccess);
    if (causalBlock) return { block: causalBlock };
  }
  return { block: null, activeReceipt, receiptKey };
}

module.exports = {
  enforceExecutionReceiptGate
};
