'use strict';

/**
 * planning-guard v7.0.1 - CPLAN Response Text, Advisories & HUD Assembly (pg_cplan_response.js)
 * Architecture: Flat 185-File Acyclic DAG (imports strictly ./pg_state, ./pg_telemetry, ./pg_compiler, ./pg_cplan_norm)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const {
  BLUEPRINT_WARN_BYTES,
  BLUEPRINT_WARN_STEPS,
  SERVER_VERSION,
  detectUnversionedRootFiles,
  extractStepTargetRelPaths,
  formatWaveQueueAnir,
  slugifyProgramName
} = require('./pg_state');
const {
  CROSS_MODEL_HANDOFF_BYTES,
  classifyStepModelTier,
  detectStage1PlannerResearchClone,
  formatFlightDeckHud,
  formatOperatorOptionsFooter,
  scanTranscriptBloatTelemetry
} = require('./pg_telemetry');
const { queryEncyclopediaKnownTraps, queryEncyclopediaPreFlight } = require('./pg_compiler');
const { readWsDefaultOpt } = require('./pg_cplan_norm');
const { formatAnirNextDirective } = require('./pg_anir_directives');

function buildModelSwitchDirective(modelPhases, autoVer, cplanTelemetry) {
  if (!Array.isArray(modelPhases) || modelPhases.length === 0) return '';
  const phase1Range = `S${modelPhases[0].startStep}${modelPhases[0].endStep > modelPhases[0].startStep ? '-S' + modelPhases[0].endStep : ''}`;
  if (autoVer && !autoVer.ok) {
    const blockerCount = Array.isArray(autoVer.blockers) ? autoVer.blockers.length : 1;
    const stayModel = (modelPhases[0].tier === 'NEON_HIGH' && cplanTelemetry.isNeon && cplanTelemetry.effortTier !== 'xhigh')
      ? modelPhases[0].primaryDropdown
      : (cplanTelemetry.rawLabel || 'Gemini 4 Neon (High)');
    return `\n[MODEL_SWITCH_DIRECTIVE: STAY "${stayModel}" | AUTO_CCPLAN FAILED deterministic verification (${blockerCount}) | FIX_AND_REPLAN]`;
  }
  const sameNeon = modelPhases[0].tier === 'NEON_HIGH' && cplanTelemetry.isNeon && cplanTelemetry.effortTier !== 'xhigh';
  const dir = formatAnirNextDirective({ act: sameNeon ? 'STAY' : 'SWITCH', model: modelPhases[0].primaryDropdown, cmd: 'go/go all', step: phase1Range });
  if (sameNeon) {
    return `\n[MODEL_SWITCH_DIRECTIVE: STAY on "${modelPhases[0].primaryDropdown}" | P1=${phase1Range} | CMD="go"/"go all" | ${dir}]`;
  }
  return `\n[MODEL_SWITCH_DIRECTIVE: SWITCH "${cplanTelemetry.rawLabel || 'Gemini 4 Neon (High)'}" -> "${modelPhases[0].primaryDropdown}" | P1=${phase1Range} | CMD="go"/"go all" | ${dir}]`;
}

function buildNeonAntiEofAdvisory(steps, profile, preflight) {
  if (!Array.isArray(steps) || steps.length === 0) return '';
  const stepOpsMap = (preflight.anir && preflight.anir.stepOps) || {};
  const patchesList = (preflight.anir && preflight.anir.patches) || [];
  const heavySteps = [];
  for (let i = 0; i < steps.length; i++) {
    const stepNum = i + 1;
    if (classifyStepModelTier(steps[i], profile) !== 'NEON_HIGH') continue;
    const sOps = Array.isArray(stepOpsMap[stepNum]) ? stepOpsMap[stepNum] : [];
    const opIds = new Set();
    let spanLines = 0;
    for (const opLine of sOps) {
      const s = String(opLine || '');
      const idM = s.match(/^\[OP_(\d+\.\d+)\b/i);
      if (idM) opIds.add(idM[1]);
      for (const sm of s.matchAll(/#L(\d+)-L?(\d+)/g)) {
        const st = parseInt(sm[1], 10);
        const en = parseInt(sm[2], 10);
        if (Number.isFinite(st) && Number.isFinite(en) && en >= st) spanLines += (en - st + 1);
      }
    }
    const filesForStep = extractStepTargetRelPaths(sOps, patchesList, stepNum);
    const reasons = [];
    if (opIds.size > 4) reasons.push(`${opIds.size} ops>4`);
    if (filesForStep.length > 3) reasons.push(`${filesForStep.length} files>3`);
    if (spanLines > 250) reasons.push(`${spanLines}L>250L`);
    if (reasons.length > 0) heavySteps.push(`S${stepNum}(${reasons.join('/')})`);
  }
  if (heavySteps.length === 0) return '';
  return `\n[NEON_ANTI_EOF_ADVISORY: STEPS=${heavySteps.join(',')} | PACE<=2_EDITS_PER_TURN | USE_REPLACE_PATCH]`;
}

function buildNeonPlanAdvisories(steps, profile, modelPhases, preflight) {
  const firstNonNeonIdx = modelPhases.findIndex(p => p.tier !== 'NEON_HIGH');
  const lateNeonPhases = firstNonNeonIdx === -1 ? [] : modelPhases.slice(firstNonNeonIdx + 1).filter(p => p.tier === 'NEON_HIGH');
  const neonOrderingAdvisory = lateNeonPhases.length > 0
    ? '\n[NEON_HIGH_ORDERING_ADVISORY: MOVE_NEON_HIGH_TO_PHASE1]'
    : '';
  let neonRatioAdvisory = '';
  if (profile !== 'neon_high' && Array.isArray(steps) && steps.length > 0) {
    const neonStepCount = steps.filter(s => classifyStepModelTier(s, profile) === 'NEON_HIGH').length;
    if (neonStepCount / steps.length > 0.5) {
      const pct = Math.round((neonStepCount / steps.length) * 100);
      neonRatioAdvisory = `\n[NEON_HIGH_RATIO_ADVISORY: ${neonStepCount}/${steps.length} (${pct}%)>50% | ROUTE_STD_TO_HELIUM]`;
    }
  }
  const neonAntiEofAdvisory = buildNeonAntiEofAdvisory(steps, profile, preflight);
  return { neonOrderingAdvisory, neonRatioAdvisory, neonAntiEofAdvisory };
}

function resolveCplanTokLimits(cplanTelemetry) {
  const tel = cplanTelemetry || {};
  if (tel.isNeon) {
    return tel.effortTier === 'xhigh'
      ? { code: 'N4X', warnTokens: 120000, ceilTokens: 160000 }
      : { code: 'N4H', warnTokens: 155000, ceilTokens: 180000 };
  }
  if (tel.isCarbon) {
    return tel.effortTier === 'medium'
      ? { code: 'C4M', warnTokens: 130000, ceilTokens: 170000 }
      : { code: 'C4H', warnTokens: 130000, ceilTokens: 170000 };
  }
  if (tel.isHelium) {
    return tel.effortTier === 'xhigh'
      ? { code: 'HE4X', warnTokens: 180000, ceilTokens: 220000 }
      : { code: 'HE4H', warnTokens: 190000, ceilTokens: 230000 };
  }
  return { code: 'N4H', warnTokens: 155000, ceilTokens: 180000 };
}

function buildHandoffAndTokHudBanners(ctx) {
  const {
    modelPhases, nextStepIdx, cplanTPath, cplanTelemetry,
    profile, effectiveArgs, steps, structuredStepsInput, effectiveAffectedFiles
  } = ctx;
  let fastLaneBanner = ctx.fastLaneBanner || '';
  const cplanBloat = scanTranscriptBloatTelemetry(cplanTPath);
  const phaseScheduleInline = modelPhases.length > 0
    ? modelPhases.map(p => `P${p.phaseIndex}(S${p.startStep}${p.endStep > p.startStep ? '-S' + p.endStep : ''}):${p.tier}`).join(' -> ')
    : '';
  const hudBanner = modelPhases.length > 0
    ? '\n' + formatFlightDeckHud({
      phases: modelPhases, activeStepNum: nextStepIdx || 1, bloat: cplanBloat, telemetry: cplanTelemetry
    }).split(/\r?\n/)
      .filter(l => !/^\[HUD_(?:PHASES|CONTEXT)\]:/i.test(l))
      .map(l => (/^\[HUD\s*\|\s*FLIGHT_DECK\b/i.test(l) && phaseScheduleInline) ? l.replace(/\]$/, ` | ${phaseScheduleInline}]`) : l)
      .join('\n')
    : '';
  const phase1TargetDd = (modelPhases.length > 0 && modelPhases[0].primaryDropdown)
    ? modelPhases[0].primaryDropdown
    : (profile === 'neon_high' ? 'Gemini 4 Neon (High)' : (profile === 'helium_xhigh' ? 'Gemini Helium (Extra)' : 'Gemini Helium (High)'));
  const cplanActiveIsNeon = cplanTelemetry ? Boolean(cplanTelemetry.isNeon) : true;
  const phase1IsHydrogen = !String(phase1TargetDd).includes('Neon');
  const handoffThresholdBytes = ((profile === 'helium' || profile === 'helium_high' || profile === 'helium_xhigh' || profile === 'hydrogen') && cplanActiveIsNeon && phase1IsHydrogen) ? CROSS_MODEL_HANDOFF_BYTES : (150 * 1024);
  const handoffThresholdKb = Math.round(handoffThresholdBytes / 1024);
  const liveTok = Number(cplanBloat.livePromptTokens || 0);
  const crossModelTokHandoff = Boolean(cplanActiveIsNeon && phase1IsHydrogen && liveTok >= 100000);
  let handoffMigrateNeeded = Boolean(cplanBloat.effectiveBytes >= handoffThresholdBytes || crossModelTokHandoff);
  const hasExplicitProf = Boolean(
    effectiveArgs.executor_profile &&
    ['helium', 'helium_high', 'helium_xhigh', 'hydrogen'].includes(String(effectiveArgs.executor_profile).trim().toLowerCase())
  );
  const hasExplicitXHigh = steps.some((stepText, si) => {
    const stCfg = structuredStepsInput[si];
    const cfgModel = stCfg && typeof stCfg === 'object' ? String(stCfg.model || stCfg.modelTier || '') : '';
    return /\b(?:HELIUM|HYDROGEN)_XHIGH\b/i.test(cfgModel) || /\bMODEL:\s*(?:HELIUM|HYDROGEN)_XHIGH\b/i.test(String(stepText || ''));
  });
  const isWarmChatXplanFastTrack = Boolean(
    effectiveArgs.xplan_remediation === true && profile === 'neon_high' && !hasExplicitProf &&
    !hasExplicitXHigh && steps.length > 0 && steps.length <= 2 && effectiveAffectedFiles.length <= 4
  );
  const canStayWarmNeon = Boolean(
    !cplanTelemetry || cplanTelemetry.modelFamily === 'unknown' || (cplanActiveIsNeon && cplanTelemetry.effortTier !== 'xhigh')
  );
  if (isWarmChatXplanFastTrack) {
    if (canStayWarmNeon && liveTok < 115000 && cplanBloat.effectiveBytes < 150 * 1024) {
      handoffMigrateNeeded = false;
      fastLaneBanner += `\n[WARM_CHAT_FAST_TRACK: STAY_ON_NEON_HIGH | STEPS=${steps.length} | TOK=${liveTok}<115K | READY_CMD=sprint]`;
    } else if (liveTok >= 115000) {
      handoffMigrateNeeded = true;
    }
  }
  const handoffReasonTag = (isWarmChatXplanFastTrack && liveTok >= 115000)
    ? `TOK=${liveTok}>=115K`
    : (crossModelTokHandoff && cplanBloat.effectiveBytes < handoffThresholdBytes
      ? `TOK=${liveTok}>=100K`
      : `COMPACT_KB=${Math.round(cplanBloat.effectiveBytes / 1024)}>=${handoffThresholdKb}`);
  const handoffDirectiveLine = handoffMigrateNeeded
    ? `\n[HANDOFF_DIRECTIVE: /migrate -> ${phase1TargetDd} -> /resume + go all | ${handoffReasonTag}]`
    : '';
  const cplanTokLimits = resolveCplanTokLimits(cplanTelemetry);
  const cplanTokHud = (liveTok >= cplanTokLimits.warnTokens)
    ? `\n[TOK_HUD: ${Math.round(liveTok / 1000)}K/${Math.round(cplanTokLimits.ceilTokens / 1000)}K (${Math.round((liveTok / cplanTokLimits.ceilTokens) * 100)}%) | ${liveTok >= cplanTokLimits.ceilTokens ? 'PAUSE_NOW' : 'WARN'}]`
    : '';
  return { cplanBloat, hudBanner, phase1TargetDd, handoffMigrateNeeded, handoffDirectiveLine, cplanTokHud, fastLaneBanner };
}

function buildWave2ExecutionAdvisories(steps, preflight, effectiveAffectedFiles = []) {
  const lines = [];
  const anir = (preflight && preflight.anir) || {};
  const pcMeta = anir.patchCoverage;
  if (pcMeta && pcMeta.compiledOps > 0) {
    lines.push(`[AUTO_APPLY_READY: ${pcMeta.compiledOps} patch(es)]`);
  } else if (pcMeta && pcMeta.totalEditableOps > 0 && pcMeta.compiledOps === 0) {
    lines.push('[AUTO_APPLY_TIP: <<<REPLACE <=15L]');
  }
  const stepCount = Array.isArray(steps) ? steps.length : 0;
  const verifyMap = anir.stepVerifyCmds || anir.verifyCmdByStep || anir.verify_cmd_by_step || {};
  const completeFlags = anir.stepCompleteFlags || {};
  const stepOpsMap = anir.stepOps || anir.anirOpsByStep || anir.anir_ops_by_step || {};
  const facadeMap = { pg_db: 'pg_db.js', pg_step: 'pg_handler_step.js', pg_cplan: 'pg_handler_cplan.js' };
  const unfilteredSteps = [];
  const companionHints = new Set();
  const stepFiles = new Set();
  const scanRefs = (txt) => {
    for (const fm of (String(txt || '').match(/\b[\w./\\-]*\bpg_(?:(?:handler_)?(?:step|cplan)|db)(?:_[a-z0-9_]+)?\.js\b/gi) || [])) {
      const norm = fm.replace(/\\/g, '/').toLowerCase();
      stepFiles.add(norm);
      const m = norm.match(/(?:^|\/)(pg_(?:db|step|cplan))_[a-z0-9_]+\.js$/i);
      if (m && facadeMap[m[1]]) companionHints.add(facadeMap[m[1]]);
    }
  };
  for (let i = 0; i < stepCount; i++) {
    const raw = String(steps[i] || '');
    const stepNum = i + 1;
    const flagV = completeFlags[stepNum] && completeFlags[stepNum].verify_cmd;
    const rawVerify = String(verifyMap[stepNum] || flagV || (raw.match(/\[VERIFY_\d+:\s*([^\]]+)\]/i) || [])[1] || '');
    const vCmd = rawVerify.replace(/\bnode(?:\.exe)?\s+(?:-c|--check)\s+[^\s&|;]+/gi, '');
    if (stepCount >= 2 && stepNum < stepCount && /\bnode(?:\.exe)?\s+[^\s;|&]*(?:verify|test)[A-Za-z0-9_.-]*\.js\b/i.test(vCmd) && !/--(?:gate|shard|suite|changed|tier)\b/i.test(vCmd)) {
      unfilteredSteps.push(`S${stepNum}`);
    }
    scanRefs(raw);
    if (Array.isArray(stepOpsMap[stepNum])) stepOpsMap[stepNum].forEach(scanRefs);
  }
  if (Array.isArray(effectiveAffectedFiles)) effectiveAffectedFiles.forEach(scanRefs);
  if (unfilteredSteps.length > 0) lines.push(`[VERIFY_SPEED_ADVISORY: Intermediate step(s) ${unfilteredSteps.join(', ')} run unfiltered verifier script without --gate/--shard/--suite/--changed/--tier]`);
  const missingFacades = Array.from(companionHints).filter(fac => !Array.from(stepFiles).some(f => f === fac || f.endsWith(`/${fac}`)));
  if (missingFacades.length > 0) lines.push(`[FACADE_COMPANION_HINT: Sub-module edit(s) omit parent facade ${missingFacades.join(', ')}]`);
  return lines.length > 0 ? '\n' + lines.join('\n') : '';
}

const TIER1_SQL_SCHEMA_RX = /(?:\.(?:sql|dacpac|sqlproj|edmx|ddl|dml)$|(?:^|\/)(?:sql|schema|schemas|migrations?|sprocs?|stored[_-]?procs?|database|db)(?:\/|$)|schema|stored[_-]?proc|migration)/i;
const TIER1_UI_WEBFORMS_RX = /(?:\.(?:aspx|ascx|master|cshtml|vbhtml|razor|xaml|htm|html|css|scss)$|(?:^|\/)(?:pages|views|controls|webforms|ui|wwwroot|app_code)(?:\/|$)|webforms|aspx|ascx|masterpage)/i;

function parseAutonomyTier(effectiveWsDefaults) {
  const raw = readWsDefaultOpt(effectiveWsDefaults, null, ['autonomy_tier', 'autonomyTier']);
  if (raw === undefined || raw === null || typeof raw === 'boolean') return null;
  if (typeof raw === 'number') return Number.isInteger(raw) && raw >= 0 ? (raw === 0 ? 0 : raw) : null;
  const trimmed = String(raw).trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function buildTier1GroundingHooksBanner(effectiveWsDefaults, effectiveAffectedFiles, preflight) {
  const tier = parseAutonomyTier(effectiveWsDefaults);
  if (tier === null || tier > 1) return '';
  const targets = [];
  if (Array.isArray(effectiveAffectedFiles)) {
    for (const f of effectiveAffectedFiles) {
      const norm = String(f || '').trim().replace(/\\/g, '/');
      if (norm) targets.push(norm);
    }
  }
  if (preflight && Array.isArray(preflight.affectedFiles)) {
    for (const f of preflight.affectedFiles) {
      const norm = String(f || '').trim().replace(/\\/g, '/');
      if (norm) targets.push(norm);
    }
  }
  const hasSql = targets.some((t) => TIER1_SQL_SCHEMA_RX.test(t));
  const hasUi = targets.some((t) => TIER1_UI_WEBFORMS_RX.test(t));
  const lines = [`[AUTONOMY_TIER: ${tier} | GUARDED_APPROVAL]`];
  if (hasSql) {
    lines.push('[TIER1_SCHEMA_HOOK: Verify live SQL/schema definitions, collation, and rollback plan before mutating database targets]');
  }
  if (hasUi) {
    lines.push('[TIER1_UI_HOOK: Verify WebForms/UI control IDs, DOM bindings, and regression checks before mutating view targets]');
  }
  return '\n' + lines.join('\n');
}

function buildCplanResponseText(ctx) {
  const {
    entry, state, modelPhases, autoVer, cplanTelemetry, preflight, steps, profile,
    effectiveWsDefaults, featureTitle, harvestedFiles, cplanTPath, planPath, planBytes,
    effectiveAffectedFiles, redundantPlanContentPassed, effectivePlanVer, planNonce,
    laneInitialTreeHash, targetOverlapWarning, supersededArchiveBanner, autoCcplanBanner,
    sqlitePlanBanner, effortUnifiedBanner, mixedEffortAdvisory, concurrentTakeoverBanner,
    formatLaneSummaryLine
  } = ctx;
  const switchBanner = buildModelSwitchDirective(modelPhases, autoVer, cplanTelemetry);
  const { neonOrderingAdvisory, neonRatioAdvisory, neonAntiEofAdvisory } = buildNeonPlanAdvisories(steps, profile, modelPhases, preflight);
  const hud = buildHandoffAndTokHudBanners(ctx);
  const effortMapLine = (preflight.anir && preflight.anir.effortMapBanner) ? `\n${preflight.anir.effortMapBanner}` : '';
  const pcMeta = preflight.anir && preflight.anir.patchCoverage;
  const patchCoverageLine = (pcMeta && pcMeta.totalEditableOps > 0) ? `\n[PATCH_COVERAGE: ${pcMeta.compiledOps}/${pcMeta.totalEditableOps}]` : '';
  const wave2AdvLine = buildWave2ExecutionAdvisories(steps, preflight, effectiveAffectedFiles);
  const wsBuildCmd = readWsDefaultOpt(effectiveWsDefaults, null, ['build_cmd', 'buildCmd']);
  const wsUatProfile = readWsDefaultOpt(effectiveWsDefaults, null, ['uat_profile', 'uatProfile']);
  const wsBuildHintLine = (wsBuildCmd && String(wsBuildCmd).trim()) ? `\n[WORKSPACE_BUILD_CMD: ${String(wsBuildCmd).trim()}]` : '';
  const wsUatHintLine = (wsUatProfile !== undefined && wsUatProfile !== null && String(wsUatProfile).trim() !== '')
    ? `\n[WORKSPACE_UAT_PROFILE: ${typeof wsUatProfile === 'string' ? wsUatProfile.trim() : JSON.stringify(wsUatProfile)}]` : '';
  const tier1HooksLine = buildTier1GroundingHooksBanner(effectiveWsDefaults, effectiveAffectedFiles, preflight);
  const v41AdvLines = (preflight.anir && Array.isArray(preflight.anir.v41Advisories) && preflight.anir.v41Advisories.length > 0)
    ? '\n' + preflight.anir.v41Advisories.join('\n') : '';
  const encBanner = queryEncyclopediaPreFlight(featureTitle, steps, entry.workspaceRoot);
  const knownTrapsBanner = queryEncyclopediaKnownTraps(featureTitle, harvestedFiles);
  const cloneWarn = detectStage1PlannerResearchClone(cplanTPath, cplanTelemetry);
  const cloneBanner = cloneWarn.detected ? `\n${cloneWarn.warning}` : '';
  const unversionedRoot = detectUnversionedRootFiles(entry.workspaceRoot);
  const rootHygieneBanner = unversionedRoot.length > 0
    ? `\n[ROOT_HYGIENE_ADVISORY: Pre-existing unversioned root file(s) detected: ${unversionedRoot.join(', ')}. Archive scratch notes under scratch/ or ignore local dotfiles via svn:ignore.]` : '';
  const effectiveWarnBytes = /^sqlite:\/\//i.test(String(planPath || '').trim()) ? (64 * 1024) : BLUEPRINT_WARN_BYTES;
  const blueprintSizeWarn = (planBytes > effectiveWarnBytes || steps.length > BLUEPRINT_WARN_STEPS)
    ? `\n[BLUEPRINT_SIZE_WARN: Blueprint is ${(planBytes / 1024).toFixed(1)}KB / ${steps.length} steps (recommended <=${Math.round(effectiveWarnBytes / 1024)}KB / <=${BLUEPRINT_WARN_STEPS} steps). Consider splitting large work into sequential waves.]` : '';
  const uniqueCodeFiles = effectiveAffectedFiles.filter(f => {
    const norm = String(f || '').trim().replace(/\\/g, '/').toLowerCase();
    return Boolean(norm) && norm !== 'checksums.json' && !norm.endsWith('/checksums.json') &&
      !/(?:-mini|\.min)\.(?:js|css)$/i.test(norm) && !/\.(?:md|txt|rst)$/i.test(norm);
  });
  const waveSizeAdvisory = (steps.length > 5 || uniqueCodeFiles.length > 10)
    ? `\n[WAVE_SIZE_ADVISORY: ${steps.length} steps / ${uniqueCodeFiles.length} code files (recommended <=5 steps and <=10 code files per wave for crisp Helium pacing).]` : '';
  const diskFirstHint = redundantPlanContentPassed
    ? `\n[DISK_FIRST_CPLAN_HINT: Plan already exists at "${planPath}"; omit redundant plan_content on future planning_cplan calls to save output tokens.]` : '';
  const waveQueueLine = (state.wave_program && Array.isArray(state.wave_program.waves) && state.wave_program.waves.length > 0)
    ? `\n${formatWaveQueueAnir(state.wave_program)}` : '';
  const wp = state.wave_program;
  let programMetaLine = '';
  if (wp && wp.program_md_path && Array.isArray(wp.waves) && wp.waves.length > 0) {
    const activeWn = Number(wp.active_wave) || 1;
    const activeObj = wp.waves.find(w => Number(w.wave_num) === activeWn);
    const waveMd = (activeObj && activeObj.wave_md_path) ? activeObj.wave_md_path : '';
    programMetaLine = `\n[PROGRAM: slug=${wp.program_slug || slugifyProgramName(featureTitle)} | active=W${activeWn}/${wp.waves.length} | program_md=${wp.program_md_path}${waveMd ? ` | wave_md=${waveMd}` : ''}]`;
  }
  const operatorFooter = formatOperatorOptionsFooter({
    stage: 'AWAITING_APPROVAL', workflowPhase: state.workflow_phase, ccplanPassed: state.workflow_phase === 'CCPLAN_PASSED',
    compact: true,
    workspaceRoot: entry.workspaceRoot, activeModel: cplanTelemetry.rawLabel || 'Gemini 4 Neon (High)',
    targetModel: hud.phase1TargetDd, profile, handoffMigrate: hud.handoffMigrateNeeded, effectiveBytes: hud.cplanBloat.effectiveBytes
  });
  const cplanLaneLine = `\n${formatLaneSummaryLine(entry.workspaceRoot, entry.laneId).line}`;
  const topAuditDisplay = (autoVer && autoVer.ok === false) ? `${preflight.scorecard} | AUTO_CCPLAN: FAIL` : preflight.scorecard;
  return {
    _handoffMigrateNeeded: Boolean(hud.handoffMigrateNeeded),
    content: [{
      type: 'text',
      text: `### [PLAN] CPLAN BLUEPRINT RECORDED

  [ANIR_STATE: AWAITING_APPROVAL | v${SERVER_VERSION} | ANIR_PLAN: v${effectivePlanVer}${profile ? ` (${profile.toUpperCase()})` : ''} | FEATURE: ${featureTitle} | NONCE: ${planNonce} | TREE: ${laneInitialTreeHash} | AUDIT: ${topAuditDisplay} | LOCKED: !EXEC_ON_CPLAN | CMD=go/go <N>/sprint]${cplanLaneLine}${targetOverlapWarning}${supersededArchiveBanner}${autoCcplanBanner}${hud.fastLaneBanner}${sqlitePlanBanner}${waveQueueLine}${programMetaLine}${switchBanner}${wsBuildHintLine}${wsUatHintLine}${tier1HooksLine}${effortMapLine}${effortUnifiedBanner}${mixedEffortAdvisory}${patchCoverageLine}${wave2AdvLine}${hud.handoffDirectiveLine}${blueprintSizeWarn}${waveSizeAdvisory}${hud.cplanTokHud}${diskFirstHint}${v41AdvLines}${neonOrderingAdvisory}${neonRatioAdvisory}${neonAntiEofAdvisory}${hud.hudBanner}${encBanner}${knownTrapsBanner}${cloneBanner}${rootHygieneBanner}${concurrentTakeoverBanner}${operatorFooter}`
    }]
  };
}

module.exports = {
  buildTier1GroundingHooksBanner,
  buildCplanResponseText
};
