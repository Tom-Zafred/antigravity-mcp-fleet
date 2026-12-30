/**
 * planning-guard v7.0.1 - L2 In-Process plans.db Cockpit Reader (pg_sg_cockpit_plans.js)
 * Architecture: Acyclic L2 module (./pg_db + Node builtins, MAX_LOC <= 280, MAX_FN_LOC <= 80)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const pgDb = require('./pg_db');

function computePlansDbRevisionSignature(wsPath, opts = {}) {
  const dbPath = opts.dbPath || (typeof pgDb.getPlansDbPath === 'function' ? pgDb.getPlansDbPath() : '');
  const parts = [];
  for (const p of [dbPath, dbPath ? `${dbPath}-wal` : '']) {
    if (!p) continue;
    try {
      const st = fs.statSync(p);
      parts.push(`${Math.floor(st.mtimeMs)}:${st.size}`);
    } catch (err) {
      void err;
      parts.push('0:0');
    }
  }
  const wsHash = wsPath && typeof pgDb.computeWorkspaceHash === 'function' ? pgDb.computeWorkspaceHash(wsPath) : 'global';
  return `${wsHash}|${parts.join('|')}`;
}

function readInProcessWorkspaceLanes(wsPath, opts = {}) {
  if (!wsPath) return { ok: true, available: false, activeCount: 0, maxLanes: 12, lanes: [] };
  try {
    if (typeof pgDb.listWorkspaceLanesInSqlite === 'function') {
      const res = pgDb.listWorkspaceLanesInSqlite(wsPath, { db: opts.db, dbPath: opts.dbPath });
      if (res && res.ok) {
        return {
          ok: true, available: Boolean(res.available),
          workspaceHash: res.workspaceHash || '',
          activeCount: Number(res.activeCount) || 0,
          maxLanes: Number(res.maxLanes) || 12,
          lanes: Array.isArray(res.lanes) ? res.lanes : []
        };
      }
    }
  } catch (err) { void err; }
  return { ok: true, available: false, activeCount: 0, maxLanes: 12, lanes: [] };
}

function buildEmptyCockpitPlans(wsPath) {
  return {
    ok: true, available: false, workspacePath: wsPath || '',
    activePlan: null, activeHud: null, waveProgram: null,
    openDefects: [], lanes: [],
    archives: [], archiveStats: { total: 0, pinned: 0, rolling: 0, collections: [] },
    waveManifests: []
  };
}

function readInProcessCockpitPlansAndArchives(wsPath, opts = {}) {
  if (!wsPath) return buildEmptyCockpitPlans('');
  const dbOpts = { db: opts.db, dbPath: opts.dbPath, laneId: opts.laneId || opts.lane || 'default' };
  const out = buildEmptyCockpitPlans(wsPath);
  out.available = true;
  try {
    if (typeof pgDb.loadWorkspaceHudFromSqlite === 'function') {
      const hRes = pgDb.loadWorkspaceHudFromSqlite(wsPath, dbOpts);
      if (hRes && hRes.found && hRes.hud) out.activeHud = hRes.hud;
    }
  } catch (err) { void err; }
  try {
    if (typeof pgDb.loadWorkspaceStateFromSqlite === 'function') {
      const sRes = pgDb.loadWorkspaceStateFromSqlite(wsPath, dbOpts);
      const st = sRes && sRes.state ? sRes.state : (sRes && sRes.stage ? sRes : null);
      if (st) {
        const steps = (st.plan && Array.isArray(st.plan.steps)) ? st.plan.steps : [];
        const completed = Array.isArray(st.completed_steps) ? st.completed_steps : [];
        out.activePlan = {
          feature: st.active_feature || null,
          stage: st.stage || 'STAGE_1_DISCUSSION',
          workflowPhase: st.workflow_phase || 'DISCUSSION',
          planPath: (st.plan && st.plan.plan_path) || null,
          planNonce: st.plan_nonce || (st.plan && st.plan.plan_nonce) || null,
          totalSteps: steps.length,
          completedSteps: completed.filter((s) => s && s.status !== 'FAILED').length,
          nextStep: st.next_step || null,
          nextStepModel: st.next_step_model || null,
          workingTreeHash: st.working_tree_hash || null,
          steps: steps.slice(0, 20).map((s, idx) => ({
            step: idx + 1,
            title: typeof s === 'string' ? s : (s && s.title) || `Step ${idx + 1}`,
            model: s && s.model ? s.model : null
          }))
        };
        if (st.wave_program && Array.isArray(st.wave_program.waves) && st.wave_program.waves.length > 0) {
          out.waveProgram = st.wave_program;
        }
      }
    }
  } catch (err) { void err; }
  try {
    if (!out.waveProgram && typeof pgDb.loadWaveProgramFromSqlite === 'function') {
      const wRes = pgDb.loadWaveProgramFromSqlite(wsPath, dbOpts);
      if (wRes && wRes.found && wRes.waveProgram) out.waveProgram = wRes.waveProgram;
    }
  } catch (err) { void err; }
  try {
    if (typeof pgDb.listOpenDefectsFromSqlite === 'function') {
      const dRes = pgDb.listOpenDefectsFromSqlite(wsPath, dbOpts);
      out.openDefects = Array.isArray(dRes) ? dRes : (dRes && Array.isArray(dRes.defects) ? dRes.defects : []);
    }
  } catch (err) { void err; }
  out.lanes = readInProcessWorkspaceLanes(wsPath, opts).lanes;
  try {
    if (typeof pgDb.listPlanArchivesInSqlite === 'function') {
      const limit = Math.max(1, Math.min(200, Number(opts.archiveLimit) || 50));
      const aRes = pgDb.listPlanArchivesInSqlite(wsPath, { ...dbOpts, limit, search: opts.search, collection: opts.collection });
      if (aRes && aRes.ok && Array.isArray(aRes.archives)) {
        out.archives = aRes.archives;
        const pinned = Number.isFinite(Number(aRes.pinnedCount))
          ? Number(aRes.pinnedCount)
          : aRes.archives.filter((a) => a && a.is_pinned).length;
        const total = Number.isFinite(Number(aRes.totalCount)) ? Number(aRes.totalCount) : aRes.archives.length;
        const cols = Array.from(new Set(aRes.archives.map((a) => a && a.collection_name).filter(Boolean)));
        out.archiveStats = { total, pinned, rolling: Math.max(0, total - pinned), collections: cols };
      }
    }
  } catch (err) { void err; }
  try {
    if (typeof pgDb.listWaveManifestsFromSqlite === 'function') {
      const mRes = pgDb.listWaveManifestsFromSqlite(wsPath, dbOpts);
      if (mRes && mRes.ok && Array.isArray(mRes.manifests)) out.waveManifests = mRes.manifests;
    }
  } catch (err) { void err; }
  return out;
}

module.exports = {
  readInProcessCockpitPlansAndArchives,
  readInProcessWorkspaceLanes,
  computePlansDbRevisionSignature
};
