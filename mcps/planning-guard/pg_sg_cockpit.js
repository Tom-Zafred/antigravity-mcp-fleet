/**
 * planning-guard v7.0.1 - L2 SEP-1865 Zero-Token Session Cockpit Engine (pg_sg_cockpit.js)
 * Architecture: Acyclic L2 module (pg_sg_config, pg_sg_host, pg_sg_health, pg_sg_cockpit_plans, context_telemetry, pg_db)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { SERVER_VERSION, getSessionConfigPaths, findTranscriptPath } = require('./pg_sg_config');
const { getHostProcessMemory } = require('./pg_sg_host');
const { computeSessionHealth } = require('./pg_sg_health');
const {
  readInProcessCockpitPlansAndArchives,
  readInProcessWorkspaceLanes,
  computePlansDbRevisionSignature
} = require('./pg_sg_cockpit_plans');
const contextTelemetry = require('./context_telemetry');
const pgDb = require('./pg_db');

const COCKPIT_TELEMETRY_TTL_MS = 30000;
const RECENT_CONVS_TTL_MS = 2000;

let recentConvsCache = { expiresAt: 0, limit: 0, items: [] };
const telemetryCache = new Map();
const revisionCache = new Map();

function resetCockpitCaches() {
  recentConvsCache = { expiresAt: 0, limit: 0, items: [] };
  telemetryCache.clear();
  revisionCache.clear();
}

function listRecentConversations(limit = 8, opts = {}) {
  const maxItems = Math.max(1, Math.min(32, Number(limit) || 8));
  const now = Date.now();
  const bypass = Boolean(opts.homeDir || opts.bypassCache);
  if (!bypass && recentConvsCache.expiresAt > now && recentConvsCache.limit >= maxItems) {
    return recentConvsCache.items.slice(0, maxItems);
  }
  const { brainDir } = getSessionConfigPaths(opts);
  const items = [];
  try {
    if (fs.existsSync(brainDir)) {
      for (const d of fs.readdirSync(brainDir, { withFileTypes: true })) {
        if (!d.isDirectory() || d.name.startsWith('.')) continue;
        const tp = path.join(brainDir, d.name, '.system_generated', 'logs', 'transcript.jsonl');
        if (!fs.existsSync(tp)) continue;
        try {
          const st = fs.statSync(tp);
          items.push({
            id: d.name, shortId: d.name.slice(0, 8), mtimeMs: st.mtimeMs,
            mtimeIso: new Date(st.mtimeMs).toISOString(), sizeKb: Math.max(1, Math.round(st.size / 1024)), active: false
          });
        } catch (err) { void err; }
      }
    }
  } catch (err) { void err; }
  items.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (items.length > 0) items[0].active = true;
  const trimmed = items.slice(0, Math.max(maxItems, 8)).map(({ id, shortId, mtimeIso, sizeKb, active }) => ({
    id, shortId, mtimeIso, sizeKb, active
  }));
  if (!bypass) recentConvsCache = { expiresAt: now + RECENT_CONVS_TTL_MS, limit: Math.max(maxItems, 8), items: trimmed };
  return trimmed.slice(0, maxItems);
}

function getCachedContextTelemetry(preferredModelTier, workspacePath, opts = {}) {
  const tierKey = String(preferredModelTier || 'UNK');
  const wsKey = String(workspacePath || process.cwd());
  const cacheKey = `${tierKey}|${wsKey}|${opts.homeDir || ''}`;
  const now = Date.now();
  const cached = !opts.bypassCache ? telemetryCache.get(cacheKey) : null;
  if (cached && cached.expiresAt > now) return cached.value;
  let baseline = { available: false, reason: 'telemetry_unavailable', activeWalSkipped: 0, scannedClosedCount: 0, groups: [] };
  let diet = { totalEstimatedFixedTokens: 0, skillsCount: 0, mcpServersCount: 0, mcpToolsCount: 0, lazyVsEagerSavedTokens: 0, recommendations: [] };
  const { homeDir } = getSessionConfigPaths(opts);
  try {
    if (contextTelemetry && typeof contextTelemetry.decodeClosedDbContextBaseline === 'function') {
      baseline = contextTelemetry.decodeClosedDbContextBaseline({ preferredModelTier: tierKey }) || baseline;
    }
    if (contextTelemetry && typeof contextTelemetry.auditConfigTokenDiet === 'function') {
      diet = contextTelemetry.auditConfigTokenDiet({ homeDir, workspacePath: wsKey }) || diet;
    }
  } catch (err) {
    baseline = { available: false, reason: err && err.message ? err.message : 'load_failed', activeWalSkipped: 0, scannedClosedCount: 0, groups: [] };
  }
  const value = { baseline, diet, fetchedAtMs: now };
  if (!opts.bypassCache) {
    telemetryCache.set(cacheKey, { expiresAt: now + COCKPIT_TELEMETRY_TTL_MS, value });
    if (telemetryCache.size > 16) {
      const oldest = telemetryCache.keys().next().value;
      if (oldest !== undefined) telemetryCache.delete(oldest);
    }
  }
  return value;
}

function resolveCockpitQuickFiles(workspacePath, opts = {}) {
  const files = [];
  const seen = new Set();
  const addIfExists = (label, filePath) => {
    if (!filePath || typeof filePath !== 'string') return;
    const trimmed = filePath.trim();
    if (!trimmed || /^sqlite:\/\//i.test(trimmed)) return;
    const abs = path.resolve(trimmed);
    if (seen.has(abs) || !fs.existsSync(abs)) return;
    seen.add(abs);
    try { files.push({ label, uri: pathToFileURL(abs).href }); } catch (err) { void err; }
  };
  const ws = workspacePath || process.cwd();
  try {
    if (typeof pgDb.loadWorkspaceStateFromSqlite === 'function') {
      const loaded = pgDb.loadWorkspaceStateFromSqlite(ws, { db: opts.db, dbPath: opts.dbPath, laneId: opts.laneId || opts.lane || 'default' });
      const pg = loaded && loaded.state ? loaded.state : loaded;
      const rawPlanPath = pg && pg.plan && pg.plan.plan_path ? String(pg.plan.plan_path).trim() : '';
      if (rawPlanPath) {
        if (/^sqlite:\/\//i.test(rawPlanPath)) {
          const before = files.length;
          if (pg.plan.plan_view_path) addIfExists('Active Plan View', pg.plan.plan_view_path);
          if (files.length === before && typeof pgDb.getPlansDbPath === 'function') {
            addIfExists('Active Plan (plans.db)', pgDb.getPlansDbPath());
          }
        } else {
          addIfExists('Active Plan', rawPlanPath);
        }
      }
    }
  } catch (err) { void err; }
  addIfExists('Workspace Rules (AGENTS.md)', path.join(ws, 'AGENTS.md'));
  const { homeDir } = getSessionConfigPaths(opts);
  if (homeDir) addIfExists('Global Rules (GEMINI.md)', path.join(homeDir, '.gemini', 'GEMINI.md'));
  return files;
}

function computeStatSig(transcriptPath, wsPath, opts) {
  let tSig = 'missing';
  if (transcriptPath && fs.existsSync(transcriptPath)) {
    try { const st = fs.statSync(transcriptPath); tSig = `${Math.floor(st.mtimeMs)}:${st.size}`; } catch (err) { void err; }
  }
  const dbSig = computePlansDbRevisionSignature(wsPath, opts);
  return `${tSig}|${dbSig}`;
}

function buildAnonymisedDiagnostic(ctx) {
  const {
    modelTierCode, sgSt, sgAct, hSnap, econ, livePromptTokens, econCeil, hostCompLimit,
    fixedOverheadTokens, baseline, ramState, totalRssMb, walStatus, diet, plansAndArchives
  } = ctx;
  const archives = (plansAndArchives && plansAndArchives.archiveStats) || {};
  return {
    schema: 'planning-guard-diag-v1',
    serverVersion: SERVER_VERSION,
    modelTier: String(modelTierCode),
    status: String(sgSt),
    action: String(sgAct),
    turns: Number(hSnap.userTurns || 0),
    turnLimit: Number(econ.turnCeil || 0),
    etrTurns: Number(econ.etr || 0),
    livePromptTokens,
    economicCeilingTokens: econCeil,
    hostCompactionLimitTokens: hostCompLimit,
    fixedOverheadTokens,
    baselineTierMatched: Boolean(baseline && baseline.baselineTierMatched),
    cacheHitRatePct: Number(hSnap.cacheHitRatePct == null ? 100 : hSnap.cacheHitRatePct),
    cacheAttribution: String(hSnap.cacheAttribution || 'healthy'),
    lowCacheStreak: Number(hSnap.lowCacheStreak || 0),
    brokenCacheAlarm: Boolean(hSnap.brokenCacheAlarm),
    hostRamState: ramState,
    hostRssMb: totalRssMb,
    walStatus,
    tokenDietSkillsCount: Number((diet && diet.skillsCount) || 0),
    tokenDietMcpCount: Number((diet && diet.mcpServersCount) || 0),
    tokenDietLazySavingsTokens: Number((diet && diet.lazyVsEagerSavedTokens) || 0),
    plansDbAvailable: Boolean(plansAndArchives && plansAndArchives.available),
    openDefectsCount: Array.isArray(plansAndArchives && plansAndArchives.openDefects) ? plansAndArchives.openDefects.length : 0,
    pinnedArchivesCount: Number(archives.pinned || 0),
    rollingArchivesCount: Number(archives.rolling || 0)
  };
}

function assembleCockpitPayload(ctx) {
  const {
    revision, activeConvId, modelTierCode, hSnap, econ, sgSt, sgAct, sg2Line,
    baseline, diet, recentConversations, quickFiles, plansAndArchives, lanesRes
  } = ctx;
  const livePromptTokens = Number(hSnap.livePromptTokens || econ.livePromptTokens || 0);
  const econCeil = Number((hSnap.dualCap && hSnap.dualCap.economicCeilingTokens) || econ.ceilTokens || 180000);
  const econWarn = Number((hSnap.dualCap && hSnap.dualCap.economicWarnTokens) || econ.warnTokens || 140000);
  const hostCompLimit = Number((baseline && baseline.available && baseline.checkpointerLimitTokens) || (hSnap.dualCap && hSnap.dualCap.hostCheckpointerLimitTokens) || 0);
  const fixedOverheadTokens = Number((baseline && baseline.available && baseline.fixedOverheadTokens) || 0);
  const memObj = getHostProcessMemory({ skipRefresh: true });
  const totalRssMb = Math.round(Number(memObj.totalBytes || 0) / (1024 * 1024));
  const ramState = memObj.isTier2 ? 'CRIT' : (memObj.isTier1 ? 'WARN' : 'RAM');
  const activeWalCount = Number((baseline && baseline.activeWalSkipped) || 0);
  const closedDbCount = Number((baseline && baseline.scannedClosedCount) || 0);
  const walStatus = activeWalCount > 0 ? 'ACTIVE_WAL_SKIPPED' : (closedDbCount > 0 ? 'SAFE' : 'NO_DB');
  const tokenGroups = Array.isArray(baseline && baseline.groups)
    ? baseline.groups.map((g) => ({
      name: String(g.name || 'Other'), enumId: Number(g.enumId || 10),
      isFixedOverhead: Boolean(g.isFixedOverhead), tokens: Number(g.tokens || 0),
      children: Array.isArray(g.children) ? g.children.slice(0, 15).map((ch) => ({ name: String(ch.name || 'item'), tokens: Number(ch.tokens || 0) })) : []
    }))
    : [];
  const dualCap = {
    livePromptTokens, economicCeilingTokens: econCeil, economicWarnTokens: econWarn,
    economicPct: econCeil > 0 ? Math.min(100, Math.round((livePromptTokens / econCeil) * 100)) : 0,
    hostCompactionLimitTokens: hostCompLimit,
    hostCompactionPct: hostCompLimit > 0 ? Math.min(100, Math.round((livePromptTokens / hostCompLimit) * 100)) : 0,
    baselineAvailable: Boolean(baseline && baseline.available),
    baselineTierMatched: Boolean(baseline && baseline.baselineTierMatched),
    baselineTierSlug: String((baseline && baseline.baselineTierSlug) || ''),
    fixedOverheadTokens, dynamicDeltaTokens: Math.max(0, livePromptTokens - fixedOverheadTokens)
  };
  const anonymisedDiagnostic = buildAnonymisedDiagnostic({
    modelTierCode, sgSt, sgAct, hSnap, econ, livePromptTokens, econCeil, hostCompLimit,
    fixedOverheadTokens, baseline, ramState, totalRssMb, walStatus, diet, plansAndArchives
  });
  return {
    revision, unchanged: false, generatedAt: new Date().toISOString(), serverVersion: SERVER_VERSION,
    conversation: {
      id: activeConvId, shortId: String(activeConvId).slice(0, 8), modelTierCode,
      modelDisplayName: econ.modelLabel || modelTierCode, status: sgSt, action: sgAct, sg2Line,
      turns: Number(hSnap.userTurns || 0), turnLimit: Number(econ.turnCeil || 0), etrTurns: Number(econ.etr || 0),
      livePromptTokens, activeKb: Number(econ.activeKb || 0), ceilKb: Number(econ.ceilKb || 0), estCostUsd: Number(hSnap.estCostUsd || 0)
    },
    dualCap,
    cache: {
      hitRatePct: Number(hSnap.cacheHitRatePct == null ? 100 : hSnap.cacheHitRatePct),
      attribution: String(hSnap.cacheAttribution || 'healthy'),
      kvCollapse: Boolean(hSnap.kvCollapse), kvTtlPause: Boolean(hSnap.kvTtlPause),
      lowCacheStreak: Number(hSnap.lowCacheStreak || 0), brokenCacheAlarm: Boolean(hSnap.brokenCacheAlarm),
      cacheReadTokens: Number(hSnap.totalCacheReadTokens || 0), cacheCreateTokens: Number(hSnap.totalInputTokens || 0)
    },
    host: {
      rssMb: totalRssMb,
      agRssMb: Math.round(Number(memObj.ideBytes || 0) / (1024 * 1024)),
      lsRssMb: Math.round(Number(memObj.lspBytes || 0) / (1024 * 1024)),
      ramState, walStatus, activeWalDbCount: activeWalCount, closedDbCount
    },
    tokenGroups,
    tokenDiet: {
      available: Boolean(diet), totalEstimatedFixedTokens: Number((diet && diet.totalEstimatedFixedTokens) || 0),
      skillsCount: Number((diet && diet.skillsCount) || 0), mcpServersCount: Number((diet && diet.mcpServersCount) || 0),
      lazySavingsTokens: Number((diet && diet.lazyVsEagerSavedTokens) || 0),
      recommendations: Array.isArray(diet && diet.recommendations) ? diet.recommendations.slice(0, 8) : []
    },
    quickFiles, recentConversations, plansAndArchives, workspace_lanes: lanesRes.lanes, anonymisedDiagnostic
  };
}

function buildCockpitSnapshot(args = {}, opts = {}) {
  const reqArgs = args && typeof args === 'object' ? args : {};
  const wsPath = reqArgs.workspace_path || opts.workspacePath || process.cwd();
  const lastRevision = typeof reqArgs.last_revision === 'string' ? reqArgs.last_revision.trim() : '';
  const resolvedInfo = opts.transcriptPath
    ? { conversationId: reqArgs.conversation_id || 'active', path: opts.transcriptPath }
    : findTranscriptPath(reqArgs.conversation_id || '', { homeDir: opts.homeDir });
  if (resolvedInfo && resolvedInfo.invalid) {
    throw new Error(`Invalid conversation_id: ${reqArgs.conversation_id}`);
  }
  const laneId = String(reqArgs.lane_id || reqArgs.lane || opts.laneId || opts.lane || 'default').trim() || 'default';
  const laneOpts = { ...opts, laneId };
  const targetConvId = (resolvedInfo && resolvedInfo.conversationId) || String(reqArgs.conversation_id || '');
  const combinedStatSig = computeStatSig((resolvedInfo && resolvedInfo.path) || '', wsPath, laneOpts);
  const revCacheKey = `${targetConvId || 'auto'}|${wsPath}|${laneId}|${opts.dbPath || ''}|${opts.homeDir || ''}`;
  if (lastRevision && !opts.bypassCache) {
    const hit = revisionCache.get(revCacheKey);
    if (hit && hit.revision === lastRevision && hit.statSig === combinedStatSig && (Date.now() - hit.cachedAtMs) < COCKPIT_TELEMETRY_TTL_MS) {
      return { revision: hit.revision, unchanged: true, conversation: { id: hit.conversationId } };
    }
  }
  const healthRes = computeSessionHealth({ conversation_id: targetConvId || undefined, workspace_path: wsPath, format: 'anir', health_only: true }, laneOpts);
  const hSnap = (healthRes && healthRes.snapshot) || {};
  const econ = hSnap.economic || {};
  const activeConvId = hSnap.conversationId || targetConvId || 'unknown';
  const modelTierCode = econ.modelTier || (healthRes && healthRes.modelTier) || 'UNK';
  const { baseline, diet } = getCachedContextTelemetry(modelTierCode, wsPath, laneOpts);
  const recentConversations = listRecentConversations(8, laneOpts);
  const quickFiles = resolveCockpitQuickFiles(wsPath, laneOpts);
  const plansAndArchives = readInProcessCockpitPlansAndArchives(wsPath, laneOpts);
  const lanesRes = readInProcessWorkspaceLanes(wsPath, laneOpts);
  const hostCompLimit = Number((baseline && baseline.available && baseline.checkpointerLimitTokens) || (hSnap.dualCap && hSnap.dualCap.hostCheckpointerLimitTokens) || 0);
  const fixedOverheadTokens = Number((baseline && baseline.available && baseline.fixedOverheadTokens) || 0);
  const sgSt = (healthRes && healthRes.metrics && healthRes.metrics.sgSt) || (hSnap.status === 'HEALTHY' ? 'OK' : 'WARN');
  const sgAct = (healthRes && healthRes.metrics && healthRes.metrics.sgAct) || 'OK';
  const sg2Line = (healthRes && healthRes.sg2) || econ.sg2 || '[SG2|UNKNOWN]';
  const lanesDigest = lanesRes.lanes.map((l) => `${l.lane_id}:${l.stage}:${l.status}:${l.updated_at || ''}`).join(',');
  const postStatSig = computeStatSig((resolvedInfo && resolvedInfo.path) || '', wsPath, laneOpts);
  const revision = crypto.createHash('sha256').update([
    activeConvId, laneId, postStatSig, lanesDigest, sg2Line, fixedOverheadTokens, hostCompLimit,
    Number((diet && diet.totalEstimatedFixedTokens) || 0), recentConversations.map((c) => `${c.id}:${c.sizeKb}`).join(',')
  ].join('|')).digest('hex').slice(0, 16);
  revisionCache.set(revCacheKey, { revision, statSig: postStatSig, conversationId: activeConvId, cachedAtMs: Date.now() });
  if (revisionCache.size > 32) {
    const oldest = revisionCache.keys().next().value;
    if (oldest !== undefined) revisionCache.delete(oldest);
  }
  if (lastRevision && lastRevision === revision) return { revision, unchanged: true, conversation: { id: activeConvId } };
  return assembleCockpitPayload({
    revision, activeConvId, modelTierCode, hSnap, econ, sgSt, sgAct, sg2Line,
    baseline, diet, recentConversations, quickFiles, plansAndArchives, lanesRes
  });
}

function handleOpenCockpit(args = {}, opts = {}) {
  try {
    const snap = buildCockpitSnapshot(args, opts);
    const summary = snap.conversation && snap.conversation.sg2Line
      ? `Session Cockpit opened (${snap.conversation.shortId}): ${snap.conversation.sg2Line}`
      : `Session Cockpit opened (revision ${snap.revision})`;
    return { content: [{ type: 'text', text: summary }], structuredContent: snap };
  } catch (err) {
    return { content: [{ type: 'text', text: `Session Cockpit open failed: ${err.message}` }], isError: true };
  }
}

function handleRefreshCockpit(args = {}, opts = {}) {
  try {
    const snap = buildCockpitSnapshot(args, opts);
    const summary = snap.unchanged
      ? `Session Cockpit unchanged (${snap.revision})`
      : `Session Cockpit refreshed (${snap.conversation.shortId}): ${snap.conversation.sg2Line}`;
    return { content: [{ type: 'text', text: summary }], structuredContent: snap };
  } catch (err) {
    return { content: [{ type: 'text', text: `Session Cockpit refresh failed: ${err.message}` }], isError: true };
  }
}

module.exports = {
  listRecentConversations, getCachedContextTelemetry, resolveCockpitQuickFiles,
  buildCockpitSnapshot, handleOpenCockpit, handleRefreshCockpit, resetCockpitCaches
};
