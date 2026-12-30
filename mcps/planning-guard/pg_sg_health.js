/**
 * planning-guard v7.0.1 - L2 In-Process SQLite Session Health Engine (pg_sg_health.js)
 * Architecture: Acyclic L2 module (./pg_sg_scanner, ./pg_sg_config, ./pg_sg_host, ./pg_sg_reanchor, ./pg_sg_health_core, ./pg_db, <=340L)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const { scanTranscriptIncremental } = require('./pg_sg_scanner');
const {
  findTranscriptPath,
  getConversationStorageStats,
  getSessionConfigPaths,
  getWorkspaceHealthFile,
  atomicWriteFileSync
} = require('./pg_sg_config');
const { getHostProcessMemory } = require('./pg_sg_host');
const { loadReanchorWatermarks } = require('./pg_sg_reanchor');
const {
  evaluateSessionMetrics,
  buildFunctionalDigest,
  buildHealthSnapshot,
  formatHealthOutput
} = require('./pg_sg_health_core');
const pgDb = require('./pg_db');

const HEALTH_POLL_TTL_MS = 5000;
const HEALTH_POLL_CACHE_MAX = 64;
const _healthPollCache = new Map();

function getFileStatSig(filePath) {
  if (!filePath) return '0:0:0';
  try {
    const st = fs.statSync(filePath);
    return `${Number(st.size) || 0}:${Number(st.mtimeMs) || 0}:${Number(st.ino) || 0}`;
  } catch (statErr) {
    void statErr;
    return '0:0:0';
  }
}

function buildHealthPollCacheKey(convId, transcriptPath, opts) {
  const effectiveDbPath = opts.dbPath
    || (typeof pgDb.getPlansDbPath === 'function' ? pgDb.getPlansDbPath() : '')
    || '';
  const { watermarksFile } = getSessionConfigPaths(opts);
  return [
    opts.homeDir || '', effectiveDbPath, convId, transcriptPath || '',
    getFileStatSig(transcriptPath),
    getFileStatSig(effectiveDbPath),
    getFileStatSig(effectiveDbPath ? `${effectiveDbPath}-wal` : ''),
    getFileStatSig(watermarksFile)
  ].join('\0');
}

function getHealthPollCacheEntry(key, nowMs) {
  const hit = _healthPollCache.get(key);
  if (!hit) return null;
  const ageMs = nowMs - hit.cachedAtMs;
  if (ageMs < 0 || ageMs >= HEALTH_POLL_TTL_MS) {
    _healthPollCache.delete(key);
    return null;
  }
  _healthPollCache.delete(key);
  _healthPollCache.set(key, hit);
  return hit;
}

function setHealthPollCacheEntry(key, entry) {
  if (_healthPollCache.has(key)) _healthPollCache.delete(key);
  while (_healthPollCache.size >= HEALTH_POLL_CACHE_MAX) {
    const oldestKey = _healthPollCache.keys().next().value;
    if (oldestKey === undefined) break;
    _healthPollCache.delete(oldestKey);
  }
  _healthPollCache.set(key, entry);
}

function readCachedHealthMeta(convId, opts) {
  let sqliteStep = -1;
  let functionalDigest = null;
  let updatedAtMs = 0;
  try {
    if (typeof pgDb.readSessionHealthCacheFromSqlite === 'function') {
      const res = pgDb.readSessionHealthCacheFromSqlite(convId, {
        db: opts.db,
        dbPath: opts.dbPath
      });
      if (res && res.ok && res.found && res.entry) {
        sqliteStep = Number.isFinite(Number(res.entry.reanchor_checkpoint_step))
          ? Number(res.entry.reanchor_checkpoint_step)
          : -1;
        functionalDigest = res.entry.functional_digest || null;
        updatedAtMs = Number(res.entry.updated_at_ms) || 0;
      }
    }
  } catch (dbErr) {
    void dbErr;
  }
  let fileStep = -1;
  if (sqliteStep < 0) {
    try {
      const watermarks = loadReanchorWatermarks({ homeDir: opts.homeDir, dbPath: opts.dbPath });
      if (watermarks && watermarks.has(convId)) {
        const wmStep = Math.floor(Number(watermarks.get(convId)));
        if (Number.isFinite(wmStep) && wmStep >= 0) fileStep = wmStep;
      }
    } catch (wmErr) {
      void wmErr;
    }
  }
  return { reanchorStep: Math.max(sqliteStep, fileStep), functionalDigest, updatedAtMs };
}

function persistHealthCacheInSqlite(convId, wsPath, snapshot, digest, sg2Line, reanchorStep, opts, nowMs) {
  if (opts.readOnly || opts.persist === false) return { ok: false, skipped: true };
  try {
    if (typeof pgDb.upsertSessionHealthCacheInSqlite !== 'function') {
      return { ok: false, skipped: true };
    }
    return pgDb.upsertSessionHealthCacheInSqlite(convId, snapshot, {
      db: opts.db,
      dbPath: opts.dbPath,
      workspaceRoot: wsPath,
      functionalDigest: digest,
      sg2Line,
      reanchorCheckpointStep: reanchorStep,
      nowMs
    });
  } catch (dbErr) {
    void dbErr;
    return { ok: false, error: dbErr && dbErr.message ? dbErr.message : 'DB_WRITE_FAILED' };
  }
}

function readPendingHandoffSummary(wsPath, args, opts) {
  if (!wsPath) return { found: false, pendingCount: 0, handoff: null };
  try {
    if (typeof pgDb.listPendingSessionHandoffsInSqlite !== 'function') {
      return { found: false, pendingCount: 0, handoff: null };
    }
    const listed = pgDb.listPendingSessionHandoffsInSqlite(wsPath, {
      db: opts.db,
      dbPath: opts.dbPath
    });
    if (!listed || !listed.ok) return { found: false, pendingCount: 0, handoff: null };
    const handoffs = Array.isArray(listed.handoffs) ? listed.handoffs : [];
    const reqChan = args.channel_name ? String(args.channel_name).trim() : '';
    const reqLane = args.lane ? String(args.lane).trim().toLowerCase() : '';
    let match = null;
    if (reqChan && reqLane) match = handoffs.find((h) => h.channel_name === reqChan && h.lane_id === reqLane) || null;
    else if (reqChan) match = handoffs.find((h) => h.channel_name === reqChan) || null;
    else if (reqLane) match = handoffs.find((h) => h.lane_id === reqLane) || null;
    else match = handoffs[0] || null;
    return {
      found: Boolean(match),
      pendingCount: handoffs.length,
      handoff: match
    };
  } catch (dbErr) {
    void dbErr;
    return { found: false, pendingCount: 0, handoff: null };
  }
}

function emptyTranscriptSnapshot() {
  return {
    exists: false,
    transcriptBytes: 0,
    fullTranscriptBytes: 0,
    effectiveBytes: 0,
    userTurns: 0,
    plannerTurns: 0,
    linesCount: 0,
    toolCallBytes: 0,
    contextCompressions: 0,
    prefixTruncated: false,
    latestCheckpointStep: -1,
    latestCheckpointOffset: 0,
    latestCheckpointTurns: 0,
    latestCheckpointToolBytes: 0,
    postCheckpointBytes: 0,
    turnsSinceCheckpoint: 0,
    livePromptTokens: 0,
    latestPromptTokens: 0,
    totalInputTokens: 0,
    totalCacheReadTokens: 0,
    totalOutputTokens: 0,
    lastTurnOutputTokens: 0,
    maxTurnOutputTokens: 0,
    kvCollapse: false,
    kvTtlPause: false,
    lowCacheStreak: 0,
    brokenCacheAlarm: false,
    lastCacheDropCause: 'healthy',
    cacheHitRatePct: 100,
    turnTokenDeltas: [],
    turnByteDeltas: [],
    stepTokenDeltas: [],
    modelInfo: { tierCode: 'UNK', rawLabel: 'Unknown', source: 'NONE' },
    eofErrorCount: 0,
    recentEofCount: 0,
    eofStreak: 0,
    cleanTurnsSinceEof: 0
  };
}

function resolveTranscriptContext(safeArgs, safeOpts) {
  if (safeOpts.transcriptPath && typeof safeOpts.transcriptPath === 'string') {
    const convId = safeArgs.conversation_id || safeOpts.conversationId || 'active';
    const transcriptPath = fs.existsSync(safeOpts.transcriptPath) ? safeOpts.transcriptPath : '';
    return { invalid: false, convId: String(convId).trim() || 'active', transcriptPath };
  }
  const transcriptInfo = findTranscriptPath(safeArgs.conversation_id, {
    homeDir: safeOpts.homeDir,
    allowMissingTurn1Fallback: true,
    bypassCache: Boolean(safeOpts.bypassCache)
  });
  if (transcriptInfo && transcriptInfo.invalid) {
    return { invalid: true, convId: transcriptInfo.conversationId, transcriptPath: '' };
  }
  const convId = (transcriptInfo && transcriptInfo.conversationId)
    || String(safeArgs.conversation_id || safeOpts.conversationId || 'active').trim()
    || 'active';
  const transcriptPath = (transcriptInfo && transcriptInfo.path && fs.existsSync(transcriptInfo.path))
    ? transcriptInfo.path
    : '';
  return { invalid: false, convId, transcriptPath };
}

function computeSessionHealth(args = {}, opts = {}) {
  const safeArgs = (args && typeof args === 'object') ? args : {};
  const safeOpts = (opts && typeof opts === 'object') ? opts : {};
  const healthOnly = Boolean(safeArgs.health_only || safeOpts.healthOnly);
  const bypassPollCache = Boolean(safeOpts.bypassCache || safeArgs.bypassCache || safeArgs.force || safeOpts.force || safeOpts.forcePersist);
  const isAdvisory = Boolean(safeArgs.desk_mode === 'advisory' || safeArgs.advisory || safeOpts.advisory);
  const wsPath = safeArgs.workspace_path || safeOpts.workspacePath || '';
  const channelName = safeArgs.channel_name ? String(safeArgs.channel_name).trim() : '';
  const formatMode = String(safeArgs.format || (safeArgs.compact ? 'compact' : 'anir')).toLowerCase();
  const nowMs = Number.isFinite(Number(safeOpts.nowMs)) ? Math.floor(Number(safeOpts.nowMs)) : Date.now();
  const ctx = resolveTranscriptContext(safeArgs, bypassPollCache ? { ...safeOpts, bypassCache: true } : safeOpts);
  if (ctx.invalid) {
    return {
      ok: false, error: 'INVALID_CONVERSATION_ID', conversationId: ctx.convId,
      healthOnly, advisory: isAdvisory, channelName: channelName || null,
      text: '[SG2|ST:WARN|ERR:INVALID_CONVERSATION_ID]'
    };
  }
  const { convId, transcriptPath } = ctx;
  const pollKey = (healthOnly && !safeOpts.db)
    ? buildHealthPollCacheKey(convId, transcriptPath, safeOpts)
    : '';
  const pollHit = (pollKey && !bypassPollCache) ? getHealthPollCacheEntry(pollKey, nowMs) : null;
  const scanSnap = transcriptPath ? scanTranscriptIncremental(transcriptPath) : emptyTranscriptSnapshot();
  const cachedMeta = pollHit ? pollHit.cachedMeta : readCachedHealthMeta(convId, safeOpts);
  const storage = pollHit ? pollHit.storage : getConversationStorageStats(convId, { homeDir: safeOpts.homeDir });
  const skipProcRefresh = Boolean(healthOnly || (scanSnap.userTurns <= 1 && formatMode === 'anir'));
  const memory = getHostProcessMemory({ skipRefresh: skipProcRefresh });
  const metrics = evaluateSessionMetrics(scanSnap, {
    advisory: isAdvisory, desk_mode: safeArgs.desk_mode,
    lastReanchoredStep: cachedMeta.reanchorStep, storage, memory, staleMcp: Boolean(safeOpts.staleMcp)
  });
  const digest = buildFunctionalDigest(convId, metrics);
  const snapshot = buildHealthSnapshot(convId, metrics, nowMs);
  snapshot.workspaceRoot = wsPath || undefined;
  snapshot.channelName = channelName || undefined;
  snapshot.healthOnly = healthOnly;
  const isDirty = digest !== cachedMeta.functionalDigest || (nowMs - cachedMeta.updatedAtMs) >= 15000;
  const persisted = (isDirty || safeOpts.forcePersist)
    ? persistHealthCacheInSqlite(convId, wsPath, snapshot, digest, metrics.sg2, cachedMeta.reanchorStep, safeOpts, nowMs)
    : { ok: false, skipped: true };
  if (pollKey) {
    const nextMeta = (persisted && persisted.ok)
      ? { reanchorStep: cachedMeta.reanchorStep, functionalDigest: digest, updatedAtMs: nowMs }
      : cachedMeta;
    const storeKey = (persisted && persisted.ok)
      ? buildHealthPollCacheKey(convId, transcriptPath, safeOpts)
      : pollKey;
    setHealthPollCacheEntry(storeKey, { cachedAtMs: nowMs, cachedMeta: nextMeta, storage });
  }
  if (safeOpts.writeStatusFile && wsPath && isDirty) {
    try { atomicWriteFileSync(getWorkspaceHealthFile(wsPath, { homeDir: safeOpts.homeDir }), JSON.stringify(snapshot, null, 2)); } catch (wfErr) { void wfErr; }
  }
  const pendingInfo = healthOnly
    ? { found: false, pendingCount: 0, handoff: null, skipped: true }
    : { ...readPendingHandoffSummary(wsPath, safeArgs, safeOpts), skipped: false };
  const baseText = formatHealthOutput(metrics, { format: formatMode, compact: Boolean(safeArgs.compact), overheadReport: safeOpts.overheadReport });
  const extras = (!healthOnly && pendingInfo.pendingCount > 0)
    ? [`[HANDOFF_QUEUE: PENDING=${pendingInfo.pendingCount}${channelName ? `|CHANNEL:${channelName}` : ''}${pendingInfo.found ? '|MATCH:YES' : '|MATCH:NO'}]`]
    : [];
  const text = extras.length > 0 ? `${baseText}\n${extras.join('\n')}` : baseText;
  return {
    ok: true, conversationId: convId, workspacePath: wsPath || null, channelName: channelName || null,
    advisory: isAdvisory, healthOnly, sg2: metrics.sg2, status: metrics.status, modelTier: metrics.modelTier,
    dirty: isDirty, cachePersisted: Boolean(persisted && persisted.ok), metrics, snapshot, pendingHandoffs: pendingInfo, text
  };
}

module.exports = {
  computeSessionHealth
};
