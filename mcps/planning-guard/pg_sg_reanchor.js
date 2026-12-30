/**
 * planning-guard v7.0.1 - L1a Constraint Harvester & Reanchor State (pg_sg_reanchor.js)
 * Architecture: Acyclic L1a module (Node builtins + ./pg_sg_config, ./plans_db_contract, <=220L)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  SERVER_VERSION,
  getSessionConfigPaths,
  getWorkspaceHealthFile,
  atomicWriteFileSync
} = require('./pg_sg_config');
const {
  resolvePlansDbPath,
  openPlansDbReadOnly
} = require('./plans_db_contract');

const DEFAULT_FALLBACK_CONSTRAINTS = [
  '!CMD_C_WRAPPING',
  '!GIT_COMMANDS',
  '!JQUERY',
  '!EM_DASH',
  '!AMERICAN_SPELLING'
];

function harvestWorkspaceConstraints(wsPath, options = {}) {
  const constraints = new Set();
  const candidates = [];
  const { homeDir } = getSessionConfigPaths(options);
  if (wsPath && typeof wsPath === 'string') {
    candidates.push(path.join(wsPath, 'AGENTS.md'));
    candidates.push(path.join(wsPath, '.gemini-instructions.md'));
    const parentDir = path.dirname(path.resolve(wsPath));
    if (parentDir && parentDir !== wsPath) {
      candidates.push(path.join(parentDir, 'AGENTS.md'));
    }
  } else {
    candidates.push(path.join(process.cwd(), 'AGENTS.md'));
  }
  if (homeDir) {
    candidates.push(path.join(homeDir, '.gemini', 'GEMINI.md'));
  }

  for (const cPath of candidates) {
    if (!fs.existsSync(cPath)) continue;
    try {
      const rawText = fs.readFileSync(cPath, 'utf8');
      const text = rawText.replace(
        /<!--\s*BEGIN_PLANNING_GUARD_INVARIANTS\s*-->[\s\S]*?<!--\s*END_PLANNING_GUARD_INVARIANTS\s*-->/gi,
        ''
      );
      const bangMatches = text.match(/!([A-Z0-9_-]{3,80})/g);
      if (bangMatches) {
        for (const m of bangMatches) constraints.add(m.toUpperCase());
      }
      const directiveMatches = text.match(/\b(?:NEVER|PROHIBIT)_[A-Z0-9_]+\b/g);
      if (directiveMatches) {
        for (const dm of directiveMatches) constraints.add(`!${dm.toUpperCase()}`.slice(0, 80));
      }
    } catch (readErr) {
      void readErr;
    }
  }

  return constraints.size > 0 ? Array.from(constraints) : DEFAULT_FALLBACK_CONSTRAINTS.slice();
}

function loadWatermarksFromSqlite(options = {}) {
  const map = new Map();
  let roDb = null;
  try {
    const dbPath = options.dbPath || resolvePlansDbPath(options);
    if (!dbPath || !fs.existsSync(dbPath)) return map;
    roDb = openPlansDbReadOnly(dbPath);
    if (!roDb) return map;
    const tbl = roDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_health_cache'").get();
    if (!tbl) return map;
    const rows = roDb.prepare('SELECT conversation_id, reanchor_checkpoint_step FROM session_health_cache WHERE reanchor_checkpoint_step >= 0').all();
    for (const r of rows) {
      const step = Math.floor(Number(r.reanchor_checkpoint_step));
      if (r.conversation_id && Number.isFinite(step) && step >= 0) {
        map.set(String(r.conversation_id), step);
      }
    }
  } catch (dbErr) {
    void dbErr;
  } finally {
    if (roDb) {
      try { roDb.close(); } catch (clErr) { void clErr; }
    }
  }
  return map;
}

function loadReanchorWatermarks(options = {}) {
  const merged = loadWatermarksFromSqlite(options);
  const { watermarksFile } = getSessionConfigPaths(options);
  if (fs.existsSync(watermarksFile)) {
    try {
      const raw = JSON.parse(fs.readFileSync(watermarksFile, 'utf8').replace(/^\uFEFF/, ''));
      if (raw && typeof raw === 'object') {
        for (const [convId, stepVal] of Object.entries(raw)) {
          const stepNum = Math.floor(Number(stepVal));
          if (!convId || !Number.isFinite(stepNum) || stepNum < 0) continue;
          const prev = merged.has(convId) ? merged.get(convId) : -1;
          if (stepNum > prev) merged.set(convId, stepNum);
        }
      }
    } catch (readErr) {
      void readErr;
    }
  }
  return merged;
}

function persistReanchorWatermarks(watermarks, options = {}) {
  const { watermarksFile } = getSessionConfigPaths(options);
  const obj = {};
  if (watermarks instanceof Map) {
    for (const [k, v] of watermarks.entries()) {
      const step = Math.floor(Number(v));
      if (k && Number.isFinite(step) && step >= 0) obj[k] = step;
    }
  } else if (watermarks && typeof watermarks === 'object') {
    for (const [k, v] of Object.entries(watermarks)) {
      const step = Math.floor(Number(v));
      if (k && Number.isFinite(step) && step >= 0) obj[k] = step;
    }
  }
  atomicWriteFileSync(watermarksFile, JSON.stringify(obj, null, 2));
  return { ok: true, watermarksFile, count: Object.keys(obj).length };
}

function handleReanchorConstraints(args = {}, options = {}) {
  const convId = String(args.conversation_id || options.conversationId || 'active').trim() || 'active';
  const wsPath = args.workspace_path || options.workspacePath || process.cwd();
  const checkpointStep = Number.isFinite(Number(args.checkpoint_step))
    ? Math.floor(Number(args.checkpoint_step))
    : (Number.isFinite(Number(options.checkpointStep)) ? Math.floor(Number(options.checkpointStep)) : 0);

  const constraints = harvestWorkspaceConstraints(wsPath, options);
  const watermarks = loadReanchorWatermarks(options);
  const prevStep = watermarks.has(convId) ? watermarks.get(convId) : -1;
  if (checkpointStep >= prevStep) {
    watermarks.set(convId, checkpointStep);
    persistReanchorWatermarks(watermarks, options);
  }
  if (typeof options.onWatermarkUpdate === 'function') {
    options.onWatermarkUpdate(convId, checkpointStep);
  }

  const healthFile = getWorkspaceHealthFile(wsPath, options);
  try {
    if (fs.existsSync(healthFile)) {
      const snap = JSON.parse(fs.readFileSync(healthFile, 'utf8'));
      snap.reanchorRequired = false;
      snap.timestamp = Date.now();
      atomicWriteFileSync(healthFile, JSON.stringify(snap, null, 2));
    }
  } catch (hfErr) {
    void hfErr;
  }

  const anirBlock = [
    `# --- ANIR POST-COMPACTION RE-ANCHORING DIRECTIVE (RFC-002 v${SERVER_VERSION}) ---`,
    `[REANCHOR_STATUS: SUCCESS | CHECKPOINT_STEP := ${checkpointStep} | CONSTRAINTS_RESTORED := ${constraints.length}]`,
    `[CONSTRAINTS: ${constraints.join(' + ')}]`,
    '[ATTENTION: COGNITIVE_BOUNDARIES_RESTORED_TO_WORKING_MEMORY]',
    '# --------------------------------------------------------------------'
  ].join('\n');

  return {
    ok: true,
    conversationId: convId,
    workspacePath: wsPath,
    checkpointStep,
    constraints,
    text: anirBlock
  };
}

module.exports = {
  harvestWorkspaceConstraints,
  loadReanchorWatermarks,
  persistReanchorWatermarks,
  handleReanchorConstraints
};
