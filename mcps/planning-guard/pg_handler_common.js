'use strict';

/**
 * planning-guard v7.0.1 - L3 Handler Common Helpers & Runtime Bridges (pg_handler_common.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node builtins, ./pg_state, ./pg_defects, ./pg_db)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const {
  computeLanePartitionKey,
  extractStepTargetRelPaths,
  isSqliteOnlyMode,
  normalizeLaneId,
  registerSqliteLaneResolver,
  registerSqliteLaneUpserter,
  registerSqliteManifestBridge,
  registerSqliteSnapshotBridge,
  registerSqliteStateSaver,
  saveWorkspaceState: rawSaveWorkspaceState
} = require('./pg_state');
const pgDefects = require('./pg_defects');
const pgDb = require('./pg_db');

function extractTargetFilesForStep(state, stepNum) {
  const stepOps = (state && state.plan && state.plan.anir_ops_by_step && state.plan.anir_ops_by_step[stepNum]) || [];
  const compiled = (state && state.plan && state.plan.compiled_patches) || [];
  const out = [...extractStepTargetRelPaths(stepOps, compiled, stepNum)];
  const seen = new Set(out.map(f => String(f).toLowerCase()));
  const addPath = (raw) => {
    const clean = String(raw || '').trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!clean) return;
    const k = clean.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      out.push(clean);
    }
  };
  for (const item of (Array.isArray(stepOps) ? stepOps : [])) {
    const m = String(item || '').trim().match(/^\[ISA_OP\|[^|]+\|S?\d+\|[^|]+\|([^|\]]+)/i);
    if (m && m[1]) addPath(m[1]);
  }
  const irOps = (state && state.plan && Array.isArray(state.plan.ir_ops)) ? state.plan.ir_ops : [];
  for (const op of irOps) {
    if (!op || typeof op !== 'object') continue;
    if (op.step != null && Number(op.step) !== Number(stepNum)) continue;
    addPath(op.file || op.target_file || op.targetFile);
  }
  const baselines = (state && state.step_file_baselines && state.step_file_baselines[stepNum]) || null;
  if (baselines && typeof baselines === 'object') {
    for (const k of Object.keys(baselines)) addPath(k);
  }
  return out;
}

function collectBlueprintTargetFiles(mdText, seedFiles = [], workspaceRoot = '') {
  const out = [];
  const seen = new Set();
  const wsNorm = workspaceRoot ? path.resolve(workspaceRoot).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : '';
  const pushFile = (raw) => {
    let clean = String(raw || '').trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!clean) return;
    if (wsNorm && clean.toLowerCase().startsWith(wsNorm + '/')) {
      clean = clean.slice(wsNorm.length + 1);
    }
    const k = clean.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      out.push(clean);
    }
  };
  for (const sf of (Array.isArray(seedFiles) ? seedFiles : [])) pushFile(sf);
  const cleaned = String(mdText || '').replace(/^[ \t]*<<<REPLACE[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*REPLACE>>>[ \t]*$/gm, '');
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const ln = rawLine.trim();
    if (!ln) continue;
    const isaM = ln.match(/^(?:[-*+]\s*)?`?\[ISA_OP\|[^|\]]+\|S?\d+\|(?:EDIT|WRITE|CREATE|DELETE)\|([^|\]]+)/i);
    if (isaM && isaM[1]) { pushFile(isaM[1]); continue; }
    const v41M = ln.match(/^\[OP_\d+\.\d+:\s+(?:EDIT|WRITE|CREATE|DELETE)\s+([^\s\]|]+)/i);
    if (v41M && v41M[1]) { pushFile(v41M[1]); continue; }
    const v42M = ln.match(/^\[OP_\d+\.\d+\|(?:EDIT|WRITE|CREATE|DELETE)\|([^|\]]+)/i);
    if (v42M && v42M[1]) { pushFile(v42M[1]); continue; }
    const fM = ln.match(/^FILE:\s*`?([^\s|\]`]+)`?/i);
    if (fM && fM[1]) pushFile(fM[1]);
  }
  return out;
}

function registerPgDbRuntimeBridges() {
  if (typeof registerSqliteStateSaver === 'function' && pgDb && typeof pgDb.saveWorkspaceStateToSqlite === 'function') {
    registerSqliteStateSaver((wsRoot, st, opts) => pgDb.saveWorkspaceStateToSqlite(wsRoot, st, opts));
  }
  if (typeof registerSqliteLaneResolver === 'function' && pgDb && typeof pgDb.resolveConversationLaneInSqlite === 'function') {
    registerSqliteLaneResolver((convId, wsRoot) => pgDb.resolveConversationLaneInSqlite(convId, wsRoot));
  }
  if (typeof registerSqliteLaneUpserter === 'function' && pgDb && typeof pgDb.upsertWorkspaceLaneInSqlite === 'function') {
    registerSqliteLaneUpserter((wsRoot, laneInfo, opts) => pgDb.upsertWorkspaceLaneInSqlite(wsRoot, laneInfo, opts));
  }
  if (typeof registerSqliteManifestBridge === 'function' && pgDb) {
    registerSqliteManifestBridge({
      saveSprintManifest: (wsRoot, manifest, opts) => pgDb.saveSprintManifestToSqlite(wsRoot, manifest, opts),
      readSprintManifest: (wsRoot, opts) => pgDb.readSprintManifestFromSqlite(wsRoot, opts),
      saveWaveManifest: (wsRoot, manifest, opts) => pgDb.saveWaveManifestToSqlite(wsRoot, manifest, opts),
      listWaveManifests: (wsRoot, opts) => pgDb.listWaveManifestsFromSqlite(wsRoot, opts)
    });
  }
  if (pgDefects && typeof pgDefects.registerSqliteDefectBridge === 'function' && pgDb) {
    pgDefects.registerSqliteDefectBridge({
      recordDefects: (wsRoot, list, opts = {}) => pgDb.syncDefectsToSqlite(wsRoot, list, opts),
      listOpenDefects: (opts) => pgDb.listOpenDefectsFromSqlite(opts),
      resolveDefect: (id, opts) => pgDb.resolveDefectInSqlite(id, opts),
      resolveDefectsByWorkspace: (wsRoot, resolution, opts = {}) => {
        const safeOpts = opts && typeof opts === 'object' ? opts : {};
        const open = pgDb.listOpenDefectsFromSqlite({ ...safeOpts, workspaceRoot: wsRoot });
        const ids = open.map(d => d.id);
        if (ids.length > 0) {
          pgDb.syncDefectsToSqlite(wsRoot, [], { ...safeOpts, resolveAll: true, resolution });
        }
        return { resolvedCount: ids.length, ids };
      }
    });
  }
  if (typeof registerSqliteSnapshotBridge === 'function' && pgDb) {
    registerSqliteSnapshotBridge({
      capture: (wsRoot, stepNum, targetFiles, opts = {}) => pgDb.captureStepSnapshotsToSqlite(wsRoot, stepNum, targetFiles, { preserveExisting: true, ...opts }),
      hasBackup: (wsRoot, stepNum, opts = {}) => {
        const db = pgDb.openPlansDb({ dbPath: opts.dbPath, readonly: true });
        if (!db) return false;
        try {
          const laneId = opts.laneId || opts.lane_id || opts.lane || 'default';
          const progId = typeof pgDb.computeProgramId === 'function'
            ? pgDb.computeProgramId(wsRoot, laneId)
            : `PRG-${computeLanePartitionKey(wsRoot, laneId)}`;
          const prog = db.prepare('SELECT active_wave FROM programs WHERE program_id = ?').get(progId);
          const targetWave = Number.isFinite(Number(opts.waveNum))
            ? Math.max(1, parseInt(opts.waveNum, 10) || 1)
            : (prog ? Number(prog.active_wave || 1) : 1);
          const row = db.prepare('SELECT COUNT(*) AS cnt FROM op_snapshots WHERE program_id = ? AND wave_num = ? AND step_num = ?')
            .get(progId, targetWave, Math.max(1, parseInt(stepNum, 10) || 1));
          return Boolean(row && Number(row.cnt) > 0);
        } catch (_) {
          return false;
        } finally {
          pgDb.closePlansDb(db);
        }
      },
      restore: (wsRoot, stepNum, opts = {}) => pgDb.restoreStepSnapshotsFromSqlite(wsRoot, stepNum, opts)
    });
  }
}

registerPgDbRuntimeBridges();

function safeRecordAuditEvent(workspaceRoot, eventObj, laneId) {
  try {
    if (pgDb && typeof pgDb.appendAuditChainEventInSqlite === 'function') {
      const effectiveLane = laneId || (eventObj && (eventObj.laneId || eventObj.lane_id)) || undefined;
      return pgDb.appendAuditChainEventInSqlite(workspaceRoot, eventObj, effectiveLane ? { laneId: effectiveLane } : {});
    }
  } catch (err) { void err; }
  return null;
}

function assertKernelTriggersIntact(workspaceRoot) {
  if (pgDb && typeof pgDb.verifyAuditChainInSqlite === 'function') {
    const auditCheck = pgDb.verifyAuditChainInSqlite(workspaceRoot);
    if (auditCheck && auditCheck.ok === false && auditCheck.intact === false) {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_AUDIT_CHAIN_TAMPERED**: ${auditCheck.detail || 'SQLite audit_chain hash lineage verification failed.'}\n\n*Remediation*: Inspect \`audit_chain\` tampering via \`planning_get_status(verify_audit_chain: true)\` before executing further plan mutations.`
        }]
      };
    }
  }
  if (!pgDb || typeof pgDb.verifyKernelTriggersIntact !== 'function') return null;
  const check = pgDb.verifyKernelTriggersIntact({ workspaceRoot });
  if (check && check.ok === false && check.intact === false) {
    return {
      isError: true,
      content: [{
        type: 'text',
        text: `[BLOCKED] **BLOCKED_BY_KERNEL_TRIGGER_TAMPERED**: ${check.detail || 'SQLite kernel triggers are missing or altered.'}\n\n*Remediation*: Restore SQLite kernel triggers via \`planning_get_status\` / \`ensurePlansDbMigrated\` before executing further plan mutations.`
      }]
    };
  }
  return null;
}

function findLowestUncompletedStepNum(plannedSteps, completedSteps) {
  const doneList = (Array.isArray(completedSteps) ? completedSteps : []).filter(s => s && s.status !== 'FAILED');
  const total = Array.isArray(plannedSteps) ? plannedSteps.length : 0;
  if (total <= 0) return doneList.length + 1;
  const doneSet = new Set(doneList.map(s => Number(s.step)).filter(n => Number.isInteger(n) && n >= 1));
  for (let s = 1; s <= total; s++) {
    if (!doneSet.has(s)) return s;
  }
  return total + 1;
}

function saveWorkspaceState(entry) {
  if (!entry || !entry.state) return;
  const laneId = normalizeLaneId(entry.laneId || (entry.state && entry.state.lane_id));
  const partitionKey = entry.partitionKey || computeLanePartitionKey(entry.workspaceRoot, laneId);
  entry.laneId = laneId;
  entry.partitionKey = partitionKey;
  entry.state.lane_id = laneId;
  entry.memoizedLanesCache = null;
  if (isSqliteOnlyMode()) {
    entry.state.updated_at = new Date().toISOString();
    entry.memoizedStatusCompact = null;
    entry.memoizedStatusVerbose = null;
    let sqliteOk = false;
    try {
      if (entry.workspaceRoot && entry.state) {
        const skipLaneHb = Boolean(entry.state._skipLaneHeartbeat);
        const persistState = skipLaneHb ? { ...entry.state } : entry.state;
        if (skipLaneHb) delete persistState._skipLaneHeartbeat;
        const sqlRes = pgDb.saveWorkspaceStateToSqlite(entry.workspaceRoot, persistState, { laneId, partitionKey });
        sqliteOk = Boolean(sqlRes && sqlRes.ok);
        if (!skipLaneHb && typeof pgDb.upsertWorkspaceLaneInSqlite === 'function') {
          pgDb.upsertWorkspaceLaneInSqlite(entry.workspaceRoot, { ...entry.state, lane_id: laneId }, {
            laneId,
            partitionKey,
            preserveTerminalStatus: true
          });
        }
      }
    } catch (err) { void err; }
    if (sqliteOk) {
      entry.version = (Number(entry.version) || 0) + 1;
      return;
    }
  }

  rawSaveWorkspaceState(entry);
}

function createSliceCacheAdapter(workspaceRoot, state) {
  const convId = (state && typeof state === 'object')
    ? String(state.owner_conversation_id || state.origin_conversation_id || '').trim()
    : '';
  const planNonce = (state && typeof state === 'object')
    ? String(state.plan_nonce || (state.plan && state.plan.plan_nonce) || '').trim()
    : '';
  const laneId = (state && typeof state === 'object')
    ? String(state.lane_id || state.laneId || '').trim()
    : '';
  const sessionScope = (convId || planNonce) ? `${convId}:${planNonce}` : '';
  const cacheOpts = {};
  if (sessionScope) cacheOpts.sessionScope = sessionScope;
  if (laneId) cacheOpts.laneId = laneId;
  return {
    has: (key) => {
      try { return pgDb.hasSliceInCache(workspaceRoot, key, cacheOpts); } catch (_) { return false; }
    },
    add: (meta) => {
      try { pgDb.recordSliceInCache(workspaceRoot, meta, cacheOpts); } catch (err) { void err; }
    }
  };
}

const onDiskToolsHashCache = new Map();

function computeOnDiskServerToolsHash(serverFilePath = path.join(__dirname, 'server.js')) {
  try {
    const resolved = path.resolve(serverFilePath);
    if (!fs.existsSync(resolved)) return null;
    const rawSrc = fs.readFileSync(resolved, 'utf8');
    const startIdx = rawSrc.indexOf('// --- TOOL DEFINITIONS (tools/list) ---');
    const endMarkerIdx = rawSrc.indexOf('// --- MODULE EXPORTS', startIdx >= 0 ? startIdx : 0);
    const hasInlineTools = startIdx >= 0 && endMarkerIdx > startIdx;
    const toolsFile = hasInlineTools ? resolved : path.join(path.dirname(resolved), 'pg_server_tools.js');
    if (!fs.existsSync(toolsFile)) return null;
    const st = fs.statSync(toolsFile);
    const cached = onDiskToolsHashCache.get(toolsFile);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.hash;
    }
    let toolsArr = null;
    if (hasInlineTools) {
      const snippet = rawSrc.slice(startIdx, endMarkerIdx);
      toolsArr = vm.runInNewContext(`${snippet}\nTOOLS;`, Object.create(null), { timeout: 250 });
    } else {
      const toolsSrc = fs.readFileSync(toolsFile, 'utf8');
      const mod = { exports: {} };
      const sandbox = { module: mod, exports: mod.exports };
      vm.runInNewContext(toolsSrc, sandbox, { timeout: 250 });
      toolsArr = sandbox.module && sandbox.module.exports && sandbox.module.exports.TOOLS;
    }
    if (!Array.isArray(toolsArr)) return null;
    const hash = crypto.createHash('sha256').update(JSON.stringify(toolsArr)).digest('hex');
    onDiskToolsHashCache.set(toolsFile, { mtimeMs: st.mtimeMs, size: st.size, hash });
    return hash;
  } catch (err) {
    void err;
    return null;
  }
}

function detectLiveMcpSchemaDrift() {
  if (global.__PLANNING_GUARD_SCHEMA_DRIFT__ === true) return true;
  const onDiskHash = computeOnDiskServerToolsHash();
  if (!onDiskHash) return false;
  if (!global.__PLANNING_GUARD_BOOT_TOOLS_HASH__) {
    global.__PLANNING_GUARD_BOOT_TOOLS_HASH__ = onDiskHash;
    return false;
  }
  return global.__PLANNING_GUARD_BOOT_TOOLS_HASH__ !== onDiskHash;
}

module.exports = {
  extractTargetFilesForStep,
  collectBlueprintTargetFiles,
  registerPgDbRuntimeBridges,
  safeRecordAuditEvent,
  assertKernelTriggersIntact,
  findLowestUncompletedStepNum,
  saveWorkspaceState,
  createSliceCacheAdapter,
  onDiskToolsHashCache,
  computeOnDiskServerToolsHash,
  detectLiveMcpSchemaDrift
};
