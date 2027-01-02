'use strict';

/**
 * planning-guard v7.0.1 - CPLAN Wave Program Sync & Locked State Commit (pg_cplan_wave_state.js)
 * Architecture: Flat 185-File Acyclic DAG (imports strictly Node builtins, ./pg_state, ./pg_compiler, ./pg_db, ./pg_cplan_norm)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  SERVER_VERSION,
  assertPlanArtifactPathAllowed,
  initSprintManifest,
  normFsKey,
  readSprintManifest,
  resolveProgramPaths,
  resolveProgramsBaseDir,
  snapshotRootEntries,
  syncWaveProgramState,
  writeProgramMasterMarkdown,
  writeSprintManifest
} = require('./pg_state');
const { parsePostCheckDirective } = require('./pg_compiler');
const pgDb = require('./pg_db');
const { mergeStepDepsPayload } = require('./pg_cplan_norm');

function parseWaveMetaDirectives(planDiskText, effectiveArgs, state) {
  const txt = String(planDiskText || '');
  const waveMatch = txt.match(/\[(?:META:[^\]]*\bWAVE(?:_NUM)?\s*:=\s*|WAVE\s*:\s*W?)(\d+)/i);
  const parsedMetaWave = waveMatch ? parseInt(waveMatch[1], 10) : null;
  const slugMatch = txt.match(/\[META:[^\]]*\bPROGRAM_SLUG\s*:=\s*([^|\]]+)/i);
  const parsedMetaProgramSlug = slugMatch && slugMatch[1] ? String(slugMatch[1]).trim() : '';
  const mdMatch = txt.match(/\[META:[^\]]*\bPROGRAM_MD\s*:=\s*([^|\]]+)/i);
  const parsedMetaProgramMd = mdMatch && mdMatch[1] ? String(mdMatch[1]).trim() : '';
  const explicitProgSlug = (effectiveArgs.program_slug && String(effectiveArgs.program_slug).trim())
    ? String(effectiveArgs.program_slug).trim() : parsedMetaProgramSlug;
  const explicitProgMd = (effectiveArgs.program_md_path && String(effectiveArgs.program_md_path).trim())
    ? String(effectiveArgs.program_md_path).trim() : parsedMetaProgramMd;
  const cplanWaveNum = (effectiveArgs.wave_num !== undefined && effectiveArgs.wave_num !== null)
    ? Math.max(1, parseInt(effectiveArgs.wave_num, 10) || 1)
    : (Number.isFinite(parsedMetaWave) && parsedMetaWave >= 1
      ? parsedMetaWave
      : ((state.wave_program && Number(state.wave_program.active_wave)) || null));
  const priorStateWaves = state.wave_program && Array.isArray(state.wave_program.waves) ? state.wave_program.waves : [];
  const allPriorPassed = priorStateWaves.length > 0 && priorStateWaves.every(w => String(w && w.status || '').toUpperCase() === 'XPLAN_PASSED');
  const shouldResetWaves = Boolean(effectiveArgs.reset_waves === true || (effectiveArgs.wave_queue !== undefined && allPriorPassed));
  const hasWaveDirective = Boolean(
    effectiveArgs.wave_queue !== undefined || effectiveArgs.wave_num !== undefined ||
    parsedMetaWave !== null || explicitProgSlug || explicitProgMd ||
    /\[WAVE_PROGRAM\s*:/i.test(txt) || priorStateWaves.length > 0
  );
  return { explicitProgSlug, explicitProgMd, cplanWaveNum, shouldResetWaves, hasWaveDirective };
}

function syncCplanWaveProgram(state, entry, ctx) {
  const {
    effectiveAffectedFiles, cplanBaselines, setWorkflowPhase,
    planDiskText, effectiveArgs, featureTitle, planPath, planNonce,
    incomingConvId, harvestedFiles
  } = ctx;
  entry.sentSliceHashes = new Set();
  try { pgDb.clearSliceCacheInSqlite(entry.workspaceRoot, { laneId: entry.laneId }); } catch (err) { void err; }
  delete state._skipLaneHeartbeat;
  state.lane_id = entry.laneId;
  state.lane_status = 'ACTIVE';
  state.leased_files = effectiveAffectedFiles;
  state.cplan_revision_count = (state.cplan_revision_count || 0) + 1;
  state.cplan_file_baselines = cplanBaselines;
  state.cplan_root_entries = snapshotRootEntries(entry.workspaceRoot);
  state.stage = 'AWAITING_APPROVAL';
  setWorkflowPhase(state, 'PLAN_LOCKED');
  state.ccplan_passed_nonce = null;
  state.auto_ccplan_blockers = [];
  state.xplan_verdict = null;

  const meta = parseWaveMetaDirectives(planDiskText, effectiveArgs, state);
  if (meta.shouldResetWaves) state.wave_program = null;
  if (meta.hasWaveDirective) {
    const priorSlug = (!meta.shouldResetWaves && state.wave_program && state.wave_program.program_slug) || '';
    const priorMd = (!meta.shouldResetWaves && state.wave_program && state.wave_program.program_md_path) || '';
    const resolvedProgPaths = resolveProgramPaths(entry.workspaceRoot, {
      laneId: entry.laneId,
      programSlug: meta.explicitProgSlug || priorSlug || featureTitle,
      programMdPath: meta.explicitProgMd || priorMd || undefined,
      feature: featureTitle
    });
    const targetWaveForFile = meta.cplanWaveNum || ((state.wave_program && Number(state.wave_program.active_wave)) || 1);
    const targetWaveMdPath = resolvedProgPaths.waveMdPath(targetWaveForFile);
    const progBaseDir = resolveProgramsBaseDir({});
    const progOpts = progBaseDir ? { extraRoots: [progBaseDir] } : {};
    const waveChk = targetWaveMdPath ? assertPlanArtifactPathAllowed(targetWaveMdPath, entry.workspaceRoot, progOpts) : { ok: false };
    const safeWavePath = waveChk.ok ? waveChk.canonicalPath : '';
    if (safeWavePath && planDiskText && String(planDiskText).trim()) {
      const tmpWavePath = `${safeWavePath}.tmp.${process.pid}.${Date.now()}`;
      try {
        fs.mkdirSync(path.dirname(safeWavePath), { recursive: true });
        const planChk = (planPath && !/^sqlite:\/\//i.test(String(planPath))) ? assertPlanArtifactPathAllowed(String(planPath), entry.workspaceRoot, progOpts) : null;
        const samePath = Boolean(planChk && planChk.ok && normFsKey(planChk.canonicalPath) === normFsKey(safeWavePath));
        if (!samePath) {
          fs.writeFileSync(tmpWavePath, String(planDiskText), 'utf8');
          fs.renameSync(tmpWavePath, safeWavePath);
        }
      } catch (waveWriteErr) {
        try { if (fs.existsSync(tmpWavePath)) fs.unlinkSync(tmpWavePath); } catch (unlinkErr) { void unlinkErr; }
        void waveWriteErr;
      }
    }
    const syncedWp = syncWaveProgramState(state, {
      planContent: planDiskText, waveQueue: effectiveArgs.wave_queue, waveNum: meta.cplanWaveNum,
      status: 'ACTIVE', feature: featureTitle, planPath, planNonce,
      programSlug: resolvedProgPaths.slug, programMdPath: resolvedProgPaths.programMdPath,
      programDir: resolvedProgPaths.programDir, waveMdPath: safeWavePath || undefined,
      conversationId: incomingConvId || undefined, mutatedFiles: harvestedFiles
    });
    if (syncedWp && syncedWp.program_md_path) {
      writeProgramMasterMarkdown(syncedWp.program_md_path, {
        title: featureTitle, program_slug: syncedWp.program_slug, workspace_root: entry.workspaceRoot,
        active_wave: syncedWp.active_wave, total_waves: syncedWp.waves.length, waves: syncedWp.waves, updated_at: syncedWp.updated_at
      });
    }
  }
  return {
    activeWaveNumForPlan: (state.wave_program && Number(state.wave_program.active_wave)) || meta.cplanWaveNum || 1,
    shouldResetWaves: meta.shouldResetWaves
  };
}

function formatAutoCcplanBanner(autoVer, state, planNonce, setWorkflowPhase) {
  if (!autoVer) return '';
  const receiptLine = autoVer.preflightReceiptAnir ? `\n${autoVer.preflightReceiptAnir}` : '';
  const exemptionLine = (Array.isArray(autoVer.exemptions) && autoVer.exemptions.length > 0)
    ? `\n[EXEMPTIONS_ACTIVE: ${autoVer.exemptions.join(' | ')}]` : '';
  const autoWarnLines = (Array.isArray(autoVer.warnings) && autoVer.warnings.length > 0)
    ? '\n' + autoVer.warnings.map(w => `[VERIFY_WARNING: ${w}]`).join('\n') : '';
  if (autoVer.ok) {
    setWorkflowPhase(state, 'CCPLAN_PASSED');
    state.ccplan_passed_nonce = planNonce;
    state.auto_ccplan_blockers = [];
    return `\n${autoVer.summaryAnir}${receiptLine}${exemptionLine}${autoWarnLines}\n[AUTO_CCPLAN: PROMOTED -> CCPLAN_PASSED | READY_CMD: sprint]`;
  }
  state.auto_ccplan_blockers = Array.isArray(autoVer.blockers) && autoVer.blockers.length > 0
    ? autoVer.blockers.slice(0, 12) : ['VERIFY_BLUEPRINT_FAILED'];
  const inlineBlockers = (Array.isArray(autoVer.blockersAnir) && autoVer.blockersAnir.length > 0)
    ? '\n' + autoVer.blockersAnir.join('\n')
    : (Array.isArray(autoVer.blockers) && autoVer.blockers.length > 0
      ? '\n' + autoVer.blockers.slice(0, 12).map((b, idx) => `[BLOCKER_${idx + 1}: ${String(b || '').replace(/\s+/g, ' ').trim().slice(0, 220)}]`).join('\n')
      : '');
  return `\n${autoVer.summaryAnir}${receiptLine}${exemptionLine}${inlineBlockers}${autoWarnLines}`;
}

function mergeAndSortCompiledPatches(preflight, normalisedIrOpsInput, workspaceRoot) {
  const compiledPatchesMerged = (preflight.anir && Array.isArray(preflight.anir.patches))
    ? preflight.anir.patches.slice() : [];
  if (normalisedIrOpsInput.length > 0) {
    const existingKeys = new Set(compiledPatchesMerged.map(p => `${p.stepNum}:${String(p.opId || '').toUpperCase()}:${String(p.relFile || '').toLowerCase()}`));
    const stepSeqCounters = new Map();
    for (const op of normalisedIrOpsInput) {
      if (!op || typeof op !== 'object') continue;
      const sNum = Math.max(1, parseInt(String(op.step ?? op.stepNum ?? op.step_num ?? 1).replace(/^S/i, ''), 10) || 1);
      const nextIdx = (stepSeqCounters.get(sNum) || 0) + 1;
      stepSeqCounters.set(sNum, nextIdx);
      const verb = String(op.verb || 'EDIT').toUpperCase();
      if ((verb !== 'CREATE' && verb !== 'WRITE') || typeof op.content !== 'string') continue;
      const relFile = String(op.file || op.targetFile || op.target_file || '').trim().replace(/\\/g, '/');
      if (!relFile) continue;
      const seqRaw = String(op.seq || op.opCode || op.op_code || `${sNum}.${nextIdx}`).replace(/^OP_/i, '').trim();
      const opId = `OP_${seqRaw.includes('.') ? seqRaw : `${sNum}.${seqRaw}`}`;
      const pKey = `${sNum}:${opId.toUpperCase()}:${relFile.toLowerCase()}`;
      if (existingKeys.has(pKey)) continue;
      existingKeys.add(pKey);
      compiledPatchesMerged.push({
        stepNum: sNum, opId, verb, mode: verb, relFile,
        fullPath: path.resolve(workspaceRoot, relFile),
        content: op.content, targetSlice: '', replacement: op.content
      });
    }
  }
  if (compiledPatchesMerged.length > 1) {
    const parseOpSeq = (opId, stepNum) => {
      const m = String(opId || '').match(/(\d+(?:\.\d+)*)/);
      return m ? m[1].split('.').map(n => parseInt(n, 10) || 0) : [Number(stepNum) || 0, Number.MAX_SAFE_INTEGER];
    };
    const indexed = compiledPatchesMerged.map((p, idx) => ({ p, idx, seq: parseOpSeq(p && p.opId, p && p.stepNum) }));
    indexed.sort((a, b) => {
      const sDiff = (Number(a.p && a.p.stepNum) || 0) - (Number(b.p && b.p.stepNum) || 0);
      if (sDiff !== 0) return sDiff;
      const maxLen = Math.max(a.seq.length, b.seq.length);
      for (let i = 0; i < maxLen; i++) {
        const av = i < a.seq.length ? a.seq[i] : -1;
        const bv = i < b.seq.length ? b.seq[i] : -1;
        if (av !== bv) return av - bv;
      }
      return a.idx - b.idx;
    });
    return indexed.map(item => item.p);
  }
  return compiledPatchesMerged;
}

function buildMergedStepPostChecks(preflight, hasAnyStructuredStep, structuredStepsInput) {
  const merged = { ...(preflight.anir ? (preflight.anir.stepPostChecks || {}) : {}) };
  if (!hasAnyStructuredStep) return merged;
  for (let si = 0; si < structuredStepsInput.length; si++) {
    const stCfg = structuredStepsInput[si];
    if (!stCfg || typeof stCfg !== 'object') continue;
    const explicitNum = parseInt(stCfg.step ?? stCfg.step_num ?? stCfg.stepNum, 10);
    const sNum = (Number.isFinite(explicitNum) && explicitNum >= 1) ? explicitNum : (si + 1);
    const rawPc = stCfg.post_check ?? stCfg.postCheck ?? stCfg.post_checks ?? stCfg.postChecks;
    if (rawPc && (!Array.isArray(merged[sNum]) || merged[sNum].length === 0)) {
      const pcItems = Array.isArray(rawPc) ? rawPc : [rawPc];
      const parsed = pcItems.map(item => (item && typeof item === 'object' && item.kind) ? item : parsePostCheckDirective(String(item || ''), sNum)).filter(Boolean);
      if (parsed.length > 0) merged[sNum] = parsed;
    }
  }
  return merged;
}

function reanchorOrInitSprintManifest(entry, state, isSameFeatureRefinement) {
  const existing = isSameFeatureRefinement ? readSprintManifest(entry.workspaceRoot, { laneId: entry.laneId }) : null;
  if (!existing) {
    initSprintManifest(entry.workspaceRoot, state, { laneId: entry.laneId });
    return;
  }
  writeSprintManifest(entry.workspaceRoot, {
    ...existing, version: SERVER_VERSION, lane_id: entry.laneId,
    workspace_root: path.resolve(entry.workspaceRoot || '.'),
    feature: state.active_feature || existing.feature || 'Untitled',
    plan_path: (state.plan && state.plan.plan_path) || existing.plan_path || null,
    plan_nonce: state.plan_nonce || existing.plan_nonce || null,
    executor_profile: (state.plan && state.plan.executor_profile) || existing.executor_profile || 'helium',
    total_steps: (state.plan && Array.isArray(state.plan.steps)) ? state.plan.steps.length : (existing.total_steps || 0),
    updated_at: new Date().toISOString(),
    steps: Array.isArray(existing.steps) ? existing.steps : [],
    mutated_files: Array.isArray(existing.mutated_files) ? existing.mutated_files : [],
    receipts: Array.isArray(existing.receipts) ? existing.receipts : [],
    rollbacks: Number(existing.rollbacks || 0), failures: Number(existing.failures || 0),
    assertions_passed: Number(existing.assertions_passed || 0),
    hygiene_checks_passed: Number(existing.hygiene_checks_passed || 0),
    sweep_checks_passed: Number(existing.sweep_checks_passed || 0)
  }, { laneId: entry.laneId });
}

function commitLockedCplanState(ctx) {
  const {
    entry, state, effectiveArgs, featureTitle, planPath, planDiskText, planNonce,
    profile, steps, modelPhases, nextStepIdx, nextStepTier, activeWaveNumForPlan,
    initialTreeHash, preflight, normalisedIrOpsInput, hasAnyStructuredStep,
    structuredStepsInput, effectiveWsDefaults, inMemoryCompiledMd,
    incomingConvId, isSameFeatureRefinement, pendingPlanDiskWrite, deps
  } = ctx;
  if (pendingPlanDiskWrite) {
    const progBaseDir = resolveProgramsBaseDir({});
    const pendingChk = assertPlanArtifactPathAllowed(String(pendingPlanDiskWrite.path || ''), entry.workspaceRoot, progBaseDir ? { extraRoots: [progBaseDir] } : {});
    if (!pendingChk.ok) throw new Error(pendingChk.error);
    fs.mkdirSync(path.dirname(pendingChk.canonicalPath), { recursive: true });
    fs.writeFileSync(pendingChk.canonicalPath, pendingPlanDiskWrite.content, 'utf-8');
  }
  const collM = String(planDiskText || '').match(/\[META:[^\]]*\bCOLLECTION\s*:=\s*([^|\]]+)/i);
  const parsedMetaCollection = collM ? String(collM[1]).trim() : '';
  const resolvedCollection = (effectiveArgs.collection && String(effectiveArgs.collection).trim())
    ? String(effectiveArgs.collection).trim()
    : (parsedMetaCollection || (isSameFeatureRefinement && state.plan && state.plan.collection ? String(state.plan.collection).trim() : null));
  const compiledPatchesMerged = mergeAndSortCompiledPatches(preflight, normalisedIrOpsInput, entry.workspaceRoot);
  const mergedStepPostChecks = buildMergedStepPostChecks(preflight, hasAnyStructuredStep, structuredStepsInput);
  const planBytes = Buffer.byteLength(planDiskText || '', 'utf8');
  deps.ensureKpiTelemetryState(state).plan_bytes = planBytes;
  state.last_approval_byte_offset = 0;
  state.last_approval_transcript_path = null;
  state.last_approval_tail_fingerprint = null;
  state.active_feature = featureTitle;
  state.active_collection = resolvedCollection || null;
  state.owner_conversation_id = incomingConvId || null;
  state.origin_conversation_id = (isSameFeatureRefinement && state.origin_conversation_id)
    ? state.origin_conversation_id : (incomingConvId || state.origin_conversation_id || null);
  state.plan_nonce = planNonce;
  state.next_step = nextStepIdx;
  state.next_step_model = nextStepTier;
  state.last_authorised_profile = profile;
  state.plan = {
    plan_path: planPath, plan_bytes: planBytes,
    plan_version: preflight.anir ? (preflight.anir.planVersion || '4.0') : '4.0',
    wave_num: activeWaveNumForPlan, collection: resolvedCollection || null,
    steps, model_phases: modelPhases, plan_nonce: planNonce,
    working_tree_hash: null, executor_profile: profile,
    xplan_remediation: effectiveArgs.xplan_remediation === true,
    verify_cmd: preflight.anir ? preflight.anir.verifyCmd : null,
    verify_cmd_by_step: preflight.anir ? (preflight.anir.stepVerifyCmds || {}) : {},
    step_cmds: preflight.anir ? (preflight.anir.stepCmds || {}) : {},
    step_contracts: preflight.anir ? (preflight.anir.stepContracts || {}) : {},
    step_asserts: preflight.anir ? (preflight.anir.stepAsserts || {}) : {},
    step_machine_asserts: preflight.anir ? (preflight.anir.stepMachineAsserts || {}) : {},
    step_probes: preflight.anir ? (preflight.anir.stepProbes || {}) : {},
    step_hygiene: preflight.anir ? (preflight.anir.stepHygiene || {}) : {},
    step_sweeps: preflight.anir ? (preflight.anir.stepSweeps || {}) : {},
    step_post_checks: mergedStepPostChecks,
    step_no_collisions: preflight.anir ? (preflight.anir.stepNoCollisions || {}) : {},
    step_fast_verify: preflight.anir ? (preflight.anir.stepFastVerify || {}) : {},
    step_complete_flags: preflight.anir ? (preflight.anir.stepCompleteFlags || {}) : {},
    workspace_defaults: effectiveWsDefaults || undefined,
    compiled_patches: compiledPatchesMerged,
    compiled_anir_md: inMemoryCompiledMd || undefined,
    anir_ops_by_step: preflight.anir ? preflight.anir.stepOps : {},
    structured_steps: hasAnyStructuredStep ? structuredStepsInput : undefined,
    step_deps: mergeStepDepsPayload(null, effectiveArgs.step_deps) || (preflight.anir ? (preflight.anir.stepDeps || {}) : {}),
    ir_ops: Array.isArray(effectiveArgs.ir_ops) ? effectiveArgs.ir_ops : undefined,
    created_at: new Date().toISOString()
  };
  const cplanLaneTargets = deps.collectStateTargetFiles(state, entry.workspaceRoot);
  const laneInitialTreeHash = (initialTreeHash !== 'untracked')
    ? deps.computeLaneAwareTreeHash(entry.workspaceRoot, cplanLaneTargets).currHash
    : initialTreeHash;
  state.working_tree_hash = laneInitialTreeHash;
  state.plan.working_tree_hash = laneInitialTreeHash;
  delete state.lease_expired_at;
  reanchorOrInitSprintManifest(entry, state, isSameFeatureRefinement);
  if (incomingConvId && pgDb && typeof pgDb.bindConversationToLaneInSqlite === 'function') {
    try { pgDb.bindConversationToLaneInSqlite(incomingConvId, entry.workspaceRoot, entry.laneId); } catch (err) { void err; }
  }
  deps.saveWorkspaceState(entry);
  return { laneInitialTreeHash, resolvedCollection, planBytes };
}

module.exports = {
  syncCplanWaveProgram,
  formatAutoCcplanBanner,
  mergeAndSortCompiledPatches,
  commitLockedCplanState
};
