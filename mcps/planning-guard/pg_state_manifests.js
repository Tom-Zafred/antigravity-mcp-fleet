/**
 * planning-guard v7.0.1 - L0 Sprint, Runner & Wave Manifest Persistence (pg_state_manifests.js)
 * Architecture: Flat 185-File Acyclic DAG (L0: Node builtins + plans_db_contract + constants + bridges)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  SERVER_VERSION,
  MANIFESTS_DIR,
  RUNNERS_DIR
} = require('./pg_state_constants');
const {
  getSqliteBridges,
  isSqliteOnlyMode,
  normalizeLaneId,
  computeLanePartitionKey,
  resolveLaneOptLocal,
  normalizeMutatedFilesList
} = require('./pg_state_bridges');

function getSprintManifestPath(workspaceRoot, laneIdOrOpts) {
  if (!MANIFESTS_DIR || !workspaceRoot) return '';
  const partitionKey = computeLanePartitionKey(workspaceRoot, laneIdOrOpts);
  return path.join(MANIFESTS_DIR, `${partitionKey}.json`);
}

function readSprintManifest(workspaceRoot, opts = {}) {
  const laneId = resolveLaneOptLocal(opts);
  const fp = getSprintManifestPath(workspaceRoot, laneId);
  const preferSqlite = isSqliteOnlyMode();
  const bridge = getSqliteBridges().manifestBridge;
  if (preferSqlite && bridge && typeof bridge.readSprintManifest === 'function') {
    try {
      const sqlRes = bridge.readSprintManifest(workspaceRoot, { laneId });
      if (sqlRes && sqlRes.ok && sqlRes.found && sqlRes.manifest && typeof sqlRes.manifest === 'object') {
        return sqlRes.manifest;
      }
    } catch (sqlErr) { void sqlErr; }
  }
  if (fp && fs.existsSync(fp)) {
    try {
      return JSON.parse(fs.readFileSync(fp, 'utf8'));
    } catch (readErr) {
      void readErr;
      return null;
    }
  }
  if (!preferSqlite && bridge && typeof bridge.readSprintManifest === 'function') {
    try {
      const sqlRes = bridge.readSprintManifest(workspaceRoot, { laneId });
      if (sqlRes && sqlRes.ok && sqlRes.found && sqlRes.manifest && typeof sqlRes.manifest === 'object') {
        return sqlRes.manifest;
      }
    } catch (sqlErr) { void sqlErr; }
  }
  return null;
}

function writeSprintManifest(workspaceRoot, manifest, opts = {}) {
  if (!manifest || typeof manifest !== 'object') return '';
  const laneId = normalizeLaneId(
    (opts && (opts.laneId || opts.lane_id || opts.lane)) ||
    manifest.lane_id
  );
  manifest.lane_id = laneId;
  manifest.updated_at = new Date().toISOString();
  const bridge = getSqliteBridges().manifestBridge;
  let sqliteOk = false;
  let sqlitePath = '';
  if (bridge && typeof bridge.saveSprintManifest === 'function') {
    try {
      const sqlRes = bridge.saveSprintManifest(workspaceRoot, manifest, { laneId });
      if (sqlRes && sqlRes.ok) {
        sqliteOk = true;
        sqlitePath = String(sqlRes.path || `sqlite://sprint_manifests/${computeLanePartitionKey(workspaceRoot, laneId)}`);
      }
    } catch (sqlErr) { void sqlErr; }
  }
  if (sqliteOk && isSqliteOnlyMode()) {
    return sqlitePath;
  }
  const fp = getSprintManifestPath(workspaceRoot, laneId);
  if (!fp) return sqlitePath || '';
  try {
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    const tmp = `${fp}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2), 'utf8');
    fs.renameSync(tmp, fp);
    return fp;
  } catch (renameErr) {
    void renameErr;
    try {
      fs.writeFileSync(fp, JSON.stringify(manifest, null, 2), 'utf8');
      return fp;
    } catch (writeErr) {
      void writeErr;
      return sqlitePath || '';
    }
  }
}

function initSprintManifest(workspaceRoot, state, opts = {}) {
  const nowIso = new Date().toISOString();
  const laneId = normalizeLaneId(
    (opts && (opts.laneId || opts.lane_id || opts.lane)) ||
    (state && state.lane_id)
  );
  const manifest = {
    version: SERVER_VERSION,
    lane_id: laneId,
    workspace_root: path.resolve(workspaceRoot || '.'),
    feature: (state && state.active_feature) || 'Untitled',
    plan_path: (state && state.plan && state.plan.plan_path) || null,
    plan_nonce: (state && state.plan_nonce) || null,
    executor_profile: (state && state.plan && state.plan.executor_profile) || 'helium',
    total_steps: (state && state.plan && Array.isArray(state.plan.steps)) ? state.plan.steps.length : 0,
    created_at: nowIso,
    updated_at: nowIso,
    steps: [],
    mutated_files: [],
    receipts: [],
    rollbacks: 0,
    failures: 0,
    assertions_passed: 0,
    hygiene_checks_passed: 0,
    sweep_checks_passed: 0
  };
  return { manifest, path: writeSprintManifest(workspaceRoot, manifest, { laneId }) };
}

function isTestOrDocOnlyPath(relPath) {
  const norm = String(relPath || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm) return false;
  const lower = norm.toLowerCase();
  const base = path.posix.basename(lower);
  if (/\.(?:md|markdown|txt|rst|adoc)$/i.test(base)) return true;
  if (/(?:^|\/)(?:tests?|__tests__|spec|specs|fixtures)\//i.test(lower)) return true;
  if (base === 'verify.js') return true;
  if (/^test_/.test(base)) return true;
  if (/\.(?:test|spec)\.[^./]+$/.test(base)) return true;
  return false;
}

function resolveManifestChangedLines(m, state, opts, mutated) {
  if (!Array.isArray(mutated) || mutated.length === 0) return 0;
  if (opts && opts.changedLines !== undefined && opts.changedLines !== null && opts.changedLines !== '' && Number.isFinite(Number(opts.changedLines))) {
    return Math.trunc(Number(opts.changedLines));
  }
  if (m && m.changed_lines !== undefined && m.changed_lines !== null && m.changed_lines !== '' && Number.isFinite(Number(m.changed_lines))) {
    return Math.trunc(Number(m.changed_lines));
  }
  const stepsArr = Array.isArray(m && m.steps) ? m.steps : [];
  if (stepsArr.length > 0 && stepsArr.every(s => s && s.changed_lines !== undefined && s.changed_lines !== null && s.changed_lines !== '' && Number.isFinite(Number(s.changed_lines)))) {
    return stepsArr.reduce((sum, s) => sum + Math.trunc(Number(s.changed_lines)), 0);
  }
  const planPath = (state && state.plan && state.plan.plan_path) ? String(state.plan.plan_path).trim() : '';
  if (planPath && fs.existsSync(planPath)) {
    try {
      const planTxt = fs.readFileSync(planPath, 'utf8');
      const opLines = planTxt.match(/\[OP_[0-9.]+\s*[:|]\s*(?:EDIT|WRITE|CREATE|DELETE)\b[^\]]*\]/gi) || [];
      const replaceRx = new RegExp('<<<' + 'REPLACE\\r?\\n([\\s\\S]*?)\\r?\\nREPLACE' + '>>>', 'g');
      const replaceMatches = [];
      let rm;
      while ((rm = replaceRx.exec(planTxt)) !== null) {
        replaceMatches.push(rm[1]);
      }
      if (replaceMatches.length > 0 && (opLines.length === 0 || replaceMatches.length >= opLines.length)) {
        return replaceMatches.reduce((sum, body) => sum + (body.length === 0 ? 0 : body.split(/\r?\n/).length), 0);
      }
      if (opLines.length > 0) {
        let total = 0;
        let allBounded = true;
        for (const opLine of opLines) {
          const lm = /#L(\d+)(?:\s*-\s*L?(\d+))?/i.exec(opLine);
          if (!lm) {
            allBounded = false;
            break;
          }
          const startL = Number(lm[1]);
          const endL = lm[2] !== undefined ? Number(lm[2]) : startL;
          if (!Number.isFinite(startL) || !Number.isFinite(endL) || endL < startL) {
            allBounded = false;
            break;
          }
          total += (endL - startL + 1);
        }
        if (allBounded) return total;
      }
    } catch (planErr) {
      void planErr;
      return -1;
    }
  }
  return -1;
}

function evaluateXplanGate(manifest, state, opts = {}) {
  const m = manifest || {};
  const reasons = [];
  const openDefectsCount = Math.max(0, Number((opts && opts.openDefectsCount) || 0) || 0);
  const totalSteps = (state && state.plan && Array.isArray(state.plan.steps)) ? state.plan.steps.length : (m.total_steps || 0);
  const mutated = normalizeMutatedFilesList(m.mutated_files);
  const stepsArr = Array.isArray(m.steps) ? m.steps : [];
  const isQuickFix = Boolean(state && state.execution_mode === 'QUICK_FIX_FAST_PATH');
  if (isQuickFix && mutated.length === 0 && openDefectsCount === 0) {
    return { decision: 'SKIP_SAFE', reasons: ['QUICK_FIX_FAST_PATH'] };
  }
  if (openDefectsCount > 0) reasons.push(`OPEN_DEFECTS=${openDefectsCount}`);
  if ((m.failures || 0) > 0) reasons.push(`FAILURES=${m.failures}`);
  if ((m.rollbacks || 0) > 0) reasons.push(`ROLLBACKS=${m.rollbacks}`);
  if (totalSteps >= 4) reasons.push(`STEPS=${totalSteps}>=4`);
  if (mutated.length >= 4) reasons.push(`FILES=${mutated.length}>=4`);
  const nonTestDocFiles = mutated.filter(f => !isTestOrDocOnlyPath(f));
  if (nonTestDocFiles.length > 0) reasons.push(`NON_TEST_DOC_FILES=${nonTestDocFiles.length}`);
  const changedLines = resolveManifestChangedLines(m, state, opts, mutated);
  if (changedLines < 0) reasons.push('CHANGED_LINES_UNBOUNDED');
  else if (changedLines > 25) reasons.push(`CHANGED_LINES=${changedLines}>25`);
  const codeMutated = mutated.filter(f => /\.(?:js|ts|cs|sql|py|json)$/i.test(f));
  const verifiedSteps = stepsArr.filter(s => s && (s.receipt_sig || s.auto_verify === true)).length;
  if (codeMutated.length > 0 && verifiedSteps === 0) reasons.push('UNVERIFIED_CODE_STEPS');
  if (reasons.length === 0) {
    return { decision: 'SKIP_SAFE', reasons: [isQuickFix ? 'QUICK_FIX_FAST_PATH' : 'CLEAN_BOUNDED_VERIFIED'] };
  }
  return { decision: 'RUN_XPLAN', reasons };
}

function getWorkspaceRunnerDir(workspaceRoot, laneIdOrOpts) {
  if (!RUNNERS_DIR || !workspaceRoot) return '';
  return path.join(RUNNERS_DIR, computeLanePartitionKey(workspaceRoot, laneIdOrOpts));
}

function listWorkspaceRunners(workspaceRoot, laneIdOrOpts) {
  const dir = getWorkspaceRunnerDir(workspaceRoot, laneIdOrOpts);
  if (!dir || !fs.existsSync(dir)) return [];
  try {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      if (ent.name.startsWith('.') || /\.(?:tmp|bak)$/i.test(ent.name)) continue;
      const full = path.join(dir, ent.name);
      try {
        const st = fs.statSync(full);
        out.push({ name: ent.name, path: full, size: st.size, mtimeMs: st.mtimeMs });
      } catch (statErr) {
        void statErr;
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  } catch (rdErr) {
    void rdErr;
    return [];
  }
}

module.exports = {
  getSprintManifestPath,
  readSprintManifest,
  writeSprintManifest,
  initSprintManifest,
  isTestOrDocOnlyPath,
  evaluateXplanGate,
  getWorkspaceRunnerDir,
  listWorkspaceRunners
};
