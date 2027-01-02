'use strict';

/**
 * planning-guard v7.0.1 - L3 Approval Patch Application, Commit & Orchestrator (pg_handler_approve_commit.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:fs, ./pg_state, ./pg_telemetry, ./pg_compiler, ./pg_step_helpers, ./pg_db, ./pg_handler_common, ./pg_handler_kpi, ./pg_handler_lanes, ./pg_handler_approve_fastpath, ./pg_handler_approve_gates)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const {
  backupStepTargetFiles,
  extractStepTargetRelPaths,
  invalidateTreeHashCache,
  resolvePlanDiskPath,
  snapshotStepTargetFiles,
  snapshotWorkspaceCodeStatus
} = require('./pg_state');
const {
  extractConversationIdFromBrainPath,
  resolveIncomingConversationId,
  resolveLiveOrExplicitTranscript
} = require('./pg_telemetry');
const {
  applyCompiledPatches,
  deduplicateStepOpsWithAutoApplied,
  formatStepDirectiveBlock,
  preLoadDiskTargets,
  queryEncyclopediaPreFlight
} = require('./pg_compiler');
const { buildDeclaredStepOpLineRanges, resolveStepMicroBanner } = require('./pg_step_helpers');
const pgDb = require('./pg_db');
const {
  assertKernelTriggersIntact,
  createSliceCacheAdapter,
  safeRecordAuditEvent,
  saveWorkspaceState
} = require('./pg_handler_common');
const { setWorkflowPhase } = require('./pg_handler_kpi');
const { formatLaneSummaryLine } = require('./pg_handler_lanes');
const { tryHandleApproveFastPath } = require('./pg_handler_approve_fastpath');
const {
  parseApproveExecutionMode,
  validateApproveBatchModelsAndNonce,
  validateApproveEntryAndTripwire,
  validateApproveModelAndLeaseGates
} = require('./pg_handler_approve_gates');

function applyStepCompiledPatchesBeforeUnlock(args, entry, state, nextStepNum) {
  const stepOps = (state.plan && state.plan.anir_ops_by_step && state.plan.anir_ops_by_step[nextStepNum]) || [];
  const prePatchBaseline = (state.cplan_file_baselines && state.cplan_file_baselines[nextStepNum])
    ? state.cplan_file_baselines[nextStepNum]
    : snapshotStepTargetFiles(entry.workspaceRoot, stepOps);
  const stepScopeBaseline = snapshotWorkspaceCodeStatus(entry.workspaceRoot);

  backupStepTargetFiles(entry.workspaceRoot, nextStepNum, stepOps, state.plan && state.plan.compiled_patches, { laneId: entry.laneId });
  const approveWaveNum = (state.plan && Number(state.plan.wave_num)) || (state.wave_program && Number(state.wave_program.active_wave)) || 1;
  try {
    const snapTargets = extractStepTargetRelPaths(stepOps, state.plan && state.plan.compiled_patches, nextStepNum);
    pgDb.captureStepSnapshotsToSqlite(entry.workspaceRoot, nextStepNum, snapTargets, { preserveExisting: true, waveNum: approveWaveNum, laneId: entry.laneId });
  } catch (err) { void err; }

  let patchNotice = '';
  if (!state.auto_applied_patches || typeof state.auto_applied_patches !== 'object') state.auto_applied_patches = {};
  const existingAutoMeta = state.auto_applied_patches[nextStepNum] || { appliedKeys: [], appliedOpIds: [] };
  if (args.apply_compiled_patches !== false && state.plan && Array.isArray(state.plan.compiled_patches) && state.plan.compiled_patches.length > 0) {
    if (state.plan.compiled_patches.some(p => p.stepNum === nextStepNum)) {
      const pRes = applyCompiledPatches(state.plan.compiled_patches, entry.workspaceRoot, nextStepNum, {
        alreadyAppliedKeys: existingAutoMeta.appliedKeys || []
      });
      if (!pRes.ok) {
        return { errorResult: { isError: true, content: [{ type: 'text', text: `[BLOCKED] **BLOCKED_BY_PATCH_APPLICATION_FAILURE**: ${pRes.error}\n*Remediation*: Compiled patches are cached immutably in plans.db; do not edit plan.md on Stage-2 model. Switch to Stage-1 planner and re-lock via planning_cplan.` }] } };
      }
      invalidateTreeHashCache(entry.workspaceRoot);
      if (pRes.applied > 0) {
        existingAutoMeta.appliedKeys = Array.from(new Set([...(existingAutoMeta.appliedKeys || []), ...(pRes.appliedKeys || [])]));
        existingAutoMeta.appliedOpIds = Array.from(new Set([...(existingAutoMeta.appliedOpIds || []), ...(pRes.appliedOpIds || [])]));
        state.auto_applied_patches[nextStepNum] = existingAutoMeta;
        patchNotice = `\n- Applied Pre-Compiled Patches: ${pRes.applied} slice(s)`;
      }
    }
  }
  return { stepOps, prePatchBaseline, stepScopeBaseline, approveWaveNum, patchNotice, existingAutoMeta };
}

function commitStage2UnlockState(args, entry, state, tPath, ctx) {
  if (ctx.refreshedStage2TreeHash !== null) state.working_tree_hash = ctx.refreshedStage2TreeHash;
  state.last_approval_step_index = ctx.nextApprovalStepIndex;
  state.last_approval_transcript_path = tPath || null;
  let approvalByteOffset = 0;
  let approvalTailFp = null;
  if (tPath && fs.existsSync(tPath)) {
    try {
      const st = fs.statSync(tPath);
      approvalByteOffset = st.size;
      if (st.size > 0) {
        const fpLen = Math.min(64, st.size);
        const fpFd = fs.openSync(tPath, 'r');
        try {
          const fpBuf = Buffer.allocUnsafe(fpLen);
          fs.readSync(fpFd, fpBuf, 0, fpLen, st.size - fpLen);
          approvalTailFp = fpBuf.toString('base64');
        } finally {
          try { fs.closeSync(fpFd); } catch (closeErr) { void closeErr; }
        }
      }
    } catch (statErr) {
      void statErr;
      approvalByteOffset = 0;
      approvalTailFp = null;
    }
  }
  state.last_approval_byte_offset = approvalByteOffset;
  state.last_approval_tail_fingerprint = approvalTailFp;
  const approveIncomingConvId = resolveIncomingConversationId(args, '', tPath) ||
    extractConversationIdFromBrainPath(state && state.plan && state.plan.plan_path);
  if (approveIncomingConvId) {
    if (!state.origin_conversation_id) {
      state.origin_conversation_id = state.owner_conversation_id ||
        extractConversationIdFromBrainPath(state && state.plan && state.plan.plan_path) ||
        approveIncomingConvId;
    }
    state.owner_conversation_id = approveIncomingConvId;
  }
  state.lane_id = entry.laneId;
  state.lane_status = 'ACTIVE';
  state.leased_files = ctx.approveLaneTargets;
  if (approveIncomingConvId && pgDb && typeof pgDb.bindConversationToLaneInSqlite === 'function') {
    try { pgDb.bindConversationToLaneInSqlite(approveIncomingConvId, entry.workspaceRoot, entry.laneId); } catch (err) { void err; }
  }
  state.stage = 'STAGE_2_EXECUTION';
  if (ctx.isLeaseExpiredRenewal || state.lease_expired_at) {
    delete state.lease_expired_at;
  }
  setWorkflowPhase(state, 'EXECUTING');
  state.execution_mode = ctx.mode;
  state.allowed_steps = ctx.allowedSteps;
  state.executed_steps = 0;
  state.next_step = ctx.hasNextPlannedStep ? ctx.nextStepNum : null;
  state.next_step_model = ctx.nextStepTier;
  state.bypass_compaction_barrier = Boolean(args.bypass_compaction_barrier);
  if (ctx.telemetry && ctx.telemetry.modelFamily && ctx.telemetry.modelFamily !== 'unknown') {
    state.approved_executor_model = ctx.telemetry;
  }
  state.approval = { confirmation: ctx.confirmation, mode: ctx.mode, approved_at: new Date().toISOString() };
  state.stage2_unlocked_at = state.approval.approved_at;
  if (!state.step_file_baselines) state.step_file_baselines = {};
  state.step_file_baselines[ctx.nextStepNum] = ctx.prePatchBaseline;
  if (!state.step_scope_baselines) state.step_scope_baselines = {};
  state.step_scope_baselines[ctx.nextStepNum] = ctx.stepScopeBaseline;
  saveWorkspaceState(entry);
  safeRecordAuditEvent(entry.workspaceRoot, {
    eventType: 'APPROVE',
    actor: 'planning_approve_execution',
    waveNum: ctx.approveWaveNum,
    stepNum: ctx.nextStepNum,
    payload: { mode: ctx.mode, allowed_steps: ctx.allowedSteps === Infinity ? 'ALL' : ctx.allowedSteps, confirmation: ctx.confirmation }
  }, entry.laneId);
}

function buildNextStepPreloadSection(entry, state, ctx) {
  const { stepOps, nextStepNum, existingAutoMeta, activeProfile, approveTargetTier, eofEscapeHatchAllowed } = ctx;
  const stepPatchesMeta = (state.plan && Array.isArray(state.plan.compiled_patches))
    ? state.plan.compiled_patches.filter(p => p.stepNum === nextStepNum)
    : [];
  const { remainingOps: remStepOps, dedupBanner } = deduplicateStepOpsWithAutoApplied(stepOps, existingAutoMeta.appliedOpIds || [], stepPatchesMeta);
  const dedupLine = dedupBanner ? `\n${dedupBanner}` : '';
  const allOpsAutoApplied = Boolean(stepOps.length > 0 && remStepOps.length === 0 && (existingAutoMeta.appliedOpIds || []).length > 0);
  const allOpsLine = allOpsAutoApplied ? `\n[ALL_OPS_AUTO_APPLIED | CALL_STEP_COMPLETE_DIRECTLY]` : '';
  const opsBlock = remStepOps.length > 0 ? `\n[STEP_${nextStepNum}_OPS]:\n` + remStepOps.join('\n') : '';
  if (!(entry.sentSliceHashes instanceof Set)) entry.sentSliceHashes = new Set();
  const opLineRanges = buildDeclaredStepOpLineRanges(state.plan, nextStepNum, existingAutoMeta.appliedOpIds || []);
  const stepDirectiveBlock = formatStepDirectiveBlock(state.plan, nextStepNum);
  const isNeonExecStep = (activeProfile === 'neon_high' || approveTargetTier === 'NEON_HIGH');
  const contractTag = isNeonExecStep
    ? `\n[NEON_ANTI_EOF_CONTRACT: <=2ed/turn|<=3Kout|<<<REPLACE|!PROSE|RECEIPT<=8L]${eofEscapeHatchAllowed ? '\n[EOF_ESCAPE_HATCH: Helium fallback >=2 EOF]' : ''}`
    : '\n[HELIUM_EXECUTION_CONTRACT: !SUB_PRO|!PROSE|RECEIPT<=8L]';
  const encContext = queryEncyclopediaPreFlight(state.active_feature, state.plan && state.plan.steps, entry.workspaceRoot);
  const step1MicroBanner = resolveStepMicroBanner(entry.workspaceRoot, nextStepNum, state);
  return { remStepOps, dedupLine, allOpsAutoApplied, allOpsLine, opsBlock, opLineRanges, stepDirectiveBlock, contractTag, encContext, step1MicroBanner };
}

function buildStage2UnlockResponse(args, entry, state, ctx) {
  const pre = buildNextStepPreloadSection(entry, state, ctx);
  const rawApprovePlanPath = state.plan && typeof state.plan.plan_path === 'string' ? state.plan.plan_path.trim() : '';
  const resolvedApprovePlanPath = (rawApprovePlanPath && !/^sqlite:\/\//i.test(rawApprovePlanPath))
    ? resolvePlanDiskPath(rawApprovePlanPath, entry.workspaceRoot)
    : '';
  const planFileLine = (resolvedApprovePlanPath && /\.md$/i.test(resolvedApprovePlanPath) && fs.existsSync(resolvedApprovePlanPath) && fs.statSync(resolvedApprovePlanPath).isFile())
    ? `\n[PLAN_FILE: ${resolvedApprovePlanPath}]`
    : '';
  const approveLaneBanner = `\n${formatLaneSummaryLine(entry.workspaceRoot, entry.laneId).line}`;
  const preCacheIntactLine = (pre.remStepOps.length > 0 && pre.stepDirectiveBlock) ? '\n[PRE_CACHE_INTACT: DO_NOT_REREAD_PLAN_MD]' : '';
  let stepTitlesLine = '';
  if (Array.isArray(ctx.plannedSteps) && ctx.plannedSteps.length > 1) {
    const parts = ctx.plannedSteps.map((rawStep, i) => {
      const raw = String(rawStep || '').replace(/\s+/g, ' ').trim();
      const sumM = raw.match(/\b(?:SUMMARY|TITLE):\s*([^|\]]+)/i);
      const body = (sumM ? sumM[1] : raw.replace(/^\[STEP_\d+[^|\]]*\|?\s*/i, '').replace(/\[[^\]]*\]/g, '').replace(/\]$/g, '')).replace(/\s+/g, ' ').trim();
      return `S${i + 1}:${body.length > 48 ? `${body.slice(0, 45).trim()}...` : (body || 'step')}`;
    });
    const maxInner = 320 - '[STEP_TITLES: ]'.length;
    let joined = parts.join(' | ');
    if (joined.length > maxInner) joined = `${joined.slice(0, Math.max(0, maxInner - 3)).trimEnd()}...`;
    stepTitlesLine = `\n[STEP_TITLES: ${joined}]`;
  }
  const autoVerifyCue = '\n[AUTO_VERIFY_CUE: Let planning_step_complete(auto_verify:true) run VERIFY_k directly; skip manual pre-runs unless debugging.]';
  const approveHeaderBase = `[OK] **EXECUTION GATE UNLOCKED** | STAGE_2_EXECUTION | ${ctx.mode} (${ctx.allowedSteps === Infinity ? 'ALL' : ctx.allowedSteps}) | CMD="${ctx.confirmation}"${ctx.clampedSprintBanner || ''}${approveLaneBanner}${planFileLine}${ctx.patchNotice}${pre.dedupLine}${pre.allOpsLine}${stepTitlesLine}${preCacheIntactLine}${autoVerifyCue}${pre.opsBlock}`;
  const approveTailBase = `${pre.stepDirectiveBlock}${pre.step1MicroBanner}${pre.encContext}${pre.contractTag}`;
  const headroom = 8192 - Buffer.byteLength(approveHeaderBase + approveTailBase, 'utf8') - 64;
  const preCachedTargets = headroom >= 1024
    ? preLoadDiskTargets(pre.remStepOps, entry.workspaceRoot, ctx.activeProfile || 'helium', {
      includeNextContext: args.include_next_context !== false, maxBytes: Math.min(7168, headroom),
      sentSliceHashes: entry.sentSliceHashes, sliceCacheAdapter: createSliceCacheAdapter(entry.workspaceRoot, state), opLineRanges: pre.opLineRanges
    })
    : '';
  const sliceReadyLine = (preCachedTargets && !pre.allOpsAutoApplied) ? '\n[SLICE_READY: USE_TARGET_SLICE_FIRST]' : '';
  let out = `${approveHeaderBase}${preCachedTargets}${sliceReadyLine}${approveTailBase}`;
  if (Buffer.byteLength(out, 'utf8') > 8192) out = `${approveHeaderBase}${preCachedTargets}${sliceReadyLine}${pre.stepDirectiveBlock}${pre.step1MicroBanner}${pre.contractTag}`;
  if (Buffer.byteLength(out, 'utf8') > 8192 && sliceReadyLine) out = `${approveHeaderBase}${preCachedTargets}${pre.stepDirectiveBlock}${pre.step1MicroBanner}${pre.contractTag}`;
  if (Buffer.byteLength(out, 'utf8') > 8192) out = `${approveHeaderBase}${pre.stepDirectiveBlock}${pre.step1MicroBanner}${pre.contractTag}`;
  if (Buffer.byteLength(out, 'utf8') > 8192 && stepTitlesLine) out = out.replace(stepTitlesLine, '');
  if (Buffer.byteLength(out, 'utf8') > 8192) out = out.replace('\n[PRE_CACHE_INTACT: DO_NOT_REREAD_PLAN_MD]', '');
  if (Buffer.byteLength(out, 'utf8') > 8192) {
    const suffix = '\n[APPROVE_OUTPUT_CAPPED: <=8192B]';
    out = Buffer.from(out, 'utf8').subarray(0, Math.max(0, 8192 - Buffer.byteLength(suffix, 'utf8'))).toString('utf8').replace(/\uFFFD+$/, '') + suffix;
  }
  return { content: [{ type: 'text', text: out }] };
}

