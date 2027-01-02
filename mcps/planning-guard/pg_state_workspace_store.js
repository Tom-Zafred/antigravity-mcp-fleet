/**
 * planning-guard v7.0.1 - L0 Workspace State Store & Lease Guard (pg_state_workspace_store.js)
 * Architecture: Flat 185-File Acyclic DAG (L0: Node builtins + pg_state_bridges + pg_state_workspace_paths)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const {
  getSqliteBridges,
  isSqliteOnlyMode,
  normalizeLaneId,
  computeLanePartitionKey
} = require('./pg_state_bridges');
const { resolveWorkspaceStateFile } = require('./pg_state_workspace_paths');

const workspaceCache = new Map();

function loadRawWorkspaceState(filePath, workspaceRoot, laneId, partitionKey) {
  let loaded = null;
  const jsonExists = fs.existsSync(filePath);
  const preferSqliteAuthoritative = Boolean(!jsonExists || isSqliteOnlyMode());
  let jsonReadFailed = false;

  if (jsonExists) {
    try {
      const rawText = fs.readFileSync(filePath, 'utf-8');
      if (rawText.trim()) {
        loaded = JSON.parse(rawText);
      }
    } catch (err) {
      jsonReadFailed = true;
      console.error('[PlanningGuard] Corrupted state file detected; archiving and self-healing:', err.message);
      try {
        fs.copyFileSync(filePath, `${filePath}.corrupt.bak`);
      } catch (bakErr) {
        void bakErr;
      }
      loaded = null;
    }
  }

  const sqliteStateHydrator = getSqliteBridges().stateHydrator;
  if ((preferSqliteAuthoritative || jsonReadFailed) && typeof sqliteStateHydrator === 'function') {
    try {
      const sqlRes = sqliteStateHydrator(workspaceRoot, { laneId, partitionKey });
      if (sqlRes && sqlRes.ok && sqlRes.found && sqlRes.state && typeof sqlRes.state === 'object') {
        if (!loaded) {
          loaded = sqlRes.state;
        } else {
          const sqlTs = Date.parse(sqlRes.state.updated_at || '');
          const jsonTs = Date.parse(loaded.updated_at || '');
          if (Number.isFinite(sqlTs) && (!Number.isFinite(jsonTs) || sqlTs >= jsonTs)) {
            loaded = sqlRes.state;
          }
        }
      }
    } catch (sqlErr) {
      void sqlErr;
    }
  }

  return loaded;
}

function normaliseLoadedWorkspaceState(loaded, workspaceRoot, laneId) {
  if (!loaded || typeof loaded !== 'object') {
    return {
      lane_id: laneId,
      stage: 'STAGE_1_DISCUSSION',
      workflow_phase: 'DISCUSSION',
      ccplan_passed_nonce: null,
      xplan_verdict: null,
      workspace_root: workspaceRoot,
      active_feature: null,
      tradeoffs: null,
      approval: null,
      plan: null,
      blast_radius: null,
      completed_steps: [],
      executed_steps: 0,
      allowed_steps: 0,
      execution_mode: null,
      last_approval_step_index: -1,
      last_approval_byte_offset: 0,
      last_approval_transcript_path: null,
      last_approval_tail_fingerprint: null,
      stage2_unlocked_at: null,
      bypass_compaction_barrier: false,
      updated_at: new Date().toISOString()
    };
  }

  if (!loaded.lane_id) loaded.lane_id = laneId;
  if (!Array.isArray(loaded.completed_steps)) loaded.completed_steps = [];
  if (typeof loaded.executed_steps !== 'number') loaded.executed_steps = 0;
  if (loaded.allowed_steps === null && loaded.execution_mode === 'BATCH_EXECUTION') {
    loaded.allowed_steps = Infinity;
  } else if (typeof loaded.allowed_steps !== 'number') {
    loaded.allowed_steps = 0;
  }
  if (typeof loaded.last_approval_step_index !== 'number') loaded.last_approval_step_index = -1;
  if (typeof loaded.last_approval_byte_offset !== 'number') loaded.last_approval_byte_offset = 0;
  if (typeof loaded.last_approval_transcript_path !== 'string') loaded.last_approval_transcript_path = null;
  if (typeof loaded.last_approval_tail_fingerprint !== 'string') loaded.last_approval_tail_fingerprint = null;
  if (typeof loaded.stage2_unlocked_at !== 'string') loaded.stage2_unlocked_at = null;
  if (typeof loaded.workflow_phase !== 'string') {
    loaded.workflow_phase = loaded.stage === 'STAGE_2_EXECUTION' ? 'EXECUTING' : (loaded.stage === 'AWAITING_APPROVAL' ? 'PLAN_LOCKED' : 'DISCUSSION');
  }
  if (typeof loaded.ccplan_passed_nonce !== 'string') loaded.ccplan_passed_nonce = null;
  if (typeof loaded.xplan_verdict !== 'string') loaded.xplan_verdict = null;
  return loaded;
}

function getWorkspaceEntry(argsOrPath) {
  const { filePath, workspaceRoot, hash, laneId, partitionKey } = resolveWorkspaceStateFile(argsOrPath);

  let entry = workspaceCache.get(filePath);
  if (!entry) {
    const rawLoaded = loadRawWorkspaceState(filePath, workspaceRoot, laneId, partitionKey);
    const loaded = normaliseLoadedWorkspaceState(rawLoaded, workspaceRoot, laneId);
    entry = {
      filePath,
      workspaceRoot,
      hash,
      laneId,
      partitionKey,
      state: loaded,
      version: 1,
      memoizedStatusCompact: null,
      memoizedStatusVerbose: null
    };
    workspaceCache.set(filePath, entry);
  }

  // Active Lease Verification: Prevent orphaned STAGE_2_EXECUTION locks across multi-hour gaps
  if (entry && entry.state && entry.state.stage === 'STAGE_2_EXECUTION') {
    const approvedAt = entry.state.approval && entry.state.approval.approved_at ? new Date(entry.state.approval.approved_at).getTime() : 0;
    const lastUpdated = entry.state.updated_at ? new Date(entry.state.updated_at).getTime() : 0;
    const refTime = Math.max(approvedAt || 0, lastUpdated || 0);
    const LEASE_MS = 2 * 60 * 60 * 1000; // 2-hour execution lease
    if (refTime && (Date.now() - refTime > LEASE_MS)) {
      entry.state.stage = 'STAGE_1_DISCUSSION';
      entry.state.allowed_steps = 0;
      entry.state.execution_mode = null;
      entry.state.lease_expired_at = new Date().toISOString();
      saveWorkspaceState(entry);
    }
  }

  return entry;
}

function saveWorkspaceState(entry) {
  const laneId = normalizeLaneId(entry.laneId || (entry.state && entry.state.lane_id));
  const partitionKey = entry.partitionKey || computeLanePartitionKey(entry.workspaceRoot, laneId);
  entry.laneId = laneId;
  entry.partitionKey = partitionKey;
  entry.state.lane_id = laneId;
  entry.state.updated_at = new Date().toISOString();
  entry.version++;
  entry.memoizedStatusCompact = null;
  entry.memoizedStatusVerbose = null;

  const bridges = getSqliteBridges();
  let sqliteOk = false;
  if (typeof bridges.stateSaver === 'function' && entry.workspaceRoot && entry.state) {
    try {
      const sqlRes = bridges.stateSaver(entry.workspaceRoot, entry.state, { laneId, partitionKey });
      sqliteOk = Boolean(sqlRes && sqlRes.ok);
    } catch (sqlErr) {
      void sqlErr;
    }
  }

  if (typeof bridges.laneUpserter === 'function' && entry.workspaceRoot && entry.state && !entry.state._skipLaneHeartbeat) {
    try {
      bridges.laneUpserter(entry.workspaceRoot, { ...entry.state, lane_id: laneId }, { laneId, partitionKey, preserveTerminalStatus: true });
    } catch (err) {
      void err;
    }
  }

  if (sqliteOk && isSqliteOnlyMode()) {
    return;
  }

  const uniqueSuffix = `${process.pid}.${(Math.random() * 1e6) | 0}.tmp`;
  const tmpPath = `${entry.filePath}.${uniqueSuffix}`;
  const serialized = JSON.stringify(entry.state, null, 2);

  try {
    fs.writeFileSync(tmpPath, serialized, 'utf-8');
    fs.renameSync(tmpPath, entry.filePath);
  } catch (err) {
    void err;
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (unlinkErr) {
      void unlinkErr;
    }
    try {
      fs.writeFileSync(entry.filePath, serialized, 'utf-8');
    } catch (writeErr) {
      console.error('[PlanningGuard] Error writing state file:', writeErr.message);
    }
  }
}

module.exports = {
  workspaceCache,
  getWorkspaceEntry,
  saveWorkspaceState
};
