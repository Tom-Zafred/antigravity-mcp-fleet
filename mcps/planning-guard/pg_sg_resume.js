/**
 * planning-guard v7.0.1 - L2 In-Process 1-Call Resume Engine (pg_sg_resume.js)
 * Architecture: Acyclic L2 module (./pg_sg_anir, ./pg_sg_config, ./pg_sg_health, ./pg_db, MAX_LOC <= 360, MAX_FN_LOC <= 80)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const {
  buildSprintReadyTag,
  resolveNextDropdown,
  formatWaveQueueSummary,
  formatProgramRehydrateTag
} = require('./pg_sg_anir');
const { SERVER_VERSION, resetDiscoveryCache } = require('./pg_sg_config');
const { computeSessionHealth } = require('./pg_sg_health');
const { selectActivePendingHandoff, buildResumeMachineDirective } = require('./pg_sg_resume_helpers');
const pgDb = require('./pg_db');

function readHydratedSqliteSnapshot(wsPath, laneId, opts) {
  const dbOpts = { db: opts.db, dbPath: opts.dbPath, laneId };
  let hud = null;
  let pgState = null;
  let waveProgram = null;
  let openDefects = [];
  let archiveHint = { total: 0, pinned: 0, rolling: 0, collections: [] };
  if (!wsPath) return { hud, pgState, waveProgram, openDefects, archiveHint };
  try {
    if (typeof pgDb.loadWorkspaceHudFromSqlite === 'function') {
      const hRes = pgDb.loadWorkspaceHudFromSqlite(wsPath, dbOpts);
      if (hRes && hRes.found && hRes.hud) hud = hRes.hud;
    }
  } catch (err) { void err; }
  try {
    if (typeof pgDb.loadWorkspaceStateFromSqlite === 'function') {
      const sRes = pgDb.loadWorkspaceStateFromSqlite(wsPath, dbOpts);
      pgState = sRes && sRes.state ? sRes.state : (sRes && sRes.stage ? sRes : null);
    }
  } catch (err) { void err; }
  try {
    if (pgState && pgState.wave_program && Array.isArray(pgState.wave_program.waves) && pgState.wave_program.waves.length > 0) {
      waveProgram = pgState.wave_program;
    } else if (typeof pgDb.loadWaveProgramFromSqlite === 'function') {
      const wRes = pgDb.loadWaveProgramFromSqlite(wsPath, dbOpts);
      if (wRes && wRes.found && wRes.waveProgram) waveProgram = wRes.waveProgram;
    }
  } catch (err) { void err; }
  try {
    if (typeof pgDb.listOpenDefectsFromSqlite === 'function') {
      const dRes = pgDb.listOpenDefectsFromSqlite(wsPath, dbOpts);
      openDefects = Array.isArray(dRes) ? dRes : (dRes && Array.isArray(dRes.defects) ? dRes.defects : []);
    }
  } catch (err) { void err; }
  try {
    if (typeof pgDb.listPlanArchivesInSqlite === 'function') {
      const aRes = pgDb.listPlanArchivesInSqlite(wsPath, { ...dbOpts, limit: 20 });
      if (aRes && aRes.ok && Array.isArray(aRes.archives)) {
        const pinned = Number.isFinite(Number(aRes.pinnedCount))
          ? Number(aRes.pinnedCount)
          : aRes.archives.filter((a) => a && a.is_pinned).length;
        const total = Number.isFinite(Number(aRes.totalCount)) ? Number(aRes.totalCount) : aRes.archives.length;
        const cols = Array.from(new Set(aRes.archives.map((a) => a && a.collection_name).filter(Boolean))).slice(0, 4);
        archiveHint = { total, pinned, rolling: Math.max(0, total - pinned), collections: cols };
      }
    }
  } catch (err) { void err; }
  return { hud, pgState, waveProgram, openDefects, archiveHint };
}

function buildPgGateLine(pgState, hud, fallbackDropdown) {
  const src = pgState || hud;
  if (!src || typeof src !== 'object') {
    return `[PG_GATE: STAGE := STAGE_1_DISCUSSION | LOCK := LOCKED | STEP := 0/0 | NEXT := 0 | MODEL := ${fallbackDropdown} | NONCE := none]`;
  }
  const stage = src.stage || 'STAGE_1_DISCUSSION';
  const locked = stage === 'STAGE_2_EXECUTION' ? 'UNLOCKED' : 'LOCKED';
  const total = (src.plan && Array.isArray(src.plan.steps))
    ? src.plan.steps.length
    : (Number.isFinite(Number(src.total_steps)) ? Math.max(0, Number(src.total_steps)) : 0);
  const done = Array.isArray(src.completed_steps)
    ? src.completed_steps.filter((s) => s && s.status !== 'FAILED').length
    : (Number.isFinite(Number(src.completed_steps_count)) ? Math.max(0, Number(src.completed_steps_count)) : 0);
  const next = (total > 0 && done < total)
    ? (Number.isFinite(Number(src.next_step)) && Number(src.next_step) > 0 ? Math.min(total, Number(src.next_step)) : done + 1)
    : 0;
  const nonce = src.plan_nonce || (src.plan && src.plan.plan_nonce) || 'none';
  return `[PG_GATE: STAGE := ${stage} | LOCK := ${locked} | STEP := ${done}/${total} | NEXT := ${next} | MODEL := ${fallbackDropdown} | NONCE := ${nonce}]`;
}

function detectBs07DriftWarnings(sprintReady, pgState, hud, opts) {
  if (!sprintReady || typeof sprintReady !== 'object') return [];
  const warnings = [];
  const liveTree = opts.liveWorkingTreeHash
    || (pgState && pgState.working_tree_hash)
    || (hud && hud.working_tree_hash)
    || '';
  if (sprintReady.working_tree_hash && sprintReady.working_tree_hash !== 'untracked'
    && liveTree && liveTree !== 'untracked' && sprintReady.working_tree_hash !== liveTree) {
    warnings.push(`TREE_MISMATCH(handoff=${sprintReady.working_tree_hash}!=live=${liveTree})`);
  }
  const liveNonce = (pgState && pgState.plan_nonce) || (hud && hud.plan_nonce) || '';
  if (sprintReady.plan_nonce && liveNonce && sprintReady.plan_nonce !== liveNonce) {
    warnings.push(`NONCE_MISMATCH(handoff=${sprintReady.plan_nonce}!=live=${liveNonce})`);
  }
  return warnings;
}

function formatArchiveHintLine(hint) {
  if (!hint || hint.total <= 0) return '';
  const colSuffix = hint.collections.length > 0 ? ` (${hint.collections.join(', ')})` : '';
  return `[ARCHIVE_HINT: TOTAL=${hint.total} | PINNED=${hint.pinned}${colSuffix} | ROLLING=${hint.rolling}]`;
}

function buildResumeLines(ctx) {
  const {
    packet, handoff, nextDropdown, wsPath, elapsedMs, format,
    pgState, hud, waveProgram, openDefects, archiveHint, driftWarnings
  } = ctx;
  const parentId = (handoff && handoff.parent_conversation_id) || packet.parent_conversation_id || 'unknown';
  const lines = [
    `**REQUIRED MODEL: ${nextDropdown}**`,
    `TURN 1 CONTEXT REHYDRATION: ${format === 'json' ? 'JSON' : 'ANIR HIGH-DENSITY'} (v${SERVER_VERSION})`,
    `Parent: [${parentId}](conversation://${parentId}) | Workspace: ${wsPath || 'global'}`,
    `Status: ${handoff.status} | Latency: ${elapsedMs}ms`,
    buildPgGateLine(pgState, hud, nextDropdown)
  ];
  if (packet.sprint_ready) lines.push(buildSprintReadyTag(packet.sprint_ready));
  const directiveLine = buildResumeMachineDirective({ pgState, hud, packet, handoff, nextDropdown });
  if (directiveLine) lines.push(directiveLine);
  const waveTag = formatWaveQueueSummary(waveProgram || packet.wave_program);
  if (waveTag) lines.push(waveTag);
  const progTag = formatProgramRehydrateTag(waveProgram || packet.wave_program);
  if (progTag) lines.push(progTag);
  if (openDefects.length > 0) {
    lines.push(`[OPEN_DEFECTS: COUNT=${openDefects.length} | FIRST=${openDefects[0].id || 'DEF'}:${String(openDefects[0].severity || 'P1').toUpperCase()}]`);
  }
  const archLine = formatArchiveHintLine(archiveHint);
  if (archLine) lines.push(archLine);
  if (packet.unclosed_step_warning) lines.push(`[UNCLOSED_STEP_WARNING: ${packet.unclosed_step_warning}]`);
  if (driftWarnings.length > 0) {
    lines.push(`[BS07_DRIFT_WARNING: ${driftWarnings.join(' | ')} - verify workspace state before resuming execution!]`);
  }
  if (format === 'json') lines.push(JSON.stringify(packet, null, 2));
  else if (packet.anir_state) lines.push(packet.anir_state);
  const pending = Array.isArray(packet.pending_tasks) ? packet.pending_tasks : [];
  if (pending.length > 0) {
    lines.push('IMMEDIATE SPRINT ROADMAP:');
    pending.slice(0, 16).forEach((t, idx) => lines.push(`  ${idx + 1}. [ ] ${String(t).slice(0, 240)}`));
  }
  return lines;
}

function recordResumeLineageSafe(handoff, packet, wsPath, laneId, resumingId, nowMs, opts) {
  if (!handoff || opts.recordLineage === false || opts.readOnly) return;
  try {
    if (typeof pgDb.appendSessionLineageInSqlite === 'function') {
      pgDb.appendSessionLineageInSqlite({
        event: 'RESUME', timestamp: new Date(nowMs).toISOString(),
        parent_conversation_id: handoff.parent_conversation_id || packet.parent_conversation_id || '',
        resuming_conversation_id: resumingId || 'active-successor-session',
        workspace_path: wsPath, workspace_hash: handoff.workspace_hash || '',
        lane_id: laneId, module_name: handoff.module_name || packet.module_name || 'GENERAL'
      }, { db: opts.db, dbPath: opts.dbPath, workspaceRoot: wsPath, laneId, nowMs });
    }
    const cleanResumingId = resumingId ? String(resumingId).trim() : '';
    if (laneId && laneId !== 'default' && cleanResumingId && cleanResumingId !== 'active-successor-session' && wsPath && typeof pgDb.bindConversationToLaneInSqlite === 'function') {
      pgDb.bindConversationToLaneInSqlite(cleanResumingId, wsPath, laneId, { db: opts.db, dbPath: opts.dbPath });
    }
  } catch (err) { void err; }
}

function withSharedPlansDb(opts, fn) {
  const safeOpts = (opts && typeof opts === 'object') ? opts : {};
  const localDb = !safeOpts.db;
  let sharedDb = safeOpts.db || null;
  if (localDb && typeof pgDb.openPlansDb === 'function') {
    try {
      sharedDb = pgDb.openPlansDb({ dbPath: safeOpts.dbPath, readonly: Boolean(safeOpts.readOnly) });
    } catch (dbErr) {
      void dbErr;
      sharedDb = null;
    }
  }
  const runOpts = sharedDb ? { ...safeOpts, db: sharedDb } : safeOpts;
  try {
    return fn(runOpts);
  } finally {
    if (localDb && sharedDb && typeof pgDb.closePlansDb === 'function') {
      try { pgDb.closePlansDb(sharedDb); } catch (clErr) { void clErr; }
    }
  }
}

function resumeSessionState(args = {}, opts = {}) {
  return withSharedPlansDb(opts, (runOpts) => resumeSessionStateWithOpts(args, runOpts));
}

function resumeSessionStateWithOpts(args = {}, opts = {}) {
  const startMs = Date.now();
  const safeArgs = (args && typeof args === 'object') ? args : {};
  const wsPath = String(safeArgs.workspace_path || opts.workspacePath || '').trim();
  const reqChan = safeArgs.channel_name ? String(safeArgs.channel_name).trim() : '';
  const reqLane = (safeArgs.lane || safeArgs.laneId) ? pgDb.normalizeLaneId(safeArgs.lane || safeArgs.laneId) : '';
  const format = String(safeArgs.format || 'anir').toLowerCase();
  const resumingId = String(safeArgs.resuming_conversation_id || safeArgs.conversation_id || '').trim();
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Math.floor(Number(opts.nowMs)) : Date.now();
  const wantConsume = opts.consume !== false && !opts.readOnly;
  let targetLane = reqLane;
  let targetChan = reqChan;
  if (!reqLane && !reqChan && typeof pgDb.listPendingSessionHandoffsInSqlite === 'function') {
    const listed = pgDb.listPendingSessionHandoffsInSqlite(wsPath, { db: opts.db, dbPath: opts.dbPath });
    if (listed && listed.ok && Array.isArray(listed.handoffs) && listed.handoffs.length > 1) {
      const picked = selectActivePendingHandoff(listed.handoffs, {
        getLaneState: (lId) => {
          if (!wsPath || typeof pgDb.loadWorkspaceStateFromSqlite !== 'function') return null;
          const sRes = pgDb.loadWorkspaceStateFromSqlite(wsPath, { db: opts.db, dbPath: opts.dbPath, laneId: lId });
          return sRes && sRes.state ? sRes.state : (sRes && sRes.stage ? sRes : null);
        }
      });
      if (picked && picked.handoff) {
        targetLane = picked.handoff.lane_id || '';
        targetChan = picked.handoff.channel_name || '';
      }
    }
  }
  const loadRes = pgDb.loadPendingSessionHandoffFromSqlite(wsPath, {
    db: opts.db, dbPath: opts.dbPath, lane: targetLane || undefined,
    channel_name: targetChan || undefined, consume: wantConsume,
    resumingConversationId: resumingId || undefined, nowMs
  });
  const laneId = (loadRes && loadRes.handoff && loadRes.handoff.lane_id) || reqLane || 'default';
  const snap = readHydratedSqliteSnapshot(wsPath, laneId, opts);
  if (!loadRes || !loadRes.found || !loadRes.handoff) {
    const fallbackDropdown = resolveNextDropdown([], { pgState: snap.pgState || snap.hud });
    const notice = reqChan || reqLane
      ? `[RESUME_NOTICE: NO_MATCHING_HANDOFF (channel=${reqChan || 'any'}, lane=${reqLane || 'any'})]`
      : '[RESUME_NOTICE: NO_PENDING_HANDOFF]';
    const lines = [
      `**REQUIRED MODEL: ${fallbackDropdown}**`,
      notice,
      buildPgGateLine(snap.pgState, snap.hud, fallbackDropdown)
    ];
    const waveTag = formatWaveQueueSummary(snap.waveProgram);
    if (waveTag) lines.push(waveTag);
    const archLine = formatArchiveHintLine(snap.archiveHint);
    if (archLine) lines.push(archLine);
    return {
      ok: true, found: false, consumed: false, laneId, nextDropdown: fallbackDropdown,
      elapsedMs: Date.now() - startMs, handoff: null, pgState: snap.pgState,
      hud: snap.hud, waveProgram: snap.waveProgram, openDefects: snap.openDefects,
      archiveHint: snap.archiveHint, driftWarnings: [], text: lines.join('\n')
    };
  }
  const handoff = loadRes.handoff;
  const packet = (handoff.packet && typeof handoff.packet === 'object') ? handoff.packet : {};
  if (wantConsume) {
    recordResumeLineageSafe(handoff, packet, wsPath, laneId, resumingId, nowMs, opts);
    resetDiscoveryCache();
  }
  const nextDropdown = resolveNextDropdown(packet.pending_tasks || [], { pgState: snap.pgState || snap.hud, packet });
  const driftWarnings = detectBs07DriftWarnings(packet.sprint_ready, snap.pgState, snap.hud, opts);
  const elapsedMs = Date.now() - startMs;
  const lines = buildResumeLines({
    packet, handoff, nextDropdown, wsPath, elapsedMs, format,
    pgState: snap.pgState, hud: snap.hud, waveProgram: snap.waveProgram,
    openDefects: snap.openDefects, archiveHint: snap.archiveHint, driftWarnings
  });
  return {
    ok: true, found: true, consumed: wantConsume, laneId, handoffId: handoff.handoff_id,
    nextDropdown, elapsedMs, handoff, packet, pgState: snap.pgState, hud: snap.hud,
    waveProgram: snap.waveProgram, openDefects: snap.openDefects, archiveHint: snap.archiveHint,
    driftWarnings, text: lines.join('\n')
  };
}

function computeHealthWithResume(args = {}, opts = {}) {
  const safeArgs = (args && typeof args === 'object') ? args : {};
  const safeOpts = (opts && typeof opts === 'object') ? opts : {};
  if (!safeOpts.db && !safeOpts.readOnly && typeof pgDb.openPlansDb === 'function') {
    let roDb = null;
    try {
      roDb = pgDb.openPlansDb({ dbPath: safeOpts.dbPath, readonly: true });
    } catch (roErr) {
      void roErr;
      roDb = null;
    }
    if (roDb) {
      try {
        const roOpts = { ...safeOpts, db: roDb, readOnly: true };
        const peekHealth = computeSessionHealth(safeArgs, roOpts);
        if (peekHealth && peekHealth.ok === false) return peekHealth;
        const pendingInfo = peekHealth && peekHealth.pendingHandoffs;
        const pendingCount = (pendingInfo && Number(pendingInfo.pendingCount)) || 0;
        const resumeNeedsWrite = Boolean(safeArgs.resume && (pendingCount > 0 || (pendingInfo && pendingInfo.skipped)));
        const needsWrite = Boolean(peekHealth && (peekHealth.dirty || safeOpts.forcePersist || resumeNeedsWrite));
        if (!needsWrite) {
          if (!safeArgs.resume) return peekHealth;
          const resumeRes = resumeSessionStateWithOpts(safeArgs, roOpts);
          const combinedText = `${peekHealth.text || ''}\n\n${resumeRes.text || ''}`.trim();
          return { ...peekHealth, resume: resumeRes, found: resumeRes.found, nextDropdown: resumeRes.nextDropdown, text: combinedText };
        }
      } finally {
        if (typeof pgDb.closePlansDb === 'function') {
          try { pgDb.closePlansDb(roDb); } catch (clErr) { void clErr; }
        }
      }
    }
  }
  return withSharedPlansDb(safeOpts, (runOpts) => {
    const healthRes = computeSessionHealth(safeArgs, runOpts);
    if (healthRes && healthRes.ok === false) return healthRes;
    if (!safeArgs.resume) return healthRes;
    const resumeRes = resumeSessionStateWithOpts(safeArgs, runOpts);
    const combinedText = `${healthRes.text || ''}\n\n${resumeRes.text || ''}`.trim();
    return { ...healthRes, resume: resumeRes, found: resumeRes.found, nextDropdown: resumeRes.nextDropdown, text: combinedText };
  });
}

module.exports = { resumeSessionState, computeHealthWithResume };
