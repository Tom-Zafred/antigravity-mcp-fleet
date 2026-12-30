'use strict';

/**
 * planning-guard v7.0.1 - L3 Status Blueprint Verification & CCPLAN Marking (pg_handler_status_blueprint.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:fs, ./pg_state, ./pg_compiler, ./pg_defects, ./pg_verifier, ./pg_db, ./pg_handler_common, ./pg_handler_kpi)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const { harvestBlastRadiusFiles, resolvePlanDiskPath } = require('./pg_state');
const { compileIrOpsToAnirPlan, validateIrOpsDryRunInMemory } = require('./pg_compiler');
const pgDefects = require('./pg_defects');
const pgVerifier = require('./pg_verifier');
const pgDb = require('./pg_db');
const { collectBlueprintTargetFiles, saveWorkspaceState } = require('./pg_handler_common');
const { setWorkflowPhase } = require('./pg_handler_kpi');

function resolveActiveBlueprintText(entry, state, isSqliteVirtualPlan) {
  if (state.plan && state.plan.plan_path && !isSqliteVirtualPlan) {
    const diskPath = resolvePlanDiskPath(state.plan.plan_path, entry.workspaceRoot);
    if (diskPath && fs.existsSync(diskPath)) {
      return { text: fs.readFileSync(diskPath, 'utf8'), source: 'disk' };
    }
  }
  if (state.plan && typeof state.plan.compiled_anir_md === 'string' && state.plan.compiled_anir_md.trim()) {
    return { text: state.plan.compiled_anir_md, source: 'sqlite_state' };
  }
  if (state.plan && Array.isArray(state.plan.ir_ops) && state.plan.ir_ops.length > 0 && typeof compileIrOpsToAnirPlan === 'function') {
    const compiled = compileIrOpsToAnirPlan({
      ir_ops: state.plan.ir_ops,
      step_deps: state.plan.step_deps,
      steps: state.plan.steps,
      profile: state.plan.executor_profile,
      workspace: entry.workspaceRoot,
      verifyByStep: state.plan.verify_cmd_by_step,
      fastVerifyByStep: state.plan.step_fast_verify,
      contractByStep: state.plan.step_contracts,
      assertByStep: state.plan.step_asserts,
      probeByStep: state.plan.step_probes,
      hygieneByStep: state.plan.step_hygiene,
      sweepByStep: state.plan.step_sweeps,
      postCheckByStep: state.plan.step_post_checks,
      cmdByStep: state.plan.step_cmds,
      noCollisionByStep: state.plan.step_no_collisions,
      completeByStep: state.plan.step_complete_flags
    }, state.active_feature || 'SQLite Blueprint', {
      profile: state.plan.executor_profile,
      workspace: entry.workspaceRoot
    });
    if (compiled && compiled.trim()) return { text: compiled, source: 'sqlite_ir_ops' };
  }
  return { text: '', source: 'none' };
}

function runDryRunIrOpsCheck(entry, state) {
  if (!(state.plan && Array.isArray(state.plan.ir_ops) && state.plan.ir_ops.length > 0 && typeof validateIrOpsDryRunInMemory === 'function')) {
    return { ok: true, blockers: [] };
  }
  const dr = validateIrOpsDryRunInMemory(state.plan.ir_ops, entry.workspaceRoot);
  if (!dr || dr.ok) return { ok: true, blockers: [] };
  const drBlockers = (dr.blockers || []).map(b => `[DRY_RUN | ${b.code} | S${b.step} | ${b.op}] ${b.detail}`);
  return { ok: false, blockers: drBlockers };
}

function handleStatusVerifyBlueprint(args, entry, state, ctx) {
  const bpRes = resolveActiveBlueprintText(entry, state, ctx.isSqliteVirtualPlan);
  if (!bpRes.text) {
    const missingMsg = `[BLOCKED] **BLOCKED_BY_MISSING_BLUEPRINT**: No blueprint file on disk or compiled SQLite blueprint found for verify_blueprint.`;
    const composedPrefix = ctx.composedReadOnlyBlocks.length > 0 ? `${ctx.composedReadOnlyBlocks.join('\n')}\n` : '';
    return {
      errorResult: {
        isError: true,
        content: [{ type: 'text', text: `${composedPrefix}${missingMsg}${ctx.staleBanner}` }]
      }
    };
  }
  const verifyTargetFiles = collectBlueprintTargetFiles(
    bpRes.text,
    harvestBlastRadiusFiles([bpRes.text], '', undefined, entry.workspaceRoot),
    entry.workspaceRoot
  );
  let historicalDefectsForVerify = [];
  try {
    if (pgDb && typeof pgDb.listHistoricalDefectsForFiles === 'function') {
      historicalDefectsForVerify = pgDb.listHistoricalDefectsForFiles(entry.workspaceRoot, verifyTargetFiles, { laneId: entry.laneId });
    }
  } catch (histErr) {
    void histErr;
  }
  const openDefectsForVerify = pgDefects.listOpenDefects({ workspaceRoot: entry.workspaceRoot, laneId: entry.laneId });
  const vRes = pgVerifier.verifyBlueprintDeterministic(bpRes.text, entry.workspaceRoot, {
    probeBaseline: args.probe_baseline === true,
    openDefects: openDefectsForVerify,
    historicalDefects: historicalDefectsForVerify
  });
  const drRes = runDryRunIrOpsCheck(entry, state);
  const allBlockers = [...(vRes.blockers || []), ...(drRes.blockers || [])];
  const allOk = Boolean(vRes.ok) && drRes.ok && allBlockers.length === 0;
  let phaseMarked = false;
  if (allOk && state.stage === 'AWAITING_APPROVAL') {
    const expectedNonce = state.plan_nonce || null;
    const alreadyCcplanPassed = (
      state.workflow_phase === 'CCPLAN_PASSED' &&
      state.ccplan_passed_nonce === expectedNonce &&
      Array.isArray(state.auto_ccplan_blockers) &&
      state.auto_ccplan_blockers.length === 0
    );
    if (!alreadyCcplanPassed) {
      setWorkflowPhase(state, 'CCPLAN_PASSED');
      state.ccplan_passed_nonce = expectedNonce;
      state.auto_ccplan_blockers = [];
      saveWorkspaceState(entry);
    }
    phaseMarked = true;
  }
  const summaryLine = (vRes.ok && !drRes.ok)
    ? `[BLUEPRINT_VERIFY: FAIL | BLOCKERS=${allBlockers.length} | SRC=${bpRes.source}]`
    : vRes.summaryAnir;
  const receiptLine = vRes.preflightReceiptAnir ? `\n${vRes.preflightReceiptAnir}` : '';
  const exemptionLine = (Array.isArray(vRes.exemptions) && vRes.exemptions.length > 0)
    ? `\n[EXEMPTIONS_ACTIVE: ${vRes.exemptions.join(' | ')}]`
    : '';
  const warningLines = (Array.isArray(vRes.warnings) && vRes.warnings.length > 0)
    ? `\n${vRes.warnings.map(w => `[VERIFY_WARNING: ${w}]`).join('\n')}`
    : '';
  const blockerLines = allBlockers.length > 0 ? `\n- ${allBlockers.join('\n- ')}` : '';
  return {
    phaseMarked,
    extraLine: `\n${summaryLine}${receiptLine}${exemptionLine}${warningLines}${blockerLines}`
  };
}

function handleStatusMarkCcplanPassed(entry, state, ctx) {
  const bpRes = resolveActiveBlueprintText(entry, state, ctx.isSqliteVirtualPlan);
  if (!bpRes.text && ctx.isSqliteVirtualPlan) {
    return {
      errorResult: {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_MISSING_BLUEPRINT**: SQLite blueprint has no compiled ANIR content or ir_ops to verify before marking CCPLAN_PASSED.${ctx.staleBanner}`
        }]
      }
    };
  }
  if (bpRes.text) {
    const openDefectsForMark = pgDefects.listOpenDefects({ workspaceRoot: entry.workspaceRoot, laneId: entry.laneId });
    const vRes = pgVerifier.verifyBlueprintDeterministic(bpRes.text, entry.workspaceRoot, {
      openDefects: openDefectsForMark
    });
    const drRes = runDryRunIrOpsCheck(entry, state);
    const allBlockers = [...(vRes.blockers || []), ...(drRes.blockers || [])];
    const allOk = Boolean(vRes.ok) && drRes.ok && allBlockers.length === 0;
    if (!allOk) {
      return {
        errorResult: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_BLUEPRINT_VERIFIER**: Cannot mark CCPLAN_PASSED while deterministic verifier reports ${allBlockers.length} blocker(s):\n- ${allBlockers.join('\n- ')}${ctx.staleBanner}`
          }]
        }
      };
    }
  }
  setWorkflowPhase(state, 'CCPLAN_PASSED');
  state.ccplan_passed_nonce = state.plan_nonce || null;
  state.auto_ccplan_blockers = [];
  saveWorkspaceState(entry);
  return { phaseMarked: true };
}

function handleStatusBlueprintAndCcplan(args, entry, state, ctx = {}) {
  const shouldRun = Boolean(
    args.verify_blueprint === true ||
    (args.mark_ccplan_passed === true && state.stage === 'AWAITING_APPROVAL')
  );
  if (!shouldRun) return { extraLine: '', phaseMarked: false };
  const isSqliteVirtualPlan = Boolean(
    state.plan && typeof state.plan.plan_path === 'string' && /^sqlite:\/\//i.test(state.plan.plan_path.trim())
  );
  const fullCtx = {
    isSqliteVirtualPlan,
    composedReadOnlyBlocks: ctx.composedReadOnlyBlocks || [],
    staleBanner: ctx.staleBanner || ''
  };
  let extraLine = '';
  let phaseMarked = false;
  if (args.verify_blueprint === true) {
    const vr = handleStatusVerifyBlueprint(args, entry, state, fullCtx);
    if (vr.errorResult) return { errorResult: vr.errorResult };
    extraLine += vr.extraLine || '';
    phaseMarked = phaseMarked || Boolean(vr.phaseMarked);
  }
  if (args.mark_ccplan_passed === true && state.stage === 'AWAITING_APPROVAL') {
    const mr = handleStatusMarkCcplanPassed(entry, state, fullCtx);
    if (mr.errorResult) return { errorResult: mr.errorResult };
    phaseMarked = phaseMarked || Boolean(mr.phaseMarked);
  }
  return { extraLine, phaseMarked };
}

module.exports = {
  resolveActiveBlueprintText,
  runDryRunIrOpsCheck,
  handleStatusBlueprintAndCcplan
};
