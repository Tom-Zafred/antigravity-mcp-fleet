/**
 * planning-guard v7.0.1 - L1b v8 Session Tables Migration (pg_db_migrations_v8.js)
 * Architecture: Acyclic module (imports strictly Node builtins + ./pg_db_core)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  prep,
  clearStmtCache,
  computeWorkspaceHash,
  normalizeLaneId,
  sanitiseAscii
} = require('./pg_db_core');

const V8_SESSION_DDL = `
  CREATE TABLE IF NOT EXISTS session_handoffs (
    handoff_id TEXT PRIMARY KEY,
    workspace_hash TEXT NOT NULL,
    lane_id TEXT NOT NULL DEFAULT 'default',
    channel_name TEXT,
    parent_conversation_id TEXT,
    resuming_conversation_id TEXT,
    module_name TEXT NOT NULL DEFAULT 'GENERAL',
    status TEXT NOT NULL DEFAULT 'PENDING_RESUMPTION'
      CHECK (status IN ('PENDING_RESUMPTION', 'CONSUMED', 'SUPERSEDED', 'ARCHIVED')),
    packet_json TEXT NOT NULL,
    ts_ms INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    consumed_at TEXT,
    updated_at TEXT NOT NULL
  ) STRICT;

  CREATE INDEX IF NOT EXISTS idx_session_handoffs_ws_status
    ON session_handoffs(workspace_hash, status, ts_ms DESC);

  CREATE INDEX IF NOT EXISTS idx_session_handoffs_ws_lane
    ON session_handoffs(workspace_hash, lane_id, ts_ms DESC);

  CREATE INDEX IF NOT EXISTS idx_session_handoffs_parent
    ON session_handoffs(parent_conversation_id);

  CREATE TABLE IF NOT EXISTS session_lineage (
    lineage_id TEXT PRIMARY KEY,
    workspace_hash TEXT,
    lane_id TEXT NOT NULL DEFAULT 'default',
    event_type TEXT NOT NULL,
    parent_conversation_id TEXT,
    child_conversation_id TEXT,
    module_name TEXT,
    payload_json TEXT NOT NULL,
    ts_ms INTEGER NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;

  CREATE INDEX IF NOT EXISTS idx_session_lineage_ws
    ON session_lineage(workspace_hash, ts_ms DESC);

  CREATE INDEX IF NOT EXISTS idx_session_lineage_parent
    ON session_lineage(parent_conversation_id);

  CREATE INDEX IF NOT EXISTS idx_session_lineage_child
    ON session_lineage(child_conversation_id);

  CREATE TABLE IF NOT EXISTS session_health_cache (
    conversation_id TEXT PRIMARY KEY,
    workspace_hash TEXT,
    status TEXT NOT NULL DEFAULT 'HEALTHY',
    model_tier TEXT NOT NULL DEFAULT 'UNK',
    reanchor_checkpoint_step INTEGER NOT NULL DEFAULT -1,
    functional_digest TEXT,
    sg2_line TEXT,
    snapshot_json TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;

  CREATE INDEX IF NOT EXISTS idx_session_health_cache_ws
    ON session_health_cache(workspace_hash, updated_at_ms DESC);
`;

function ensureV8SessionTables(db) {
  if (!db || typeof db.exec !== 'function') return { ok: false, created: false };
  const beforeRow = prep(
    db,
    "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name IN ('session_handoffs', 'session_lineage', 'session_health_cache')"
  ).get();
  const existedAll = Boolean(beforeRow && Number(beforeRow.cnt) >= 3);
  db.exec(V8_SESSION_DDL);
  if (!existedAll) clearStmtCache(db);
  return { ok: true, created: !existedAll };
}

function parseTimestampMs(rawTs, fallbackMs) {
  if (Number.isFinite(Number(rawTs)) && Number(rawTs) > 0) return Math.floor(Number(rawTs));
  const parsed = Date.parse(String(rawTs || ''));
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallbackMs;
}

function stableHashId(prefix, keyText) {
  return `${prefix}-${crypto.createHash('sha256').update(String(keyText)).digest('hex').slice(0, 20)}`;
}

function deriveLegacyLaneId(filePath, pkt, wsHash) {
  if (pkt && typeof pkt.lane_id === 'string' && pkt.lane_id.trim()) {
    return normalizeLaneId(pkt.lane_id);
  }
  const base = path.basename(String(filePath || ''), '.json');
  if (wsHash && base.toLowerCase().startsWith(`${wsHash.toLowerCase()}--`)) {
    return normalizeLaneId(base.slice(wsHash.length + 2));
  }
  const m = base.match(/^[0-9a-f]{16}--(.+)$/i);
  return m ? normalizeLaneId(m[1]) : 'default';
}

function collectLegacyHandoffFiles(configDir) {
  const targets = [];
  const latestPath = path.join(configDir, 'latest.json');
  if (fs.existsSync(latestPath)) targets.push({ filePath: latestPath, channelName: null });
  for (const sub of ['workspaces', 'channels']) {
    const dir = path.join(configDir, sub);
    if (!fs.existsSync(dir)) continue;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        targets.push({
          filePath: path.join(dir, entry.name),
          channelName: sub === 'channels' ? path.basename(entry.name, '.json') : null
        });
      }
    } catch (dirErr) {
      void dirErr;
    }
  }
  return targets;
}

function importLegacyHandoffs(db, configDir, nowIso, nowMs) {
  let imported = 0;
  let skipped = 0;
  const insStmt = prep(db, `
    INSERT OR IGNORE INTO session_handoffs (
      handoff_id, workspace_hash, lane_id, channel_name,
      parent_conversation_id, resuming_conversation_id, module_name,
      status, packet_json, ts_ms, created_at, consumed_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const item of collectLegacyHandoffFiles(configDir)) {
    try {
      const raw = fs.readFileSync(item.filePath, 'utf8').replace(/^\uFEFF/, '');
      const pkt = JSON.parse(raw);
      if (!pkt || typeof pkt !== 'object') { skipped++; continue; }
      const wsRoot = typeof pkt.workspace_path === 'string' ? pkt.workspace_path : '';
      const wsHash = (typeof pkt.workspace_hash === 'string' && pkt.workspace_hash.trim())
        ? pkt.workspace_hash.trim().toLowerCase()
        : computeWorkspaceHash(wsRoot);
      if (!wsHash) { skipped++; continue; }
      const laneId = deriveLegacyLaneId(item.filePath, pkt, wsHash);
      const rawStatus = String(pkt.status || '').toUpperCase();
      const status = (rawStatus === 'CONSUMED' || pkt.consumed === true)
        ? 'CONSUMED'
        : ((rawStatus === 'SUPERSEDED' || rawStatus === 'ARCHIVED') ? rawStatus : 'PENDING_RESUMPTION');
      const tsMs = parseTimestampMs(pkt.timestamp || pkt.updated_at, nowMs);
      const createdAt = typeof pkt.timestamp === 'string' && pkt.timestamp.trim()
        ? pkt.timestamp.trim()
        : new Date(tsMs).toISOString();
      const parentId = pkt.parent_conversation_id ? String(pkt.parent_conversation_id).trim() : null;
      const resumingId = pkt.resuming_conversation_id ? String(pkt.resuming_conversation_id).trim() : null;
      const modName = sanitiseAscii(pkt.module_name || 'GENERAL').slice(0, 160) || 'GENERAL';
      const handoffId = stableHashId('hnd', `${path.basename(item.filePath)}|${item.channelName || ''}|${wsHash}|${laneId}|${parentId || ''}|${tsMs}`);
      const info = insStmt.run(
        handoffId, wsHash, laneId, item.channelName, parentId, resumingId, modName,
        status, JSON.stringify(pkt), tsMs, createdAt, status === 'CONSUMED' ? (pkt.consumed_at || nowIso) : null, nowIso
      );
      if (info && Number(info.changes) > 0) imported++;
      else skipped++;
    } catch (fileErr) {
      void fileErr;
      skipped++;
    }
  }
  return { imported, skipped };
}

function importLegacyLineage(db, configDir, nowIso, nowMs) {
  const ledgerPath = path.join(configDir, 'lineage_ledger.jsonl');
  if (!fs.existsSync(ledgerPath)) return { imported: 0, skipped: 0 };
  let imported = 0;
  let skipped = 0;
  const insStmt = prep(db, `
    INSERT OR IGNORE INTO session_lineage (
      lineage_id, workspace_hash, lane_id, event_type,
      parent_conversation_id, child_conversation_id, module_name,
      payload_json, ts_ms, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  try {
    const raw = fs.readFileSync(ledgerPath, 'utf8').replace(/^\uFEFF/, '');
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || !line.startsWith('{')) continue;
      try {
        const rec = JSON.parse(line);
        if (!rec || typeof rec !== 'object') { skipped++; continue; }
        const wsHash = (typeof rec.workspace_hash === 'string' && rec.workspace_hash.trim())
          ? rec.workspace_hash.trim().toLowerCase()
          : (typeof rec.workspace_path === 'string' ? computeWorkspaceHash(rec.workspace_path) : null);
        const tsMs = parseTimestampMs(rec.timestamp || rec.created_at, nowMs);
        const createdAt = typeof rec.timestamp === 'string' && rec.timestamp.trim()
          ? rec.timestamp.trim()
          : new Date(tsMs).toISOString();
        const lineageId = stableHashId('lin', line);
        const info = insStmt.run(
          lineageId,
          wsHash || null,
          normalizeLaneId(rec.lane_id || rec.lane || 'default'),
          sanitiseAscii(rec.event || rec.event_type || 'HANDOFF').slice(0, 80) || 'HANDOFF',
          rec.parent_conversation_id || rec.parent_id || null,
          rec.child_conversation_id || rec.resuming_conversation_id || rec.conversation_id || null,
          rec.module_name ? sanitiseAscii(rec.module_name).slice(0, 160) : null,
          JSON.stringify(rec),
          tsMs,
          createdAt
        );
        if (info && Number(info.changes) > 0) imported++;
        else skipped++;
      } catch (lineErr) {
        void lineErr;
        skipped++;
      }
    }
  } catch (readErr) {
    void readErr;
  }
  return { imported, skipped };
}

function importLegacyWatermarks(db, healthDir, nowIso, nowMs) {
  const wmPath = path.join(healthDir, 'reanchor_watermarks.json');
  if (!fs.existsSync(wmPath)) return { imported: 0, skipped: 0 };
  let imported = 0;
  let skipped = 0;
  const upsStmt = prep(db, `
    INSERT INTO session_health_cache (
      conversation_id, workspace_hash, status, model_tier,
      reanchor_checkpoint_step, functional_digest, sg2_line,
      snapshot_json, updated_at_ms, updated_at
    ) VALUES (?, NULL, 'HEALTHY', 'UNK', ?, NULL, NULL, '{}', ?, ?)
    ON CONFLICT(conversation_id) DO UPDATE SET
      reanchor_checkpoint_step = MAX(session_health_cache.reanchor_checkpoint_step, excluded.reanchor_checkpoint_step)
    WHERE excluded.reanchor_checkpoint_step > session_health_cache.reanchor_checkpoint_step
  `);
  try {
    const raw = fs.readFileSync(wmPath, 'utf8').replace(/^\uFEFF/, '');
    const data = JSON.parse(raw);
    if (data && typeof data === 'object') {
      for (const [convId, stepVal] of Object.entries(data)) {
        const cleanId = String(convId || '').trim();
        const stepNum = Math.floor(Number(stepVal));
        if (!cleanId || !Number.isFinite(stepNum) || stepNum < 0) { skipped++; continue; }
        const info = upsStmt.run(cleanId, stepNum, nowMs, nowIso);
        if (info && Number(info.changes) > 0) imported++;
        else skipped++;
      }
    }
  } catch (wmErr) {
    void wmErr;
  }
  return { imported, skipped };
}

function importLegacySessionFilesOnce(db, opts = {}) {
  if (!db) return { ok: false, handoffs: 0, lineage: 0, watermarks: 0, skipped: 0 };
  ensureV8SessionTables(db);
  const homeDir = opts.homeDir || process.env.USERPROFILE || process.env.HOME || os.homedir();
  const configDir = opts.configDir || path.join(homeDir, '.gemini', 'config', 'chat-migrate');
  const healthDir = opts.healthDir || path.join(homeDir, '.gemini', 'antigravity', 'session-guard');
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Math.floor(Number(opts.nowMs)) : Date.now();
  const nowIso = opts.nowIso || new Date(nowMs).toISOString();
  const h = importLegacyHandoffs(db, configDir, nowIso, nowMs);
  const l = importLegacyLineage(db, configDir, nowIso, nowMs);
  const w = importLegacyWatermarks(db, healthDir, nowIso, nowMs);
  return {
    ok: true,
    handoffs: h.imported,
    lineage: l.imported,
    watermarks: w.imported,
    skipped: h.skipped + l.skipped + w.skipped
  };
}

module.exports = {
  V8_SESSION_DDL,
  ensureV8SessionTables,
  importLegacySessionFilesOnce
};
