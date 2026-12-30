'use strict';

/**
 * planning-guard v7.0.1 - L3 Status Operations, Defects, Audit Chain & Wave Registration (pg_handler_status_ops.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:fs, node:path, ./pg_state, ./pg_telemetry, ./pg_defects, ./pg_db, ./pg_handler_common)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const { isSyntheticTestWorkspace, resolveProgramPaths, syncWaveProgramState } = require('./pg_state');
const {
  detectModelTelemetryFromTranscript,
  evaluatePlannerModelCompatibility,
  isTrustedTranscriptPath,
  resolveIncomingConversationId,
  resolveLiveOrExplicitTranscript
} = require('./pg_telemetry');
const pgDefects = require('./pg_defects');
const pgDb = require('./pg_db');
const {
  detectLiveMcpSchemaDrift,
  safeRecordAuditEvent,
  saveWorkspaceState
} = require('./pg_handler_common');

const verifiedMigratedDbCache = new Map();

function ensureStatusDbMigrated(args) {
  try {
    if (args.mark_xplan_verdict || args.verify_audit_chain === true) return;
    if (!pgDb || typeof pgDb.ensurePlansDbMigrated !== 'function') return;
    const dbPath = pgDb.getPlansDbPath();
    if (!dbPath) return;
    const resolvedDbPath = path.resolve(dbPath);
    let st = null;
    try {
      st = fs.statSync(resolvedDbPath);
    } catch (err) {
      void err;
      verifiedMigratedDbCache.delete(resolvedDbPath);
      return;
    }
    const cachedDb = verifiedMigratedDbCache.get(resolvedDbPath);
    if (cachedDb && cachedDb.size === st.size && cachedDb.mtimeMs === st.mtimeMs) return;
    const migRes = pgDb.ensurePlansDbMigrated(dbPath);
    if (migRes && migRes.ok) {
      const postStat = migRes.migrated ? fs.statSync(resolvedDbPath) : st;
      verifiedMigratedDbCache.set(resolvedDbPath, { size: postStat.size, mtimeMs: postStat.mtimeMs });
    } else {
      verifiedMigratedDbCache.delete(resolvedDbPath);
    }
  } catch (err) {
    void err;
  }
}

function ensureStatusDbAndModelGate(args, entry, state) {
  ensureStatusDbMigrated(args);
  const staleCheck = pgDefects.checkMcpProcessStaleness();
  const hasSchemaDrift = detectLiveMcpSchemaDrift();
  const schemaDriftBanner = hasSchemaDrift
    ? '\n[WARN: MCP_SCHEMA_DRIFT | reason=hot_reload_tools_changed_without_client_refresh | action=reconnect_mcp_or_refresh_tools_list]'
    : '';
  const staleBanner = (staleCheck.stale
    ? `\n[WARN: MCP_PROCESS_STALE | drifted=${staleCheck.driftedFiles.join(',')}]`
    : '') + schemaDriftBanner;

  if ((args.verify_blueprint === true || args.mark_xplan_verdict) && args.bypass_model_gate !== true) {
    if (
      args.transcript_path &&
      global.__PLANNING_GUARD_STDIO_ACTIVE__ === true &&
      process.env.AGY_ALLOW_TEST_TRANSCRIPT_PATH !== '1' &&
      !isTrustedTranscriptPath(args.transcript_path)
    ) {
      return {
        ok: false,
        errorResult: {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **TURN0_WRONG_MODEL_HALT** (BLOCKED_BY_UNTRUSTED_TRANSCRIPT_PATH): Explicit \`transcript_path\` override failed trust verification in live stdio mode.\n*Remediation*: Omit \`transcript_path\` so the server auto-discovers the active trusted transcript, or pass a path inside the authorised Antigravity brain directory.`
          }]
        }
      };
    }
    const turn0TPath = resolveLiveOrExplicitTranscript(args, entry.workspaceRoot, state && state.plan && state.plan.plan_path);
    if (turn0TPath && (!isSyntheticTestWorkspace(entry.workspaceRoot) || args.transcript_path)) {
      const turn0Tel = detectModelTelemetryFromTranscript(turn0TPath);
      const turn0Check = evaluatePlannerModelCompatibility(turn0Tel);
      if (!turn0Check.ok) {
        return {
          ok: false,
          errorResult: {
            isError: true,
            content: [{
              type: 'text',
              text: `[BLOCKED] **TURN0_WRONG_MODEL_HALT** (${turn0Check.code}): Active model "${turn0Tel.rawLabel}" is not authorised for Stage 1 verification or xplan.\n*Remediation*: Switch model selector to **${turn0Check.expectedPrimary}** (escalation: **${turn0Check.expectedSecondary}**) before proceeding.`
            }]
          }
        };
      }
    }
  }
  return { ok: true, staleCheck, hasSchemaDrift, staleBanner };
}

function handleStatusResolveDefectBatch(ids, entry, staleBanner) {
  const batchRes = pgDefects.resolveDefects(ids, {
    workspaceRoot: entry.workspaceRoot,
    laneId: entry.laneId,
    resolution: 'STATUS_RESOLVE'
  });
  for (const rid of batchRes.resolved) {
    try { pgDb.syncDefectsToSqlite(entry.workspaceRoot, [], { resolveId: rid, resolution: 'STATUS_RESOLVE', laneId: entry.laneId }); } catch (err) { void err; }
  }
  if (batchRes.resolved.length > 0) {
    safeRecordAuditEvent(entry.workspaceRoot, {
      eventType: 'DEFECT_RESOLVE_BATCH',
      actor: 'planning_get_status',
      payload: { ids: batchRes.resolved, notFound: batchRes.notFound, resolution: 'STATUS_RESOLVE' }
    }, entry.laneId);
  }
  const openNow = pgDefects.listOpenDefects({ workspaceRoot: entry.workspaceRoot, laneId: entry.laneId });
  return {
    handled: true,
    result: {
      content: [{
        type: 'text',
        text: `[OK] **DEFECTS_RESOLVED_BATCH**: resolved=${batchRes.resolved.length} | not_found=${batchRes.notFound.length} | open=${openNow.length}${batchRes.notFound.length > 0 ? `\n- not_found: ${batchRes.notFound.join(', ')}` : ''}${staleBanner}`
      }]
    }
  };
}

function handleStatusDefectActions(args, entry, staleBanner) {
  if (args.log_defect) {
    const recRes = pgDefects.recordDefects(args.log_defect, {
      workspaceRoot: entry.workspaceRoot,
      laneId: entry.laneId,
      source: 'planning_get_status'
    });
    try { pgDb.syncDefectsToSqlite(entry.workspaceRoot, recRes.entries, { laneId: entry.laneId }); } catch (err) { void err; }
    safeRecordAuditEvent(entry.workspaceRoot, {
      eventType: 'DEFECT_LOG',
      actor: 'planning_get_status',
      payload: {
        source: 'planning_get_status',
        recorded: recRes.recorded,
        ids: Array.isArray(recRes.entries) ? recRes.entries.map(e => e.id || e.defect_id) : []
      }
    }, entry.laneId);
    const openNow = pgDefects.listOpenDefects({ workspaceRoot: entry.workspaceRoot, laneId: entry.laneId });
    return {
      handled: true,
      result: {
        content: [{
          type: 'text',
          text: `[OK] **DEFECT_LOGGED**: recorded=${recRes.recorded} | open=${openNow.length}\n${pgDefects.formatDefectLedgerAnir(openNow) || '[DEFECT_LEDGER: 0 OPEN]'}${staleBanner}`
        }]
      }
    };
  }
  const hasFusedXplan = Boolean(args.mark_xplan_verdict);
  const defectStaleBanner = hasFusedXplan ? '' : staleBanner;
  if (Array.isArray(args.resolve_defects) && args.resolve_defects.length > 0) {
    const batchOut = handleStatusResolveDefectBatch(args.resolve_defects, entry, defectStaleBanner);
    if (hasFusedXplan) {
      const txt = (batchOut.result && batchOut.result.content && batchOut.result.content[0] && batchOut.result.content[0].text) || '';
      return { handled: false, defectBanner: txt ? `\n${txt}` : '' };
    }
    return batchOut;
  }
  if (args.resolve_defect) {
    const resDef = pgDefects.resolveDefect(args.resolve_defect, {
      workspaceRoot: entry.workspaceRoot,
      laneId: entry.laneId,
      resolution: 'STATUS_RESOLVE'
    });
    if (resDef.resolved) {
      try { pgDb.syncDefectsToSqlite(entry.workspaceRoot, [], { resolveId: resDef.id, resolution: 'STATUS_RESOLVE', laneId: entry.laneId }); } catch (err) { void err; }
      safeRecordAuditEvent(entry.workspaceRoot, {
        eventType: 'DEFECT_RESOLVE',
        actor: 'planning_get_status',
        payload: { id: resDef.id, resolution: 'STATUS_RESOLVE' }
      }, entry.laneId);
    }
    const openNow = pgDefects.listOpenDefects({ workspaceRoot: entry.workspaceRoot, laneId: entry.laneId });
    const line = `${resDef.resolved ? '[OK] **DEFECT_RESOLVED**' : '[WARN] **DEFECT_NOT_RESOLVED**'}: id=${resDef.id} | open=${openNow.length}${defectStaleBanner}`;
    if (hasFusedXplan) {
      return { handled: false, defectBanner: `\n${line}` };
    }
    return {
      handled: true,
      result: {
        content: [{ type: 'text', text: line }]
      }
    };
  }
  return { handled: false, defectBanner: '' };
}

function handleStatusAuditChainVerify(args, entry) {
  if (args.verify_audit_chain !== true) return { block: '', isError: false };
  const acRes = (pgDb && typeof pgDb.verifyAuditChainInSqlite === 'function')
    ? pgDb.verifyAuditChainInSqlite(entry.workspaceRoot)
    : { ok: true, available: false, intact: true, checkedCount: 0, brokenEvents: [] };
  const intact = Boolean(acRes && acRes.intact !== false);
  const tailShort = acRes && acRes.tailHash ? String(acRes.tailHash).slice(0, 16) : 'NONE';
  const brokenLine = (!intact && Array.isArray(acRes.brokenEvents) && acRes.brokenEvents.length > 0)
    ? `\n- **Broken Events**: ${acRes.brokenEvents.slice(0, 5).map(b => `seq=${b.seq}(${b.reason})`).join(', ')}`
    : '';
  return {
    isError: !intact,
    block: `${intact ? '[OK] **AUDIT_CHAIN_VERIFIED**' : '[BLOCKED] **BLOCKED_BY_AUDIT_CHAIN_TAMPERED**'}: intact=${intact} | events=${acRes.checkedCount || 0} | tail=${tailShort}${acRes.detail ? `\n- **Detail**: ${acRes.detail}` : ''}${brokenLine}`
  };
}

function handleStatusRegisterWaves(args, entry, state) {
  if (args.register_waves === undefined || args.register_waves === null) {
    return { extraLine: '', phaseMarked: false };
  }
  const rwSpec = (!Array.isArray(args.register_waves) && typeof args.register_waves === 'object' && Array.isArray(args.register_waves.waves))
    ? args.register_waves.waves
    : args.register_waves;
  const priorWaves = (state.wave_program && Array.isArray(state.wave_program.waves)) ? state.wave_program.waves : [];
  const allPriorWavesPassed = priorWaves.length > 0 && priorWaves.every(w => String((w && w.status) || '').toUpperCase() === 'XPLAN_PASSED');
  const shouldResetWaves = args.reset_waves === true || allPriorWavesPassed;
  const prevSlug = (!shouldResetWaves && state.wave_program && state.wave_program.program_slug) || '';
  const prevMd = (!shouldResetWaves && state.wave_program && state.wave_program.program_md_path) || '';
  if (shouldResetWaves) state.wave_program = null;
  const resolvedProgPaths = resolveProgramPaths(entry.workspaceRoot, {
    laneId: entry.laneId,
    programSlug: args.program_slug || prevSlug || state.active_feature || 'default-program',
    programMdPath: args.program_md_path || prevMd || undefined,
    feature: state.active_feature || 'default-program'
  });
  const regWp = syncWaveProgramState(state, {
    waveQueue: rwSpec,
    waveNum: args.wave_num,
    programSlug: resolvedProgPaths.slug,
    programMdPath: resolvedProgPaths.programMdPath,
    programDir: resolvedProgPaths.programDir,
    conversationId: resolveIncomingConversationId(args, state && state.plan && state.plan.plan_path, null) || undefined
  });
  try {
    if (typeof pgDb.syncWaveProgramToSqlite === 'function') {
      pgDb.syncWaveProgramToSqlite(entry.workspaceRoot, regWp, {
        feature: state.active_feature,
        resetWaves: shouldResetWaves,
        laneId: entry.laneId,
        materialiseProgramMd: true
      });
    }
  } catch (syncWaveErr) {
    void syncWaveErr;
  }
  let extraLine = '';
  if (regWp && regWp.program_md_path) {
    const regActiveWn = Number(regWp.active_wave) || 1;
    const regActiveObj = Array.isArray(regWp.waves) ? regWp.waves.find(w => Number(w.wave_num) === regActiveWn) : null;
    const regWaveMd = (regActiveObj && regActiveObj.wave_md_path) ? regActiveObj.wave_md_path : resolvedProgPaths.waveMdPath(regActiveWn);
    extraLine = `\n[PROGRAM: slug=${regWp.program_slug || resolvedProgPaths.slug} | active=W${regActiveWn}/${regWp.waves.length} | program_md=${regWp.program_md_path}${regWaveMd ? ` | wave_md=${regWaveMd}` : ''}]`;
  }
  saveWorkspaceState(entry);
  return { extraLine, phaseMarked: true };
}

function resolveSessionHealthFastPath(args, entry, state, deps) {
  const getSession = deps && typeof deps.getSessionHandler === 'function' ? deps.getSessionHandler : null;
  if (!getSession) return null;
  if (args.resume === true) return getSession().handleSessionGetHealth(args, entry, state);
  const hasPlanningFlags = Boolean(
    args.verify_blueprint === true || args.mark_ccplan_passed === true || args.verify_audit_chain === true ||
    args.list_defects === true || args.log_defect || args.resolve_defect ||
    args.diff_hunk_digest || args.expected_diff_hunk_digest ||
    args.wave_num !== undefined || args.reset_waves === true || args.program_slug || args.program_md_path ||
    (Array.isArray(args.resolve_defects) && args.resolve_defects.length > 0) ||
    (Array.isArray(args.defects_observed) && args.defects_observed.length > 0) ||
    (args.register_waves !== undefined && args.register_waves !== null) ||
    args.mark_xplan_verdict || args.probe_baseline === true || args.verbose === true
  );
  const hasActivePlan = Boolean(state && (
    (state.plan && Array.isArray(state.plan.steps) && state.plan.steps.length > 0) ||
    state.stage === 'AWAITING_APPROVAL' || state.stage === 'STAGE_2_EXECUTION'
  ));
  const hasExplicitSessionArgs = Boolean(args.compact === true || args.channel_name || args.conversation_id || args.resuming_conversation_id || args.format);
  const isSessionProfile = Boolean(args.profile === 'session' || global.__PLANNING_GUARD_PROFILE__ === 'session' || String(process.env.AGY_PLANNING_PROFILE || '').trim().toLowerCase() === 'session');
  const wantCleanHealth = !hasPlanningFlags && Boolean(
    args.health_only === true || args.desk_mode === 'advisory' || isSessionProfile ||
    (!hasActivePlan && hasExplicitSessionArgs)
  );
  return wantCleanHealth ? getSession().handleSessionGetHealth(args, entry, state) : null;
}

function executeGetStatus(args, entry, state, deps = {}) {
  const fastHealth = resolveSessionHealthFastPath(args || {}, entry, state, deps);
  if (fastHealth) return fastHealth;
  const gate = ensureStatusDbAndModelGate(args, entry, state);
  if (!gate.ok) return gate.errorResult;
  const { staleCheck, hasSchemaDrift, staleBanner } = gate;
  const defectAct = handleStatusDefectActions(args, entry, staleBanner);
  if (defectAct.handled) return defectAct.result;
  const composedReadOnlyBlocks = [];
  let composedReadOnlyError = false;
  let statusExtras = defectAct.defectBanner || '';
  let phaseMarked = false;
  if (args.list_defects === true) {
    const openNow = pgDefects.listOpenDefects({ workspaceRoot: entry.workspaceRoot, laneId: entry.laneId });
    composedReadOnlyBlocks.push(pgDefects.formatDefectLedgerAnir(openNow) || '[DEFECT_LEDGER: 0 OPEN]');
  }
  if (args.verify_audit_chain === true) {
    const ac = handleStatusAuditChainVerify(args, entry);
    if (ac.isError) composedReadOnlyError = true;
    composedReadOnlyBlocks.push(ac.block);
  }
  const hasOther = Boolean(
    args.verify_blueprint === true ||
    args.mark_ccplan_passed === true ||
    (args.register_waves !== undefined && args.register_waves !== null) ||
    args.mark_xplan_verdict ||
    args.verbose === true
  );
  if (composedReadOnlyBlocks.length > 0) {
    if (!hasOther) return { isError: composedReadOnlyError, content: [{ type: 'text', text: `${composedReadOnlyBlocks.join('\n')}${staleBanner}` }] };
    statusExtras += `\n${composedReadOnlyBlocks.join('\n')}`;
  }
  let bpRes = { errorResult: null, extraLine: '', phaseMarked: false };
  if (args.verify_blueprint === true || args.mark_ccplan_passed === true) {
    bpRes = deps.getStatusBlueprint().handleStatusBlueprintAndCcplan(args, entry, state, { composedReadOnlyBlocks, staleBanner });
    if (bpRes.errorResult) return bpRes.errorResult;
  }
  statusExtras += bpRes.extraLine || '';
  phaseMarked = phaseMarked || Boolean(bpRes.phaseMarked);
  const rwRes = handleStatusRegisterWaves(args, entry, state);
  statusExtras += rwRes.extraLine || '';
  phaseMarked = phaseMarked || Boolean(rwRes.phaseMarked);
  let xpRes = { errorResult: null, statusExtras: '', phaseMarked: false };
  if (args.mark_xplan_verdict) {
    xpRes = deps.getStatusXplan().handleStatusMarkXplanVerdict(args, entry, state, staleBanner);
    if (xpRes.errorResult) return xpRes.errorResult;
  }
  statusExtras += xpRes.statusExtras || '';
  phaseMarked = phaseMarked || Boolean(xpRes.phaseMarked);
  const telemetryAlerts = deps.buildStage1TelemetryAlerts(state, args, entry.workspaceRoot);
  return deps.renderStatusResponse(args, entry, state, {
    isVerbose: args.verbose === true,
    phaseMarked, statusExtras, telemetryAlerts, staleCheck, hasSchemaDrift, staleBanner,
    composedReadOnlyError, xplanVerdictArg: xpRes.xplanVerdictArg || '',
    xplanWaveNextBanner: xpRes.xplanWaveNextBanner || '', xplanRunnersLine: xpRes.xplanRunnersLine || '',
    xplanArchiveNotice: xpRes.xplanArchiveNotice || '', xplanConsequenceHint: xpRes.xplanConsequenceHint || ''
  });
}

module.exports = {
  verifiedMigratedDbCache,
  ensureStatusDbAndModelGate,
  handleStatusDefectActions,
  handleStatusAuditChainVerify,
  handleStatusRegisterWaves,
  executeGetStatus
};
