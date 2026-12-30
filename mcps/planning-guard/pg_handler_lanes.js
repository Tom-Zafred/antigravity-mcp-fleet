'use strict';

/**
 * planning-guard v7.0.1 - L3 Handler Lanes, Shift-Left Checks & Release Helper (pg_handler_lanes.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:fs, node:path, ./pg_state, ./pg_db, ./pg_handler_common)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  QUICK_FIX_MINIFIED_FILE_REGEX,
  clearWorkspaceBackups,
  computeLanePartitionKey,
  computeLaneScopedWorkingTreeHash,
  getSanitisedTreeHash,
  getSprintManifestPath,
  getWaveManifestDir,
  getWorkspaceEntry,
  getWorkspaceRunnerDir,
  normalizeLaneId,
  resolveWorkspaceStateFile,
  workspaceCache
} = require('./pg_state');
const pgDb = require('./pg_db');
const { extractTargetFilesForStep } = require('./pg_handler_common');

function collectStateTargetFiles(state, workspaceRoot) {
  const out = [];
  const seen = new Set();
  const wsAbs = workspaceRoot ? path.resolve(String(workspaceRoot)) : '';
  const addTarget = (raw) => {
    if (!raw || typeof raw !== 'string') return;
    const cleaned = raw.trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!cleaned) return;
    let rel = cleaned;
    if (wsAbs && path.isAbsolute(cleaned)) {
      const r = path.relative(wsAbs, path.resolve(cleaned)).replace(/\\/g, '/').replace(/^\.\//, '');
      if (r && !r.startsWith('..') && !path.isAbsolute(r)) rel = r;
    }
    const key = rel.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(rel);
    }
  };
  if (!state || typeof state !== 'object') return out;
  for (const lf of (Array.isArray(state.leased_files) ? state.leased_files : [])) addTarget(lf);
  for (const af of ((state.blast_radius && Array.isArray(state.blast_radius.affected_files)) ? state.blast_radius.affected_files : [])) addTarget(af);
  const plan = state.plan;
  if (plan && typeof plan === 'object') {
    for (const tf of (Array.isArray(plan.target_files) ? plan.target_files : [])) addTarget(tf);
    if (plan.anir_ops_by_step && typeof plan.anir_ops_by_step === 'object') {
      for (const sKey of Object.keys(plan.anir_ops_by_step)) {
        for (const tf of extractTargetFilesForStep(state, Number(sKey) || sKey)) addTarget(tf);
      }
    }
    for (const op of (Array.isArray(plan.ir_ops) ? plan.ir_ops : [])) {
      if (op && typeof op === 'object') addTarget(op.file || op.targetFile || op.target_file);
    }
    for (const patch of (Array.isArray(plan.compiled_patches) ? plan.compiled_patches : [])) {
      if (patch && patch.relFile) addTarget(patch.relFile);
    }
  }
  if (state.step_file_baselines && typeof state.step_file_baselines === 'object') {
    for (const sb of Object.values(state.step_file_baselines)) {
      if (sb && typeof sb === 'object') {
        for (const k of Object.keys(sb)) addTarget(k);
      }
    }
  }
  return out;
}

function computeLaneAwareTreeHash(workspaceRoot, targetFiles = [], sharedVcsStatus = null, isMockWs = false) {
  if (isMockWs || !workspaceRoot) {
    return { fullTreeHash: 'untracked', currHash: 'untracked', acceptedHashes: new Set(['untracked']) };
  }
  const fullTreeHash = getSanitisedTreeHash(workspaceRoot, [], sharedVcsStatus);
  const hasTargets = Array.isArray(targetFiles) && targetFiles.length > 0;
  const currHash = (fullTreeHash !== 'untracked' && hasTargets)
    ? computeLaneScopedWorkingTreeHash(workspaceRoot, targetFiles)
    : fullTreeHash;
  const acceptedHashes = new Set([currHash, fullTreeHash].filter(Boolean));
  if (currHash !== 'untracked') acceptedHashes.delete('untracked');
  return { fullTreeHash, currHash, acceptedHashes };
}

function formatTargetFileConflictError(conflicts = []) {
  const lines = [];
  const staleHints = [];
  for (const c of conflicts) {
    const idleMins = Math.round((Number(c.idle_ms) || 0) / 60000);
    const staleTag = c.is_stale ? ` [STALE_LANE_LEASE: idle=${idleMins}m > 30m]` : '';
    lines.push(
      `- Sibling lane \`${c.lane_id}\` (${c.stage}, feature="${c.feature || 'Unnamed'}", owner=\`${c.owner_conversation_id || 'unknown'}\`, idle=${idleMins}m)${staleTag}: ${(c.overlapping_files || []).join(', ')}`
    );
    if (c.is_stale) {
      staleHints.push(`planning_archive(action: "release_lane", lane: "${c.lane_id}")`);
    }
  }
  const remediation = staleHints.length > 0
    ? `Release stale lane lease via \`${staleHints[0]}\`, or narrow this lane's target files to avoid overlapping an active Stage-2 sprint.`
    : 'Wait for the sibling Stage-2 lane to finish/re-lock, or narrow target files so lanes edit disjoint files.';
  return {
    isError: true,
    content: [{
      type: 'text',
      text: `[BLOCKED] **BLOCKED_BY_TARGET_FILE_CONFLICT**: Target file(s) are currently leased by active sibling STAGE_2_EXECUTION lane(s):\n${lines.join('\n')}\n\n*Remediation*: ${remediation}`
    }]
  };
}

function getPlansDbWalStatSig() {
  try {
    const dbPath = pgDb && typeof pgDb.getPlansDbPath === 'function' ? pgDb.getPlansDbPath() : '';
    if (!dbPath) return 'none';
    const resolved = path.resolve(dbPath);
    let mainSig = 'missing';
    try {
      const st = fs.statSync(resolved);
      mainSig = `${st.size}:${st.mtimeMs}`;
    } catch (err) { void err; }
    let walSig = 'missing';
    try {
      const wst = fs.statSync(`${resolved}-wal`);
      walSig = `${wst.size}:${wst.mtimeMs}`;
    } catch (err) { void err; }
    return `${resolved}|${mainSig}|${walSig}`;
  } catch (_) {
    return 'err';
  }
}

function formatLaneSummaryLine(workspaceRoot, laneId, entryCache, options = {}) {
  const safeLane = normalizeLaneId(laneId);
  const opts = (options && typeof options === 'object') ? options : {};
  const laneStatus = String(opts.laneStatus || (entryCache && entryCache.state && entryCache.state.lane_status) || '').toUpperCase();
  const stage = String(opts.stage || (entryCache && entryCache.state && entryCache.state.stage) || '').toUpperCase();
  const exactCount = Boolean(opts.exactCount);
  const sig = getPlansDbWalStatSig();
  if (
    entryCache &&
    entryCache.memoizedLanesCache &&
    entryCache.memoizedLanesCache.sig === sig &&
    entryCache.memoizedLanesCache.laneId === safeLane &&
    entryCache.memoizedLanesCache.laneStatus === laneStatus &&
    entryCache.memoizedLanesCache.stage === stage &&
    entryCache.memoizedLanesCache.exactCount === exactCount
  ) {
    return entryCache.memoizedLanesCache.value;
  }
  const res = (pgDb && typeof pgDb.listWorkspaceLanesInSqlite === 'function')
    ? pgDb.listWorkspaceLanesInSqlite(workspaceRoot, { status: 'ACTIVE' })
    : { activeCount: 0, maxLanes: 12, lanes: [] };
  const maxLanes = Number(res && res.maxLanes) || 12;
  const rawCount = Number(res && res.activeCount) || 0;
  const inActiveList = Boolean(res && Array.isArray(res.lanes) && res.lanes.some(l => l.lane_id === safeLane));
  const isReleasedOrIdle = laneStatus === 'RELEASED' || laneStatus === 'ARCHIVED' || (!inActiveList && stage === 'STAGE_1_DISCUSSION');
  const activeCount = (exactCount || isReleasedOrIdle)
    ? rawCount
    : Math.max(rawCount, inActiveList ? rawCount : 1);
  const value = {
    summary: res,
    line: `[LANE: ${safeLane} | ACTIVE_LANES: ${activeCount}/${maxLanes}]`
  };
  if (entryCache) {
    entryCache.memoizedLanesCache = { sig, laneId: safeLane, laneStatus, stage, exactCount, value };
  }
  return value;
}

const JQUERY_BAN_REGEX = /(?:\bjQuery\s*(?:\(|\.)|\$\.\s*(?:ajax|get|post|getJSON|each|extend|fn)\b|\$\(\s*(?:['"`]|document\b|window\b|this\b|function\s*\())/;

function isShiftLeftExemptFile(rel, exemptList = []) {
  if (!Array.isArray(exemptList) || exemptList.length === 0) return false;
  const norm = String(rel || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  if (!norm) return false;
  const base = path.posix.basename(norm);
  for (const rawPat of exemptList) {
    const pat = String(rawPat || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    if (!pat) continue;
    if (pat === norm || pat === base) return true;
    if (pat.includes('*') || pat.includes('?')) {
      const rxStr = '^' + pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$';
      try {
        if (new RegExp(rxStr, 'i').test(norm) || new RegExp(rxStr, 'i').test(base)) return true;
      } catch (exemptRxErr) {
        void exemptRxErr;
      }
    } else if (norm.endsWith('/' + pat)) {
      return true;
    }
  }
  return false;
}

function isShiftLeftCodeFile(rel) {
  return /\.(?:js|mjs|cjs|ts|tsx|jsx|cs|sql|py|css|aspx|ascx|cshtml|html)$/i.test(String(rel || '')) &&
    !QUICK_FIX_MINIFIED_FILE_REGEX.test(String(rel || ''));
}

function isShiftLeftTestFile(rel) {
  const n = String(rel || '').replace(/\\/g, '/');
  return /(?:^|\/)(?:tests?|__tests__|spec)\/|(?:^|\/)(?:verify|install|uninstall|test_[^/]*|[^/]*[._-](?:test|spec))\.(?:js|ts|py|cs)$/i.test(n);
}

function isUiJqueryCheckFile(rel) {
  const n = String(rel || '').replace(/\\/g, '/');
  if (!/\.(?:js|mjs|cjs|ts|tsx|jsx|aspx|ascx|cshtml|html)$/i.test(n) || QUICK_FIX_MINIFIED_FILE_REGEX.test(n)) return false;
  if (isShiftLeftTestFile(n)) return false;
  if (/(?:^|\/)mcps\//i.test(n)) return false;
  return true;
}

function findShiftLeftLineCoords(text, matchFn, addedLineNumbers) {
  const lines = text.split(/\r?\n/);
  const useAdded = Array.isArray(addedLineNumbers) && addedLineNumbers.length === lines.length;
  const hits = [];
  for (let i = 0; i < lines.length; i++) {
    if (matchFn(lines[i])) {
      const ln = useAdded ? addedLineNumbers[i] : (i + 1);
      hits.push(`@L${ln}`);
      if (hits.length >= 3) break;
    }
  }
  return hits.length > 0 ? hits.join(',') : '';
}

function findShiftLeftQualityViolations(rel, content, opts = {}) {
  const violations = [];
  if (!isShiftLeftCodeFile(rel)) return violations;
  const skipEmdashOnTest = opts.skipEmdashOnTest === true && isShiftLeftTestFile(rel);
  const text = String(content || '');
  const addedLineNumbers = opts && Array.isArray(opts.addedLineNumbers) ? opts.addedLineNumbers : null;
  if (!skipEmdashOnTest && text.includes('\u2014')) {
    const coords = findShiftLeftLineCoords(text, line => line.includes('\u2014'), addedLineNumbers);
    violations.push(`${rel}${coords}: contains forbidden U+2014 em-dash character`);
  }
  if (isUiJqueryCheckFile(rel) && JQUERY_BAN_REGEX.test(text)) {
    const coords = findShiftLeftLineCoords(text, line => JQUERY_BAN_REGEX.test(line), addedLineNumbers);
    violations.push(`${rel}${coords}: contains banned jQuery / $(...) usage (Pure Vanilla JS required)`);
  }
  return violations;
}

function handleArchiveReleaseLane(args, entry, wsRoot) {
  const targetLaneId = normalizeLaneId(args.lane || args.lane_id || args.channel_name || (entry && entry.laneId) || 'default');
  const targetPartitionKey = computeLanePartitionKey(wsRoot, targetLaneId);
  const relRes = (pgDb && typeof pgDb.releaseWorkspaceLaneInSqlite === 'function')
    ? pgDb.releaseWorkspaceLaneInSqlite(wsRoot, targetLaneId, { status: 'RELEASED' })
    : { ok: true, released: false, unboundConversations: 0 };
  try {
    if (pgDb && typeof pgDb.deletePlanDraftFromSqlite === 'function') pgDb.deletePlanDraftFromSqlite(wsRoot, { laneId: targetLaneId });
    const dbRel = (pgDb && typeof pgDb.openPlansDb === 'function') ? pgDb.openPlansDb() : null;
    if (dbRel) {
      try {
        const tblSet = new Set(dbRel.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(r => String(r.name)));
        for (const tbl of ['programs', 'workspace_state', 'plan_drafts']) {
          if (tblSet.has(tbl)) dbRel.prepare(`DELETE FROM ${tbl} WHERE workspace_hash = ?`).run(targetPartitionKey);
        }
      } finally {
        pgDb.closePlansDb(dbRel);
      }
    }
  } catch (err) { void err; }

  let sidecarsRemoved = 0;
  const targetStateInfo = resolveWorkspaceStateFile({ workspace_path: wsRoot, lane: targetLaneId });
  if (targetStateInfo && targetStateInfo.filePath) {
    workspaceCache.delete(targetStateInfo.filePath);
    if (fs.existsSync(targetStateInfo.filePath)) {
      try { fs.rmSync(targetStateInfo.filePath, { force: true }); sidecarsRemoved++; } catch (err) { void err; }
    }
  }
  const manifestSidecar = getSprintManifestPath(wsRoot, targetLaneId);
  if (manifestSidecar && fs.existsSync(manifestSidecar)) {
    try { fs.rmSync(manifestSidecar, { force: true }); sidecarsRemoved++; } catch (err) { void err; }
  }
  const runnerDir = getWorkspaceRunnerDir(wsRoot, targetLaneId);
  if (runnerDir && fs.existsSync(runnerDir)) {
    try { fs.rmSync(runnerDir, { recursive: true, force: true }); sidecarsRemoved++; } catch (err) { void err; }
  }
  const waveDir = getWaveManifestDir(wsRoot, targetLaneId);
  if (waveDir && targetLaneId !== 'default' && fs.existsSync(waveDir)) {
    try { fs.rmSync(waveDir, { recursive: true, force: true }); sidecarsRemoved++; } catch (err) { void err; }
  }
  clearWorkspaceBackups(wsRoot, targetLaneId);

  const remainingLanes = (pgDb && typeof pgDb.listWorkspaceLanesInSqlite === 'function')
    ? pgDb.listWorkspaceLanesInSqlite(wsRoot, { status: 'ACTIVE' })
    : { activeCount: 0, maxLanes: 12, lanes: [] };
  return {
    content: [{
      type: 'text',
      text: `[OK] **LANE_RELEASED**: lane="${targetLaneId}" | active_lanes=${remainingLanes.activeCount}/${remainingLanes.maxLanes || 12} | unbound_conversations=${relRes.unboundConversations || 0} | sidecars_removed=${sidecarsRemoved}`
    }]
  };
}

const AUTO_LANE_TOOLS = new Set([
  'planning_approve_execution',
  'planning_step_complete',
  'planning_get_step',
  'planning_step_control',
  'planning_get_status'
]);
const STATUS_AUTO_LANE_PHASES = new Set(['CCPLAN_PASSED', 'EXECUTING', 'AWAITING_XPLAN']);

function tryAutoResolveUniqueActiveLane(name, safeArgs, entry, convId) {
  if (safeArgs.fast_path || !AUTO_LANE_TOOLS.has(name)) return { entry, blocked: null };
  const st = entry && entry.state ? entry.state : null;
  const stepCount = (st && st.plan && Array.isArray(st.plan.steps)) ? st.plan.steps.length : 0;
  if (!entry || entry.laneId !== 'default' || !st || st.stage !== 'STAGE_1_DISCUSSION' || stepCount > 0) {
    return { entry, blocked: null };
  }
  if (!pgDb || typeof pgDb.listWorkspaceLanesInSqlite !== 'function') return { entry, blocked: null };
  const snap = pgDb.listWorkspaceLanesInSqlite(entry.workspaceRoot, { status: 'ACTIVE' });
  const lanes = (snap && Array.isArray(snap.lanes)) ? snap.lanes : [];
  const matches = lanes.filter((l) => {
    if (!l || !l.lane_id || l.lane_id === 'default') return false;
    if (l.stage === 'AWAITING_APPROVAL' || l.stage === 'STAGE_2_EXECUTION') return true;
    return name === 'planning_get_status' && STATUS_AUTO_LANE_PHASES.has(String(l.workflow_phase || '').toUpperCase());
  });
  if (matches.length === 1) {
    safeArgs.lane = matches[0].lane_id;
    const nextEntry = getWorkspaceEntry(safeArgs);
    if (convId && typeof pgDb.bindConversationToLaneInSqlite === 'function') {
      try { pgDb.bindConversationToLaneInSqlite(convId, nextEntry.workspaceRoot, matches[0].lane_id); } catch (err) { void err; }
    }
    return { entry: nextEntry, blocked: null };
  }
  if (matches.length >= 2 && name === 'planning_approve_execution') {
    const ids = matches.map((m) => m.lane_id).join(', ');
    return {
      entry,
      blocked: {
        isError: true,
        content: [{ type: 'text', text: `[BLOCKED] **BLOCKED_BY_AMBIGUOUS_LANE** | Multiple active non-default lanes found (${ids}). Specify an explicit \`lane\` argument.` }]
      }
    };
  }
  return { entry, blocked: null };
}

module.exports = {
  collectStateTargetFiles,
  computeLaneAwareTreeHash,
  formatTargetFileConflictError,
  getPlansDbWalStatSig,
  formatLaneSummaryLine,
  JQUERY_BAN_REGEX,
  isShiftLeftExemptFile,
  isShiftLeftCodeFile,
  isShiftLeftTestFile,
  isUiJqueryCheckFile,
  findShiftLeftQualityViolations,
  handleArchiveReleaseLane,
  tryAutoResolveUniqueActiveLane
};
