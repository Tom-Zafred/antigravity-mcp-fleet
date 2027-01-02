/**
 * planning-guard v7.0.1 - L1c SQLite v8 Session Store CRUD (pg_db_session.js)
 * Architecture: Acyclic module (Node builtins + ./pg_db_core, ./pg_db_conn, <=350L)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const crypto = require('node:crypto');
const { prep, computeWorkspaceHash, normalizeLaneId, sanitiseAscii, closePlansDb } = require('./pg_db_core');
const { openPlansDb } = require('./pg_db_conn');

const VALID_HANDOFF_STATUSES = new Set(['PENDING_RESUMPTION', 'CONSUMED', 'SUPERSEDED', 'ARCHIVED']);
const DEFAULT_STALE_PENDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const REAL_EPOCH_MS_FLOOR = 1e12;

function gcStalePendingHandoffsInSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  const wsHash = (opts && typeof opts.workspaceHash === 'string' && opts.workspaceHash.trim())
    ? opts.workspaceHash.trim().toLowerCase()
    : resolveWsHash(workspaceRoot, null);
  if (!db) return { ok: false, available: false, workspaceHash: wsHash, supersededCount: 0, expiredCount: 0 };
  try {
    if (!prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_handoffs'").get()) {
      return { ok: true, available: true, workspaceHash: wsHash, supersededCount: 0, expiredCount: 0 };
    }
    const { tsMs, iso } = resolveNow(opts);
    const rawTtl = opts.ttlMs !== undefined ? Number(opts.ttlMs) : DEFAULT_STALE_PENDING_TTL_MS;
    const ttlMs = (Number.isFinite(rawTtl) && rawTtl > 0) ? Math.floor(rawTtl) : DEFAULT_STALE_PENDING_TTL_MS;
    const cutoffMs = tsMs - ttlMs;
    const scopeClause = wsHash ? 'workspace_hash = ? AND ' : '';
    const scopeParams = wsHash ? [wsHash] : [];
    const supRes = prep(db, `
      UPDATE session_handoffs
      SET status = 'SUPERSEDED', updated_at = ?
      WHERE ${scopeClause}status = 'PENDING_RESUMPTION'
        AND EXISTS (
          SELECT 1 FROM session_handoffs c
          WHERE c.workspace_hash = session_handoffs.workspace_hash
            AND c.lane_id = session_handoffs.lane_id
            AND COALESCE(c.channel_name, '') = COALESCE(session_handoffs.channel_name, '')
            AND c.status = 'CONSUMED'
            AND c.ts_ms > session_handoffs.ts_ms
        )
    `).run(iso, ...scopeParams);
    const expRes = prep(db, `
      UPDATE session_handoffs
      SET status = 'SUPERSEDED', updated_at = ?
      WHERE ${scopeClause}status = 'PENDING_RESUMPTION'
        AND ts_ms >= ?
        AND ts_ms < ?
    `).run(iso, ...scopeParams, REAL_EPOCH_MS_FLOOR, cutoffMs);
    const supersededCount = Number(supRes && supRes.changes) || 0;
    const expiredCount = Number(expRes && expRes.changes) || 0;
    return {
      ok: true,
      available: true,
      workspaceHash: wsHash,
      supersededCount,
      expiredCount,
      totalTransitioned: supersededCount + expiredCount
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function resolveNow(opts) {
  const tsMs = (opts && Number.isFinite(Number(opts.nowMs))) ? Math.floor(Number(opts.nowMs)) : Date.now();
  const iso = (opts && typeof opts.nowIso === 'string' && opts.nowIso.trim()) ? opts.nowIso.trim() : new Date(tsMs).toISOString();
  return { tsMs, iso };
}

function parseJsonSafe(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch (err) {
    void err;
    return fallback;
  }
}

function resolveWsHash(workspaceRoot, packet) {
  if (workspaceRoot && typeof workspaceRoot === 'string' && workspaceRoot.trim()) return computeWorkspaceHash(workspaceRoot);
  if (packet && typeof packet.workspace_hash === 'string' && packet.workspace_hash.trim()) return packet.workspace_hash.trim().toLowerCase();
  if (packet && typeof packet.workspace_path === 'string' && packet.workspace_path.trim()) return computeWorkspaceHash(packet.workspace_path);
  return '';
}

function saveSessionHandoffInSqlite(workspaceRoot, packet = {}, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false };
  try {
    const pkt = (packet && typeof packet === 'object') ? { ...packet } : {};
    const wsHash = resolveWsHash(workspaceRoot, pkt);
    if (!wsHash) return { ok: false, available: true, error: 'MISSING_WORKSPACE_HASH' };
    const laneId = normalizeLaneId(opts.laneId || opts.lane || pkt.lane_id || pkt.lane || 'default');
    const rawChan = opts.channel_name || opts.channelName || pkt.channel_name;
    const channelName = rawChan ? sanitiseAscii(rawChan).slice(0, 128) : null;
    const rawStatus = String(opts.status || pkt.status || 'PENDING_RESUMPTION').toUpperCase();
    const status = VALID_HANDOFF_STATUSES.has(rawStatus) ? rawStatus : 'PENDING_RESUMPTION';
    const { tsMs, iso } = resolveNow(opts);
    const pktTs = Date.parse(String(pkt.timestamp || ''));
    const effectiveTs = (Number.isFinite(pktTs) && pktTs > 0) ? Math.floor(pktTs) : tsMs;
    const createdAt = (typeof pkt.timestamp === 'string' && pkt.timestamp.trim()) ? pkt.timestamp.trim() : iso;
    const parentId = pkt.parent_conversation_id ? String(pkt.parent_conversation_id).trim() : null;
    const rawRes = opts.resumingConversationId || pkt.resuming_conversation_id;
    const resumingId = rawRes ? String(rawRes).trim() : null;
    const modName = sanitiseAscii(pkt.module_name || opts.moduleName || 'GENERAL').slice(0, 160) || 'GENERAL';
    const handoffId = (opts.handoffId && String(opts.handoffId).trim())
      ? String(opts.handoffId).trim()
      : `hnd-${crypto.createHash('sha256').update(`${wsHash}|${laneId}|${parentId || ''}|${effectiveTs}|${modName}${channelName ? `|chan:${channelName}` : ''}`).digest('hex').slice(0, 20)}`;

    pkt.workspace_hash = wsHash; pkt.lane_id = laneId; pkt.status = status; pkt.timestamp = createdAt;
    if (opts.runGc !== false) {
      try {
        gcStalePendingHandoffsInSqlite(workspaceRoot, { db, workspaceHash: wsHash, nowMs: tsMs, nowIso: iso, ttlMs: opts.ttlMs });
      } catch (gcErr) {
        void gcErr;
      }
    }
    if (opts.supersedePrevious !== false && status === 'PENDING_RESUMPTION') {
      prep(db, "UPDATE session_handoffs SET status = 'SUPERSEDED', updated_at = ? WHERE workspace_hash = ? AND lane_id = ? AND COALESCE(channel_name, '') = COALESCE(?, '') AND status = 'PENDING_RESUMPTION' AND handoff_id != ?")
        .run(iso, wsHash, laneId, channelName, handoffId);
    }
    prep(db, `
      INSERT INTO session_handoffs (handoff_id, workspace_hash, lane_id, channel_name, parent_conversation_id, resuming_conversation_id, module_name, status, packet_json, ts_ms, created_at, consumed_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(handoff_id) DO UPDATE SET
        channel_name = COALESCE(excluded.channel_name, session_handoffs.channel_name),
        resuming_conversation_id = COALESCE(excluded.resuming_conversation_id, session_handoffs.resuming_conversation_id),
        module_name = excluded.module_name, status = excluded.status, packet_json = excluded.packet_json,
        ts_ms = excluded.ts_ms, consumed_at = COALESCE(excluded.consumed_at, session_handoffs.consumed_at), updated_at = excluded.updated_at
    `).run(handoffId, wsHash, laneId, channelName, parentId, resumingId, modName, status, JSON.stringify(pkt), effectiveTs, createdAt, status === 'CONSUMED' ? iso : null, iso);
    return { ok: true, available: true, handoffId, workspaceHash: wsHash, laneId, status, tsMs: effectiveTs, updatedAt: iso };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function mapHandoffRow(row) {
  return {
    handoff_id: row.handoff_id, workspace_hash: row.workspace_hash, lane_id: row.lane_id,
    channel_name: row.channel_name || null, parent_conversation_id: row.parent_conversation_id || '',
    resuming_conversation_id: row.resuming_conversation_id || '', module_name: row.module_name || 'GENERAL',
    status: row.status, ts_ms: Number(row.ts_ms) || 0, timestamp: row.created_at,
    consumed_at: row.consumed_at || null, updated_at: row.updated_at, packet: parseJsonSafe(row.packet_json, {})
  };
}

function listPendingSessionHandoffsInSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  const wsHash = workspaceRoot ? computeWorkspaceHash(workspaceRoot) : '';
  if (!db) return { ok: false, available: false, workspaceHash: wsHash, handoffs: [] };
  try {
    if (!prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_handoffs'").get()) {
      return { ok: true, available: true, workspaceHash: wsHash, handoffs: [] };
    }
    const allRows = wsHash
      ? prep(db, 'SELECT * FROM session_handoffs WHERE workspace_hash = ? ORDER BY ts_ms DESC, updated_at DESC').all(wsHash)
      : prep(db, 'SELECT * FROM session_handoffs ORDER BY ts_ms DESC, updated_at DESC LIMIT 100').all();
    const consumedMaxTsByLane = new Map();
    const consumedParentsByLane = new Map();
    const pendingCandidates = [];
    for (const r of allRows) {
      const lane = normalizeLaneId(r.lane_id);
      const chan = r.channel_name ? String(r.channel_name).trim() : '';
      const parentId = r.parent_conversation_id ? String(r.parent_conversation_id) : '';
      const tsMs = Number(r.ts_ms) || 0;
      if (r.status === 'CONSUMED') {
        const key = `${r.workspace_hash}|${lane}|${chan}`;
        if (tsMs > (consumedMaxTsByLane.get(key) || 0)) consumedMaxTsByLane.set(key, tsMs);
        if (parentId) {
          let pSet = consumedParentsByLane.get(key);
          if (!pSet) { pSet = new Set(); consumedParentsByLane.set(key, pSet); }
          pSet.add(parentId);
        }
      } else if (r.status === 'PENDING_RESUMPTION') {
        pendingCandidates.push(r);
      }
    }
    const dedupe = new Map();
    for (const r of pendingCandidates) {
      const lane = normalizeLaneId(r.lane_id);
      const chan = r.channel_name ? String(r.channel_name).trim() : '';
      const key = `${r.workspace_hash}|${lane}|${chan}`;
      const parentId = r.parent_conversation_id ? String(r.parent_conversation_id) : '';
      const tsMs = Number(r.ts_ms) || 0;
      const consumedParents = consumedParentsByLane.get(key);
      if (parentId && consumedParents && consumedParents.has(parentId)) continue;
      const maxConsumed = consumedMaxTsByLane.get(key) || 0;
      if (maxConsumed > 0 && tsMs <= maxConsumed) continue;
      const dedupeKey = lane !== 'default'
        ? `${r.workspace_hash}|lane:${lane}|chan:${chan}`
        : `${r.workspace_hash}|chan:${chan}|parent:${parentId || 'default'}`;
      if (!dedupe.has(dedupeKey) || tsMs > dedupe.get(dedupeKey).ts_ms) dedupe.set(dedupeKey, mapHandoffRow(r));
    }
    return { ok: true, available: true, workspaceHash: wsHash, handoffs: Array.from(dedupe.values()).sort((a, b) => b.ts_ms - a.ts_ms) };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function loadPendingSessionHandoffFromSqlite(workspaceRoot, opts = {}) {
  const wantConsume = opts.consume === true;
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(wantConsume ? opts.dbPath : { dbPath: opts.dbPath, readonly: true });
  const wsHash = workspaceRoot ? computeWorkspaceHash(workspaceRoot) : '';
  if (!db) return { ok: false, available: false, found: false, handoff: null };
  try {
    const listed = listPendingSessionHandoffsInSqlite(workspaceRoot, { db });
    let chosen = null;
    const reqLane = (opts.lane || opts.laneId) ? normalizeLaneId(opts.lane || opts.laneId) : '';
    const reqChan = (opts.channel_name || opts.channelName) ? String(opts.channel_name || opts.channelName).trim() : '';
    if (reqChan && reqLane) chosen = listed.handoffs.find((h) => h.channel_name === reqChan && h.lane_id === reqLane) || null;
    else if (reqChan) chosen = listed.handoffs.find((h) => h.channel_name === reqChan) || null;
    else if (reqLane) chosen = listed.handoffs.find((h) => h.lane_id === reqLane) || null;
    else chosen = listed.handoffs[0] || null;
    if (!chosen) return { ok: true, available: true, found: false, workspaceHash: wsHash, handoff: null };
    if (wantConsume) {
      const { iso } = resolveNow(opts);
      const resumingId = opts.resumingConversationId ? String(opts.resumingConversationId).trim() : null;
      const updatedPkt = { ...chosen.packet, status: 'CONSUMED', consumed: true, consumed_at: iso };
      if (resumingId) updatedPkt.resuming_conversation_id = resumingId;
      prep(db, "UPDATE session_handoffs SET status = 'CONSUMED', resuming_conversation_id = COALESCE(?, resuming_conversation_id), packet_json = ?, consumed_at = ?, updated_at = ? WHERE handoff_id = ?")
        .run(resumingId, JSON.stringify(updatedPkt), iso, iso, chosen.handoff_id);
      chosen = { ...chosen, status: 'CONSUMED', consumed_at: iso, updated_at: iso, resuming_conversation_id: resumingId || chosen.resuming_conversation_id, packet: updatedPkt };
    }
    return { ok: true, available: true, found: true, workspaceHash: chosen.workspace_hash, handoff: chosen };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function appendSessionLineageInSqlite(record = {}, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false };
  try {
    const rec = (record && typeof record === 'object') ? { ...record } : {};
    const wsHash = resolveWsHash(opts.workspaceRoot || rec.workspace_path, rec) || null;
    const laneId = normalizeLaneId(opts.laneId || opts.lane || rec.lane_id || rec.lane || 'default');
    const { tsMs, iso } = resolveNow(opts);
    const recTs = Date.parse(String(rec.timestamp || rec.created_at || ''));
    const effectiveTs = (Number.isFinite(recTs) && recTs > 0) ? Math.floor(recTs) : tsMs;
    const createdAt = (typeof rec.timestamp === 'string' && rec.timestamp.trim()) ? rec.timestamp.trim() : iso;
    const eventType = sanitiseAscii(rec.event || rec.event_type || opts.eventType || 'HANDOFF').slice(0, 80) || 'HANDOFF';
    const parentId = rec.parent_conversation_id || rec.parent_id || null;
    const childId = rec.child_conversation_id || rec.resuming_conversation_id || rec.conversation_id || null;
    const modName = rec.module_name ? sanitiseAscii(rec.module_name).slice(0, 160) : null;
    const rawId = rec.lineage_id || rec.event_id || opts.lineageId;
    const lineageId = (rawId && String(rawId).trim())
      ? String(rawId).trim()
      : `lin-${crypto.createHash('sha256').update(`${wsHash || ''}|${laneId}|${eventType}|${parentId || ''}|${childId || ''}|${effectiveTs}`).digest('hex').slice(0, 20)}`;
    const info = prep(db, `
      INSERT OR IGNORE INTO session_lineage (lineage_id, workspace_hash, lane_id, event_type, parent_conversation_id, child_conversation_id, module_name, payload_json, ts_ms, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(lineageId, wsHash, laneId, eventType, parentId, childId, modName, JSON.stringify(rec), effectiveTs, createdAt);
    return { ok: true, available: true, inserted: Boolean(info && Number(info.changes) > 0), lineageId, workspaceHash: wsHash, tsMs: effectiveTs };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function querySessionLineageFromSqlite(opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: false, available: false, entries: [] };
  try {
    if (!prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_lineage'").get()) {
      return { ok: true, available: true, entries: [] };
    }
    const clauses = [];
    const params = [];
    if (opts.workspaceRoot) { clauses.push('workspace_hash = ?'); params.push(computeWorkspaceHash(opts.workspaceRoot)); }
    else if (opts.workspaceHash) { clauses.push('workspace_hash = ?'); params.push(String(opts.workspaceHash).trim().toLowerCase()); }
    if (opts.parentConversationId) { clauses.push('parent_conversation_id = ?'); params.push(String(opts.parentConversationId).trim()); }
    if (opts.childConversationId) { clauses.push('child_conversation_id = ?'); params.push(String(opts.childConversationId).trim()); }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, Math.floor(Number(opts.maxEntries || opts.limit) || 20)));
    const rows = prep(db, `SELECT * FROM session_lineage ${whereSql} ORDER BY ts_ms DESC LIMIT ?`).all(...params, limit);
    return {
      ok: true, available: true,
      entries: rows.map((r) => ({
        lineage_id: r.lineage_id, workspace_hash: r.workspace_hash || null, lane_id: r.lane_id, event_type: r.event_type,
        parent_conversation_id: r.parent_conversation_id || null, child_conversation_id: r.child_conversation_id || null,
        module_name: r.module_name || null, ts_ms: Number(r.ts_ms) || 0, created_at: r.created_at, payload: parseJsonSafe(r.payload_json, {})
      }))
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function upsertSessionHealthCacheInSqlite(conversationId, snapshot = {}, opts = {}) {
  const convId = String(conversationId || '').trim();
  if (!convId) return { ok: false, available: true, error: 'MISSING_CONVERSATION_ID' };
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false };
  try {
    const snap = (snapshot && typeof snapshot === 'object') ? snapshot : {};
    const { tsMs, iso } = resolveNow(opts);
    const wsHash = resolveWsHash(opts.workspaceRoot || snap.workspaceRoot, snap) || null;
    const status = sanitiseAscii(snap.status || 'HEALTHY').slice(0, 64) || 'HEALTHY';
    const modelTier = sanitiseAscii(snap.modelTier || (snap.economic && snap.economic.modelTier) || 'UNK').slice(0, 24) || 'UNK';
    const reanchorStep = Number.isFinite(Number(opts.reanchorCheckpointStep))
      ? Math.floor(Number(opts.reanchorCheckpointStep))
      : (Number.isFinite(Number(snap.reanchorCheckpointStep)) ? Math.floor(Number(snap.reanchorCheckpointStep)) : -1);
    const digest = (opts.functionalDigest || snap.functionalDigest) ? String(opts.functionalDigest || snap.functionalDigest) : null;
    const sg2Line = (opts.sg2Line || (snap.economic && snap.economic.sg2) || snap.sg2Line) ? String(opts.sg2Line || (snap.economic && snap.economic.sg2) || snap.sg2Line) : null;
    prep(db, `
      INSERT INTO session_health_cache (conversation_id, workspace_hash, status, model_tier, reanchor_checkpoint_step, functional_digest, sg2_line, snapshot_json, updated_at_ms, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET
        workspace_hash = COALESCE(excluded.workspace_hash, session_health_cache.workspace_hash), status = excluded.status, model_tier = excluded.model_tier,
        reanchor_checkpoint_step = CASE WHEN excluded.reanchor_checkpoint_step >= 0 THEN excluded.reanchor_checkpoint_step ELSE session_health_cache.reanchor_checkpoint_step END,
        functional_digest = COALESCE(excluded.functional_digest, session_health_cache.functional_digest),
        sg2_line = COALESCE(excluded.sg2_line, session_health_cache.sg2_line), snapshot_json = excluded.snapshot_json,
        updated_at_ms = excluded.updated_at_ms, updated_at = excluded.updated_at
    `).run(convId, wsHash, status, modelTier, reanchorStep, digest, sg2Line, JSON.stringify(snap), tsMs, iso);
    return { ok: true, available: true, conversationId: convId, status, modelTier, updatedAtMs: tsMs };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function readSessionHealthCacheFromSqlite(conversationId, opts = {}) {
  const convId = String(conversationId || '').trim();
  if (!convId) return { ok: true, available: true, found: false, entry: null };
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: false, available: false, found: false, entry: null };
  try {
    if (!prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_health_cache'").get()) {
      return { ok: true, available: true, found: false, entry: null };
    }
    const row = prep(db, 'SELECT * FROM session_health_cache WHERE conversation_id = ? LIMIT 1').get(convId);
    if (!row) return { ok: true, available: true, found: false, entry: null };
    return {
      ok: true, available: true, found: true,
      entry: {
        conversation_id: row.conversation_id, workspace_hash: row.workspace_hash || null, status: row.status, model_tier: row.model_tier,
        reanchor_checkpoint_step: Number(row.reanchor_checkpoint_step), functional_digest: row.functional_digest || null,
        sg2_line: row.sg2_line || null, snapshot: parseJsonSafe(row.snapshot_json, {}), updated_at_ms: Number(row.updated_at_ms) || 0, updated_at: row.updated_at
      }
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

module.exports = {
  gcStalePendingHandoffsInSqlite,
  saveSessionHandoffInSqlite,
  loadPendingSessionHandoffFromSqlite,
  listPendingSessionHandoffsInSqlite,
  appendSessionLineageInSqlite,
  querySessionLineageFromSqlite,
  upsertSessionHealthCacheInSqlite,
  readSessionHealthCacheFromSqlite
};