function handleApproveExecution(args, entry, state, deps = {}) {
  const approveTrigBlock = assertKernelTriggersIntact(entry.workspaceRoot);
  if (approveTrigBlock) return approveTrigBlock;
  const tPath = resolveLiveOrExplicitTranscript(args, entry.workspaceRoot, state && state.plan && state.plan.plan_path);
  const fpRes = tryHandleApproveFastPath(args, entry, state, tPath, deps);
  if (fpRes.handled) return fpRes.result;
  const entryCtx = validateApproveEntryAndTripwire(args, state);
  if (entryCtx.errorResult) return entryCtx.errorResult;
  const gateCtx = validateApproveModelAndLeaseGates(args, entry, state, tPath, entryCtx);
  if (gateCtx.errorResult) return gateCtx.errorResult;
  const modeCtx = parseApproveExecutionMode(entryCtx.rawConfirmation, entryCtx.confirmation, entryCtx.plannedSteps, entryCtx.completedCount);
  if (modeCtx.errorResult) return modeCtx.errorResult;
  const batchCtx = validateApproveBatchModelsAndNonce(args, state, tPath, { ...entryCtx, ...gateCtx, ...modeCtx });
  if (batchCtx.errorResult) return batchCtx.errorResult;
  const patchCtx = applyStepCompiledPatchesBeforeUnlock(args, entry, state, entryCtx.nextStepNum);
  if (patchCtx.errorResult) return patchCtx.errorResult;
  const fullCtx = { ...entryCtx, ...gateCtx, ...modeCtx, ...batchCtx, ...patchCtx };
  commitStage2UnlockState(args, entry, state, tPath, fullCtx);
  return buildStage2UnlockResponse(args, entry, state, fullCtx);
}

module.exports = {
  handleApproveExecution
};
