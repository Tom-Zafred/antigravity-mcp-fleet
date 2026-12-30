/**
 * planning-guard v7.0.1 - L1c Multi-Lane Lease Store (pg_db_lanes.js)
 * Architecture: Acyclic module (imports strictly ./pg_db_core, ./pg_db_migrations_v5, ./pg_db_conn)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const {
  MAX_ACTIVE_LANES_PER_WORKSPACE,
  STALE_LANE_IDLE_MS,
  prep,
  normaliseWorkspaceRoot,
  computeWorkspaceHash,
  normalizeLaneId,
  computeLanePartitionKey,
  sanitiseAscii,
  normaliseRiskTargetFile,
  closePlansDb
} = require('./pg_db_core');
const { ensureV6MultiChatLanes } = require('./pg_db_migrations_v5');
const { openPlansDb } = require('./pg_db_conn');

function normalizeLaneTargetFiles(workspaceRoot, rawFiles) {
  const list = Array.isArray(rawFiles) ? rawFiles : [];
  const seen = new Set();
  const out = [];
  for (const rf of list) {
    const norm = normaliseRiskTargetFile(workspaceRoot, rf);
    if (!norm) continue;
    const key = norm.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(norm);
  }
  return out.sort();
}

function resolveLaneWriteFields(db, workspaceRoot, wsHash, laneId, info, opts) {
  const nowIso = opts.nowIso || info.updated_at || new Date().toISOString();
  const lastActivityAt = info.last_activity_at || info.lastActivityAt || nowIso;
  const rawStatus = String(info.status || info.lane_status || opts.status || 'ACTIVE').toUpperCase();
  let status = (rawStatus === 'RELEASED' || rawStatus === 'ARCHIVED') ? rawStatus : 'ACTIVE';
  if (opts.preserveTerminalStatus === true && !info.status && !opts.status) {
    const existingRow = prep(db, 'SELECT status FROM workspace_lanes WHERE workspace_hash = ? AND lane_id = ?').get(wsHash, laneId);
    if (existingRow && (existingRow.status === 'RELEASED' || existingRow.status === 'ARCHIVED')) {
      status = existingRow.status;
    }
  }
  const rawFeature = info.feature !== undefined ? info.feature : info.active_feature;
  const rawLeased = info.leasedFiles !== undefined
    ? info.leasedFiles
    : (info.leased_files !== undefined ? info.leased_files : undefined);
  let leasedFilesJson = null;
  if (Array.isArray(rawLeased)) {
    leasedFilesJson = JSON.stringify(normalizeLaneTargetFiles(workspaceRoot, rawLeased));
  } else if (typeof info.leased_files_json === 'string') {
    leasedFilesJson = info.leased_files_json;
  }
  const ownerConvId = info.owner_conversation_id || info.ownerConversationId || null;
  const originConvId = info.origin_conversation_id || info.originConversationId || null;
  const planPath = info.plan_path || info.planPath || (info.plan && info.plan.plan_path) || null;
  return {
    nowIso,
    lastActivityAt,
    createdAt: info.created_at || nowIso,
    status,
    feature: rawFeature ? sanitiseAscii(rawFeature).slice(0, 240) : null,
    stage: String(info.stage || 'STAGE_1_DISCUSSION'),
    workflowPhase: String(info.workflow_phase || info.workflowPhase || 'DISCUSSION'),
    ownerConvId: ownerConvId ? String(ownerConvId) : null,
    originConvId: originConvId ? String(originConvId) : null,
    planPath: planPath ? sanitiseAscii(planPath) : null,
    leasedFilesJson
  };
}

function upsertWorkspaceLaneInSqlite(workspaceRoot, laneInfo = {}, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false };
  try {
    ensureV6MultiChatLanes(db);
    const wsNorm = normaliseWorkspaceRoot(workspaceRoot);
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const info = (laneInfo && typeof laneInfo === 'object') ? laneInfo : {};
    const laneId = normalizeLaneId(info.laneId || info.lane_id || info.lane || opts.laneId || opts.lane);
    const partitionKey = computeLanePartitionKey(workspaceRoot, laneId);
    const f = resolveLaneWriteFields(db, workspaceRoot, wsHash, laneId, info, opts);
    prep(db, `
      INSERT INTO workspace_lanes (
        workspace_hash, lane_id, partition_key, workspace_root, feature,
        stage, workflow_phase, owner_conversation_id, origin_conversation_id,
        plan_path, leased_files_json, status, last_activity_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_hash, lane_id) DO UPDATE SET
        partition_key = excluded.partition_key,
        workspace_root = excluded.workspace_root,
        feature = COALESCE(excluded.feature, workspace_lanes.feature),
        stage = excluded.stage,
        workflow_phase = excluded.workflow_phase,
        owner_conversation_id = COALESCE(excluded.owner_conversation_id, workspace_lanes.owner_conversation_id),
        origin_conversation_id = COALESCE(excluded.origin_conversation_id, workspace_lanes.origin_conversation_id),
        plan_path = COALESCE(excluded.plan_path, workspace_lanes.plan_path),
        leased_files_json = COALESCE(excluded.leased_files_json, workspace_lanes.leased_files_json),
        status = excluded.status,
        last_activity_at = excluded.last_activity_at,
        updated_at = excluded.updated_at
    `).run(
      wsHash, laneId, partitionKey, wsNorm, f.feature,
      f.stage, f.workflowPhase, f.ownerConvId, f.originConvId,
      f.planPath, f.leasedFilesJson, f.status, f.lastActivityAt, f.createdAt, f.nowIso
    );
    return { ok: true, available: true, workspaceHash: wsHash, laneId, partitionKey, status: f.status, updatedAt: f.nowIso };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function mapWorkspaceLaneRow(r, nowMs) {
  let leasedFiles = [];
  if (r.leased_files_json) {
    try {
      const parsed = JSON.parse(r.leased_files_json);
      if (Array.isArray(parsed)) leasedFiles = parsed;
    } catch (err) {
      void err;
    }
  }
  const actMs = Date.parse(r.last_activity_at || r.updated_at || '');
  const idleMs = Number.isFinite(actMs) ? Math.max(0, nowMs - actMs) : 0;
  return {
    workspace_hash: r.workspace_hash,
    lane_id: r.lane_id,
    partition_key: r.partition_key,
    workspace_root: r.workspace_root,
    feature: r.feature || null,
    stage: r.stage || 'STAGE_1_DISCUSSION',
    workflow_phase: r.workflow_phase || 'DISCUSSION',
    owner_conversation_id: r.owner_conversation_id || null,
    origin_conversation_id: r.origin_conversation_id || null,
    plan_path: r.plan_path || null,
    leased_files: leasedFiles,
    status: r.status || 'ACTIVE',
    last_activity_at: r.last_activity_at,
    created_at: r.created_at,
    updated_at: r.updated_at,
    idle_ms: idleMs,
    is_stale: idleMs > STALE_LANE_IDLE_MS
  };
}

function listWorkspaceLanesInSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  const wsHash = computeWorkspaceHash(workspaceRoot);
  const emptyRes = (ok, available) => ({
    ok, available, workspaceHash: wsHash, activeCount: 0, maxLanes: MAX_ACTIVE_LANES_PER_WORKSPACE, lanes: []
  });
  if (!db) return emptyRes(false, false);
  try {
    const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_lanes'").get();
    if (!tbl) return emptyRes(true, true);
    const wantAll = opts.all === true || opts.includeInactive === true || String(opts.status || '').toUpperCase() === 'ALL';
    const statusFilter = String(opts.status || 'ACTIVE').toUpperCase();
    const orderClause = "ORDER BY CASE WHEN lane_id = 'default' THEN 0 ELSE 1 END, last_activity_at DESC, lane_id ASC";
    const rows = wantAll
      ? prep(db, `SELECT * FROM workspace_lanes WHERE workspace_hash = ? ${orderClause}`).all(wsHash)
      : prep(db, `SELECT * FROM workspace_lanes WHERE workspace_hash = ? AND status = ? ${orderClause}`).all(wsHash, statusFilter);
    const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();
    const lanes = rows.map(r => mapWorkspaceLaneRow(r, nowMs));
    const activeCount = lanes.filter(l => l.status === 'ACTIVE').length;
    return { ok: true, available: true, workspaceHash: wsHash, activeCount, maxLanes: MAX_ACTIVE_LANES_PER_WORKSPACE, lanes };
  } catch (err) {
    void err;
    return emptyRes(true, false);
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function queryConversationLaneRow(db, convId, wsHash) {
  const wlTbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_lanes'").get();
  if (wlTbl) {
    const baseSql = `
      SELECT cl.conversation_id, cl.workspace_hash, cl.lane_id, cl.updated_at, wl.status AS lane_status
      FROM conversation_lanes cl
      LEFT JOIN workspace_lanes wl
        ON wl.workspace_hash = cl.workspace_hash AND wl.lane_id = cl.lane_id
    `;
    return wsHash
      ? prep(db, `${baseSql} WHERE cl.conversation_id = ? AND cl.workspace_hash = ? LIMIT 1`).get(convId, wsHash)
      : prep(db, `${baseSql} WHERE cl.conversation_id = ? LIMIT 1`).get(convId);
  }
  return wsHash
    ? prep(db, 'SELECT conversation_id, workspace_hash, lane_id, updated_at FROM conversation_lanes WHERE conversation_id = ? AND workspace_hash = ? LIMIT 1').get(convId, wsHash)
    : prep(db, 'SELECT conversation_id, workspace_hash, lane_id, updated_at FROM conversation_lanes WHERE conversation_id = ? LIMIT 1').get(convId);
}

function resolveConversationLaneInSqlite(conversationId, workspaceRoot, opts = {}) {
  const convId = String(conversationId || '').trim();
  const miss = (ok, available) => ({ ok, available, found: false, laneId: 'default', isActive: false });
  if (!convId) return miss(true, true);
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return miss(false, false);
  try {
    const clTbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversation_lanes'").get();
    if (!clTbl) return miss(true, true);
    const wsHash = workspaceRoot ? computeWorkspaceHash(workspaceRoot) : null;
    const row = queryConversationLaneRow(db, convId, wsHash);
    if (!row) return miss(true, true);
    const laneStatus = row.lane_status ? String(row.lane_status).toUpperCase() : 'ACTIVE';
    return {
      ok: true,
      available: true,
      found: true,
      conversationId: row.conversation_id,
      workspaceHash: row.workspace_hash,
      laneId: normalizeLaneId(row.lane_id),
      laneStatus,
      isActive: laneStatus === 'ACTIVE',
      updatedAt: row.updated_at
    };
  } catch (err) {
    void err;
    return miss(true, false);
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function bindConversationToLaneInSqlite(conversationId, workspaceRoot, laneId, opts = {}) {
  const convId = String(conversationId || '').trim();
  if (!convId || !workspaceRoot) return { ok: false, available: true, bound: false };
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, bound: false };
  try {
    ensureV6MultiChatLanes(db);
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const safeLane = normalizeLaneId(laneId);
    const nowIso = opts.nowIso || new Date().toISOString();
    prep(db, `
      INSERT INTO conversation_lanes (conversation_id, workspace_hash, lane_id, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET
        workspace_hash = excluded.workspace_hash,
        lane_id = excluded.lane_id,
        updated_at = excluded.updated_at
    `).run(convId, wsHash, safeLane, nowIso);
    return { ok: true, available: true, bound: true, conversationId: convId, workspaceHash: wsHash, laneId: safeLane, updatedAt: nowIso };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function releaseWorkspaceLaneInSqlite(workspaceRoot, laneId, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, released: false };
  try {
    ensureV6MultiChatLanes(db);
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const safeLane = normalizeLaneId(laneId);
    const nowIso = opts.nowIso || new Date().toISOString();
    const nextStatus = String(opts.status || 'RELEASED').toUpperCase() === 'ARCHIVED' ? 'ARCHIVED' : 'RELEASED';
    const updInfo = prep(db, `
      UPDATE workspace_lanes
      SET status = ?, leased_files_json = '[]', updated_at = ?
      WHERE workspace_hash = ? AND lane_id = ?
    `).run(nextStatus, nowIso, wsHash, safeLane);
    const delConv = prep(db, `
      DELETE FROM conversation_lanes
      WHERE workspace_hash = ? AND lane_id = ?
    `).run(wsHash, safeLane);
    return {
      ok: true,
      available: true,
      released: Number(updInfo && updInfo.changes) > 0,
      unboundConversations: Number(delConv && delConv.changes) || 0,
      workspaceHash: wsHash,
      laneId: safeLane,
      status: nextStatus,
      updatedAt: nowIso
    };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

module.exports = {
  normalizeLaneTargetFiles,
  upsertWorkspaceLaneInSqlite,
  listWorkspaceLanesInSqlite,
  resolveConversationLaneInSqlite,
  bindConversationToLaneInSqlite,
  releaseWorkspaceLaneInSqlite
};
