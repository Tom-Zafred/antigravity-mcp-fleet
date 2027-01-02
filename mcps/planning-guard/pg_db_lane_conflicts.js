/**
 * planning-guard v7.0.1 - L1c Lane Target-File Conflict Detection (pg_db_lane_conflicts.js)
 * Architecture: Acyclic module (imports strictly builtins, pg_db_core, pg_db_lanes)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const path = require('node:path');
const { normalizeLaneId } = require('./pg_db_core');
const { normalizeLaneTargetFiles, listWorkspaceLanesInSqlite } = require('./pg_db_lanes');

function evaluateLaneConflictEntry(workspaceRoot, lane, targetMap, includeDiscussion) {
  const laneStage = String(lane.stage || 'STAGE_1_DISCUSSION').toUpperCase();
  if (laneStage !== 'STAGE_2_EXECUTION' && laneStage !== 'AWAITING_APPROVAL' && !includeDiscussion) {
    return null;
  }
  const leasedNorm = normalizeLaneTargetFiles(workspaceRoot, lane.leased_files);
  const overlapFiles = [];
  for (const lf of leasedNorm) {
    const k = lf.toLowerCase();
    if (targetMap.has(k)) overlapFiles.push(targetMap.get(k));
  }
  if (overlapFiles.length === 0) return null;
  return {
    laneStage,
    entry: {
      lane_id: lane.lane_id,
      partition_key: lane.partition_key,
      stage: laneStage,
      workflow_phase: lane.workflow_phase,
      feature: lane.feature,
      owner_conversation_id: lane.owner_conversation_id,
      overlapping_files: overlapFiles,
      last_activity_at: lane.last_activity_at,
      idle_ms: lane.idle_ms,
      is_stale: lane.is_stale
    }
  };
}

function findTargetFileConflictsInSqlite(workspaceRoot, currentLaneId, targetFiles = [], opts = {}) {
  const normTargets = normalizeLaneTargetFiles(workspaceRoot, targetFiles);
  if (normTargets.length === 0) {
    return {
      ok: true,
      available: true,
      hasConflicts: false,
      hardConflicts: [],
      softOverlaps: [],
      conflicts: []
    };
  }
  const targetMap = new Map();
  for (const tf of normTargets) targetMap.set(tf.toLowerCase(), tf);
  const lanesRes = listWorkspaceLanesInSqlite(workspaceRoot, {
    db: opts.db,
    dbPath: opts.dbPath,
    status: 'ACTIVE',
    nowMs: opts.nowMs
  });
  const curLane = normalizeLaneId(currentLaneId);
  const hardConflicts = [];
  const softOverlaps = [];
  for (const lane of (lanesRes.lanes || [])) {
    if (lane.lane_id === curLane) continue;
    const hit = evaluateLaneConflictEntry(workspaceRoot, lane, targetMap, opts.includeDiscussion === true);
    if (!hit) continue;
    if (hit.laneStage === 'STAGE_2_EXECUTION') hardConflicts.push(hit.entry);
    else softOverlaps.push(hit.entry);
  }
  return {
    ok: hardConflicts.length === 0,
    available: lanesRes.available !== false,
    hasConflicts: (hardConflicts.length + softOverlaps.length) > 0,
    hardConflicts,
    softOverlaps,
    conflicts: [...hardConflicts, ...softOverlaps]
  };
}

function listSiblingLeasedFilesInSqlite(workspaceRoot, currentLaneId, opts = {}) {
  const lanesRes = listWorkspaceLanesInSqlite(workspaceRoot, {
    db: opts.db,
    dbPath: opts.dbPath,
    status: 'ACTIVE',
    nowMs: opts.nowMs
  });
  const curLane = normalizeLaneId(currentLaneId);
  const allowedStages = Array.isArray(opts.stages) && opts.stages.length > 0
    ? new Set(opts.stages.map(s => String(s).toUpperCase()))
    : null;
  const wsAbs = path.resolve(String(workspaceRoot || '.'));
  const fileSet = new Set();
  const files = [];
  const laneByRelLower = Object.create(null);
  const laneByAbsLower = Object.create(null);
  const lanes = [];
  for (const lane of (lanesRes.lanes || [])) {
    if (lane.lane_id === curLane) continue;
    const laneStage = String(lane.stage || 'STAGE_1_DISCUSSION').toUpperCase();
    if (allowedStages && !allowedStages.has(laneStage)) continue;
    const leasedNorm = normalizeLaneTargetFiles(workspaceRoot, lane.leased_files);
    if (leasedNorm.length === 0) continue;
    lanes.push({ lane_id: lane.lane_id, stage: laneStage, is_stale: lane.is_stale, files: leasedNorm });
    for (const rel of leasedNorm) {
      const relLower = rel.toLowerCase();
      const absLower = path.resolve(wsAbs, rel).replace(/\\/g, '/').toLowerCase();
      if (!fileSet.has(relLower)) {
        fileSet.add(relLower);
        files.push(rel);
      }
      if (!laneByRelLower[relLower]) laneByRelLower[relLower] = lane.lane_id;
      if (!laneByAbsLower[absLower]) laneByAbsLower[absLower] = lane.lane_id;
    }
  }
  return { ok: true, available: lanesRes.available !== false, files: files.sort(), laneByRelLower, laneByAbsLower, lanes };
}

function buildFleetLockMap(workspaceRoot, currentLaneId, opts = {}) {
  const lanesRes = Array.isArray(opts.lanes)
    ? { available: true, lanes: opts.lanes }
    : listWorkspaceLanesInSqlite(workspaceRoot, {
      db: opts.db,
      dbPath: opts.dbPath,
      status: 'ACTIVE',
      nowMs: opts.nowMs
    });
  const curLane = normalizeLaneId(currentLaneId);
  const laneEntries = [];
  const fileOwners = new Map();
  for (const lane of (lanesRes.lanes || [])) {
    const laneId = String(lane.lane_id || 'default');
    const leasedNorm = normalizeLaneTargetFiles(workspaceRoot, lane.leased_files);
    laneEntries.push({
      lane_id: laneId,
      stage: String(lane.stage || 'STAGE_1_DISCUSSION').toUpperCase(),
      feature: lane.feature || '',
      is_current: laneId === curLane,
      is_stale: Boolean(lane.is_stale),
      files: leasedNorm
    });
    for (const rel of leasedNorm) {
      const key = rel.toLowerCase();
      if (!fileOwners.has(key)) fileOwners.set(key, { file: rel, lanes: new Set() });
      fileOwners.get(key).lanes.add(laneId);
    }
  }
  const collisions = [];
  for (const info of fileOwners.values()) {
    if (info.lanes.size >= 2) {
      collisions.push({ file: info.file, lanes: Array.from(info.lanes).sort() });
    }
  }
  collisions.sort((a, b) => a.file.localeCompare(b.file));
  const laneCount = laneEntries.length;
  const leasedFileCount = fileOwners.size;
  const collisionCount = collisions.length;
  let anirBanner = '';
  if (laneCount >= 2 || collisionCount > 0) {
    if (collisionCount > 0) {
      const summary = collisions.slice(0, 5).map(c => `${c.file}(${c.lanes.join(',')})`).join('; ')
        + (collisionCount > 5 ? `; +${collisionCount - 5} more` : '');
      anirBanner = `[FLEET_LOCK_MAP | LANES=${laneCount} | FILES=${leasedFileCount} | COLLISIONS=${collisionCount} | CONFLICTS=${summary}]`;
    } else {
      const summary = laneEntries.slice(0, 6).map(l => `${l.lane_id}${l.is_current ? '*' : ''}:${l.files.length}f`).join(',')
        + (laneCount > 6 ? `,+${laneCount - 6}` : '');
      anirBanner = `[FLEET_LOCK_MAP | LANES=${laneCount} | FILES=${leasedFileCount} | COLLISIONS=0 | ACTIVE=${summary}]`;
    }
  }
  return {
    ok: collisionCount === 0,
    available: lanesRes.available !== false,
    laneCount,
    leasedFileCount,
    collisionCount,
    hasCollisions: collisionCount > 0,
    lanes: laneEntries,
    collisions,
    anirBanner
  };
}

module.exports = {
  findTargetFileConflictsInSqlite,
  listSiblingLeasedFilesInSqlite,
  buildFleetLockMap
};
