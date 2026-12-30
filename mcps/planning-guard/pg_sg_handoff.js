/**
 * planning-guard v7.0.1 - L2 In-Process SQLite Session Handoff & Lineage Engine (pg_sg_handoff.js)
 * Architecture: Acyclic L2 module (./pg_sg_anir, ./pg_sg_config, ./pg_db, MAX_LOC <= 360, MAX_FN_LOC <= 80)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { redactBeforeTruncate, enforceHandoffBudget, buildSprintReadyTag, resolveNextDropdown } = require('./pg_sg_anir');
const { SERVER_VERSION, getSessionConfigPaths, resetDiscoveryCache, atomicWriteFileSync } = require('./pg_sg_config');
const pgDb = require('./pg_db');

const EXPORT_IDEMPOTENCY_WINDOW_MS = 60000;
const EXPORT_IDEMPOTENCY_CACHE_MAX = 64;
const DEFAULT_CONSTRAINTS = ['!EM_DASH', '!GIT_COMMANDS', '!PROPRIETARY_TOKENS'];
const recentExportCache = new Map();

function findVcsRoot(wsPath) {
  if (!wsPath || typeof wsPath !== 'string') return { system: 'none', root: '' };
  let curr = path.resolve(wsPath);
  for (let i = 0; i < 8; i++) {
    try {
      if (fs.existsSync(path.join(curr, '.svn'))) return { system: 'svn', root: curr };
      if (fs.existsSync(path.join(curr, '.git'))) return { system: 'git', root: curr };
    } catch (err) { void err; }
    const parent = path.dirname(curr);
    if (!parent || parent === curr) break;
    curr = parent;
  }
  return { system: 'none', root: path.resolve(wsPath) };
}

function parseSvnStatusOutput(stdout) {
  const modified = []; const conflicted = []; const unversioned = [];
  const col0Set = new Set([' ', 'A', 'D', 'M', 'R', 'C', 'X', 'I', '?', '!', '~']);
  const col1Set = new Set([' ', 'M', 'C']);
  const col6Set = new Set([' ', 'C']);
  for (const l of String(stdout || '').split(/\r?\n/)) {
    if (!l || l.length < 9 || l.charAt(7) !== ' ') continue;
    if (l.startsWith('---') || l.startsWith('>') || /^Summary of conflicts:/i.test(l)) continue;
    const c0 = l.charAt(0); const c1 = l.charAt(1); const c6 = l.charAt(6);
    if (!col0Set.has(c0) || !col1Set.has(c1) || !col6Set.has(c6)) continue;
    const file = l.substring(8).trim();
    if (!file) continue;
    if (c0 === 'C' || c1 === 'C' || c6 === 'C') conflicted.push(file);
    else if (c0 === '?' || c0 === 'I') unversioned.push(file);
    else if (c0 !== ' ' || c1 !== ' ') modified.push(file);
  }
  return { modified, conflicted, unversioned };
}

function parseGitStatusOutput(stdout) {
  const modified = []; const conflicted = []; const unversioned = [];
  for (const l of String(stdout || '').split(/\r?\n/).filter(Boolean)) {
    if (l.length < 4) continue;
    const xy = l.substring(0, 2); const file = l.substring(3).trim();
    if (!file) continue;
    if (xy === 'UU' || xy === 'AA' || xy === 'DD' || xy.includes('U')) conflicted.push(file);
    else if (xy === '??') unversioned.push(file);
    else modified.push(file);
  }
  return { modified, conflicted, unversioned };
}

function detectVcsSync(wsPath, opts = {}) {
  const vcs = findVcsRoot(wsPath);
  if (opts.skipVcs || vcs.system === 'none') {
    return {
      system: 'none', root: vcs.root || String(wsPath || ''),
      files_under_test: [], conflicted_files: [], unversioned_files: [],
      modified_count: 0, unversioned_count: 0, conflicted_count: 0, has_conflicts: false, is_dirty: false
    };
  }
  const timeout = Number.isFinite(Number(opts.timeoutMs)) ? Number(opts.timeoutMs) : 15000;
  const run = typeof opts.spawnSyncFn === 'function' ? opts.spawnSyncFn : spawnSync;
  const ioOpts = { cwd: vcs.root, encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 };
  let res;
  try { res = run(vcs.system, vcs.system === 'svn' ? ['status'] : ['status', '--porcelain'], ioOpts); } catch (err) { res = { error: err, stdout: '', stderr: err ? err.message : 'vcs spawn failed', status: 1 }; }
  const stderrText = String((res && res.stderr) || '').trim();
  const stdoutText = String((res && res.stdout) || '');
  const isErr = Boolean(!res || res.error || res.status !== 0 || (vcs.system === 'svn' ? /\b(?:W155007|E155007)\b|is not a working copy/i.test(stderrText) : /\bfatal:|not a git repository/i.test(stderrText)));
  const parsed = vcs.system === 'svn' ? parseSvnStatusOutput(stdoutText) : parseGitStatusOutput(stdoutText);
  const out = {
    system: vcs.system, root: vcs.root,
    files_under_test: parsed.modified, conflicted_files: parsed.conflicted, unversioned_files: parsed.unversioned,
    modified_count: parsed.modified.length, unversioned_count: parsed.unversioned.length,
    conflicted_count: parsed.conflicted.length, has_conflicts: parsed.conflicted.length > 0,
    is_dirty: Boolean(parsed.modified.length > 0 || parsed.unversioned.length > 0 || parsed.conflicted.length > 0)
  };
  if (isErr) out.vcs_error = stderrText || (res && res.error ? res.error.message : `${vcs.system} status failed`);
  return out;
}

function computeExportFingerprint(safeArgs, wsHash, laneId) {
  const normArr = (arr, fb) => (Array.isArray(arr) ? arr.map((x) => String(x)) : fb);
  return crypto.createHash('sha256').update(JSON.stringify({
    conversation_id: String(safeArgs.conversation_id || '').trim(),
    wsHash: String(wsHash || ''), lane_id: String(laneId || 'default'),
    module_name: String(safeArgs.module_name || '').trim(),
    completed_milestones: normArr(safeArgs.completed_milestones, []),
    pending_tasks: normArr(safeArgs.pending_tasks, []),
    active_constraints: normArr(safeArgs.active_constraints, DEFAULT_CONSTRAINTS),
    format: String(safeArgs.format || 'anir').toLowerCase()
  }), 'utf8').digest('hex');
}

function buildDedupeResult(card, ageMs, extra = {}) {
  const ageSec = Math.max(0, Math.floor(ageMs / 1000));
  const lines = String(card || '').split('\n');
  const tag = `[EXPORT_DEDUPED|AGE=${ageSec}s|WINDOW=60s]`;
  const text = (lines.length > 0 && lines[0].startsWith('**NEXT MODEL DROPDOWN:')) ? [lines[0], tag, ...lines.slice(1)].join('\n') : `${tag}\n${card || ''}`;
  return { ok: true, deduped: true, ageMs, text, ...extra };
}

function readSafePgContext(wsPath, laneId, opts) {
  const dbOpts = { db: opts.db, dbPath: opts.dbPath, laneId };
  let pgState = null; let openDefects = []; let receipt = null;
  let activeTier = String(opts.activeTier || 'UNK').toUpperCase();
  try { if (typeof pgDb.loadWorkspaceStateFromSqlite === 'function') { const l = pgDb.loadWorkspaceStateFromSqlite(wsPath, dbOpts); pgState = l && l.state ? l.state : l; } } catch (err) { void err; }
  try { if (typeof pgDb.listOpenDefectsFromSqlite === 'function') { const d = pgDb.listOpenDefectsFromSqlite(wsPath, dbOpts); openDefects = Array.isArray(d) ? d : (d && Array.isArray(d.defects) ? d.defects : []); } } catch (err) { void err; }
  try {
    if (typeof pgDb.getLatestReceiptFromSqlite === 'function') {
      const rRes = pgDb.getLatestReceiptFromSqlite(wsPath, dbOpts);
      const rec = rRes && rRes.receipt ? rRes.receipt : rRes;
      if (rec && rec.status) receipt = { status: rec.status, working_tree_hash: rec.working_tree_hash || 'none', receipt_sig: rec.receipt_sig || null };
    }
  } catch (err) { void err; }
  try {
    if (activeTier === 'UNK' && opts.conversationId && typeof pgDb.readSessionHealthCacheFromSqlite === 'function') {
      const hc = pgDb.readSessionHealthCacheFromSqlite(opts.conversationId, dbOpts);
      if (hc && hc.found && hc.entry && hc.entry.model_tier) activeTier = String(hc.entry.model_tier).toUpperCase();
    }
  } catch (err) { void err; }
  return { pgState, openDefects, receipt, activeTier };
}

function buildSprintReadyAndWave(pgState, pendingTasks, moduleName, receipt) {
  let sprintReady = null; let unclosedStepWarning = '';
  const wfPhase = pgState ? String(pgState.workflow_phase || '').toUpperCase() : '';
  const stage = pgState ? String(pgState.stage || '').toUpperCase() : '';
  const isMidSprintExec = (stage === 'STAGE_1_DISCUSSION' && wfPhase === 'EXECUTING');
  if (pgState && (stage === 'AWAITING_APPROVAL' || stage === 'STAGE_2_EXECUTION' || isMidSprintExec)) {
    const steps = pgState.plan && Array.isArray(pgState.plan.steps) ? pgState.plan.steps : [];
    const total = steps.length || (Number.isFinite(Number(pgState.total_steps)) ? Number(pgState.total_steps) : 0);
    const done = Array.isArray(pgState.completed_steps) ? pgState.completed_steps.filter((s) => s && s.status !== 'FAILED').length : (Number.isFinite(Number(pgState.completed_steps_count)) ? Number(pgState.completed_steps_count) : 0);
    if (total > 0 && done < total) {
      const nextStep = Math.min(total, done + 1);
      sprintReady = {
        active_feature: redactBeforeTruncate(String(pgState.active_feature || moduleName || ''), 120),
        stage: pgState.stage, next_step: nextStep, total_steps: total,
        recommended_dropdown: resolveNextDropdown(pendingTasks, { pgState }),
        lane_id: pgState.lane_id || 'default', plan_path: (pgState.plan && pgState.plan.plan_path) || '',
        working_tree_hash: pgState.working_tree_hash || (receipt && receipt.working_tree_hash) || 'untracked',
        plan_nonce: pgState.plan_nonce || (pgState.plan && pgState.plan.plan_nonce) || null
      };
      if (stage === 'STAGE_2_EXECUTION' || isMidSprintExec) unclosedStepWarning = `${stage} active with unclosed step ${nextStep}/${total} (${done} completed)`;
    }
  }
  const waveProgram = (pgState && pgState.wave_program && Array.isArray(pgState.wave_program.waves) && pgState.wave_program.waves.length > 0) ? pgState.wave_program : null;
  return { sprintReady, waveProgram, unclosedStepWarning };
}

function formatActionCard(packet, bytes, elapsedMs, wsHash, laneId, format, conflictWarning, targetDesc) {
  const nextDropdown = packet.model_routing.next_dropdown;
  const baseCmd = packet.sprint_ready ? '/resume sprint' : '/resume';
  const resumeCmd = laneId !== 'default' ? `${baseCmd} (lane: ${laneId})` : baseCmd;
  const sprintLine = packet.sprint_ready ? `\n${buildSprintReadyTag(packet.sprint_ready)}` : '';
  const unclosedLine = packet.unclosed_step_warning ? `\n[UNCLOSED_STEP_WARNING: ${packet.unclosed_step_warning}]` : '';
  const coPilot = `[CO-PILOT NEXT STEP]: New chat -> Select '${nextDropdown}' -> run \`${resumeCmd}\``;
  const promptBlock = `RESUME_PROMPT:\n\`\`\`text\n${resumeCmd}\n\`\`\``;
  if (format === 'json') {
    return [
      `**NEXT MODEL DROPDOWN: ${nextDropdown}**`,
      `SESSION HAND-OFF PACKET EXPORTED (v${SERVER_VERSION})`,
      `Stored: ${targetDesc} | Workspace: ${wsHash || 'global'} | [LANE: ${laneId}]`,
      `Payload Size: ${bytes} bytes (${elapsedMs}ms) | Pending: ${packet.pending_tasks.length}`,
      `Recommended Next Dropdown: ${nextDropdown} (From: ${packet.model_routing.active_tier})${conflictWarning}${sprintLine}${unclosedLine}`,
      coPilot, promptBlock
    ].join('\n');
  }
  return [
    `**NEXT MODEL DROPDOWN: ${nextDropdown}**`,
    `SESSION HAND-OFF PACKET EXPORTED (v${SERVER_VERSION} ANIR)`,
    `Stored: ${targetDesc} (${bytes}B | ${elapsedMs}ms | ws:${wsHash || 'global'} | lane:${laneId})`,
    `Next Dropdown: ${nextDropdown} | State: PENDING_RESUMPTION${conflictWarning}`,
    `${packet.anir_state}`, coPilot, `Next: New tab -> Select '${nextDropdown}' -> ${resumeCmd}`, promptBlock
  ].join('\n');
}

function validateExportArgs(safeArgs) {
  const missing = [];
  for (const k of ['conversation_id', 'workspace_path', 'module_name']) {
    if (!safeArgs[k] || typeof safeArgs[k] !== 'string' || !safeArgs[k].trim()) missing.push(k);
  }
  if (!Array.isArray(safeArgs.completed_milestones)) missing.push('completed_milestones');
  if (!Array.isArray(safeArgs.pending_tasks)) missing.push('pending_tasks');
  return missing;
}

function buildBudgetedExportPacket(safeArgs, wsPath, wsHash, laneId, convId, vcsResult, ctx, nowMs) {
  const defectTasks = ctx.openDefects.filter((d) => d && d.summary).map((d) => `[DEFECT:${d.id || 'OPEN'}|${String(d.severity || 'P1').toUpperCase()}] ${String(d.summary).trim()}`);
  const pendingList = [...defectTasks, ...safeArgs.pending_tasks.filter(Boolean)];
  const sw = buildSprintReadyAndWave(ctx.pgState, pendingList, safeArgs.module_name, ctx.receipt);
  const nextDropdown = resolveNextDropdown(pendingList, { pgState: ctx.pgState });
  if (sw.sprintReady) sw.sprintReady.recommended_dropdown = nextDropdown;
  const auditedMilestones = safeArgs.completed_milestones.map((m) => (
    ctx.receipt && (ctx.receipt.status === 'VERIFIED_FAIL' || ctx.receipt.status === 'PARTIAL') && /\b(?:all\s+(?:\w+\s+){0,3}(?:tests?|gates?)\s+pass(?:ed)?|verified_pass)\b/i.test(String(m))
      ? `[UNVERIFIED_CLAIM: RECEIPT_IS_${ctx.receipt.status}] ${m}`
      : String(m)
  ));
  const basePacket = {
    version: SERVER_VERSION, timestamp: new Date(nowMs).toISOString(),
    parent_conversation_id: convId, deep_link: `conversation://${convId}`,
    workspace_path: wsPath, workspace_hash: wsHash, lane_id: laneId,
    module_name: redactBeforeTruncate(safeArgs.module_name.trim(), 120),
    completed_milestones: auditedMilestones.map((m) => redactBeforeTruncate(m, 220)),
    execution_receipt_attestation: ctx.receipt,
    active_constraints: (Array.isArray(safeArgs.active_constraints) && safeArgs.active_constraints.length > 0 ? safeArgs.active_constraints : DEFAULT_CONSTRAINTS).map((c) => redactBeforeTruncate(String(c), 160)),
    pending_tasks: pendingList.map((t) => redactBeforeTruncate(String(t), 220)),
    model_routing: { active_tier: ctx.activeTier, next_dropdown: nextDropdown },
    sprint_ready: sw.sprintReady,
    ...(sw.waveProgram ? { wave_program: sw.waveProgram } : {}),
    ...(sw.unclosedStepWarning ? { unclosed_step_warning: sw.unclosedStepWarning } : {}),
    vcs_status: { ...vcsResult }, status: 'PENDING_RESUMPTION'
  };
  return { nextDropdown, budgeted: enforceHandoffBudget(basePacket, 6144) };
}

function persistExportArtifacts(wsPath, wsHash, laneId, convId, safeArgs, vcsResult, budgeted, opts, nowMs) {
  const saveRes = pgDb.saveSessionHandoffInSqlite(wsPath, budgeted.packet, {
    db: opts.db, dbPath: opts.dbPath, laneId, channelName: safeArgs.channel_name, nowMs
  });
  try {
    pgDb.appendSessionLineageInSqlite({
      event: 'EXPORT', timestamp: budgeted.packet.timestamp, conversation_id: convId,
      workspace_path: wsPath, workspace_hash: wsHash, lane_id: laneId,
      module_name: budgeted.packet.module_name, milestones_count: safeArgs.completed_milestones.length,
      pending_count: budgeted.packet.pending_tasks.length, has_conflicts: Boolean(vcsResult.has_conflicts)
    }, { db: opts.db, dbPath: opts.dbPath, workspaceRoot: wsPath, laneId, nowMs });
  } catch (err) { void err; }
  if (opts.mirrorLegacyFiles) {
    try { atomicWriteFileSync(path.join(getSessionConfigPaths(opts).workspacesDir, `${wsHash}.json`), budgeted.serialized); } catch (err) { void err; }
  }
  resetDiscoveryCache();
  return saveRes;
}

function exportSessionState(args = {}, opts = {}) {
  const startMs = Date.now();
  const safeArgs = (args && typeof args === 'object') ? args : {};
  const missing = validateExportArgs(safeArgs);
  if (missing.length > 0) {
    return { ok: false, isError: true, error: 'VALIDATION_ERROR', missingFields: missing, text: `session_export_state validation error: missing or invalid required field(s): ${missing.join(', ')}.` };
  }
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Math.floor(Number(opts.nowMs)) : Date.now();
  const wsPath = safeArgs.workspace_path.trim();
  const convId = safeArgs.conversation_id.trim();
  const wsHash = pgDb.computeWorkspaceHash(wsPath);
  const laneId = pgDb.normalizeLaneId(safeArgs.lane || safeArgs.laneId || opts.lane || 'default');
  const format = String(safeArgs.format || 'anir').toLowerCase();
  const fingerprint = computeExportFingerprint(safeArgs, wsHash, laneId);
  const cacheKey = `${wsHash}|${laneId}|${safeArgs.channel_name || ''}|${opts.dbPath || ''}`;
  if (!safeArgs.force && !opts.force) {
    const cached = recentExportCache.get(cacheKey);
    if (cached && cached.fingerprint === fingerprint && (nowMs - cached.tsMs) >= 0 && (nowMs - cached.tsMs) <= EXPORT_IDEMPOTENCY_WINDOW_MS) {
      return buildDedupeResult(cached.actionCard, nowMs - cached.tsMs, { handoffId: cached.handoffId, packet: cached.packet, nextDropdown: cached.nextDropdown });
    }
  }
  const vcsResult = opts.vcsResult || detectVcsSync(wsPath, opts);
  const ctx = readSafePgContext(wsPath, laneId, { ...opts, conversationId: convId });
  const { nextDropdown, budgeted } = buildBudgetedExportPacket(safeArgs, wsPath, wsHash, laneId, convId, vcsResult, ctx, nowMs);
  const saveRes = persistExportArtifacts(wsPath, wsHash, laneId, convId, safeArgs, vcsResult, budgeted, opts, nowMs);
  const conflictWarning = vcsResult.has_conflicts ? `\n[!] CAUTION: Unresolved merge conflicts in ${vcsResult.conflicted_files.length} file(s): ${vcsResult.conflicted_files.join(', ')}` : '';
  const targetDesc = saveRes && saveRes.ok ? `sqlite:session_handoffs:${saveRes.handoffId}` : 'sqlite:unavailable';
  const actionCard = formatActionCard(budgeted.packet, budgeted.bytes, Date.now() - startMs, wsHash, laneId, format, conflictWarning, targetDesc);
  const saveOk = Boolean(saveRes && saveRes.ok === true);
  if (saveOk) {
    if (recentExportCache.size >= EXPORT_IDEMPOTENCY_CACHE_MAX) {
      const oldest = recentExportCache.keys().next().value;
      if (oldest !== undefined) recentExportCache.delete(oldest);
    }
    recentExportCache.set(cacheKey, { fingerprint, tsMs: nowMs, actionCard, handoffId: saveRes && saveRes.handoffId, packet: budgeted.packet, nextDropdown });
  }
  return { ok: saveOk, deduped: false, handoffId: saveRes && saveRes.handoffId ? saveRes.handoffId : null, bytes: budgeted.bytes, compacted: budgeted.compacted, nextDropdown, packet: budgeted.packet, text: actionCard };
}

function inspectSessionLineage(args = {}, opts = {}) {
  const startMs = Date.now();
  const safeArgs = (args && typeof args === 'object') ? args : {};
  const rawMax = parseInt(safeArgs.max_entries, 10);
  const maxEntries = Math.max(1, Math.min(200, Number.isFinite(rawMax) ? rawMax : 10));
  const qRes = pgDb.querySessionLineageFromSqlite({
    db: opts.db, dbPath: opts.dbPath, workspaceRoot: safeArgs.workspace_path || opts.workspacePath,
    parentConversationId: safeArgs.parent_conversation_id, childConversationId: safeArgs.child_conversation_id, maxEntries
  });
  const entries = (qRes && Array.isArray(qRes.entries)) ? qRes.entries : [];
  if (entries.length > 0) {
    const lines = [`=== CONVERSATION LINEAGE DAG LEDGER (${Date.now() - startMs}ms) ===`, `Showing ${entries.length} transition(s) (limit=${maxEntries})`, ''];
    entries.forEach((rec, idx) => {
      const prefix = idx === 0 ? '> [ACTIVE / RECENT] ' : '  +-- ';
      const ev = String(rec.event_type || 'EVENT').toUpperCase();
      const pId = String(rec.parent_conversation_id || rec.child_conversation_id || 'unknown').slice(0, 8);
      const cId = String(rec.child_conversation_id || 'unknown').slice(0, 8);
      lines.push(ev === 'RESUME' ? `${prefix}RESUME [${rec.created_at}] ${pId}... --> ${cId}... (Module: ${rec.module_name || 'GENERAL'})` : `${prefix}${ev} [${rec.created_at}] Session: ${cId}... (Module: ${rec.module_name || 'GENERAL'})`);
    });
    return { ok: true, source: 'sqlite', maxEntries, entries, text: lines.join('\n') };
  }
  const nodes = [];
  if (!opts.skipBrainFallback) {
    const { brainDir } = getSessionConfigPaths(opts);
    if (fs.existsSync(brainDir)) {
      for (const d of fs.readdirSync(brainDir, { withFileTypes: true })) {
        if (!d.isDirectory() || d.name.length <= 20) continue;
        const tp = path.join(brainDir, d.name, '.system_generated', 'logs', 'transcript.jsonl');
        try { if (fs.existsSync(tp)) { const st = fs.statSync(tp); nodes.push({ id: d.name, mtime: st.mtimeMs, size: st.size }); } } catch (err) { void err; }
      }
      nodes.sort((a, b) => b.mtime - a.mtime);
    }
  }
  const recent = nodes.slice(0, maxEntries);
  const lines = [`=== CONVERSATION LINEAGE DAG (${Date.now() - startMs}ms) ===`, `Total Historical Sessions Found: ${nodes.length}`, ''];
  recent.forEach((n, idx) => lines.push(`${idx === 0 ? '> [ACTIVE / RECENT] ' : '  +-- '}Session: ${n.id} (${(n.size / 1024).toFixed(1)} KB transcript)`));
  return { ok: true, source: 'brain', maxEntries, entries: recent, text: lines.join('\n') };
}

function resetExportIdempotencyCache() { recentExportCache.clear(); }

module.exports = { detectVcsSync, exportSessionState, inspectSessionLineage, resetExportIdempotencyCache };
