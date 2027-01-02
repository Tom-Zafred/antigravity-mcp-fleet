'use strict';

/**
 * planning-guard v7.0.1 - L3 Status Turn-1 Dedup, Memoisation & Renderer (pg_handler_status_render.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:fs, node:path, ./pg_state, ./pg_telemetry, ./pg_db, ./pg_handler_lanes)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  MODEL_TIER_DROPDOWN_MAP,
  computeLanePartitionKey,
  formatWaveQueueAnir
} = require('./pg_state');
const {
  CROSS_MODEL_HANDOFF_BYTES,
  detectModelTelemetryFromTranscript,
  formatOperatorOptionsFooter,
  resolveLiveOrExplicitTranscript,
  scanTranscriptBloatTelemetry
} = require('./pg_telemetry');
const pgDb = require('./pg_db');
const { formatLaneSummaryLine } = require('./pg_handler_lanes');

function computeEffectivePhase(state) {
  if (state.workflow_phase) return state.workflow_phase;
  if (state.stage === 'STAGE_2_EXECUTION') return 'EXECUTING';
  if (state.stage === 'AWAITING_APPROVAL') {
    return (state.ccplan_passed_nonce && state.ccplan_passed_nonce === state.plan_nonce) ? 'CCPLAN_PASSED' : 'PLAN_LOCKED';
  }
  return 'DISCUSSION';
}

function checkStatusTurn1DedupAndMemo(args, entry, state, ctx) {
  const { isVerbose, phaseMarked, telemetryAlerts, xplanVerdictArg, staleCheck, hasSchemaDrift } = ctx;
  const { summary: liveLanesSummary, line: liveLaneBanner } = formatLaneSummaryLine(
    entry.workspaceRoot,
    entry.laneId,
    entry,
    { laneStatus: state.lane_status, stage: state.stage, exactCount: true }
  );
  const liveLanesDigest = JSON.stringify({
    lane: entry.laneId,
    activeCount: liveLanesSummary.activeCount,
    lanes: (liveLanesSummary.lanes || []).map(l => [l.lane_id, l.stage, l.is_stale, l.updated_at])
  });
  const lanesDigestChanged = entry.memoizedLanesDigest !== liveLanesDigest;
  const bypassTurn1Dedup = Boolean(
    phaseMarked || telemetryAlerts || args.force === true || args.transcript_path || args.verify_blueprint ||
    args.log_defect || args.list_defects || args.verify_audit_chain || args.resolve_defect || args.resolve_defects ||
    args.probe_baseline || args.reset_waves || args.defects_observed || args.register_waves !== undefined ||
    args.compact === true || args.format === 'anir' || args.format === 'compact' ||
    xplanVerdictArg || staleCheck.stale || hasSchemaDrift
  );
  const bypassMemo = Boolean(bypassTurn1Dedup || lanesDigestChanged);
  if (!bypassTurn1Dedup && !isVerbose && args.force !== true && state && state.plan_nonce && state.stage) {
    try {
      const dedupTPath = resolveLiveOrExplicitTranscript(args, entry.workspaceRoot, state && state.plan && state.plan.plan_path);
      if (dedupTPath && fs.existsSync(dedupTPath)) {
        const tStat = fs.statSync(dedupTPath);
        const readSize = Math.min(tStat.size, 262144);
        if (readSize > 0) {
          const buf = Buffer.alloc(readSize);
          const fd = fs.openSync(dedupTPath, 'r');
          try {
            fs.readSync(fd, buf, 0, readSize, Math.max(0, tStat.size - readSize));
          } finally {
            try { fs.closeSync(fd); } catch (closeErr) { void closeErr; }
          }
          const tTail = buf.toString('utf8');
          const gateRx = /\[PG_GATE:[^\r\n\]]*\]/g;
          let gm;
          let matchedGateIdx = -1;
          while ((gm = gateRx.exec(tTail)) !== null) {
            const gStr = gm[0];
            const stM = gStr.match(/\bSTAGE\s*:?=\s*([A-Z0-9_]+)/i);
            const ncM = gStr.match(/\bNONCE\s*:?=\s*([a-f0-9]+)/i);
            if (stM && ncM && stM[1].toUpperCase() === String(state.stage).toUpperCase() && ncM[1].toLowerCase() === String(state.plan_nonce).toLowerCase()) {
              matchedGateIdx = gm.index + gStr.length;
            }
          }
          if (matchedGateIdx !== -1 && ((tTail.slice(matchedGateIdx).match(/"type"\s*:\s*"USER_INPUT"|"source"\s*:\s*"USER_EXPLICIT"/g) || []).length === 0)) {
            const compList = state.completed_steps || [];
            const doneCnt = compList.filter(s => s && s.status !== 'FAILED').length;
            const totCnt = Math.max(((state.plan && state.plan.steps) || []).length, compList.length);
            return {
              earlyResult: {
                content: [{
                  type: 'text',
                  text: `[PG_STATUS_DEDUP: TURN1_RESUME_ALREADY_HYDRATED | PHASE=${computeEffectivePhase(state)} | STAGE=${state.stage} | STEP=${doneCnt}/${totCnt} | NONCE=${state.plan_nonce} | Pass force:true or verbose:true for full card]`
                }]
              }
            };
          }
        }
      }
    } catch (dedupErr) { void dedupErr; }
  }
  if (!bypassMemo) {
    if (!isVerbose && entry.memoizedStatusCompact) return { earlyResult: { content: [{ type: 'text', text: entry.memoizedStatusCompact }] } };
    if (isVerbose && entry.memoizedStatusVerbose) return { earlyResult: { content: [{ type: 'text', text: entry.memoizedStatusVerbose }] } };
  }
  return { liveLanesSummary, liveLaneBanner, liveLanesDigest, lanesDigestChanged, bypassMemo };
}

function buildStatusStepHistoryBlock(state, plannedSteps, completedList, effectivePhase, isVerbose) {
  const completedCount = completedList.filter(s => s.status !== 'FAILED').length;
  const totalSteps = Math.max(plannedSteps.length, completedList.length);
  let progressGauge = '';
  if (totalSteps > 0) {
    const pct = Math.min(100, Math.round((completedCount / totalSteps) * 100));
    const filledLen = Math.round((pct / 100) * 20);
    progressGauge = `- **Progress**: [${'='.repeat(filledLen) + '-'.repeat(20 - filledLen)}] ${pct}% (${completedCount} / ${totalSteps} Steps Executed)`;
  }
  let historyBlock = '';
  if (completedList.length > 0) {
    historyBlock += '\n#### Step Execution History:\n';
    const useTailWindow = !isVerbose && completedList.length > 5;
    if (useTailWindow) {
      historyBlock += `* *(... +${completedList.length - 3} earlier steps completed ...)*\n`;
    }
    const visibleSteps = useTailWindow
      ? completedList.filter((cs, idx) => cs.status === 'FAILED' || idx >= completedList.length - 3)
      : completedList;
    for (const cs of visibleSteps) {
      const timeStr = cs.completed_at ? cs.completed_at.replace('T', ' ').substring(0, 19) + ' UTC' : 'Recorded';
      const statusIcon = cs.status === 'FAILED' ? '[BLOCKED]' : '[OK]';
      historyBlock += `* ${statusIcon} **Step ${cs.step}**: ${cs.summary} *(${timeStr})*\n`;
    }
  }
  const completedNonFailedSet = new Set(completedList.filter(s => s && s.status !== 'FAILED').map(s => Number(s.step)));
  const unclosedStepNums = [];
  for (let i = 0; i < plannedSteps.length; i++) {
    if (!completedNonFailedSet.has(i + 1)) unclosedStepNums.push(i + 1);
  }
  const isExecutingStage = state.stage === 'STAGE_2_EXECUTION' || effectivePhase === 'EXECUTING';
  const activeUnclosedStep = (isExecutingStage && unclosedStepNums.length > 0)
    ? (state.next_step && unclosedStepNums.includes(state.next_step) ? state.next_step : unclosedStepNums[0])
    : null;
  if (unclosedStepNums.length > 0) {
    historyBlock += '\n#### Remaining Steps in Blueprint:\n';
    for (const sNum of unclosedStepNums) {
      const tag = (sNum === activeUnclosedStep && state.stage === 'STAGE_2_EXECUTION') ? '[EXECUTING - UNCLOSED]' : '[PENDING]';
      historyBlock += `* ${tag} **Step ${sNum}**: ${plannedSteps[sNum - 1]}\n`;
    }
  }
  const unclosedStepBanner = (state.stage === 'STAGE_2_EXECUTION' && unclosedStepNums.length > 0)
    ? `- **Unclosed Executing Step(s)**: [UNCLOSED_EXECUTING_STEPS: ${unclosedStepNums.map(n => `S${n}`).join(',')} | ACTIVE: S${activeUnclosedStep} | ACTION=CALL_planning_step_complete_BEFORE_HANDOFF]`
    : (effectivePhase === 'EXECUTING' && unclosedStepNums.length > 0
      ? `- **Remaining Unclosed Steps**: [UNCLOSED_SPRINT_STEPS: ${unclosedStepNums.map(n => `S${n}`).join(',')} | NEXT: S${activeUnclosedStep}]`
      : '');
  return { progressGauge, historyBlock, unclosedStepBanner };
}

function buildStatusRoadmapAndManifestLines(args, entry, state, effectivePhase, ctx) {
  const { phaseMarked, liveLanesSummary, xplanWaveNextBanner, xplanRunnersLine, xplanArchiveNotice, xplanConsequenceHint } = ctx;
  const waveProgramLine = (state.wave_program && Array.isArray(state.wave_program.waves) && state.wave_program.waves.length > 0)
    ? `- **Wave Program**: ${formatWaveQueueAnir(state.wave_program)}`
    : '';
  const wp = state.wave_program;
  const activeWn = wp ? (Number(wp.active_wave) || 1) : 1;
  const activeWaveObj = (wp && Array.isArray(wp.waves)) ? wp.waves.find(w => Number(w.wave_num) === activeWn) : null;
  const activeWaveMd = (activeWaveObj && activeWaveObj.wave_md_path) ? ` | Active Wave File: \`${activeWaveObj.wave_md_path}\`` : '';
  const programRoadmapLine = (wp && wp.program_md_path) ? `- **Program Roadmap**: \`${wp.program_md_path}\`${activeWaveMd}` : '';

  let phaseGuideBlock = '';
  if (phaseMarked) {
    const stLiveTPath = resolveLiveOrExplicitTranscript(args, entry.workspaceRoot, state && state.plan && state.plan.plan_path);
    const stBloat = stLiveTPath ? scanTranscriptBloatTelemetry(stLiveTPath) : { effectiveBytes: 0 };
    const stTel = stLiveTPath ? detectModelTelemetryFromTranscript(stLiveTPath) : null;
    const nextTierKey = state.next_step_model || ((state.plan && state.plan.executor_profile === 'neon_high') ? 'NEON_HIGH' : 'HELIUM_HIGH');
    const nextTierMeta = MODEL_TIER_DROPDOWN_MAP[nextTierKey] || MODEL_TIER_DROPDOWN_MAP.NEON_HIGH;
    const stTargetDd = effectivePhase === 'CCPLAN_PASSED' ? nextTierMeta.primaryDropdown : 'Gemini 4 Neon (High)';
    const stIsCrossModelSwitch = Boolean(
      state.plan && ['helium', 'helium_high', 'helium_xhigh', 'hydrogen'].includes(state.plan.executor_profile) &&
      !String(stTargetDd).includes('Neon') && (stTel ? Boolean(stTel.isNeon) : true)
    );
    let stUatProfile = '';
    if (effectivePhase === 'AWAITING_XPLAN' || effectivePhase === 'XPLAN_PASSED') {
      try {
        if (pgDb && typeof pgDb.getWorkspaceDefaultsInSqlite === 'function') {
          const d = (pgDb.getWorkspaceDefaultsInSqlite(entry.workspaceRoot) || {}).defaults;
          if (d && typeof d === 'object') stUatProfile = String((d.extras && d.extras.uat_profile) || d.uat_profile || '').trim();
        }
      } catch (uErr) { void uErr; }
    }
    phaseGuideBlock = formatOperatorOptionsFooter({
      stage: state.stage, workflowPhase: effectivePhase, ccplanPassed: effectivePhase === 'CCPLAN_PASSED',
      compact: effectivePhase === 'XPLAN_PASSED',
      workspaceRoot: entry.workspaceRoot, activeModel: (stTel && stTel.rawLabel) || 'current', targetModel: stTargetDd,
      handoffMigrate: Boolean(stBloat.effectiveBytes >= (stIsCrossModelSwitch ? CROSS_MODEL_HANDOFF_BYTES : 150 * 1024)),
      effectiveBytes: stBloat.effectiveBytes, waveNextBanner: xplanWaveNextBanner || undefined,
      runnersLine: xplanRunnersLine || undefined, archiveNotice: xplanArchiveNotice || undefined,
      consequenceHint: xplanConsequenceHint || undefined, uatProfile: stUatProfile || undefined
    });
  }
  const activeLanesBlock = (liveLanesSummary && Array.isArray(liveLanesSummary.lanes) && liveLanesSummary.lanes.length > 0)
    ? ['- **Active Workspace Lanes**:', ...liveLanesSummary.lanes.map(l => {
      const marker = l.lane_id === entry.laneId ? ' (current)' : '';
      return `  * \`${l.lane_id}\`${marker} | ${l.stage} | feature="${l.feature || 'None'}" | files=${Array.isArray(l.leased_files) ? l.leased_files.length : 0} | idle=${Math.round((Number(l.idle_ms) || 0) / 60000)}m${l.is_stale ? ' [STALE]' : ''}`;
    })].join('\n')
    : '';
  const manifestPartitionKey = entry.partitionKey || computeLanePartitionKey(entry.workspaceRoot, entry.laneId);
  let sqliteManifestRec = null;
  try {
    if (entry.workspaceRoot && typeof pgDb.readSprintManifestFromSqlite === 'function') {
      sqliteManifestRec = pgDb.readSprintManifestFromSqlite(entry.workspaceRoot, { laneId: entry.laneId });
    }
  } catch (smErr) { void smErr; }
  const rawManifestWave = (sqliteManifestRec && sqliteManifestRec.manifest && sqliteManifestRec.manifest.wave_num) ||
    (state && state.wave_program && state.wave_program.active_wave) || (state && state.plan && state.plan.wave_num) || 1;
  const manifestWaveNum = (Number.isFinite(Number(rawManifestWave)) && Number(rawManifestWave) > 0) ? Math.trunc(Number(rawManifestWave)) : 1;
  const manifestUri = `sqlite://sprint_manifests/${manifestPartitionKey}`;
  const activeManifestLine = (effectivePhase === 'AWAITING_XPLAN' || (sqliteManifestRec && sqliteManifestRec.found))
    ? (effectivePhase === 'AWAITING_XPLAN'
      ? `- **Sprint Manifest**: \`${manifestUri}\` [XPLAN_MANIFEST: ${manifestUri} | WAVE=${manifestWaveNum}]`
      : `- **Sprint Manifest**: \`${manifestUri}\``)
    : '';
  return { waveProgramLine, programRoadmapLine, phaseGuideBlock, activeLanesBlock, activeManifestLine };
}

function resolveFleetLockBanner(entry, liveLanesSummary) {
  if (!liveLanesSummary || liveLanesSummary.activeCount < 2 || typeof pgDb.buildFleetLockMap !== 'function') return '';
  try {
    const lockOpts = (Array.isArray(liveLanesSummary.lanes) && liveLanesSummary.lanes.length >= liveLanesSummary.activeCount)
      ? { lanes: liveLanesSummary.lanes }
      : {};
    const lockMap = pgDb.buildFleetLockMap(entry.workspaceRoot, entry.laneId, lockOpts);
    return (lockMap && lockMap.anirBanner) ? lockMap.anirBanner : '';
  } catch (flErr) {
    void flErr;
    return '';
  }
}

function renderStatusResponse(args, entry, state, ctx) {
  const { isVerbose, statusExtras, telemetryAlerts, staleBanner, composedReadOnlyError } = ctx;
  const gate = checkStatusTurn1DedupAndMemo(args, entry, state, ctx);
  if (gate.earlyResult) return gate.earlyResult;
  const isLocked = state.stage !== 'STAGE_2_EXECUTION';
  const completedList = state.completed_steps || [];
  const plannedSteps = (state.plan && state.plan.steps) || [];
  const effectivePhase = computeEffectivePhase(state);
  const projectName = entry.workspaceRoot ? (path.basename(path.resolve(entry.workspaceRoot)) || entry.workspaceRoot) : 'workspace';
  const stepParts = buildStatusStepHistoryBlock(state, plannedSteps, completedList, effectivePhase, isVerbose);
  const metaParts = buildStatusRoadmapAndManifestLines(args, entry, state, effectivePhase, {
    ...ctx,
    liveLanesSummary: gate.liveLanesSummary
  });
  const fleetLockBanner = resolveFleetLockBanner(entry, gate.liveLanesSummary);
  const wantAnirCompact = !isVerbose && (Boolean(ctx.xplanVerdictArg) || args.compact === true || args.format === 'anir' || args.format === 'compact');
  if (wantAnirCompact) {
    const completedCount = completedList.filter(s => s && s.status !== 'FAILED').length;
    const totalSteps = Math.max(plannedSteps.length, completedList.length);
    const activeCnt = gate.liveLanesSummary.activeCount;
    const maxCnt = gate.liveLanesSummary.maxLanes || 12;
    const anirLines = [
      `[PG_STATUS | STAGE=${state.stage} | PHASE=${effectivePhase} | LANE=${entry.laneId} (${activeCnt}/${maxCnt} active) | STEPS=${completedCount}/${totalSteps} | FEATURE=${state.active_feature || 'None'}]`,
      gate.liveLaneBanner,
      fleetLockBanner,
      metaParts.waveProgramLine,
      metaParts.programRoadmapLine,
      metaParts.activeManifestLine,
      metaParts.phaseGuideBlock
    ].filter(Boolean);
    return { isError: composedReadOnlyError || undefined, content: [{ type: 'text', text: anirLines.join('\n') + statusExtras + telemetryAlerts + staleBanner }] };
  }
  const compactLines = [
    `### Planning Gate Status: ${state.stage}`,
    gate.liveLaneBanner,
    fleetLockBanner,
    `- **Project**: ${projectName}`,
    `- **Lane**: \`${entry.laneId}\` (${gate.liveLanesSummary.activeCount}/${gate.liveLanesSummary.maxLanes || 12} active)`,
    `- **Workflow Phase**: ${effectivePhase}`,
    `- **Active Feature**: ${state.active_feature || 'None (Exploratory Discussion)'}`,
    `- **Plan Path**: \`${(state.plan && state.plan.plan_path) ? state.plan.plan_path : 'None'}\``,
    metaParts.activeManifestLine,
    `- **Filesystem Mutation**: ${isLocked ? '[LOCKED] LOCKED (Stage 1 Discussion Mode active)' : '[UNLOCKED] UNLOCKED (Stage 2 Execution authorised)'}`,
    `- **Execution Mode**: ${state.execution_mode || 'None'}`,
    `- **Step Budget**: ${state.executed_steps || 0} executed (Allowed: ${state.allowed_steps === Infinity ? 'Unlimited (Batch)' : (state.allowed_steps || 0)})`,
    stepParts.progressGauge,
    stepParts.unclosedStepBanner,
    metaParts.waveProgramLine,
    metaParts.programRoadmapLine,
    metaParts.activeLanesBlock,
    `- **Trade-Offs Logged**: ${state.tradeoffs ? 'Yes' : 'No'}`,
    `- **Workspace**: \`${entry.workspaceRoot}\``,
    `- **Last Updated**: ${state.updated_at}`,
    stepParts.historyBlock,
    metaParts.phaseGuideBlock
  ].filter(Boolean);
  const compactBase = compactLines.join('\n');
  if (!gate.bypassMemo || gate.lanesDigestChanged) {
    entry.memoizedLanesDigest = gate.liveLanesDigest;
    entry.memoizedStatusCompact = compactBase;
  }
  if (!isVerbose) {
    return { isError: composedReadOnlyError || undefined, content: [{ type: 'text', text: compactBase + statusExtras + telemetryAlerts + staleBanner }] };
  }
  const verboseText = [
    compactBase + statusExtras + telemetryAlerts + staleBanner,
    '',
    `[GATE_INVARIANTS: ${isLocked ? 'STAGE_1_LOCKED' : 'STAGE_2_UNLOCKED'} | !EXECUTE_ON_CPLAN | HALT_ON_QUESTION]`
  ].join('\n');
  if (!gate.bypassMemo) entry.memoizedStatusVerbose = verboseText;
  return { isError: composedReadOnlyError || undefined, content: [{ type: 'text', text: verboseText }] };
}

module.exports = {
  renderStatusResponse
};
