'use strict';

/**
 * planning-guard v7.0.1 - Companion Minified Bundle Freshness Gate (pg_step_bundles.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:fs, node:path, node:child_process, pg_state, pg_compiler, pg_step_helpers, pg_step_output)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');
const {
  QUICK_FIX_DESTRUCTIVE_REGEX,
  QUICK_FIX_MINIFIED_FILE_REGEX,
  extractStepTargetRelPaths,
  invalidateTreeHashCache,
  readVcsStatusRaw,
  resolveCompanionBundleSiblings
} = require('./pg_state');
const { normalizeVerifyCmdForShell } = require('./pg_compiler');
const { isMinifyScriptCmd } = require('./pg_step_helpers');
const { formatAutoVerifyFailureDiagnostic } = require('./pg_step_output');

function matchesDeferredHygiene(remHyg, nameHints, sibHints) {
  if (!Array.isArray(remHyg)) return false;
  return remHyg.some(h => {
    const hasFreshMini = Boolean(
      (h && typeof h === 'object' && h.freshMini) ||
      (typeof h === 'string' && /\bfresh_mini\b/i.test(h))
    );
    const rawText = (typeof h === 'string'
      ? h
      : [h && h.raw, h && h.file, typeof (h && h.freshMini) === 'string' ? h.freshMini : ''].filter(Boolean).join(' ')
    ).toLowerCase();
    if (!rawText) return false;
    if (hasFreshMini) return nameHints.some(hint => rawText.includes(hint));
    return sibHints.some(hint => rawText.includes(hint));
  });
}

function stepNeedsCompanionDeferral(state, remainingSteps, normRel, sibRels) {
  if (remainingSteps.length === 0) return false;
  const sibHints = Array.from(new Set([
    ...sibRels.map(sr => sr.toLowerCase()),
    ...sibRels.map(sr => path.posix.basename(sr.toLowerCase()))
  ].filter(Boolean)));
  const nameHints = Array.from(new Set([normRel, path.posix.basename(normRel), ...sibHints].filter(Boolean)));
  return remainingSteps.some(remN => {
    const remOps = (state.plan && state.plan.anir_ops_by_step && state.plan.anir_ops_by_step[remN]) || [];
    const remTargets = extractStepTargetRelPaths(remOps, state.plan && state.plan.compiled_patches, remN);
    if (remTargets.some(t => {
      const tn = String(t || '').replace(/\\/g, '/').toLowerCase();
      return tn === normRel || sibRels.some(sr => sr.toLowerCase() === tn);
    })) return true;
    const remCmds = (state.plan && state.plan.step_cmds && state.plan.step_cmds[remN]) || [];
    if (Array.isArray(remCmds) && remCmds.some(c => {
      const cmdText = typeof c === 'string' ? c : String((c && (c.cmd || c.command || c.raw)) || '');
      const cmdLower = cmdText.toLowerCase();
      return Boolean(cmdLower) && (nameHints.some(h => cmdLower.includes(h)) || isMinifyScriptCmd(cmdText));
    })) return true;
    const remHyg = (state.plan && state.plan.step_hygiene && state.plan.step_hygiene[remN]) || [];
    return matchesDeferredHygiene(remHyg, nameHints, sibHints);
  });
}

function collectStaleCompanionBundles(entry, state, shiftLeftTargets, remainingSteps) {
  const stale = [];
  for (const rel of shiftLeftTargets) {
    if (QUICK_FIX_MINIFIED_FILE_REGEX.test(rel)) continue;
    const normRel = String(rel || '').replace(/\\/g, '/').toLowerCase();
    const sibRels = resolveCompanionBundleSiblings(rel).filter(s => QUICK_FIX_MINIFIED_FILE_REGEX.test(s));
    if (sibRels.length === 0) continue;
    if (stepNeedsCompanionDeferral(state, remainingSteps, normRel, sibRels)) continue;
    const srcFull = path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(entry.workspaceRoot, rel);
    if (!fs.existsSync(srcFull) || !fs.statSync(srcFull).isFile()) continue;
    const srcMtime = fs.statSync(srcFull).mtimeMs;
    for (const sibRel of sibRels) {
      const sibFull = path.isAbsolute(sibRel) ? path.resolve(sibRel) : path.resolve(entry.workspaceRoot, sibRel);
      if (!fs.existsSync(sibFull) || !fs.statSync(sibFull).isFile()) continue;
      if (fs.statSync(sibFull).mtimeMs + 5 < srcMtime) {
        stale.push(`${sibRel} is older than modified source ${rel}`);
      }
    }
  }
  return stale;
}

function enforceCompanionBundleFreshness(entry, state, batchSteps, stepNum, ctx, deps) {
  const plannedSteps = (state.plan && Array.isArray(state.plan.steps)) ? state.plan.steps : [];
  const executedOrCompletingSet = new Set(
    (state.completed_steps || []).filter(s => s && s.status !== 'FAILED').map(s => Number(s.step))
  );
  batchSteps.forEach(s => executedOrCompletingSet.add(Number(s)));
  const remainingSteps = [];
  for (let i = 1; i <= plannedSteps.length; i++) {
    if (!executedOrCompletingSet.has(i)) remainingSteps.push(i);
  }
  let sharedVcsStatus = ctx.sharedVcsStatus;
  let fullTreeHash = ctx.fullTreeHash;
  let currHash = ctx.currHash;
  let acceptedReceiptHashes = ctx.acceptedReceiptHashes;

  let staleBundleViolations = collectStaleCompanionBundles(entry, state, ctx.shiftLeftTargets, remainingSteps);
  if (staleBundleViolations.length > 0 && ctx.postEditMinifyCmd && !QUICK_FIX_DESTRUCTIVE_REGEX.test(ctx.postEditMinifyCmd)) {
    const minifyCwd = fs.existsSync(entry.workspaceRoot) ? entry.workspaceRoot : process.cwd();
    const shellMinifyCmd = normalizeVerifyCmdForShell(ctx.postEditMinifyCmd) || ctx.postEditMinifyCmd;
    let minifyHookErr = null;
    try {
      execSync(shellMinifyCmd, {
        cwd: minifyCwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60000,
        windowsHide: true
      });
    } catch (mErr) {
      minifyHookErr = formatAutoVerifyFailureDiagnostic(mErr, 600);
    }
    staleBundleViolations = collectStaleCompanionBundles(entry, state, ctx.shiftLeftTargets, remainingSteps);
    if (staleBundleViolations.length === 0) {
      invalidateTreeHashCache(entry.workspaceRoot);
      sharedVcsStatus = ctx.isMockWs ? null : readVcsStatusRaw(ctx.sharedVcsRoot);
      const refreshedTree = deps.computeLaneAwareTreeHash(entry.workspaceRoot, ctx.laneTargetFiles, sharedVcsStatus, ctx.isMockWs);
      fullTreeHash = refreshedTree.fullTreeHash;
      currHash = refreshedTree.currHash;
      acceptedReceiptHashes = refreshedTree.acceptedHashes;
      if (ctx.effectiveVerifyTreeChange) {
        state.working_tree_hash = currHash;
        if (state.plan) state.plan.working_tree_hash = currHash;
      }
    } else if (minifyHookErr) {
      staleBundleViolations.push(`post_edit_minify_cmd failed (${minifyHookErr})`);
    }
  }
  if (staleBundleViolations.length > 0) {
    return {
      block: {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_STALE_MINIFIED_BUNDLE**: Step ${stepNum} left stale companion minified bundle(s):\n- ${staleBundleViolations.join('\n- ')}\n\n*Remediation*: Rebuild the companion .min.*/-mini.* bundle(s) before completing Step ${stepNum}.`
        }]
      }
    };
  }
  return { block: null, sharedVcsStatus, fullTreeHash, currHash, acceptedReceiptHashes };
}

module.exports = {
  enforceCompanionBundleFreshness
};
