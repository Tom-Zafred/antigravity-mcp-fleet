'use strict';

/**
 * planning-guard v7.0.1 - Step Scope, Assertion, Hygiene, Policy & Sweep Gates (pg_step_scope_gates.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:fs, node:path, policy_predicates, pg_state, pg_compiler, pg_db, pg_step_helpers)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const policyPredicates = require('./policy_predicates');
const {
  QUICK_FIX_MINIFIED_FILE_REGEX,
  checkNewRootPollution,
  checkStepScopeBoundaryFence,
  detectNewShellDebrisRootFiles
} = require('./pg_state');
const {
  evaluateStepHygieneChecks,
  evaluateStepMachineAsserts,
  evaluateStepPostChecks,
  evaluateStepSweepChecks,
  normalizeVerifyCmd
} = require('./pg_compiler');
const pgDb = require('./pg_db');
const { findStepBaselineEntry } = require('./pg_step_helpers');

function enforceRootPollutionAndScopeFence(entry, state, stepNum, ctx, deps) {
  const allPlannedOpsForRoot = (state.plan && state.plan.anir_ops_by_step) || [];
  if (Array.isArray(state.cplan_root_entries)) {
    const rootPollRes = checkNewRootPollution(entry.workspaceRoot, state.cplan_root_entries, allPlannedOpsForRoot);
    if (!rootPollRes.ok) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_NEW_ROOT_POLLUTION** (BLOCKED_BY_ROOT_DEBRIS_GATE): Step ${stepNum} left undeclared root debris (${rootPollRes.offenders.map(o => `${o.file}: ${o.reason}`).join(', ')}).\n\n*Remediation*: Remove stray 0-byte or shell-redirection files from workspace root before completing Step ${stepNum}.`
        }]
      };
    }
  } else {
    const rootDebrisRes = detectNewShellDebrisRootFiles(entry.workspaceRoot, null, allPlannedOpsForRoot);
    if (!rootDebrisRes.ok) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_ROOT_DEBRIS_GATE**: Step ${stepNum} left shell-redirection root debris (${rootDebrisRes.offenders.map(o => `${o.file}: ${o.reason}`).join(', ')}).\n\n*Remediation*: Remove stray shell-redirection files from workspace root before completing Step ${stepNum}.`
        }]
      };
    }
  }
  if (state.plan && state.execution_mode !== 'DB_HOTFIX_FAST_PATH' && state.step_scope_baselines && state.step_scope_baselines[stepNum]) {
    const currentStepCmds = (state.plan.step_cmds && state.plan.step_cmds[stepNum]) || [];
    const wsDefForScope = (pgDb && typeof pgDb.getWorkspaceDefaultsInSqlite === 'function')
      ? (pgDb.getWorkspaceDefaultsInSqlite(entry.workspaceRoot).defaults || null)
      : null;
    const planWsDefForScope = (state.plan && state.plan.workspace_defaults) || null;
    const rawCompanionRules = deps.readWsDefaultOpt(wsDefForScope, planWsDefForScope, ['companion_rules', 'companionRules']);
    const wsCompanionRules = Array.isArray(rawCompanionRules)
      ? rawCompanionRules
      : (typeof rawCompanionRules === 'string' && rawCompanionRules.trim() ? [rawCompanionRules.trim()] : null);
    const scopeRes = checkStepScopeBoundaryFence(
      entry.workspaceRoot,
      stepNum,
      state.step_scope_baselines[stepNum],
      ctx.currentStepOps,
      state.plan.compiled_patches,
      state.step_file_baselines && state.step_file_baselines[stepNum],
      ctx.sharedVcsStatus,
      currentStepCmds,
      state.plan.anir_ops_by_step,
      wsCompanionRules
    );
    const filteredOffenders = (scopeRes && Array.isArray(scopeRes.offenders))
      ? scopeRes.offenders.filter(off => !ctx.isSiblingLeasedPath(off))
      : [];
    if (!scopeRes.ok && filteredOffenders.length > 0) {
      const fenceCode = state.execution_mode === 'QUICK_FIX_FAST_PATH' ? 'BLOCKED_BY_QUICK_FIX_SCOPE' : 'BLOCKED_BY_UNDECLARED_FILE_MUTATION';
      return {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **${fenceCode}**: Step ${stepNum} mutated tracked code file(s) outside declared targets: ${filteredOffenders.join(', ')}.\n\n*Remediation*: Call \`planning_step_control(action: "amend", step_number: ${stepNum}, add_target_files: ${JSON.stringify(filteredOffenders)}, reason: "...")\` to add bounded target file(s) mid-sprint, or revert undeclared edits.`
        }]
      };
    }
  }
  return null;
}

function buildOmittedHygieneDefaults(entry, state, stepNum, defaultRelFiles, deletedRelFiles, batchedBaselinesMap, deps) {
  const omittedHygieneDefaults = [];
  if (state.execution_mode === 'QUICK_FIX_FAST_PATH' || state.execution_mode === 'DB_HOTFIX_FAST_PATH') {
    return omittedHygieneDefaults;
  }
  const nonDelDefaultTargets = defaultRelFiles.filter(f => {
    const norm = String(f || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    if (!norm || deletedRelFiles.has(norm) || !/\.(?:js|mjs|cjs|ts|cs|py|json|md)$/i.test(norm) || QUICK_FIX_MINIFIED_FILE_REGEX.test(norm)) return false;
    const absF = path.isAbsolute(f) ? f : path.resolve(entry.workspaceRoot, f);
    try {
      return fs.existsSync(absF) && fs.statSync(absF).isFile();
    } catch (exErr) {
      void exErr;
      return false;
    }
  });
  if (nonDelDefaultTargets.length === 0) return omittedHygieneDefaults;
  const wsDefForOmittedHyg = (pgDb && typeof pgDb.getWorkspaceDefaultsInSqlite === 'function')
    ? (pgDb.getWorkspaceDefaultsInSqlite(entry.workspaceRoot).defaults || null)
    : null;
  const rawBomOpt = deps.readWsDefaultOpt(wsDefForOmittedHyg, (state.plan && state.plan.workspace_defaults) || null, ['bom', 'BOM']);
  const wsBomDefault = rawBomOpt === true || /^(?:1|keep|required|preserve|true)$/i.test(String(rawBomOpt === null || rawBomOpt === undefined ? '' : rawBomOpt).trim());
  omittedHygieneDefaults.push({
    stepNum,
    entries: nonDelDefaultTargets.map(relF => {
      const bEntry = findStepBaselineEntry(batchedBaselinesMap, entry.workspaceRoot, relF);
      const hadBom = Boolean(bEntry && (bEntry.hasBom === true || (typeof bEntry.baselineText === 'string' && bEntry.baselineText.charCodeAt(0) === 0xFEFF)));
      return {
        file: relF,
        bom: (wsBomDefault || hadBom) ? null : 0,
        eol: null,
        noEmdash: true,
        noNonAscii: false,
        freshMini: null
      };
    }),
    files: nonDelDefaultTargets,
    bom: null,
    eol: null,
    noEmdash: true,
    noNonAscii: false,
    freshMini: null
  });
  return omittedHygieneDefaults;
}

function enforceStepAssertionsAndHygiene(entry, state, batchSteps, stepNum, ctx, deps) {
  const stepMachineAsserts = batchSteps.flatMap(bs => (state.plan && state.plan.step_machine_asserts && state.plan.step_machine_asserts[bs]) || []);
  const defaultRelFiles = ctx.stepRelTargetsEarly.slice();
  if (Array.isArray(stepMachineAsserts) && stepMachineAsserts.length > 0) {
    const assertRes = evaluateStepMachineAsserts(stepMachineAsserts, entry.workspaceRoot, defaultRelFiles);
    if (!assertRes.ok) {
      return {
        block: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_ASSERTION_GATE**: Step ${stepNum} failed machine assertion(s) in [ASSERT_${stepNum}]:\n- ${assertRes.failures.join('\n- ')}\n\n*Remediation*: Fix target file(s) or amend assertions via \`planning_step_control(action: "amend", step_number: ${stepNum}, replace_asserts: [...], reason: "...")\`.`
          }]
        }
      };
    }
  }
  const stepHygieneRules = batchSteps.flatMap(bs => (state.plan && state.plan.step_hygiene && state.plan.step_hygiene[bs]) || []);
  let hygieneCheckedCount = 0;
  let omittedHygieneDefaults = [];
  if (Array.isArray(stepHygieneRules) && stepHygieneRules.length > 0) {
    const hygRes = evaluateStepHygieneChecks(stepHygieneRules, entry.workspaceRoot, defaultRelFiles, { deletedRelFiles: ctx.deletedRelFiles });
    hygieneCheckedCount = hygRes.checked || 0;
    if (!hygRes.ok) {
      return {
        block: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_HYGIENE_GATE**: Step ${stepNum} failed in-flight hygiene check(s) in [HYGIENE_${stepNum}]:\n- ${hygRes.failures.join('\n- ')}\n\n*Remediation*: Fix the hygiene violation(s) on disk or adjust via \`planning_step_control(action: "amend", step_number: ${stepNum}, replace_hygiene: [...], reason: "...")\`.`
          }]
        }
      };
    }
  } else {
    omittedHygieneDefaults = buildOmittedHygieneDefaults(
      entry, state, stepNum, defaultRelFiles, ctx.deletedRelFiles, ctx.batchedBaselinesMap, deps
    );
  }
  return { block: null, defaultRelFiles, hygieneCheckedCount, omittedHygieneDefaults };
}

function enforceStepPolicyPredicates(args, entry, state, stepNum, defaultRelFiles) {
  try {
    const activeStepPolicyPreds = policyPredicates.loadActivePolicyPredicates(entry.workspaceRoot, {
      types: ['ascii_only', 'regex_absent', 'mirror_parity', 'file_scope', 'command_forbid']
    });
    if (activeStepPolicyPreds.length === 0) return null;
    const stepFlags = (state.plan && state.plan.step_complete_flags && state.plan.step_complete_flags[stepNum]) || {};
    const hasStepVerifyEntryEarly = Boolean(state.plan && state.plan.verify_cmd_by_step && Object.prototype.hasOwnProperty.call(state.plan.verify_cmd_by_step, stepNum));
    const stepVerifyOverrideEarly = hasStepVerifyEntryEarly ? normalizeVerifyCmd(state.plan.verify_cmd_by_step[stepNum]) : undefined;
    const policyVerifyCmd = args.verify_cmd !== undefined
      ? normalizeVerifyCmd(args.verify_cmd)
      : (stepFlags.verify_cmd !== undefined
        ? normalizeVerifyCmd(stepFlags.verify_cmd)
        : (hasStepVerifyEntryEarly ? stepVerifyOverrideEarly : normalizeVerifyCmd(state.plan && state.plan.verify_cmd)));
    const policyStepTargets = Array.from(new Set([
      ...defaultRelFiles,
      ...((Array.isArray(args.modified_files) ? args.modified_files : []).map(f => String(f || '').trim()).filter(Boolean))
    ]));
    const stepPolicyEval = policyPredicates.evaluatePolicyPredicates({
      predicates: activeStepPolicyPreds,
      workspaceRoot: entry.workspaceRoot,
      files: policyStepTargets,
      command: policyVerifyCmd || ''
    });
    if (!stepPolicyEval.ok) {
      const blockingViolations = stepPolicyEval.violations.filter(v => (v.severity || 'error') !== 'warn');
      if (blockingViolations.length > 0) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_POLICY_PREDICATE**: Step ${stepNum} failed RFC-004 Policy-as-Code predicate(s):\n- ${blockingViolations.map(v => `[${v.predicateId}/${v.type}] ${v.message}`).join('\n- ')}\n\n*Remediation*: Resolve the Policy-as-Code violation(s) before completing Step ${stepNum}.`
          }]
        };
      }
    }
    return null;
  } catch (stepPolicyErr) {
    return {
      isError: true,
      content: [{
        type: 'text',
        text: `[BLOCKED] **BLOCKED_BY_POLICY_PREDICATE**: Step ${stepNum} failed Policy-as-Code store check: ${stepPolicyErr.message}\n\n*Remediation*: Fix the corrupted policy_predicates.json store before completing Step ${stepNum}.`
      }]
    };
  }
}

function enforceStepSweepsAndPostChecks(entry, state, stepNum) {
  const stepSweepRules = (state.plan && state.plan.step_sweeps && state.plan.step_sweeps[stepNum]) || [];
  let sweepCheckedCount = 0;
  if (Array.isArray(stepSweepRules) && stepSweepRules.length > 0) {
    const swpRes = evaluateStepSweepChecks(stepSweepRules, entry.workspaceRoot);
    sweepCheckedCount = swpRes.checked || 0;
    if (!swpRes.ok) {
      return {
        block: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_SWEEP_GATE**: Step ${stepNum} failed directory sweep check(s) in [SWEEP_${stepNum}]:\n- ${swpRes.failures.join('\n- ')}\n\n*Remediation*: Resolve matching pattern(s) or adjust via \`planning_step_control(action: "amend", step_number: ${stepNum}, replace_sweeps: [...], reason: "...")\`.`
          }]
        }
      };
    }
  }
  const stepPostCheckRules = (state.plan && state.plan.step_post_checks && state.plan.step_post_checks[stepNum]) || [];
  let postCheckPassedCount = 0;
  if (Array.isArray(stepPostCheckRules) && stepPostCheckRules.length > 0) {
    const pcRes = evaluateStepPostChecks(stepPostCheckRules, entry.workspaceRoot);
    postCheckPassedCount = pcRes.checked || 0;
    if (!pcRes.ok) {
      return {
        block: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_POST_CHECK_GATE**: Step ${stepNum} failed post-check(s) in [POST_CHECK_${stepNum}]:\n- ${pcRes.failures.join('\n- ')}\n\n*Remediation*: Fix the failed post-check target/condition on disk or update \`[POST_CHECK_${stepNum}]\` in the blueprint.`
          }]
        }
      };
    }
  }
  return { block: null, sweepCheckedCount, postCheckPassedCount };
}

module.exports = {
  enforceRootPollutionAndScopeFence,
  enforceStepAssertionsAndHygiene,
  enforceStepPolicyPredicates,
  enforceStepSweepsAndPostChecks
};
