'use strict';

/**
 * planning-guard v7.0.1 - Auto-Verify Orchestrator & Sub-Command Runner (pg_step_auto_verify_exec.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node builtins, pg_state, pg_compiler, pg_db, pg_step_* helpers)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');
const {
  RECEIPTS_FILE,
  computeReceiptSignature,
  isSqliteOnlyMode
} = require('./pg_state');
const {
  evaluateStepHygieneChecks,
  normalizeVerifyCmd,
  normalizeVerifyCmdForShell
} = require('./pg_compiler');
const pgDb = require('./pg_db');
const { MAX_AUTO_VERIFY_TIMEOUT_MS } = require('./pg_step_helpers');
const {
  collectStepFunctionBloatWarnings,
  formatAutoVerifyFailureDiagnostic,
  formatCompactVerifySummary,
  validateStepTargetSyntax
} = require('./pg_step_output');
const {
  extractParallelNodeScriptJob,
  isRedundantNodeCheckSubCmd,
  runParallelNodeVerifyBatch,
  splitSafeVerifyAndChain
} = require('./pg_step_verify_cmd');
const {
  auditStepLocalJsImportExportDrift,
  isSkippedAuditJsTarget,
  runInProcessAutoVerifyHygieneAndSweep,
  sanitiseJsForScan
} = require('./pg_step_auto_verify_checks');
const {
  findReusableAutoVerifyReceipts,
  runAutoVerifyFirewallAndDiffAudit
} = require('./pg_step_receipt_lookup');

const VERIFIED_SUBCMD_CACHE = new Map();

function parseOutPassCount(txt) {
  const m = String(txt || '').match(/PASSED:\s*(\d+)/i) || String(txt || '').match(/(\d+)\s+pass(?:ed|ing)/i);
  return m ? Math.max(1, parseInt(m[1], 10)) : 1;
}

function setSubCmdCache(candKeys, cacheableHash, normSub, pCount) {
  if (!cacheableHash || !normSub) return;
  if (VERIFIED_SUBCMD_CACHE.size > 500) {
    const firstK = VERIFIED_SUBCMD_CACHE.keys().next().value;
    if (firstK !== undefined) VERIFIED_SUBCMD_CACHE.delete(firstK);
  }
  for (const cKey of candKeys) {
    VERIFIED_SUBCMD_CACHE.set(`${cKey}::${cacheableHash}::${normSub}`, { passedCount: pCount, ts: Date.now() });
  }
}

function filterPendingVerifySubcmds(splitSubs, verifyCwd, checkedJsTargets, candKeys, cacheableHash, verifiedSubCmdReceipts) {
  const pendingSubs = [];
  let strippedNodeCheckCount = 0;
  let reusedSubCount = 0;
  let subReusedPassSum = 0;
  for (const subRaw of splitSubs) {
    if (isRedundantNodeCheckSubCmd(subRaw, verifyCwd, checkedJsTargets)) {
      strippedNodeCheckCount++;
      continue;
    }
    const subNorm = normalizeVerifyCmdForShell(subRaw) || subRaw.trim();
    let hitSub = false;
    if (cacheableHash) {
      for (const cKey of candKeys) {
        const cachedVal = VERIFIED_SUBCMD_CACHE.get(`${cKey}::${cacheableHash}::${subNorm}`);
        if (cachedVal) {
          hitSub = true;
          subReusedPassSum += Number(cachedVal.passedCount || 1);
          break;
        }
      }
      if (!hitSub) {
        const recHit = verifiedSubCmdReceipts.get(subNorm) || verifiedSubCmdReceipts.get(subRaw.trim());
        if (recHit) {
          hitSub = true;
          subReusedPassSum += Math.max(1, Number(recHit.passed_count || 1));
        }
      }
    }
    if (hitSub) reusedSubCount++;
    else pendingSubs.push({ rawCmd: subRaw, normCmd: subNorm });
  }
  return { pendingSubs, strippedNodeCheckCount, reusedSubCount, subReusedPassSum };
}

function buildVerifyExecGroups(pendingSubs, verifyCwd) {
  const execGroups = [];
  let idx = 0;
  while (idx < pendingSubs.length) {
    const job0 = extractParallelNodeScriptJob(pendingSubs[idx].rawCmd, verifyCwd);
    if (!job0) {
      execGroups.push({ type: 'seq', sub: pendingSubs[idx] });
      idx++;
      continue;
    }
    const batch = [{ ...job0, sub: pendingSubs[idx] }];
    const seenScripts = new Set([job0.scriptKey]);
    let j = idx + 1;
    while (j < pendingSubs.length) {
      const jobNext = extractParallelNodeScriptJob(pendingSubs[j].rawCmd, verifyCwd);
      if (!jobNext || seenScripts.has(jobNext.scriptKey)) break;
      seenScripts.add(jobNext.scriptKey);
      batch.push({ ...jobNext, sub: pendingSubs[j] });
      j++;
    }
    if (batch.length >= 2) {
      execGroups.push({ type: 'par', items: batch });
      idx = j;
    } else {
      execGroups.push({ type: 'seq', sub: pendingSubs[idx] });
      idx++;
    }
  }
  return execGroups;
}

function executeSingleSeqGroup(subItem, verifyCwd, remainingMs) {
  const shellVerifyCmd = normalizeVerifyCmdForShell(subItem.rawCmd) || subItem.rawCmd;
  const subStartMs = Date.now();
  try {
    return execSync(shellVerifyCmd, {
      cwd: verifyCwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: remainingMs,
      windowsHide: true
    }).toString();
  } catch (subExecErr) {
    if (subExecErr && (subExecErr.code === 'ETIMEDOUT' || subExecErr.killed === true || subExecErr.signal === 'SIGTERM')) {
      subExecErr.code = 'ETIMEDOUT';
      subExecErr.killed = true;
      subExecErr.elapsedMs = Date.now() - subStartMs;
      subExecErr.timeoutMs = remainingMs;
      subExecErr.failedSubCmd = subItem.rawCmd;
    }
    throw subExecErr;
  }
}

function executeVerifyGroups(execGroups, verifyCwd, effectiveTimeoutMs, verifyStartMs, candKeys, cacheableHash) {
  let out = '';
  let passedCountTotal = 0;
  let executedCount = 0;
  for (const grp of execGroups) {
    const elapsedSoFar = Date.now() - verifyStartMs;
    const remainingMs = effectiveTimeoutMs - elapsedSoFar;
    if (remainingMs <= 0) {
      const dlErr = new Error(`AUTO_VERIFY_TIMEOUT: deadline exceeded (${effectiveTimeoutMs}ms)`);
      dlErr.code = 'ETIMEDOUT';
      dlErr.killed = true;
      dlErr.elapsedMs = elapsedSoFar;
      dlErr.timeoutMs = effectiveTimeoutMs;
      dlErr.failedSubCmd = grp.type === 'par' ? grp.items.map(it => it.rawCmd).join(' && ') : grp.sub.rawCmd;
      throw dlErr;
    }
    if (grp.type === 'par') {
      const parRes = runParallelNodeVerifyBatch(grp.items, verifyCwd, remainingMs);
      for (let k = 0; k < grp.items.length; k++) {
        const rItem = parRes[k] || {};
        const subPass = parseOutPassCount(`${rItem.stdout || ''}\n${rItem.stderr || ''}`);
        passedCountTotal += subPass;
        executedCount++;
        setSubCmdCache(candKeys, cacheableHash, grp.items[k].sub.normCmd, subPass);
        out += (out ? '\n' : '') + (rItem.stdout || '');
      }
    } else {
      const subOut = executeSingleSeqGroup(grp.sub, verifyCwd, remainingMs);
      const subPass = parseOutPassCount(subOut);
      passedCountTotal += subPass;
      executedCount++;
      setSubCmdCache(candKeys, cacheableHash, grp.sub.normCmd, subPass);
      out += (out ? '\n' : '') + subOut;
    }
  }
  return { out, passedCountTotal, executedCount };
}

function signAndPersistAutoVerifyReceipt(entry, state, batchSteps, cmdToVerify, currHash, wsKey, passedCount) {
  const signedAt = new Date().toISOString();
  const sig = computeReceiptSignature(wsKey, currHash, 'VERIFIED_PASS', 0, passedCount, 0, cmdToVerify.trim(), [], signedAt);
  const signedRec = {
    status: 'VERIFIED_PASS',
    exit_code: 0,
    passed_count: passedCount,
    failed_count: 0,
    command: cmdToVerify.trim(),
    working_tree_hash: currHash,
    receipt_sig: sig,
    timestamp: signedAt
  };
  let receiptPersistedToSqlite = false;
  const activeWaveNumEarly = (state.plan && Number(state.plan.wave_num)) || (state.wave_program && Number(state.wave_program.active_wave)) || 1;
  const sqliteOnly = isSqliteOnlyMode();
  if (sqliteOnly) {
    try {
      for (const sNum of batchSteps) {
        const sqlRecSave = pgDb.recordReceiptInSqlite(entry.workspaceRoot, { ...signedRec, step_num: sNum }, { waveNum: activeWaveNumEarly, laneId: entry.laneId });
        if (sqlRecSave && sqlRecSave.ok) receiptPersistedToSqlite = true;
      }
    } catch (sqlSaveErr) { void sqlSaveErr; }
  }
  if ((!sqliteOnly || !receiptPersistedToSqlite) && RECEIPTS_FILE) {
    fs.mkdirSync(path.dirname(RECEIPTS_FILE), { recursive: true });
    let store = {};
    if (fs.existsSync(RECEIPTS_FILE)) {
      try { store = JSON.parse(fs.readFileSync(RECEIPTS_FILE, 'utf8')) || {}; } catch (receiptReadErr) { void receiptReadErr; }
    }
    const laneRecKey = entry.laneId === 'default' ? wsKey : `${wsKey}::${entry.laneId}`;
    store[laneRecKey] = signedRec;
    fs.writeFileSync(RECEIPTS_FILE, JSON.stringify(store, null, 2), 'utf8');
  }
  return { signedRec, sig, receiptPersistedToSqlite };
}

function runDedupReusedReceipt(entry, state, batchSteps, cmdToVerify, reused, postCheckPassedCount) {
  let receiptPersistedToSqlite = false;
  if (isSqliteOnlyMode()) {
    const activeWaveNumEarly = (state.plan && Number(state.plan.wave_num)) || (state.wave_program && Number(state.wave_program.active_wave)) || 1;
    try {
      for (const sNum of batchSteps) {
        const sqlRecSave = pgDb.recordReceiptInSqlite(entry.workspaceRoot, { ...reused.rec, receipt_id: undefined, step_num: sNum }, { waveNum: activeWaveNumEarly, laneId: entry.laneId });
        if (sqlRecSave && sqlRecSave.ok) receiptPersistedToSqlite = true;
      }
    } catch (saveRecErr) { void saveRecErr; }
  }
  return {
    autoVerifyExecuted: true,
    autoVerifiedReceipt: reused.rec,
    autoVerifiedKey: reused.key,
    receiptPersistedToSqlite,
    verifyReceiptLine: `\n[VERIFY:PASS | DEDUP_REUSED | passed=${Number(reused.rec.passed_count || 1)} | post_checks=${postCheckPassedCount} | cmd=${cmdToVerify.slice(0, 64)} | sig=${reused.rec.receipt_sig}]`
  };
}

function executeCmdAutoVerify(args, entry, state, batchSteps, cmdToVerify, verifyCwd, checkedJsTargets, reuseRes, ctx, deps) {
  const requestedTimeoutMs = args.verify_timeout_ms !== undefined ? Number(args.verify_timeout_ms) : undefined;
  const adaptiveTimeoutRes = (pgDb && typeof pgDb.getAdaptiveVerifyTimeoutMs === 'function')
    ? pgDb.getAdaptiveVerifyTimeoutMs(entry.workspaceRoot, cmdToVerify, { requestedTimeoutMs, maxMs: MAX_AUTO_VERIFY_TIMEOUT_MS })
    : null;
  const rawTimeoutMs = (adaptiveTimeoutRes && Number.isFinite(adaptiveTimeoutRes.timeoutMs))
    ? adaptiveTimeoutRes.timeoutMs
    : (requestedTimeoutMs !== undefined ? requestedTimeoutMs : 60000);
  const effectiveTimeoutMs = Number.isFinite(rawTimeoutMs) ? Math.max(5000, Math.min(MAX_AUTO_VERIFY_TIMEOUT_MS, Math.round(rawTimeoutMs))) : 60000;
  const splitSubs = splitSafeVerifyAndChain(cmdToVerify);
  const cacheableHash = ctx.currHash && ctx.currHash !== 'untracked' ? ctx.currHash : null;
  const subFilter = filterPendingVerifySubcmds(splitSubs, verifyCwd, checkedJsTargets, reuseRes.candKeys, cacheableHash, reuseRes.verifiedSubCmdReceipts);
  const verifyStartMs = Date.now();
  let execOut = { out: '', passedCountTotal: 0, executedCount: 0 };
  let stepVerifyElapsedMs = 0;
  if (subFilter.pendingSubs.length > 0) {
    const execGroups = buildVerifyExecGroups(subFilter.pendingSubs, verifyCwd);
    try {
      execOut = executeVerifyGroups(execGroups, verifyCwd, effectiveTimeoutMs, verifyStartMs, reuseRes.candKeys, cacheableHash);
    } catch (execErr) {
      const failElapsedMs = Date.now() - verifyStartMs;
      deps.recordKpiVerifyTiming(state, failElapsedMs);
      if (pgDb && typeof pgDb.recordVerifyTimingInSqlite === 'function') {
        try {
          pgDb.recordVerifyTimingInSqlite(entry.workspaceRoot, cmdToVerify, failElapsedMs, {
            exitCode: Number.isFinite(Number(execErr && execErr.status)) ? Number(execErr.status) : 1
          });
        } catch (timingErr) { void timingErr; }
      }
      throw execErr;
    }
    stepVerifyElapsedMs = Date.now() - verifyStartMs;
    deps.recordKpiVerifyTiming(state, stepVerifyElapsedMs);
    if (pgDb && typeof pgDb.recordVerifyTimingInSqlite === 'function') {
      try { pgDb.recordVerifyTimingInSqlite(entry.workspaceRoot, cmdToVerify, stepVerifyElapsedMs, { exitCode: 0 }); } catch (timingOkErr) { void timingOkErr; }
    }
  }
  const passedCount = execOut.executedCount > 0
    ? (execOut.executedCount === 1 && splitSubs.length === 1 ? parseOutPassCount(execOut.out) : Math.max(1, execOut.passedCountTotal + subFilter.subReusedPassSum))
    : Math.max(1, subFilter.subReusedPassSum);
  const persisted = signAndPersistAutoVerifyReceipt(entry, state, batchSteps, cmdToVerify, ctx.currHash, reuseRes.wsKey, passedCount);
  const adaptiveTag = (adaptiveTimeoutRes && adaptiveTimeoutRes.source === 'adaptive_p95') ? ` | adaptive_timeout=${effectiveTimeoutMs}ms` : '';
  const reuseTag = execOut.executedCount === 0
    ? (subFilter.reusedSubCount > 0 ? ' | SUBCMD_CACHE_REUSED' : (subFilter.strippedNodeCheckCount > 0 ? ' | IN_PROCESS_SYNTAX_REUSED' : ''))
    : (subFilter.reusedSubCount > 0 || subFilter.strippedNodeCheckCount > 0 ? ` | subcmds_skipped=${subFilter.reusedSubCount + subFilter.strippedNodeCheckCount}` : '');
  const verifySummary = formatCompactVerifySummary(execOut.out, passedCount, 160);
  return {
    autoVerifyExecuted: true,
    autoVerifiedReceipt: persisted.signedRec,
    autoVerifiedKey: reuseRes.wsKey,
    receiptPersistedToSqlite: persisted.receiptPersistedToSqlite,
    stepVerifyElapsedMs,
    verifyReceiptLine: `\n[VERIFY:PASS | passed=${passedCount} | summary=${verifySummary} | post_checks=${ctx.postCheckPassedCount} | cmd=${cmdToVerify.slice(0, 64)} | sig=${persisted.sig}${adaptiveTag}${reuseTag}]`
  };
}

function runStepAutoVerify(args, entry, state, batchSteps, stepNum, ctx, deps) {
  let hygieneCheckedCount = ctx.hygieneCheckedCount || 0;
  const stepFlags = (state.plan && state.plan.step_complete_flags && state.plan.step_complete_flags[stepNum]) || {};
  const hasStepVerifyEntry = Boolean(state.plan && state.plan.verify_cmd_by_step && Object.prototype.hasOwnProperty.call(state.plan.verify_cmd_by_step, stepNum));
  const stepVerifyOverride = hasStepVerifyEntry ? normalizeVerifyCmd(state.plan.verify_cmd_by_step[stepNum]) : undefined;
  const cmdToVerify = args.verify_cmd !== undefined
    ? normalizeVerifyCmd(args.verify_cmd)
    : (stepFlags.verify_cmd !== undefined
      ? normalizeVerifyCmd(stepFlags.verify_cmd)
      : (hasStepVerifyEntry ? stepVerifyOverride : normalizeVerifyCmd(state.plan && state.plan.verify_cmd)));
  const willRunAutoVerify = Boolean(ctx.effectiveAutoVerify && (cmdToVerify || hasStepVerifyEntry || stepFlags.auto_verify === true || args.auto_verify === true));
  if (ctx.omittedHygieneDefaults.length > 0 && !willRunAutoVerify) {
    const defHygRes = evaluateStepHygieneChecks(ctx.omittedHygieneDefaults, entry.workspaceRoot, ctx.defaultRelFiles, { deletedRelFiles: ctx.deletedRelFiles });
    hygieneCheckedCount += defHygRes.checked || 0;
    if (!defHygRes.ok) {
      return { block: { isError: true, content: [{ type: 'text', text: `[BLOCKED] **BLOCKED_BY_HYGIENE_GATE**: Step ${stepNum} failed default workspace hygiene check(s):\n- ${defHygRes.failures.join('\n- ')}\n\n*Remediation*: Fix the hygiene violation(s) on disk or adjust via \`planning_step_control(action: "amend", step_number: ${stepNum}, replace_hygiene: [...], reason: "...")\`.` }] } };
    }
  }
  const emptyRes = { block: null, autoVerifyExecuted: false, autoVerifiedReceipt: null, autoVerifiedKey: null, verifyReceiptLine: '', receiptPersistedToSqlite: false, stepVerifyElapsedMs: 0, cmdToVerify, hygieneCheckedCount };
  if (!willRunAutoVerify) return emptyRes;
  try {
    const stepRelTargets = ctx.defaultRelFiles.slice();
    const verifyCwd = fs.existsSync(entry.workspaceRoot) ? entry.workspaceRoot : process.cwd();
    let checkedJsTargets;
    try {
      checkedJsTargets = validateStepTargetSyntax(stepRelTargets, verifyCwd);
    } catch (synErr) {
      const synDiag = formatAutoVerifyFailureDiagnostic(synErr, 2000);
      return { block: { isError: true, content: [{ type: 'text', text: `[BLOCKED] **BLOCKED_BY_SYNTAX_ERROR** (BLOCKED_BY_AUTO_VERIFY_FAILURE): Syntax check failed:\n${synDiag}` }] } };
    }
    const hygBlock = runInProcessAutoVerifyHygieneAndSweep(entry, state, batchSteps, stepNum, stepRelTargets, verifyCwd, {
      wsDefForAutoVerify: ctx.wsDefForStep,
      planWsDef: ctx.planWsDef,
      stepBaselinesMap: Object.keys(ctx.batchedBaselinesMap).length > 0 ? ctx.batchedBaselinesMap : null,
      readWsDefaultOpt: deps.readWsDefaultOpt
    });
    if (hygBlock) return { block: hygBlock };
    const driftRes = auditStepLocalJsImportExportDrift(stepRelTargets, verifyCwd);
    if (!driftRes.ok) return { block: driftRes.block };
    const bloatWarnings = collectStepFunctionBloatWarnings(stepRelTargets, verifyCwd, 80, {
      isSkippedAuditJsTarget,
      sanitiseJsForScan
    });
    const bloatWarnLine = bloatWarnings.length > 0
      ? `\n[SHIFT_LEFT_BLOAT_WARN: ${bloatWarnings.map(w => `${w.file}#${w.name}:${w.loc}L>${w.max_fn_loc}L`).join(' ; ')}]`
      : '';
    const fwRes = runAutoVerifyFirewallAndDiffAudit(entry, stepNum, stepRelTargets, verifyCwd, ctx);
    if (fwRes.block) return { block: fwRes.block };
    const normVerifyCmd = cmdToVerify ? (normalizeVerifyCmdForShell(cmdToVerify) || cmdToVerify.trim()) : '';
    const reuseRes = findReusableAutoVerifyReceipts(entry, fwRes.vcsRoot, state, cmdToVerify, normVerifyCmd, { acceptedReceiptHashes: ctx.acceptedReceiptHashes, isMockWs: ctx.isMockWs, currHash: ctx.currHash });
    if (reuseRes.reusedDuplicateReceipt) {
      const reusedOut = runDedupReusedReceipt(entry, state, batchSteps, cmdToVerify, reuseRes.reusedDuplicateReceipt, ctx.postCheckPassedCount);
      return { block: null, cmdToVerify, hygieneCheckedCount, stepVerifyElapsedMs: 0, ...reusedOut, verifyReceiptLine: `${reusedOut.verifyReceiptLine || ''}${bloatWarnLine}` };
    }
    if (cmdToVerify) {
      const execOut = executeCmdAutoVerify(args, entry, state, batchSteps, cmdToVerify, verifyCwd, checkedJsTargets, reuseRes, ctx, deps);
      return { block: null, cmdToVerify, hygieneCheckedCount, ...execOut, verifyReceiptLine: `${execOut.verifyReceiptLine || ''}${bloatWarnLine}` };
    }
    return { ...emptyRes, autoVerifyExecuted: true, verifyReceiptLine: `\n[VERIFY:PASS | IN_PROCESS_ONLY | syntax+firewall+diff=OK | post_checks=${ctx.postCheckPassedCount}]${bloatWarnLine}` };
  } catch (vErr) {
    const diag = formatAutoVerifyFailureDiagnostic(vErr, 2000);
    return { block: { isError: true, content: [{ type: 'text', text: `[BLOCKED] **BLOCKED_BY_AUTO_VERIFY_FAILURE**: auto_verify command ("${cmdToVerify || 'in-process'}") failed:\n${diag}` }] } };
  }
}

module.exports = {
  runStepAutoVerify
};
