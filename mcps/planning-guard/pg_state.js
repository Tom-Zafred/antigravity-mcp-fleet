/**
 * planning-guard v5.3.0 - L0 State, Persistence, VCS & Cache Layer (pg_state.js)
 * Architecture: Flat 8-File Acyclic DAG (L0: Node builtins only)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const SERVER_VERSION = '5.3.0';

const USER_HOME = process.env.USERPROFILE || process.env.HOME || '';

const PLANNING_GUARD_HOME_DIR = (process.env.PLANNING_GUARD_HOME_DIR && String(process.env.PLANNING_GUARD_HOME_DIR).trim())
  ? path.resolve(String(process.env.PLANNING_GUARD_HOME_DIR).trim())
  : (USER_HOME ? path.join(USER_HOME, '.gemini', 'antigravity', 'planning-guard') : '');

const WORKSPACE_STATES_DIR = PLANNING_GUARD_HOME_DIR ? path.join(PLANNING_GUARD_HOME_DIR, 'workspaces') : '';

const MANIFESTS_DIR = PLANNING_GUARD_HOME_DIR ? path.join(PLANNING_GUARD_HOME_DIR, 'manifests') : '';

const RUNNERS_DIR = PLANNING_GUARD_HOME_DIR ? path.join(PLANNING_GUARD_HOME_DIR, 'runners') : '';

const WAVE_MANIFESTS_DIR = MANIFESTS_DIR ? path.join(MANIFESTS_DIR, 'waves') : '';

const ACTIVE_STATUS_FILE = PLANNING_GUARD_HOME_DIR ? path.join(PLANNING_GUARD_HOME_DIR, 'active_status.json') : '';

const DEFECT_LEDGER_FILE = PLANNING_GUARD_HOME_DIR ? path.join(PLANNING_GUARD_HOME_DIR, 'defect_ledger.jsonl') : '';

const PLANS_DB_FILE = PLANNING_GUARD_HOME_DIR ? path.join(PLANNING_GUARD_HOME_DIR, 'plans.db') : '';

const RECEIPTS_FILE = USER_HOME ? path.join(USER_HOME, '.gemini', 'antigravity', 'spine', 'execution_receipts.json') : '';

const AWAITING_APPROVAL_GUARD_TTL_MS = 10 * 60 * 1000;

const PATCH_SLICE_MAX_LINES = 200;

const MAX_AMENDMENTS_PER_SPRINT = 3;

const MAX_AMENDED_FILES_PER_SPRINT = 3;

const CONTEXT_RADAR_WARN_BYTES = 150 * 1024;

const NEON_CONTEXT_RADAR_WARN_BYTES = 120 * 1024;

const CONTEXT_RADAR_PAUSE_BYTES = 210 * 1024;

const BLUEPRINT_WARN_BYTES = 16 * 1024;

const BLUEPRINT_WARN_STEPS = 8;

const NEXT_STEP_CONTEXT_MAX_BYTES = 7168;

const NEXT_STEP_CONTEXT_MAX_LINES = 60;

const SYNTHETIC_HOOK_REGEX = /\b(?:auto-approved|review\s+policy|stop\s+hook|system(?:_message)?|automated|synthetic|undefined|policy|hook)\b/i;

const ANIR_PLAN_VERSION = '4.1';

const ANIR_PLAN_HEADER_REGEX = /\[ANIR_PLAN(?:\s+v(?:2\.[012]|3\.0|4\.[012]|5\.0)|[^\]]*\bVER:\s*(?:4\.[012]|5\.0))?\b[^\]]*\]/i;

const CPLAN_COMMAND_REGEX = /\b(?:cplan|nplan|fplan|aplan)\b/i;

const EXPLICIT_NEON_PROFILE_REGEX = /\b(?:nplan|cplan\s+(?:--)?neon(?:[_-]?high)?|(?:build|rebuild|make|use|switch|run|lock|plan|keep)\b[^\r\n]{0,40}\b(?:for\s+|on\s+|with\s+|to\s+)?neon(?:\s*(?:high|_high|-high))?)\b/i;

const QUICK_FIX_LEADING_FLAG_REGEX = /(?:^|\r?\n)\s*(?:--fix|qfix|quick[-_ ]?fix)(?:\s|$|[:;\-,.])/i;

const QUICK_FIX_EXPLICIT_FLAG_REGEX = /(?:^|\r?\n)\s*(?:--fix|qfix|quick[-_ ]?fix)(?:\s|$|[:;\-,.])|(?<!(?:--|\b(?:eslint|stylelint|prettier|ruff|biome|clippy|audit|lint|check)))\s--fix\s*$/i;

const QUICK_FIX_NATURAL_FIX_REGEX = /^\s*(?:@\[Quote[^\]]*\]\s*)*fix(?:\s+(?:this|it|these|them|nits|above))?\s*[.!]?\s*$/i;

const QUICK_FIX_TRAILING_CLI_LINE_REGEX = /(?:^|\r?\n)[^\r\n]*(?:\b(?:eslint|stylelint|prettier|ruff|biome|clippy|oxlint|markdownlint)\b(?!\.(?!exe\b|cmd\b|bat\b|ps1\b)[A-Za-z0-9_-])|\b(?:npm|pnpm|yarn|bun|npx|cargo)\s+(?:run\s+)?(?:audit|lint|check)\b)[^\r\n]*\s--fix\s*$/i;

const QUICK_FIX_QUESTION_MARK_REGEX = /\?/;

const QUICK_FIX_PLAN_CMD_REGEX = /(?:^|\r?\n)\s*(?:\/?(?:cplan|nplan|ccplan|xplan|fplan|aplan))\b/i;

const QUICK_FIX_DESTRUCTIVE_REGEX = /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA|INDEX)|TRUNCATE\s+TABLE|ALTER\s+TABLE\s+[^\s;]+\s+DROP\s+COLUMN|DELETE\s+FROM\s+[A-Za-z0-9_.\[\]]+\s*(?:;|$|\r|\n)|git\s+push\s+(?:--force|-f)\b|rm\s+-(?:rf|fr)\b|(?:Remove-Item|ri|rm|rmdir|del|erase|rd)\b[^\r\n]*(?:(?:--recursive|-(?:Recurse|r))\b[^\r\n]*(?:--force|-(?:Force|fo|f))\b|(?:--force|-(?:Force|fo|f))\b[^\r\n]*(?:--recursive|-(?:Recurse|r))\b)|(?<![\/:\\])(?:rmdir|rd)\b(?:(?:\/[a-z])+\/s(?:\b|(?=\/))|\/s(?:\b|(?=\/))|[^\r\n]*\s(?:\/[a-z])*\/s(?:\b|(?=\/)))|(?<![\/:\\])(?:del|erase)\b(?:(?:\/[a-z])*\/s(?:\/[a-z])*\/[fq](?:\b|(?=\/))|(?:\/[a-z])*\/[fq](?:\/[a-z])*\/s(?:\b|(?=\/))|(?:\/[a-z])*\/s(?:\b|(?=\/))[^\r\n]*\s(?:\/[a-z])*\/[fq](?:\b|(?=\/))|(?:\/[a-z])*\/[fq](?:\b|(?=\/))[^\r\n]*\s(?:\/[a-z])*\/s(?:\b|(?=\/))|[^\r\n]*\s(?:(?:\/[a-z])*\/s(?:\b|(?=\/))[^\r\n]*(?:\s|(?<=\/[a-z]))(?:\/[a-z])*\/[fq](?:\b|(?=\/))|(?:\/[a-z])*\/[fq](?:\b|(?=\/))[^\r\n]*(?:\s|(?<=\/[a-z]))(?:\/[a-z])*\/s(?:\b|(?=\/)))))/i;

const QUICK_FIX_COMMIT_ACTION_REGEX = /\bsvn\s+(?:commit|ci)\b/i;

const QUICK_FIX_GIST_APPLY_REGEX = /--apply\b/i;

const QUICK_FIX_USER_COMMIT_INTENT_REGEX = /\b(?:commit|commited|committed|svn\s+(?:commit|ci)|check[\s-]?in)\b/i;

const QUICK_FIX_USER_SYNC_INTENT_REGEX = /\b(?:sync|synchronise|synchronize|publish|push)\b[\s\S]{0,60}\b(?:gist|gists|github|profile)\b|\b(?:gist|gists|github)\b[\s\S]{0,60}\b(?:sync|synchronise|synchronize|publish|push)\b/i;

const QUICK_FIX_MAX_SOURCE_FILES = 5;

const QUICK_FIX_MINIFIED_FILE_REGEX = /(?:\.min|-mini)\.(?:js|css)$/i;

const BLOAT_THRESHOLD_BYTES = 350 * 1024;

const STAGE1_READ_SENTRY_LIMIT = 15;

const NEON_SNIPER_TURN_LIMIT = 16;

const HEAVY_HYDROGEN_UPSHIFT_BYTES = 160 * 1024;

const DB_ERROR_SIGNATURE_REGEX = /(?:\bMsg\s+\d{2,5}\b[^\n]*\bLevel\s+\d+|\bSqlException\b|\bSQLException\b|\bSQLSTATE\[|\bORA-\d{4,5}\b|Invalid\s+(?:column|object)\s+name\b|Cannot\s+resolve\s+the\s+collation\s+conflict|String\s+or\s+binary\s+data\s+would\s+be\s+truncated|(?:FOREIGN|UNIQUE|PRIMARY|CHECK)\s+KEY\s+constraint|Incorrect\s+syntax\s+near\b|expects\s+parameter\b|Procedure\s+or\s+function\b|\bDeadlock\b|table_update\.sql|sp_update\.sql|\bDBUpdate\b)/i;

const MODEL_TIER_DROPDOWN_MAP = {
  NEON_HIGH: {
    primaryDropdown: 'Gemini 4 Neon (High)',
    secondaryDropdown: 'Gemini 4 Neon (High)'
  },
  HYDROGEN_XHIGH: {
    primaryDropdown: 'Gemini 4 Hydrogen (XHigh)',
    secondaryDropdown: 'Gemini 4 Hydrogen (XHigh)'
  },
  HYDROGEN_HIGH: {
    primaryDropdown: 'Gemini 4 Hydrogen (High)',
    secondaryDropdown: 'Gemini 4 Hydrogen (High)'
  }
};

function isSyntheticTestWorkspace(wsRoot) {
  if (!wsRoot || typeof wsRoot !== 'string') return true;
  const norm = path.resolve(wsRoot).replace(/\\/g, '/').toLowerCase();
  const tmpNorm = path.resolve(os.tmpdir()).replace(/\\/g, '/').toLowerCase();
  if (norm === tmpNorm || norm.startsWith(tmpNorm + '/')) return true;
  if (/(?:__mock|__[a-z0-9_]+_ws__(?:\/|$)|test|mock|stress|fixture|dummy|projectalpha)/i.test(norm)) return true;
  if (!fs.existsSync(wsRoot)) return true;
  return false;
}

function normalizeLaneId(raw) {
  if (raw === null || raw === undefined) return 'default';
  const cleaned = String(raw)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 64)
    .replace(/^[-_]+|[-_]+$/g, '');
  return cleaned || 'default';
}

function computeLanePartitionKey(workspaceRoot, laneIdOrOpts) {
  if (!workspaceRoot) return '';
  const baseHash = computeWorkspaceHash(workspaceRoot);
  if (!baseHash) return '';
  const rawLane = (laneIdOrOpts && typeof laneIdOrOpts === 'object')
    ? (laneIdOrOpts.laneId || laneIdOrOpts.lane_id || laneIdOrOpts.lane || laneIdOrOpts.channel_name)
    : laneIdOrOpts;
  const safeLane = normalizeLaneId(rawLane);
  return safeLane === 'default' ? baseHash : `${baseHash}--${safeLane}`;
}

function resolveLaneOptLocal(laneIdOrOpts) {
  if (!laneIdOrOpts) return 'default';
  if (typeof laneIdOrOpts === 'string') return normalizeLaneId(laneIdOrOpts);
  if (typeof laneIdOrOpts === 'object') {
    return normalizeLaneId(laneIdOrOpts.laneId || laneIdOrOpts.lane_id || laneIdOrOpts.lane || laneIdOrOpts.channel_name);
  }
  return 'default';
}

function getStepBackupDir(workspaceRoot, stepNum, laneIdOrOpts) {
  if (!PLANNING_GUARD_HOME_DIR || !workspaceRoot) return '';
  const partitionKey = computeLanePartitionKey(workspaceRoot, laneIdOrOpts);
  return path.join(PLANNING_GUARD_HOME_DIR, 'backups', partitionKey, `step-${stepNum}`);
}

function clearWorkspaceBackups(workspaceRoot, laneIdOrOpts) {
  if (!PLANNING_GUARD_HOME_DIR || !workspaceRoot) return;
  try {
    const partitionKey = computeLanePartitionKey(workspaceRoot, laneIdOrOpts);
    const wsBackupRoot = path.join(PLANNING_GUARD_HOME_DIR, 'backups', partitionKey);
    if (fs.existsSync(wsBackupRoot)) fs.rmSync(wsBackupRoot, { recursive: true, force: true });
  } catch (cleanupErr) {
    void cleanupErr;
  }
}

function extractStepTargetRelPaths(stepOps = [], compiledPatches = [], stepNum = null) {
  const seen = new Set();
  const out = [];
  const opCompactRx = /^\[OP_[0-9]+(?:\.[0-9a-z_-]+)*:\s*(?:EDIT|WRITE|DELETE)\s*:\s*([^|\]]+)/i;
  const opMarkdownRx = /^\[OP_[0-9]+(?:\.[0-9a-z_-]+)*:\s+(?:EDIT|WRITE|DELETE)\s+([^|\]]+)/i;
  const opPipeRx = /^\[OP_[0-9]+(?:\.[0-9a-z_-]+)*\|(?:EDIT|WRITE|DELETE)\|([^|\]]+)/i;
  const pushSplit = (rawVal) => {
    const withoutRange = String(rawVal || '').replace(/(?::|\s+)#L\d+(?:-L?\d+)?.*$/i, '');
    for (const part of withoutRange.split(',')) {
      const cleaned = part.trim().replace(/^['"`]+|['"`]+$/g, '').trim().replace(/\\/g, '/');
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      if (!seen.has(key)) { seen.add(key); out.push(cleaned); }
    }
  };
  for (const item of (Array.isArray(stepOps) ? stepOps : [])) {
    const s = String(item || '').trim();
    if (!s) continue;
    const m = s.match(opCompactRx) || s.match(opMarkdownRx) || s.match(opPipeRx);
    const rawRel = m ? m[1].trim() : (!s.startsWith('[') ? s : '');
    if (!rawRel) continue;
    pushSplit(rawRel);
  }
  for (const p of (Array.isArray(compiledPatches) ? compiledPatches : [])) {
    if (Number.isInteger(stepNum) && p.stepNum !== stepNum) continue;
    if (!p || !p.relFile) continue;
    pushSplit(p.relFile);
  }
  return out;
}

function backupStepTargetFiles(workspaceRoot, stepNum, stepOpsOrFiles = [], compiledPatches = [], opts = {}) {
  if (!workspaceRoot) return { ok: false, backupDir: '', count: 0 };
  const laneId = resolveLaneOptLocal(opts);
  const relFiles = extractStepTargetRelPaths(stepOpsOrFiles, compiledPatches, stepNum);
  if (isSqliteOnlyMode() && sqliteSnapshotBridge && typeof sqliteSnapshotBridge.capture === 'function') {
    try {
      const capRes = sqliteSnapshotBridge.capture(workspaceRoot, stepNum, relFiles, { ...opts, laneId });
      if (capRes && capRes.ok) {
        return {
          ok: true,
          backupDir: 'sqlite://op_snapshots',
          count: Number(capRes.captured != null ? capRes.captured : relFiles.length),
          sqliteOnly: true
        };
      }
    } catch (_) {}
  }
  const backupDir = getStepBackupDir(workspaceRoot, stepNum, laneId);
  if (!backupDir) return { ok: false, backupDir: '', count: 0 };
  try {
    if (fs.existsSync(backupDir)) fs.rmSync(backupDir, { recursive: true, force: true });
    const filesDir = path.join(backupDir, 'files');
    fs.mkdirSync(filesDir, { recursive: true });
    const entries = [];
    for (let i = 0; i < relFiles.length; i++) {
      const relFile = relFiles[i];
      const fullPath = path.isAbsolute(relFile) ? path.resolve(relFile) : path.resolve(workspaceRoot, relFile);
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        const bakName = `file_${i}.bak`;
        fs.copyFileSync(fullPath, path.join(filesDir, bakName));
        entries.push({ relFile, fullPath, existed: true, backupName: bakName });
      } else {
        entries.push({ relFile, fullPath, existed: false, backupName: null });
      }
    }
    const manifest = { stepNum, workspaceRoot: path.resolve(workspaceRoot), createdAt: new Date().toISOString(), entries };
    fs.writeFileSync(path.join(backupDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    return { ok: true, backupDir, count: entries.length };
  } catch (backupErr) {
    return { ok: false, backupDir, count: 0, error: backupErr.message };
  }
}

function hasStepBackup(workspaceRoot, stepNum, opts = {}) {
  const laneId = resolveLaneOptLocal(opts);
  if (isSqliteOnlyMode() && sqliteSnapshotBridge && typeof sqliteSnapshotBridge.hasBackup === 'function') {
    try {
      if (sqliteSnapshotBridge.hasBackup(workspaceRoot, stepNum, { ...opts, laneId })) return true;
    } catch (_) {}
  }
  const backupDir = getStepBackupDir(workspaceRoot, stepNum, laneId);
  return Boolean(backupDir && fs.existsSync(path.join(backupDir, 'manifest.json')));
}

function restoreStepTargetFiles(workspaceRoot, stepNum, opts = {}) {
  const laneId = resolveLaneOptLocal(opts);
  if (isSqliteOnlyMode() && sqliteSnapshotBridge && typeof sqliteSnapshotBridge.restore === 'function') {
    try {
      const sqlRes = sqliteSnapshotBridge.restore(workspaceRoot, stepNum, { ...opts, laneId });
      if (sqlRes && (sqlRes.ok === false || sqlRes.hasSnapshots)) {
        return sqlRes;
      }
    } catch (_) {}
  }
  const backupDir = getStepBackupDir(workspaceRoot, stepNum, laneId);
  const manifestPath = backupDir ? path.join(backupDir, 'manifest.json') : '';
  if (!manifestPath || !fs.existsSync(manifestPath)) {
    return { ok: true, restored: [], removed: [], skipped: true };
  }
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const restored = [], removed = [];
    for (const item of (manifest.entries || [])) {
      const targetPath = item.relFile
        ? (path.isAbsolute(item.relFile) ? path.resolve(item.relFile) : path.resolve(workspaceRoot, item.relFile))
        : item.fullPath;
      if (!targetPath) continue;
      if (item.existed && item.backupName) {
        const srcBak = path.join(backupDir, 'files', item.backupName);
        if (fs.existsSync(srcBak)) {
          fs.mkdirSync(path.dirname(targetPath), { recursive: true });
          fs.copyFileSync(srcBak, targetPath);
          restored.push(item.relFile || targetPath);
        }
      } else if (!item.existed && fs.existsSync(targetPath)) {
        try {
          fs.unlinkSync(targetPath);
          removed.push(item.relFile || targetPath);
        } catch (unlinkErr) {
          void unlinkErr;
        }
      }
    }
    try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch (rmErr) { void rmErr; }
    return { ok: true, restored, removed, skipped: false };
  } catch (restoreErr) {
    return { ok: false, restored: [], removed: [], error: restoreErr.message };
  }
}

const SINGLE_STEP_REGEX = /^(?:go|proceed|execute|step|next|next\s+step|step\s+\d+|go\s+step\s+\d+|proceed\s+step\s+\d+|run\s+step\s+\d+|execute\s+step\s+\d+)$/i;

const BOUNDED_SPRINT_REGEX = /^(?:go|proceed|execute|run|sprint|next)\s+(\d+)(?:\s+steps?)?$/i;

const BATCH_REGEX = /^(?:go\s+all|proceed\s+all|execute\s+all|run\s+all|all|sprint|sprint\s+all|go\s+all\s+steps|proceed\s+all\s+steps|execute\s+all\s+steps|run\s+all\s+steps)$/i;

const UNVERIFIED_PLACEBO_REGEX = /\b(?:todo|fixme|will\s+test\s+later|untested|skipped\s+(?:test|verification)|not\s+yet\s+tested)\b/i;

function normaliseConfirmationCommand(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .trim()
    .replace(/^['"`]+|['"`]+$/g, '')
    .trim()
    .replace(/[.!?;,]+\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const RESOLVED_BRAIN_DIR = (() => {
  let brainDir = path.join(USER_HOME, '.gemini', 'antigravity', 'brain');
  const appDataRoaming = process.env.APPDATA || (process.platform === 'win32' ? path.join(USER_HOME, 'AppData', 'Roaming') : '');
  const wslDistroJson = appDataRoaming ? path.join(appDataRoaming, 'Antigravity', 'wsl-distro.json') : '';
  if (wslDistroJson && fs.existsSync(wslDistroJson)) {
    try {
      const distroInfo = JSON.parse(fs.readFileSync(wslDistroJson, 'utf-8'));
      if (distroInfo && distroInfo.distro) {
        const wslBrain = `\\\\wsl$\\${distroInfo.distro}\\home\\${distroInfo.user || ''}\\.gemini\\antigravity\\brain`;
        if (fs.existsSync(wslBrain)) {
          brainDir = wslBrain;
        }
      }
    } catch (e) {}
  }
  return brainDir;
})();

let cachedTranscriptPath = null;

let cachedTranscriptResolvedAt = 0;

function resolveActiveTranscriptPath(conversationId) {
  const brainDir = RESOLVED_BRAIN_DIR;

  if (conversationId) {
    const candidate = path.join(brainDir, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
    if (fs.existsSync(candidate)) return candidate;
  }

  const now = Date.now();
  if (cachedTranscriptPath && (now - cachedTranscriptResolvedAt < 15000) && fs.existsSync(cachedTranscriptPath)) {
    return cachedTranscriptPath;
  }

  try {
    if (fs.existsSync(brainDir)) {
      const dirs = fs.readdirSync(brainDir);
      let latestPath = null;
      let latestMtime = 0;
      for (const d of dirs) {
        const p = path.join(brainDir, d, '.system_generated', 'logs', 'transcript.jsonl');
        try {
          if (fs.existsSync(p)) {
            const stat = fs.statSync(p);
            if (stat.mtimeMs > latestMtime) {
              latestMtime = stat.mtimeMs;
              latestPath = p;
            }
          }
        } catch (e) {}
      }
      if (latestPath) {
        cachedTranscriptPath = latestPath;
        cachedTranscriptResolvedAt = now;
      }
      return latestPath;
    }
  } catch (e) {}
  return null;
}

const sleepSharedBuf = new Int32Array(new SharedArrayBuffer(4));

function sleepMsNonSpinning(ms) {
  try {
    Atomics.wait(sleepSharedBuf, 0, 0, ms);
  } catch (_) {
    const end = Date.now() + ms;
    while (Date.now() < end) {}
  }
}

const treeHashCache = new Map();

const fileSha256Cache = new Map();
let _fileHashCacheBackend = null;
const _hydratedFileHashWorkspaces = new Map();

function registerFileHashCacheBackend(backend) {
  if (
    backend &&
    typeof backend.loadForWorkspace === 'function' &&
    typeof backend.upsertBatch === 'function' &&
    typeof backend.invalidateWorkspace === 'function'
  ) {
    _fileHashCacheBackend = backend;
  } else {
    _fileHashCacheBackend = null;
  }
}

function hydrateFileHashCacheForWorkspace(root) {
  if (!root || !_fileHashCacheBackend || typeof _fileHashCacheBackend.loadForWorkspace !== 'function') {
    return 0;
  }
  const resolvedRoot = path.resolve(root);
  const wsKey = resolvedRoot.toLowerCase().replace(/\\/g, '/');
  if (fileSha256Cache.size === 0) {
    _hydratedFileHashWorkspaces.clear();
  }
  if (_hydratedFileHashWorkspaces.has(wsKey)) {
    const expectedCount = _hydratedFileHashWorkspaces.get(wsKey);
    if (expectedCount === 0) return 0;
    let hasMemEntry = false;
    for (const cachedFile of fileSha256Cache.keys()) {
      const normCached = cachedFile.toLowerCase().replace(/\\/g, '/');
      if (normCached === wsKey || normCached.startsWith(wsKey + '/')) {
        hasMemEntry = true;
        break;
      }
    }
    if (hasMemEntry) return 0;
  }

  let loaded = 0;
  try {
    const res = _fileHashCacheBackend.loadForWorkspace(resolvedRoot, { limit: 512 });
    if (res && res.ok && res.available && Array.isArray(res.entries)) {
      const ordered = res.entries.slice().reverse();
      for (const item of ordered) {
        if (!item || !item.filePath || !item.digest) continue;
        const size = Number(item.size);
        const mtimeMs = Number(item.mtimeMs);
        if (!Number.isFinite(size) || !Number.isFinite(mtimeMs)) continue;
        let memPath = path.resolve(String(item.filePath));
        const rel = path.relative(resolvedRoot, memPath);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
          memPath = path.resolve(resolvedRoot, rel);
        }
        if (!fileSha256Cache.has(memPath)) {
          if (fileSha256Cache.size >= 512) {
            const oldestKey = fileSha256Cache.keys().next().value;
            if (oldestKey !== undefined) fileSha256Cache.delete(oldestKey);
          }
          fileSha256Cache.set(memPath, { size, mtimeMs, digest: String(item.digest) });
          loaded++;
        }
      }
      _hydratedFileHashWorkspaces.set(wsKey, res.entries.length);
    } else if (res && res.ok && !res.available) {
      _hydratedFileHashWorkspaces.delete(wsKey);
    }
  } catch (_) {}
  return loaded;
}

function persistFileHashCacheEntries(root, dirtyEntries) {
  if (!root || !Array.isArray(dirtyEntries) || dirtyEntries.length === 0) return 0;
  if (!_fileHashCacheBackend || typeof _fileHashCacheBackend.upsertBatch !== 'function') return 0;
  try {
    const resolvedRoot = path.resolve(root);
    const res = _fileHashCacheBackend.upsertBatch(resolvedRoot, dirtyEntries);
    if (res && res.ok && res.available && Number(res.upserted) > 0) {
      const wsKey = resolvedRoot.toLowerCase().replace(/\\/g, '/');
      const prev = Number(_hydratedFileHashWorkspaces.get(wsKey)) || 0;
      _hydratedFileHashWorkspaces.set(wsKey, prev + Number(res.upserted));
      return Number(res.upserted);
    }
  } catch (_) {}
  return 0;
}

function computeCachedFileSha256(fullPath, statObj, dirtyEntries) {
  const memo = fileSha256Cache.get(fullPath);
  if (memo && memo.size === statObj.size && memo.mtimeMs === statObj.mtimeMs) {
    return memo.digest;
  }
  const digest = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex').substring(0, 16);
  if (fileSha256Cache.size >= 512) {
    const oldestKey = fileSha256Cache.keys().next().value;
    if (oldestKey !== undefined) fileSha256Cache.delete(oldestKey);
  }
  fileSha256Cache.set(fullPath, { size: statObj.size, mtimeMs: statObj.mtimeMs, digest });
  if (Array.isArray(dirtyEntries)) {
    dirtyEntries.push({
      filePath: fullPath,
      size: statObj.size,
      mtimeMs: statObj.mtimeMs,
      digest
    });
  }
  return digest;
}

function invalidateTreeHashCache(workspaceRoot) {
  if (!workspaceRoot) {
    treeHashCache.clear();
    fileSha256Cache.clear();
    _hydratedFileHashWorkspaces.clear();
    if (_fileHashCacheBackend && typeof _fileHashCacheBackend.invalidateWorkspace === 'function') {
      try { _fileHashCacheBackend.invalidateWorkspace(null); } catch (_) {}
    }
    return;
  }
  const resolved = path.resolve(workspaceRoot);
  const root = findVcsRootUpwards(workspaceRoot) || resolved;
  const key = resolved.toLowerCase().replace(/\\/g, '/');
  const rootKey = root.toLowerCase().replace(/\\/g, '/');
  treeHashCache.delete(key);
  treeHashCache.delete(rootKey);
  for (const hydKey of Array.from(_hydratedFileHashWorkspaces.keys())) {
    if (hydKey === key || hydKey.startsWith(key + '/') || hydKey === rootKey || hydKey.startsWith(rootKey + '/')) {
      _hydratedFileHashWorkspaces.delete(hydKey);
    }
  }
  for (const cachedFile of Array.from(fileSha256Cache.keys())) {
    const normCached = cachedFile.toLowerCase().replace(/\\/g, '/');
    if (normCached === key || normCached.startsWith(key + '/') || normCached === rootKey || normCached.startsWith(rootKey + '/')) {
      fileSha256Cache.delete(cachedFile);
    }
  }
  if (_fileHashCacheBackend && typeof _fileHashCacheBackend.invalidateWorkspace === 'function') {
    try { _fileHashCacheBackend.invalidateWorkspace(root); } catch (_) {}
    if (key !== rootKey) {
      try { _fileHashCacheBackend.invalidateWorkspace(resolved); } catch (_) {}
    }
  }
}

function readVcsStatusRaw(root) {
  if (!root || !fs.existsSync(root)) return null;
  const isSvn = fs.existsSync(path.join(root, '.svn'));
  const isGit = !isSvn && fs.existsSync(path.join(root, '.git'));
  if (!isSvn && !isGit) return null;
  const execOpts = { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 10 * 1024 * 1024, timeout: 5000, windowsHide: true };
  try {
    const rawStatus = isSvn
      ? execFileSync('svn', ['status'], execOpts).toString()
      : execFileSync('git', ['status', '--porcelain'], execOpts).toString();
    return { root, isSvn, isGit, rawStatus };
  } catch (_) {
    return null;
  }
}

function extractModifiedTestFilesFromStatus(vcsStatusObj) {
  if (!vcsStatusObj || typeof vcsStatusObj.rawStatus !== 'string') return null;
  const isTestFilePath = (p) => /(?:^|[\\/])(?:tests?|__tests__|spec)[\\/]|(?:verify|test_[^\\/]*|[^\\/]*[._-](?:test|spec))\.(?:js|ts|py|cs)$/i.test(String(p || ''));
  const out = [];
  for (const rawLine of vcsStatusObj.rawStatus.split(/\r?\n/)) {
    if (!rawLine || !rawLine.trim()) continue;
    if (vcsStatusObj.isSvn ? /^\?\s+/.test(rawLine) : /^\?\?\s+/.test(rawLine)) continue;
    const rel = vcsStatusObj.isSvn
      ? rawLine.slice(8).trim()
      : rawLine.slice(3).trim().replace(/^.*->\s*/, '');
    if (!rel || !isTestFilePath(rel)) continue;
    out.push(rel);
  }
  return Array.from(new Set(out));
}

const ROOT_SENSITIVE_CONFIG_REGEX = /^\.(?:env|governance|arc-contract|auth-policy)(?:\.[a-zA-Z0-9_-]+)?$/i;
const ROOT_MANIFEST_LOCKFILE_REGEX = /^(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|requirements\.txt|pyproject\.toml|packages\.config|[^\/\\]+\.csproj)$/i;

function getSanitisedTreeHash(workspaceRoot, extraTargetPaths = [], precomputedVcsStatus = null) {
  try {
    const root = findVcsRootUpwards(workspaceRoot) || path.resolve(workspaceRoot || '.');
    const extrasNorm = Array.isArray(extraTargetPaths)
      ? Array.from(new Set(extraTargetPaths.map(p => String(p || '').trim()).filter(Boolean))).sort()
      : [];
    const key = root.toLowerCase().replace(/\\/g, '/') + (extrasNorm.length > 0 ? `|${extrasNorm.join(',')}` : '');
    const isSvn = fs.existsSync(path.join(root, '.svn'));
    const isGit = fs.existsSync(path.join(root, '.git'));
    if (!isSvn && !isGit) return 'untracked';

    const now = Date.now();
    const cached = treeHashCache.get(key);
    if (!precomputedVcsStatus && cached && (now - cached.computedAt < 1000)) {
      return cached.hash;
    }

    let rawStatus = '';
    const execOpts = { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 10 * 1024 * 1024, timeout: 5000, windowsHide: true };
    if (precomputedVcsStatus && precomputedVcsStatus.root && path.resolve(precomputedVcsStatus.root).toLowerCase() === path.resolve(root).toLowerCase() && typeof precomputedVcsStatus.rawStatus === 'string') {
      rawStatus = precomputedVcsStatus.rawStatus;
    } else if (isSvn) {
      rawStatus = execFileSync('svn', ['status'], execOpts).toString();
    } else if (isGit) {
      rawStatus = execFileSync('git', ['status', '--porcelain'], execOpts).toString();
    }

    const entries = rawStatus
      .split(/\r?\n/)
      .map(l => l.trim())
      .filter(l => {
        if (!l) return false;
        if (/(?:^|[\\\/])(?:scratch|temp|_tmp_|__mock_|\.system_generated|\.gemini)[\\\/]/i.test(l)) return false;
        if (/^(?:\?|\?\?)\s+/.test(l)) {
          const rel = l.replace(/^(?:\?|\?\?)\s+/, '').trim().replace(/\\/g, '/');
          const isCodebaseDir = /^(?:mcps|tools|tests|rfcs|docs|scripts|bundle)\//i.test(rel);
          return isCodebaseDir && /\.(?:js|py|ts|cs|sql|json|md)$/i.test(rel);
        }
        return !/^\?\s+/.test(l);
      });

    const trackedRelSet = new Set(entries.map(e => e.replace(/^(?:[A-Z?!~+]{1,2}\s+(?:\+\s+)?)/, '').trim().replace(/\\/g, '/').toLowerCase()));
    try {
      const rootDirents = fs.readdirSync(root, { withFileTypes: true });
      for (const d of rootDirents) {
        if (!d || (!d.isFile() && !d.isSymbolicLink())) continue;
        const name = d.name;
        if (!ROOT_SENSITIVE_CONFIG_REGEX.test(name) && !ROOT_MANIFEST_LOCKFILE_REGEX.test(name)) continue;
        if (trackedRelSet.has(name.toLowerCase())) continue;
        try {
          if (d.isSymbolicLink() && !fs.statSync(path.join(root, name)).isFile()) continue;
        } catch (_) { continue; }
        entries.push(`C       ${name}`);
        trackedRelSet.add(name.toLowerCase());
      }
    } catch (_) {}

    // RFC-003 v3.7.0 (BS-03): Include declared [OP_k.m] target paths (even in unversioned tests/ or nested */docs/ directories)
    if (extrasNorm.length > 0) {
      for (const targetSpec of extrasNorm) {
        const full = path.isAbsolute(targetSpec) ? path.resolve(targetSpec) : path.resolve(workspaceRoot || root, targetSpec);
        const relFromRoot = path.relative(root, full).replace(/\\/g, '/');
        if (!relFromRoot || relFromRoot.startsWith('..')) continue;
        if (/(?:^|[\\\/])(?:scratch|temp|_tmp_|__mock_|\.system_generated|\.gemini)[\\\/]/i.test(relFromRoot)) continue;
        if (trackedRelSet.has(relFromRoot.toLowerCase())) continue;
        if (fs.existsSync(full)) {
          try {
            if (fs.statSync(full).isFile()) {
              entries.push(`T       ${relFromRoot}`);
              trackedRelSet.add(relFromRoot.toLowerCase());
            }
          } catch (_) {}
        }
      }
    }
    entries.sort();

    hydrateFileHashCacheForWorkspace(root);
    const dirtyEntries = [];
    const enriched = entries.map(e => {
      const rel = e.replace(/^(?:[A-Z?!~+]{1,2}\s+(?:\+\s+)?)/, '').trim();
      const full = path.resolve(root, rel);
      try {
        if (fs.existsSync(full)) {
          const st = fs.statSync(full);
          if (st.isFile() && st.size <= 10 * 1024 * 1024) {
            const contentDigest = computeCachedFileSha256(full, st, dirtyEntries);
            return `${e}:${st.size}:${contentDigest}`;
          }
          return `${e}:${st.size}:${Math.floor(st.mtimeMs)}`;
        }
      } catch (_) {}
      return e;
    }).join('\n');
    if (dirtyEntries.length > 0) {
      persistFileHashCacheEntries(root, dirtyEntries);
    }

    const hash = crypto.createHash('sha256').update(enriched).digest('hex').substring(0, 16);
    treeHashCache.set(key, { hash, computedAt: now });
    return hash;
  } catch (e) {
    return 'untracked';
  }
}

const PROSE_TEST_CLAIM_REGEX = /\b(?:\d+\s*\/\s*\d+(?:\s+[a-z0-9_&-]+){0,4}\s+(?:gates?|tests?|checks?|assertions?|suites?|pillars?)\s+pass(?:ed|ing)?|all\s+(?:\d+\s+)?(?:[a-z0-9_&-]+\s+){0,3}(?:tests?|gates?|suites?|assertions?|pillars?)\s+pass(?:ed|ing)?|verified_pass|exit\s+code\s+0|100%\s+(?:gate|test)\s+pass)\b/i;

let _ephemeralReceiptKeyFallback = null;

function getReceiptSecretKey() {
  const envKey = String(process.env.AGY_RECEIPT_KEY || '').trim();
  if (envKey) return envKey;
  const homeDir = process.env.USERPROFILE || process.env.HOME || USER_HOME || '';
  if (!homeDir) {
    if (!_ephemeralReceiptKeyFallback) _ephemeralReceiptKeyFallback = crypto.randomBytes(32).toString('hex');
    return _ephemeralReceiptKeyFallback;
  }
  const keyFile = path.join(homeDir, '.gemini', 'antigravity', 'spine', '.receipt_key');
  try {
    if (fs.existsSync(keyFile)) {
      const existing = fs.readFileSync(keyFile, 'utf8').trim();
      if (existing) return existing;
    }
    fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
    const generated = crypto.randomBytes(32).toString('hex');
    try {
      const fd = fs.openSync(keyFile, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      try {
        fs.writeSync(fd, generated + '\n', 0, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      try { fs.chmodSync(keyFile, 0o600); } catch (_) {}
      return generated;
    } catch (createErr) {
      if (createErr && createErr.code === 'EEXIST') {
        const winning = fs.readFileSync(keyFile, 'utf8').trim();
        if (winning) return winning;
      }
      throw createErr;
    }
  } catch (_) {
    if (!_ephemeralReceiptKeyFallback) _ephemeralReceiptKeyFallback = crypto.randomBytes(32).toString('hex');
    return _ephemeralReceiptKeyFallback;
  }
}

function timingSafeHexEqual(actualHex, expectedHex) {
  if (typeof actualHex !== 'string' || typeof expectedHex !== 'string') return false;
  if (!/^[0-9a-f]{64}$/i.test(actualHex) || !/^[0-9a-f]{64}$/i.test(expectedHex)) return false;
  const a = Buffer.from(actualHex.toLowerCase(), 'hex');
  const b = Buffer.from(expectedHex.toLowerCase(), 'hex');
  if (a.length !== b.length || a.length !== 32) return false;
  return crypto.timingSafeEqual(a, b);
}

function computeReceiptSignature(wsKey, treeHash, status, exitCode, passed, failed, cmdKey, overridesUsed, timestamp = '') {
  const key = getReceiptSecretKey();
  const ovSuffix = Array.isArray(overridesUsed) && overridesUsed.length > 0 ? `|${overridesUsed.join(',')}` : '';
  const tsTrimmed = String(timestamp || '').trim();
  const tsSuffix = tsTrimmed ? `|ts=${tsTrimmed}` : '';
  const payload = `AGY_RECEIPT_V2|${wsKey}|${treeHash}|${status}|${exitCode}|${passed}|${failed}|${cmdKey}${ovSuffix}${tsSuffix}`;
  return crypto.createHmac('sha256', key)
    .update(payload)
    .digest('hex');
}

function verifyReceiptSignature(wsKey, receipt) {
  if (!receipt || typeof receipt !== 'object' || typeof receipt.receipt_sig !== 'string' || !receipt.receipt_sig) return false;
  const expected = computeReceiptSignature(
    wsKey,
    receipt.working_tree_hash || '',
    receipt.status || '',
    Number(receipt.exit_code ?? 0),
    Number(receipt.passed_count || 0),
    Number(receipt.failed_count || 0),
    String(receipt.command || 'default').trim(),
    receipt.overrides_used,
    String(receipt.timestamp || '').trim()
  );
  return timingSafeHexEqual(receipt.receipt_sig, expected);
}

function snapshotStepTargetFiles(workspaceRoot, stepOps = []) {
  const snap = {};
  if (!workspaceRoot || !fs.existsSync(workspaceRoot) || !Array.isArray(stepOps)) return snap;
  const opLineRx = /^\[OP_[0-9]+(?:\.[0-9a-z_-]+)*:(EDIT|WRITE):([^:\]]+)/i;
  for (const item of stepOps) {
    const m = String(item || '').match(opLineRx);
    if (!m) continue;
    const verb = m[1].toUpperCase();
    const relFile = m[2].trim();
    const fullPath = path.resolve(workspaceRoot, relFile);
    try {
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        const digest = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex').substring(0, 16);
        snap[relFile] = { verb, existed: true, sha256: digest };
      } else if (verb === 'WRITE' && fs.existsSync(path.dirname(fullPath))) {
        snap[relFile] = { verb, existed: false, sha256: null };
      }
    } catch (_) {}
  }
  return snap;
}

function verifyStepTargetDeltas(workspaceRoot, stepSnap = {}) {
  const unchanged = [];
  if (!workspaceRoot || !fs.existsSync(workspaceRoot) || !stepSnap || typeof stepSnap !== 'object') return unchanged;
  for (const [relFile, baseline] of Object.entries(stepSnap)) {
    if (!baseline || typeof baseline !== 'object') continue;
    const fullPath = path.resolve(workspaceRoot, relFile);
    try {
      if (baseline.existed) {
        if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
          const currDigest = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex').substring(0, 16);
          if (currDigest === baseline.sha256) unchanged.push(relFile);
        }
      } else if (baseline.verb === 'WRITE') {
        if (!fs.existsSync(fullPath)) unchanged.push(relFile);
      }
    } catch (_) {}
  }
  return unchanged;
}

const workspaceCache = new Map();

let lastKnownRealWorkspaceRoot = null;

function normaliseStepNumber(val, fallback = 1) {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    return Math.floor(val);
  }
  if (typeof val === 'string' && val.trim()) {
    const m = val.match(/(\d+)/);
    if (m) {
      const parsed = parseInt(m[1], 10);
      if (parsed > 0) return parsed;
    }
  }
  return fallback;
}

function normaliseStepsArray(raw) {
  if (Array.isArray(raw)) {
    return raw
      .map(item => (typeof item === 'string' ? item.trim() : (item?.summary || item?.description || JSON.stringify(item))))
      .filter(Boolean);
  }
  if (typeof raw === 'string' && raw.trim()) {
    return raw
      .split(/\r?\n/)
      .map(line => line.replace(/^\s*(?:[-*+]|\d+[.)])\s*/, '').trim())
      .filter(Boolean);
  }
  return [];
}

function findVcsRootUpwards(startPath) {
  if (!startPath || typeof startPath !== 'string') return null;
  try {
    let curr = path.resolve(startPath);
    if (fs.existsSync(curr) && fs.statSync(curr).isFile()) {
      curr = path.dirname(curr);
    }
    for (let depth = 0; depth < 12; depth++) {
      if (fs.existsSync(path.join(curr, '.svn')) || fs.existsSync(path.join(curr, '.git'))) {
        return curr;
      }
      const parent = path.dirname(curr);
      if (!parent || parent === curr) break;
      curr = parent;
    }
  } catch (e) {}
  return null;
}

function isIdeBinaryDirectory(dirPath) {
  if (!dirPath) return false;
  return /(?:AppData[\\\/]Local[\\\/]Programs|Program Files|Microsoft VS Code)/i.test(dirPath);
}

function resolveDefaultWorkspaceRoot(argsOrPath) {
  if (typeof argsOrPath === 'string' && argsOrPath.trim()) {
    const resolved = path.resolve(argsOrPath.trim());
    if (!isIdeBinaryDirectory(resolved) && fs.existsSync(resolved)) {
      lastKnownRealWorkspaceRoot = resolved;
    }
    return resolved;
  }

  const args = (argsOrPath && typeof argsOrPath === 'object') ? argsOrPath : {};
  const explicitWs = args.workspace_path || args.workspace_root || args.workspace || args.target_dir || args.cwd;
  if (typeof explicitWs === 'string' && explicitWs.trim()) {
    const resolved = path.resolve(explicitWs.trim());
    if (!isIdeBinaryDirectory(resolved) && fs.existsSync(resolved)) {
      lastKnownRealWorkspaceRoot = resolved;
    }
    return resolved;
  }

  if (global.__PLANNING_GUARD_TEST_CLIENT__) {
    return path.join(os.tmpdir(), '__mock_planning_guard_test_client_ws__');
  }

  const cwd = process.cwd();
  if (!isIdeBinaryDirectory(cwd)) {
    return cwd;
  }

  const candidateFile = args.target_file || args.file_path || args.path || args.plan_path || '';
  if (candidateFile && !/\.gemini[\\\/]antigravity[\\\/]brain/i.test(candidateFile)) {
    const vcsRoot = findVcsRootUpwards(candidateFile);
    if (vcsRoot) {
      lastKnownRealWorkspaceRoot = vcsRoot;
      return vcsRoot;
    }
  }

  const envWs = process.env.ANTIGRAVITY_WORKSPACE || process.env.WORKSPACE_FOLDER || process.env.VSCODE_CWD;
  if (envWs && fs.existsSync(envWs)) {
    return path.resolve(envWs);
  }

  if (lastKnownRealWorkspaceRoot && fs.existsSync(lastKnownRealWorkspaceRoot)) {
    return lastKnownRealWorkspaceRoot;
  }

  // LB-4 Stage 3: Inspect active transcript for Active Workspaces / Cwd (Priority)
  try {
    const tp = resolveActiveTranscriptPath(args.conversation_id);
    if (tp && fs.existsSync(tp)) {
      const head = fs.readFileSync(tp, 'utf8').slice(0, 32768);
      const m = head.match(/Active Workspaces:\s*[\r\n]+-\s*([^\r\n"<]+)/i) || head.match(/"Cwd"\s*:\s*"([^"]+)"/);
      if (m && m[1]) {
        const cand = path.resolve(m[1].trim().replace(/\\\\/g, '\\'));
        if (!isIdeBinaryDirectory(cand) && fs.existsSync(cand)) {
          return (lastKnownRealWorkspaceRoot = cand);
        }
      }
    }
  } catch (_) {}

  // LB-4 Stage 1: Check ACTIVE_STATUS_FILE for last active non-IDE workspace
  try {
    if (ACTIVE_STATUS_FILE && fs.existsSync(ACTIVE_STATUS_FILE)) {
      const act = JSON.parse(fs.readFileSync(ACTIVE_STATUS_FILE, 'utf8'));
      const actRoot = act && (act.workspaceRoot || act.workspace_root);
      if (actRoot && !isIdeBinaryDirectory(actRoot) && fs.existsSync(actRoot)) {
        return (lastKnownRealWorkspaceRoot = path.resolve(actRoot));
      }
    }
  } catch (_) {}

  // LB-4 Stage 2: Scan WORKSPACE_STATES_DIR for latest non-IDE workspace & purge poisoned IDE state files
  try {
    if (WORKSPACE_STATES_DIR && fs.existsSync(WORKSPACE_STATES_DIR)) {
      let bestRoot = null, bestMtime = 0;
      for (const f of fs.readdirSync(WORKSPACE_STATES_DIR)) {
        if (!/^workspace-[0-9a-f]+\.json$/i.test(f)) continue;
        const fp = path.join(WORKSPACE_STATES_DIR, f);
        try {
          const wsData = JSON.parse(fs.readFileSync(fp, 'utf8'));
          const wRoot = wsData && wsData.workspace_root;
          if (wRoot && (isIdeBinaryDirectory(wRoot) || /__mock/i.test(wRoot))) {
            try { fs.unlinkSync(fp); } catch (_) {}
            continue;
          }
          const st = fs.statSync(fp);
          if (wRoot && fs.existsSync(wRoot) && st.mtimeMs > bestMtime) {
            bestMtime = st.mtimeMs;
            bestRoot = path.resolve(wRoot);
          }
        } catch (_) {}
      }
      if (bestRoot) return (lastKnownRealWorkspaceRoot = bestRoot);
    }
  } catch (_) {}

  return cwd;
}

function resolveWorkspaceStateFile(argsOrPath) {
  const root = resolveDefaultWorkspaceRoot(argsOrPath);
  const normalized = root.toLowerCase().replace(/\\/g, '/');
  const hash = crypto.createHash('sha256').update(normalized).digest('hex').substring(0, 16);
  const args = (argsOrPath && typeof argsOrPath === 'object' && !Array.isArray(argsOrPath)) ? argsOrPath : {};

  let laneId = 'default';
  const explicitLane = args.lane || args.lane_id || args.channel_name;
  if (typeof explicitLane === 'string' && explicitLane.trim()) {
    laneId = normalizeLaneId(explicitLane);
  } else if (typeof sqliteLaneResolver === 'function') {
    let convId = args.conversation_id ? String(args.conversation_id).trim() : '';
    if (!convId && typeof args.transcript_path === 'string' && args.transcript_path.trim()) {
      const uuidMatch = args.transcript_path.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
      if (uuidMatch) convId = uuidMatch[1];
    }
    if (convId) {
      try {
        const res = sqliteLaneResolver(convId, root);
        if (typeof res === 'string' && res.trim()) {
          laneId = normalizeLaneId(res);
        } else if (res && typeof res === 'object' && res.found && res.isActive !== false && res.laneId) {
          laneId = normalizeLaneId(res.laneId);
        }
      } catch (err) { void err; }
    }
  }

  const partitionKey = laneId === 'default' ? hash : `${hash}--${laneId}`;

  if (WORKSPACE_STATES_DIR) {
    try {
      if (!fs.existsSync(WORKSPACE_STATES_DIR)) {
        fs.mkdirSync(WORKSPACE_STATES_DIR, { recursive: true });
      }
      return {
        filePath: path.join(WORKSPACE_STATES_DIR, `workspace-${partitionKey}.json`),
        workspaceRoot: root,
        hash,
        laneId,
        partitionKey
      };
    } catch (e) {
      // Fallback to local directory
    }
  }

  return {
    filePath: path.join(__dirname, laneId === 'default' ? 'state.json' : `state--${laneId}.json`),
    workspaceRoot: root,
    hash: 'global',
    laneId,
    partitionKey: laneId === 'default' ? 'global' : `global--${laneId}`
  };
}

let sqliteStateHydrator = null;
let sqliteStateSaver = null;
let sqliteManifestBridge = null;
let sqliteSnapshotBridge = null;
let sqliteLaneResolver = null;
let sqliteLaneUpserter = null;

function isSqliteOnlyMode() {
  if (process.env.PLANNING_GUARD_LEGACY_JSON_MIRROR === '1') return false;
  if (process.env.PLANNING_GUARD_SQLITE_ONLY === '1') return true;
  return Boolean(
    global.__PLANNING_GUARD_STDIO_ACTIVE__ === true &&
    !global.__PLANNING_GUARD_TEST_CLIENT__
  );
}

function registerSqliteStateLoader(fn) {
  sqliteStateHydrator = (typeof fn === 'function') ? fn : null;
}

function registerSqliteStateSaver(fn) {
  sqliteStateSaver = (typeof fn === 'function') ? fn : null;
}

function registerSqliteManifestBridge(bridge) {
  sqliteManifestBridge = (bridge && typeof bridge === 'object') ? bridge : null;
}

function registerSqliteSnapshotBridge(bridge) {
  sqliteSnapshotBridge = (bridge && typeof bridge === 'object') ? bridge : null;
}

function registerSqliteLaneResolver(fn) {
  sqliteLaneResolver = (typeof fn === 'function') ? fn : null;
}

function registerSqliteLaneUpserter(fn) {
  sqliteLaneUpserter = (typeof fn === 'function') ? fn : null;
}

function getWorkspaceEntry(argsOrPath) {
  const { filePath, workspaceRoot, hash, laneId, partitionKey } = resolveWorkspaceStateFile(argsOrPath);

  let entry = workspaceCache.get(filePath);
  if (!entry) {
    let loaded = null;
    const jsonExists = fs.existsSync(filePath);
    const preferSqliteAuthoritative = Boolean(
      !jsonExists ||
      isSqliteOnlyMode()
    );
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
        } catch (_) {}
        loaded = null;
      }
    }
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
      } catch (_) {}
    }

    if (!loaded || typeof loaded !== 'object') {
      loaded = {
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
    } else {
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
    }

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
    const refTime = approvedAt || lastUpdated;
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

  let sqliteOk = false;
  if (typeof sqliteStateSaver === 'function' && entry.workspaceRoot && entry.state) {
    try {
      const sqlRes = sqliteStateSaver(entry.workspaceRoot, entry.state, { laneId, partitionKey });
      sqliteOk = Boolean(sqlRes && sqlRes.ok);
    } catch (_) {}
  }

  if (typeof sqliteLaneUpserter === 'function' && entry.workspaceRoot && entry.state && !entry.state._skipLaneHeartbeat) {
    try {
      sqliteLaneUpserter(entry.workspaceRoot, { ...entry.state, lane_id: laneId }, { laneId, partitionKey, preserveTerminalStatus: true });
    } catch (err) { void err; }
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
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
    try {
      fs.writeFileSync(entry.filePath, serialized, 'utf-8');
    } catch (writeErr) {
      console.error('[PlanningGuard] Error writing state file:', writeErr.message);
    }
  }

  // Zero-IPC Active Status Bridge (NEW-3): Export lightweight snapshot for session-guard & pre-commit tools
  if (ACTIVE_STATUS_FILE && !/__mock/i.test(entry.workspaceRoot || '')) {
    const statusTmp = `${ACTIVE_STATUS_FILE}.${uniqueSuffix}`;
    try {
      const completedList = entry.state.completed_steps || [];
      const completedCount = completedList.filter(s => s.status !== 'FAILED').length;
      const plannedSteps = (entry.state.plan && entry.state.plan.steps) || [];
      let lanesMap = {};
      try {
        if (fs.existsSync(ACTIVE_STATUS_FILE)) {
          const prevSnap = JSON.parse(fs.readFileSync(ACTIVE_STATUS_FILE, 'utf8'));
          if (prevSnap && prevSnap.workspaceHash === entry.hash && prevSnap.lanes && typeof prevSnap.lanes === 'object') {
            lanesMap = { ...prevSnap.lanes };
          }
        }
      } catch (err) { void err; }
      if (entry.state.lane_status === 'RELEASED' || entry.state.lane_status === 'ARCHIVED') {
        delete lanesMap[laneId];
      } else {
        lanesMap[laneId] = {
          lane_id: laneId,
          partition_key: partitionKey,
          workspace_root: entry.workspaceRoot,
          feature: entry.state.active_feature || null,
          stage: entry.state.stage,
          workflow_phase: entry.state.workflow_phase || 'DISCUSSION',
          owner_conversation_id: entry.state.owner_conversation_id || null,
          origin_conversation_id: entry.state.origin_conversation_id || null,
          plan_path: (entry.state.plan && entry.state.plan.plan_path) || null,
          leased_files: Array.isArray(entry.state.leased_files)
            ? entry.state.leased_files
            : (Array.isArray(entry.state.blast_radius && entry.state.blast_radius.affected_files) ? entry.state.blast_radius.affected_files : []),
          status: entry.state.lane_status || 'ACTIVE',
          last_activity_at: entry.state.updated_at,
          updated_at: entry.state.updated_at
        };
      }
      const activeSnap = {
        version: SERVER_VERSION,
        workspaceHash: entry.hash,
        workspaceRoot: entry.workspaceRoot,
        laneId,
        partitionKey,
        stage: entry.state.stage,
        activeFeature: entry.state.active_feature || null,
        executionMode: entry.state.execution_mode || null,
        completedSteps: completedCount,
        totalSteps: Math.max(plannedSteps.length, completedList.length),
        nextStep: entry.state.next_step || null,
        nextStepModel: entry.state.next_step_model || null,
        planPath: (entry.state.plan && entry.state.plan.plan_path) || null,
        lanes: lanesMap,
        updatedAt: entry.state.updated_at,
        timestamp: Date.now()
      };
      fs.writeFileSync(statusTmp, JSON.stringify(activeSnap, null, 2), 'utf-8');
      fs.renameSync(statusTmp, ACTIVE_STATUS_FILE);
    } catch (_) {
      try { if (fs.existsSync(statusTmp)) fs.unlinkSync(statusTmp); } catch (_e) {}
    }
  }
}

function harvestBlastRadiusFiles(steps, planPath, explicitFiles, workspaceRoot) {
  const harvested = new Set();
  if (Array.isArray(explicitFiles)) {
    for (const f of explicitFiles) {
      if (typeof f === 'string' && f.trim()) {
        harvested.add(f.trim().replace(/\\/g, '/'));
      }
    }
  }

  const wsExists = workspaceRoot && fs.existsSync(workspaceRoot);
  const candidateTexts = [...(Array.isArray(steps) ? steps : [])];
  if (planPath && typeof planPath === 'string' && fs.existsSync(planPath)) {
    try {
      candidateTexts.push(fs.readFileSync(planPath, 'utf-8'));
    } catch (_) {}
  }

  const tokenRegex = /(?:file:\/\/\/([A-Za-z]:\/[^\s)"'`#]+|\/[^\s)"'`#]+)|`([A-Za-z0-9_.\-\/\\]+\.[A-Za-z0-9]{1,8})`)/g;
  for (const text of candidateTexts) {
    if (typeof text !== 'string') continue;
    tokenRegex.lastIndex = 0;
    let m;
    while ((m = tokenRegex.exec(text)) !== null) {
      const rawCandidate = (m[1] || m[2] || '').trim();
      if (!rawCandidate || /^(?:node|npm|svn|git|pwsh|http)/i.test(rawCandidate)) continue;
      if (wsExists) {
        const resolved = path.isAbsolute(rawCandidate)
          ? path.resolve(rawCandidate)
          : path.resolve(workspaceRoot, rawCandidate);
        const parentDir = path.dirname(resolved);
        if (fs.existsSync(resolved) || fs.existsSync(parentDir)) {
          harvested.add(resolved.replace(/\\/g, '/'));
        }
      }
    }
  }
  return Array.from(harvested);
}

function syncPlanMarkdownStep(planPath, stepNum, newStatusTag) {
  if (!planPath || typeof planPath !== 'string') return false;
  try {
    const cleanPath = planPath.replace(/^file:\/\/\//i, '');
    if (!fs.existsSync(cleanPath)) return false;
    const original = fs.readFileSync(cleanPath, 'utf-8');
    const stepHeaderRegex = new RegExp(
      `((?:^|\\n)\\s*(?:[-*+]|\\d+\\.|#{1,6})\\s*(?:\\*\\*)?Step\\s+${stepNum}\\b[^\\n]*?)(?:\\[` + `(?:WAITING[ _]APPROVAL|IN[ _]PROGRESS|PENDING|EXECUTED|COMPLETED|FAILED)` + `\\])`,
      'gi'
    );
    let updated = original.replace(stepHeaderRegex, `$1[${newStatusTag}]`);
    if (updated !== original) {
      fs.writeFileSync(cleanPath, updated, 'utf-8');
      return true;
    }
  } catch (_) {}
  return false;
}

function resolvePlanDiskPath(planPath, workspaceRoot) {
  if (!planPath || typeof planPath !== 'string') return '';
  const clean = planPath.trim().replace(/^file:\/\/\//i, '');
  if (path.isAbsolute(clean) && fs.existsSync(clean)) return clean;
  if (workspaceRoot) {
    const rel = path.resolve(workspaceRoot, clean);
    if (fs.existsSync(rel)) return rel;
  }
  return fs.existsSync(clean) ? clean : '';
}

function snapshotRootEntries(workspaceRoot) {
  if (!workspaceRoot || !fs.existsSync(workspaceRoot)) return [];
  try {
    return fs.readdirSync(workspaceRoot).sort();
  } catch (_) {
    return [];
  }
}

function detectNewShellDebrisRootFiles(workspaceRoot, baselineRootEntries = null, stepOps = []) {
  if (!workspaceRoot || !fs.existsSync(workspaceRoot)) {
    return { ok: true, offenders: [] };
  }
  const hasBaseline = Array.isArray(baselineRootEntries);
  const baselineSet = new Set(hasBaseline ? baselineRootEntries : []);
  const declaredRootFiles = new Set();
  const opList = Array.isArray(stepOps)
    ? stepOps
    : (stepOps && typeof stepOps === 'object' ? Object.values(stepOps).flat() : []);
  const opLineRx = /^\[OP_[0-9]+(?:\.[0-9a-z_-]+)*:(?:EDIT|WRITE|CREATE):([^:\]]+)/i;
  for (const item of opList) {
    const m = String(item || '').match(opLineRx);
    if (!m) continue;
    const rel = m[1].trim().replace(/\\/g, '/');
    if (!rel.includes('/')) {
      declaredRootFiles.add(rel);
      declaredRootFiles.add(rel.toLowerCase());
    }
  }
  const offenders = [];
  let currentEntries = [];
  try {
    currentEntries = fs.readdirSync(workspaceRoot);
  } catch (_) {
    return { ok: true, offenders: [] };
  }
  const shellRedirRx = /^(?:[0-9]+|nul|null|undefined|true|false|stdout|stderr|out|err|con|prn|aux|&\d*)$|['"`<>|;]/i;
  for (const name of currentEntries) {
    if (baselineSet.has(name) || declaredRootFiles.has(name) || declaredRootFiles.has(name.toLowerCase())) continue;
    const full = path.join(workspaceRoot, name);
    try {
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      if (st.size === 0 && (hasBaseline || shellRedirRx.test(name))) {
        offenders.push({ file: name, reason: '0-byte undeclared root file' });
      } else if (!/\.jsonl?$/i.test(name) && shellRedirRx.test(name)) {
        offenders.push({ file: name, reason: 'shell-redir root debris' });
      }
    } catch (statErr) {
      void statErr;
    }
  }
  return { ok: offenders.length === 0, offenders };
}

function checkNewRootPollution(workspaceRoot, baselineEntries, stepOps = []) {
  if (!workspaceRoot || !fs.existsSync(workspaceRoot) || !Array.isArray(baselineEntries)) {
    return { ok: true, offenders: [] };
  }
  return detectNewShellDebrisRootFiles(workspaceRoot, baselineEntries, stepOps);
}

function auditTestDiffIntegrity(vcsRoot, modifiedTestFiles = null) {
  if (!vcsRoot || !fs.existsSync(vcsRoot)) return { ok: true, flags: [], details: [] };
  if (Array.isArray(modifiedTestFiles) && modifiedTestFiles.length === 0) {
    return { ok: true, flags: [], details: [] };
  }
  const isSvn = fs.existsSync(path.join(vcsRoot, '.svn'));
  const isGit = fs.existsSync(path.join(vcsRoot, '.git'));
  if (!isSvn && !isGit) return { ok: true, flags: [], details: [] };

  let diffText = '';
  const execOpts = { cwd: vcsRoot, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 10 * 1024 * 1024, timeout: 5000, windowsHide: true };
  const scopedFiles = (Array.isArray(modifiedTestFiles) && modifiedTestFiles.length > 0 && modifiedTestFiles.length <= 20)
    ? modifiedTestFiles
    : null;
  try {
    if (isSvn) {
      diffText = execFileSync('svn', scopedFiles ? ['diff', ...scopedFiles] : ['diff'], execOpts).toString();
    } else {
      try {
        diffText = execFileSync('git', scopedFiles ? ['diff', 'HEAD', '--', ...scopedFiles] : ['diff', 'HEAD'], execOpts).toString();
      } catch (_) {
        diffText = execFileSync('git', scopedFiles ? ['diff', '--', ...scopedFiles] : ['diff'], execOpts).toString() + '\n' +
          execFileSync('git', scopedFiles ? ['diff', '--cached', '--', ...scopedFiles] : ['diff', '--cached'], execOpts).toString();
      }
    }
  } catch (_) {
    return { ok: true, flags: [], details: [] };
  }
  if (!diffText || !diffText.trim()) return { ok: true, flags: [], details: [] };

  const isTestFilePath = (p) => /(?:^|[\\/])(?:tests?|__tests__|spec)[\\/]|(?:verify|test_[^\\/]*|[^\\/]*[._-](?:test|spec))\.(?:js|ts|py|cs)$/i.test(String(p || ''));
  const stripStringsAndComments = (txt) => String(txt || '').replace(
    /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g,
    (tok) => {
      if (tok.startsWith('//') || tok.startsWith('/*')) return '';
      const h = crypto.createHash('sha1').update(tok).digest('hex').slice(0, 8);
      return `"__S_${h}__"`;
    }
  );

  const perFile = new Map();
  let currentFile = '';
  for (const line of diffText.split(/\r?\n/)) {
    const idxM = line.match(/^Index:\s+(.+)$/);
    if (idxM) { currentFile = idxM[1].trim(); continue; }
    const gitM = line.match(/^diff --git\s+a\/.+?\s+b\/(.+)$/);
    if (gitM) { currentFile = gitM[1].trim(); continue; }
    const plusHdrM = line.match(/^\+\+\+\s+(?:b\/)?([^\t\r\n]+)/);
    if (plusHdrM) {
      const cand = plusHdrM[1].trim();
      if (cand !== '/dev/null') currentFile = cand;
      continue;
    }
    if (!currentFile || !isTestFilePath(currentFile)) continue;
    if (!perFile.has(currentFile)) perFile.set(currentFile, { added: [], removed: [] });
    if (line.startsWith('+') && !line.startsWith('+++')) {
      perFile.get(currentFile).added.push(line.slice(1));
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      perFile.get(currentFile).removed.push(line.slice(1));
    }
  }

  const flags = new Set();
  const details = [];
  for (const [file, bucket] of perFile.entries()) {
    const addedRaw = bucket.added.join('\n');
    const addedCode = stripStringsAndComments(addedRaw);
    const removedCode = stripStringsAndComments(bucket.removed.join('\n'));

    if (/\bcatch\s*\([^)]*\)\s*\{\s*\}|\bcatch\s*\{\s*\}/.test(addedCode)) {
      flags.add('SILENT_CATCH_IN_TEST');
      details.push(`${file}: silent empty catch block added in test diff`);
    }
    if (
      /\b(?:it|test|describe)\.skip\s*\(|\bx(?:it|describe|test)\s*\(|@(?:pytest\.mark|unittest)\.skip\b/i.test(addedCode) ||
      /\bassert(?:\.ok)?\s*\(\s*true\s*\)/.test(addedCode) ||
      /\bassert\.(?:strictEqual|equal|deepStrictEqual)\s*\(\s*(true|false|\d+|'[^']*'|"[^"]*")\s*,\s*\1\s*\)/.test(addedCode) ||
      /\bexpect\s*\(\s*true\s*\)\.toBe\s*\(\s*true\s*\)/.test(addedCode)
    ) {
      flags.add('TAUTOLOGICAL_OR_SKIPPED_TEST');
      details.push(`${file}: skipped or tautological test added`);
    }
    const countAssertions = (txt) => (txt.match(/\b(?:assert(?:\.\w+)?|expect)\s*\(/g) || []).length;
    const remAsserts = countAssertions(removedCode);
    const addAsserts = countAssertions(addedCode);
    if (remAsserts > addAsserts) {
      flags.add('TEST_ASSERTION_WEAKENED');
      details.push(`${file}: removed ${remAsserts} assertion(s) vs ${addAsserts} added`);
    }
  }
  return { ok: flags.size === 0, flags: Array.from(flags), details };
}

function snapshotWorkspaceCodeStatus(workspaceRoot, precomputedVcsStatus = null) {
  const empty = { mode: 'none', scanRoot: '', files: {} };
  if (!workspaceRoot || !fs.existsSync(workspaceRoot)) return empty;
  const isCodeFile = (rel) => /\.(?:js|ts|cs|sql|py|json)$/i.test(String(rel || ''));
  const isIgnoredTestOrScratch = (rel) => /(?:^|[\\\/])(?:scratch|temp|_tmp_|_git_diff_test_|_parent_git_repo_|__[^\\\/]+__|\.system_generated|\.gemini|node_modules)(?:[\\\/]|$)/i.test(String(rel || ''));
  const isSynth = isSyntheticTestWorkspace(workspaceRoot);
  const directSvn = fs.existsSync(path.join(workspaceRoot, '.svn'));
  const directGit = fs.existsSync(path.join(workspaceRoot, '.git'));
  const scanRoot = isSynth
    ? ((directSvn || directGit) ? path.resolve(workspaceRoot) : null)
    : (findVcsRootUpwards(workspaceRoot) || path.resolve(workspaceRoot));

  const files = {};
  if (scanRoot && (fs.existsSync(path.join(scanRoot, '.svn')) || fs.existsSync(path.join(scanRoot, '.git')))) {
    const isSvn = fs.existsSync(path.join(scanRoot, '.svn'));
    const execOpts = { cwd: scanRoot, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 10 * 1024 * 1024, timeout: 5000, windowsHide: true };
    try {
      const rawStatus = (precomputedVcsStatus && precomputedVcsStatus.root && path.resolve(precomputedVcsStatus.root).toLowerCase() === path.resolve(scanRoot).toLowerCase() && typeof precomputedVcsStatus.rawStatus === 'string')
        ? precomputedVcsStatus.rawStatus
        : (isSvn
          ? execFileSync('svn', ['status'], execOpts).toString()
          : execFileSync('git', ['status', '--porcelain'], execOpts).toString());
      hydrateFileHashCacheForWorkspace(scanRoot);
      const dirtyEntries = [];
      const addedFiles = {};
      for (const rawLine of rawStatus.split(/\r?\n/)) {
        if (!rawLine || !rawLine.trim()) continue;
        if (isSvn ? /^\?\s+/.test(rawLine) : /^\?\?\s+/.test(rawLine)) continue;
        const rel = isSvn
          ? rawLine.slice(8).trim()
          : rawLine.slice(3).trim().replace(/^.*->\s*/, '');
        if (!rel || !isCodeFile(rel) || isIgnoredTestOrScratch(rel)) continue;
        const full = path.resolve(scanRoot, rel);
        const key = full.replace(/\\/g, '/').toLowerCase();
        if (fs.existsSync(full)) {
          const st = fs.statSync(full);
          if (st.isFile()) {
            files[key] = computeCachedFileSha256(full, st, dirtyEntries);
            if (/^A/.test(rawLine)) {
              addedFiles[key] = true;
            }
          }
        } else {
          files[key] = 'DELETED';
        }
      }
      if (dirtyEntries.length > 0) {
        persistFileHashCacheEntries(scanRoot, dirtyEntries);
      }
      return { mode: 'vcs', scanRoot: scanRoot.replace(/\\/g, '/').toLowerCase(), files, addedFiles };
    } catch (vcsErr) {
      void vcsErr;
    }
  }

  // Non-VCS synthetic fallback: snapshot pre-existing shallow code files
  const walkShallow = (dir, depth) => {
    if (depth > 4) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (rdErr) { void rdErr; return; }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      const relFromWs = path.relative(workspaceRoot, full);
      if (isIgnoredTestOrScratch(relFromWs)) continue;
      if (ent.isDirectory()) {
        if (fs.existsSync(path.join(full, '.git')) || fs.existsSync(path.join(full, '.svn'))) continue;
        walkShallow(full, depth + 1);
      } else if (ent.isFile() && isCodeFile(ent.name)) {
        const key = path.resolve(full).replace(/\\/g, '/').toLowerCase();
        files[key] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex').substring(0, 16);
      }
    }
  };
  walkShallow(workspaceRoot, 0);
  return { mode: 'fs', scanRoot: path.resolve(workspaceRoot).replace(/\\/g, '/').toLowerCase(), files };
}

function resolveCompanionBundleSiblings(relPath) {
  const norm = String(relPath || '').trim().replace(/\\/g, '/');
  if (!norm) return [];
  const slashIdx = norm.lastIndexOf('/');
  const dirPrefix = slashIdx >= 0 ? norm.slice(0, slashIdx + 1) : '';
  const baseName = slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm;
  const extMatch = baseName.match(/\.(js|css)$/i);
  if (!extMatch) return [];
  const ext = extMatch[0];
  const stem = baseName.slice(0, -ext.length);
  if (!stem) return [];

  const candidates = [];
  if (/(?:\.min|-mini)$/i.test(stem)) {
    const rawStem = stem.replace(/(?:\.min|-mini)$/i, '');
    if (rawStem) {
      candidates.push(`${rawStem}${ext}`, `${rawStem}Origin${ext}`, `${rawStem}.min${ext}`, `${rawStem}-mini${ext}`);
    }
  } else {
    candidates.push(`${stem}.min${ext}`, `${stem}-mini${ext}`);
    if (stem.length > 6 && /Origin$/i.test(stem)) {
      const originBase = stem.slice(0, -6);
      if (originBase) {
        candidates.push(`${originBase}-mini${ext}`, `${originBase}.min${ext}`);
      }
    }
  }

  const selfLower = baseName.toLowerCase();
  const seen = new Set([selfLower]);
  const out = [];
  for (const cand of candidates) {
    const key = cand.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(`${dirPrefix}${cand}`);
    }
  }
  return out;
}

function resolvePackageCompanionFiles(relPath) {
  const norm = String(relPath || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm) return [];
  const m = norm.match(/^mcps\/([^\/]+)\/(.+)$/i);
  if (!m) return [];
  const pkgName = m[1];
  const innerPath = m[2];
  if (!pkgName || !innerPath) return [];
  if (innerPath.toLowerCase() === 'checksums.json') return [];
  return [`mcps/${pkgName}/checksums.json`];
}

function extractExplicitSvnAddTargets(stepCmds = [], workspaceRoot = '') {
  const allowedAbs = new Set();
  if (!workspaceRoot || !Array.isArray(stepCmds) || stepCmds.length === 0) return allowedAbs;
  const wsAbs = path.resolve(workspaceRoot);
  const splitCmdSegments = (cmdStr) => {
    const segs = [];
    let cur = '';
    let inQuote = null;
    for (let i = 0; i < cmdStr.length; i++) {
      const ch = cmdStr[i];
      const next = i + 1 < cmdStr.length ? cmdStr[i + 1] : '';
      if (inQuote) {
        cur += ch;
        if (ch === '\\' && next) {
          cur += next;
          i++;
          continue;
        }
        if (ch === inQuote) inQuote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inQuote = ch;
        cur += ch;
        continue;
      }
      if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
        if (cur.trim()) segs.push(cur.trim());
        cur = '';
        i++;
        continue;
      }
      if (ch === ';' || ch === '|' || ch === '\r' || ch === '\n') {
        if (cur.trim()) segs.push(cur.trim());
        cur = '';
        continue;
      }
      cur += ch;
    }
    if (cur.trim()) segs.push(cur.trim());
    return segs;
  };
  const tokenizeArgs = (argStr) => {
    const out = [];
    let cur = '';
    let inQuote = null;
    let hasContent = false;
    for (let i = 0; i < argStr.length; i++) {
      const ch = argStr[i];
      if (inQuote) {
        if (ch === inQuote) {
          inQuote = null;
        } else {
          cur += ch;
          hasContent = true;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        inQuote = ch;
        hasContent = true;
        continue;
      }
      if (/\s/.test(ch)) {
        if (hasContent) {
          out.push(cur);
          cur = '';
          hasContent = false;
        }
        continue;
      }
      cur += ch;
      hasContent = true;
    }
    if (hasContent) out.push(cur);
    return out;
  };
  const flagWithValue = new Set(['--depth', '--targets', '--changelist', '--cl', '--config-dir', '--encoding', '--username', '--password']);
  for (const cmdItem of stepCmds) {
    const cmdStr = typeof cmdItem === 'string' ? cmdItem : String((cmdItem && cmdItem.cmd) || '');
    if (!cmdStr || !/\bsvn(?:\.exe)?\s+add\b/i.test(cmdStr)) continue;
    for (const seg of splitCmdSegments(cmdStr)) {
      const svnAddM = seg.match(/^(?:&\s*)?svn(?:\.exe)?\s+add(?:\s+([\s\S]*))?$/i);
      if (!svnAddM || !svnAddM[1]) continue;
      const tokens = tokenizeArgs(svnAddM[1]);
      const segCandidates = [];
      let hasWildcardOrUnsafe = false;
      for (let i = 0; i < tokens.length; i++) {
        const tok = String(tokens[i] || '').trim();
        if (!tok) continue;
        if (tok.startsWith('-')) {
          if (flagWithValue.has(tok.toLowerCase())) i++;
          continue;
        }
        if (/[*?\[\]]/.test(tok) || tok === '.' || tok === '..' || tok === '/' || tok === '\\' || /[\\/]$/.test(tok)) {
          hasWildcardOrUnsafe = true;
          break;
        }
        const absTarget = path.isAbsolute(tok) ? path.resolve(tok) : path.resolve(wsAbs, tok);
        const relCheck = path.relative(wsAbs, absTarget);
        if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
          hasWildcardOrUnsafe = true;
          break;
        }
        if (fs.existsSync(absTarget) && fs.statSync(absTarget).isDirectory()) {
          hasWildcardOrUnsafe = true;
          break;
        }
        segCandidates.push(absTarget.replace(/\\/g, '/').toLowerCase());
      }
      if (!hasWildcardOrUnsafe) {
        for (const c of segCandidates) allowedAbs.add(c);
      }
    }
  }
  return allowedAbs;
}

function checkStepScopeBoundaryFence(workspaceRoot, stepNum, startSnap, stepOps = [], compiledPatches = [], stepBaseline = {}, precomputedVcsStatus = null, stepCmds = [], planOpsByStep = null) {
  if (!startSnap || startSnap.mode === 'none' || !workspaceRoot) return { ok: true, offenders: [] };
  const currSnap = snapshotWorkspaceCodeStatus(workspaceRoot, precomputedVcsStatus);
  if (currSnap.mode === 'none') return { ok: true, offenders: [] };

  const declaredAbs = new Set();
  const allowedSvnAddAbs = extractExplicitSvnAddTargets(stepCmds, workspaceRoot);
  const addDeclaredRelOrAbs = (relOrAbs) => {
    const full = path.isAbsolute(relOrAbs) ? path.resolve(relOrAbs) : path.resolve(workspaceRoot, relOrAbs);
    declaredAbs.add(full.replace(/\\/g, '/').toLowerCase());
  };
  const addAllowedSvnAddRel = (relOrAbs) => {
    const full = path.isAbsolute(relOrAbs) ? path.resolve(relOrAbs) : path.resolve(workspaceRoot, relOrAbs);
    const relCheck = path.relative(path.resolve(workspaceRoot), full);
    if (relCheck && !relCheck.startsWith('..') && !path.isAbsolute(relCheck)) {
      allowedSvnAddAbs.add(full.replace(/\\/g, '/').toLowerCase());
    }
  };
  const addPackageCompanionsForRel = (rel) => {
    const relForPkg = path.isAbsolute(rel)
      ? path.relative(workspaceRoot, rel).replace(/\\/g, '/')
      : rel;
    for (const pkgComp of resolvePackageCompanionFiles(relForPkg)) {
      addDeclaredRelOrAbs(pkgComp);
    }
  };
  let allowAnyPackageChecksums = false;
  for (const rel of extractStepTargetRelPaths(stepOps, compiledPatches, stepNum)) {
    addDeclaredRelOrAbs(rel);
    if (!QUICK_FIX_MINIFIED_FILE_REGEX.test(rel)) {
      for (const sibRel of resolveCompanionBundleSiblings(rel)) {
        if (!QUICK_FIX_MINIFIED_FILE_REGEX.test(sibRel)) continue;
        addDeclaredRelOrAbs(sibRel);
      }
    }
    addPackageCompanionsForRel(rel);
  }
  const writeCreateCompactRx = /^\[OP_[0-9]+(?:\.[0-9a-z_-]+)*:(?:WRITE|CREATE):([^|\]]+)/i;
  const writeCreateMarkdownRx = /^\[OP_[0-9]+(?:\.[0-9a-z_-]+)*:\s+(?:WRITE|CREATE)\s+([^|\]]+)/i;
  const writeCreatePipeRx = /^\[OP_[0-9]+(?:\.[0-9a-z_-]+)*\|(?:WRITE|CREATE)\|([^|\]]+)/i;
  if (planOpsByStep && typeof planOpsByStep === 'object') {
    const maxStep = Math.max(1, parseInt(stepNum, 10) || 1);
    for (let s = 1; s <= maxStep; s++) {
      const sOps = planOpsByStep instanceof Map
        ? (planOpsByStep.get(s) || planOpsByStep.get(String(s)) || [])
        : (planOpsByStep[s] || planOpsByStep[String(s)] || []);
      const sOpsArr = Array.isArray(sOps) ? sOps : [];
      for (const rel of extractStepTargetRelPaths(sOpsArr, compiledPatches, s)) {
        addPackageCompanionsForRel(rel);
      }
      for (const opItem of sOpsArr) {
        if (opItem && typeof opItem === 'object') {
          const v = String(opItem.verb || '').toUpperCase();
          if (v === 'WRITE' || v === 'CREATE') {
            const rf = String(opItem.file || opItem.targetFile || opItem.target_file || '').trim().replace(/\\/g, '/');
            if (rf) addAllowedSvnAddRel(rf);
          }
          continue;
        }
        const opStr = String(opItem || '').trim();
        const wm = opStr.match(writeCreateCompactRx) || opStr.match(writeCreateMarkdownRx) || opStr.match(writeCreatePipeRx);
        if (wm && wm[1]) {
          const cleanRel = wm[1].trim().replace(/(?::|\s+)#L\d+(?:-L?\d+)?.*$/i, '').replace(/^['"`]+|['"`]+$/g, '').trim().replace(/\\/g, '/');
          if (cleanRel) addAllowedSvnAddRel(cleanRel);
        }
      }
    }
  }
  for (const rel of Object.keys(stepBaseline || {})) {
    addDeclaredRelOrAbs(rel);
    addPackageCompanionsForRel(rel);
  }
  for (const cmdItem of (Array.isArray(stepCmds) ? stepCmds : [])) {
    const cmdStr = typeof cmdItem === 'string' ? cmdItem : String((cmdItem && cmdItem.cmd) || '');
    if (!cmdStr) continue;
    const isAlignRefreshChecksums = /\balign_fleet_versions(?:\.js)?\b/i.test(cmdStr) && /--refresh-checksums\b/i.test(cmdStr);
    if (/refreshStandaloneChecksums|checksums\.json/i.test(cmdStr) || isAlignRefreshChecksums) {
      let matchedPkg = false;
      for (const m of cmdStr.matchAll(/mcps[\\\/]+([^\\\/\s"'`]+)[\\\/]+/gi)) {
        addDeclaredRelOrAbs(`mcps/${m[1]}/checksums.json`);
        matchedPkg = true;
      }
      for (const m of cmdStr.matchAll(/([^\s"'`]*checksums\.json)/gi)) {
        addDeclaredRelOrAbs(m[1].replace(/\\+/g, '/').replace(/^[(\[{,;]+/, ''));
        matchedPkg = true;
      }
      if (isAlignRefreshChecksums || (!matchedPkg && /refreshStandaloneChecksums/i.test(cmdStr))) {
        allowAnyPackageChecksums = true;
      }
    }
  }

  const offenders = [];
  const wsRootLower = path.resolve(workspaceRoot).toLowerCase();
  if (startSnap.mode === 'fs') {
    for (const [absKey, oldHash] of Object.entries(startSnap.files || {})) {
      const currHash = Object.prototype.hasOwnProperty.call(currSnap.files, absKey) ? currSnap.files[absKey] : 'DELETED';
      const relOut = path.relative(wsRootLower, absKey).replace(/\\/g, '/') || absKey;
      if (currHash !== oldHash && !declaredAbs.has(absKey) && !(allowAnyPackageChecksums && /^mcps\/[^\/]+\/checksums\.json$/i.test(relOut))) {
        offenders.push(relOut);
      }
    }
  } else {
    for (const [absKey, currHash] of Object.entries(currSnap.files || {})) {
      const oldHash = Object.prototype.hasOwnProperty.call(startSnap.files || {}, absKey) ? startSnap.files[absKey] : undefined;
      const rel = path.relative(wsRootLower, absKey).replace(/\\/g, '/');
      const isPromotedSvnAdd = Boolean(
        oldHash === undefined &&
        currSnap.addedFiles &&
        currSnap.addedFiles[absKey] === true &&
        allowedSvnAddAbs.has(absKey)
      );
      if (
        currHash !== oldHash &&
        !declaredAbs.has(absKey) &&
        !isPromotedSvnAdd &&
        !(allowAnyPackageChecksums && /^mcps\/[^\/]+\/checksums\.json$/i.test(rel))
      ) {
        offenders.push(rel && !rel.startsWith('..') ? rel : absKey);
      }
    }
  }
  return { ok: offenders.length === 0, offenders };
}

function detectUnversionedRootFiles(workspaceRoot) {
  if (!workspaceRoot || !fs.existsSync(workspaceRoot) || isSyntheticTestWorkspace(workspaceRoot)) return [];
  const vcsRoot = findVcsRootUpwards(workspaceRoot) || workspaceRoot;
  const execOpts = { cwd: vcsRoot, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 4 * 1024 * 1024, timeout: 3000, windowsHide: true };
  const found = [];
  try {
    if (fs.existsSync(path.join(vcsRoot, '.svn'))) {
      const out = execFileSync('svn', ['status', '--depth', 'immediates'], execOpts).toString();
      for (const ln of out.split(/\r?\n/)) {
        const m = ln.match(/^\?\s+([^\r\n\\\/]+)$/);
        if (m) {
          const name = m[1].trim();
          const full = path.join(vcsRoot, name);
          if (fs.existsSync(full) && fs.statSync(full).isFile()) found.push(name);
        }
      }
    } else if (fs.existsSync(path.join(vcsRoot, '.git'))) {
      const out = execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], execOpts).toString();
      for (const ln of out.split(/\r?\n/)) {
        const m = ln.match(/^\?\?\s+([^\r\n\\\/]+)$/);
        if (m) {
          const name = m[1].trim();
          const full = path.join(vcsRoot, name);
          if (fs.existsSync(full) && fs.statSync(full).isFile()) found.push(name);
        }
      }
    }
  } catch (statusErr) {
    void statusErr;
  }
  return found.sort();
}

function getSprintManifestPath(workspaceRoot, laneIdOrOpts) {
  if (!MANIFESTS_DIR || !workspaceRoot) return '';
  const partitionKey = computeLanePartitionKey(workspaceRoot, laneIdOrOpts);
  return path.join(MANIFESTS_DIR, `${partitionKey}.json`);
}

function readSprintManifest(workspaceRoot, opts = {}) {
  const laneId = resolveLaneOptLocal(opts);
  const fp = getSprintManifestPath(workspaceRoot, laneId);
  const preferSqlite = isSqliteOnlyMode();
  if (preferSqlite && sqliteManifestBridge && typeof sqliteManifestBridge.readSprintManifest === 'function') {
    try {
      const sqlRes = sqliteManifestBridge.readSprintManifest(workspaceRoot, { laneId });
      if (sqlRes && sqlRes.ok && sqlRes.found && sqlRes.manifest && typeof sqlRes.manifest === 'object') {
        return sqlRes.manifest;
      }
    } catch (_) {}
  }
  if (fp && fs.existsSync(fp)) {
    try {
      return JSON.parse(fs.readFileSync(fp, 'utf8'));
    } catch (_) {
      return null;
    }
  }
  if (!preferSqlite && sqliteManifestBridge && typeof sqliteManifestBridge.readSprintManifest === 'function') {
    try {
      const sqlRes = sqliteManifestBridge.readSprintManifest(workspaceRoot, { laneId });
      if (sqlRes && sqlRes.ok && sqlRes.found && sqlRes.manifest && typeof sqlRes.manifest === 'object') {
        return sqlRes.manifest;
      }
    } catch (_) {}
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
  let sqliteOk = false;
  let sqlitePath = '';
  if (sqliteManifestBridge && typeof sqliteManifestBridge.saveSprintManifest === 'function') {
    try {
      const sqlRes = sqliteManifestBridge.saveSprintManifest(workspaceRoot, manifest, { laneId });
      if (sqlRes && sqlRes.ok) {
        sqliteOk = true;
        sqlitePath = String(sqlRes.path || `sqlite://sprint_manifests/${computeLanePartitionKey(workspaceRoot, laneId)}`);
      }
    } catch (_) {}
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
  } catch (_) {
    try { fs.writeFileSync(fp, JSON.stringify(manifest, null, 2), 'utf8'); return fp; } catch (_e) { return sqlitePath || ''; }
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
    executor_profile: (state && state.plan && state.plan.executor_profile) || 'hydrogen',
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

function normalizeMutatedFilesList(...lists) {
  const mutSeen = new Set();
  const mutated = [];
  for (const rawList of lists) {
    for (const entry of (Array.isArray(rawList) ? rawList : [])) {
      for (const part of String(entry || '').split(',')) {
        const cleaned = part.trim().replace(/^['"`]+|['"`]+$/g, '').trim().replace(/\\/g, '/');
        if (!cleaned) continue;
        const key = cleaned.toLowerCase();
        if (!mutSeen.has(key)) { mutSeen.add(key); mutated.push(cleaned); }
      }
    }
  }
  return mutated;
}

function evaluateXplanGate(manifest, state, opts = {}) {
  const m = manifest || {};
  const reasons = [];
  const openDefectsCount = Math.max(0, Number((opts && opts.openDefectsCount) || 0) || 0);
  const totalSteps = (state && state.plan && Array.isArray(state.plan.steps)) ? state.plan.steps.length : (m.total_steps || 0);
  const mutated = normalizeMutatedFilesList(m.mutated_files);
  const stepsArr = Array.isArray(m.steps) ? m.steps : [];
  if (openDefectsCount > 0) reasons.push(`OPEN_DEFECTS=${openDefectsCount}`);
  if (state && state.execution_mode === 'QUICK_FIX_FAST_PATH') {
    if (openDefectsCount > 0) {
      return { decision: 'RUN_XPLAN', reasons };
    }
    return { decision: 'SKIP_SAFE', reasons: ['QUICK_FIX_FAST_PATH'] };
  }
  if ((m.failures || 0) > 0) reasons.push(`FAILURES=${m.failures}`);
  if ((m.rollbacks || 0) > 0) reasons.push(`ROLLBACKS=${m.rollbacks}`);
  if (totalSteps >= 4) reasons.push(`STEPS=${totalSteps}>=4`);
  if (mutated.length >= 4) reasons.push(`FILES=${mutated.length}>=4`);
  const codeMutated = mutated.filter(f => /\.(?:js|ts|cs|sql|py|json)$/i.test(f));
  const verifiedSteps = stepsArr.filter(s => s && (s.receipt_sig || s.auto_verify === true)).length;
  if (codeMutated.length > 0 && verifiedSteps === 0) reasons.push('UNVERIFIED_CODE_STEPS');
  if (reasons.length === 0) {
    return { decision: 'SKIP_SAFE', reasons: ['CLEAN_BOUNDED_VERIFIED'] };
  }
  return { decision: 'RUN_XPLAN', reasons };
}

function computeWorkspaceHash(workspaceRoot) {
  if (!workspaceRoot) return '';
  const normalized = path.resolve(workspaceRoot).toLowerCase().replace(/\\/g, '/');
  return crypto.createHash('sha256').update(normalized).digest('hex').substring(0, 16);
}

function computeLaneScopedWorkingTreeHash(workspaceRoot, targetFiles = []) {
  if (!workspaceRoot) return 'untracked';
  const wsAbs = path.resolve(String(workspaceRoot));
  const rawList = Array.isArray(targetFiles) ? targetFiles : [];
  const entriesByLower = new Map();
  for (const rawItem of rawList) {
    if (!rawItem || typeof rawItem !== 'string') continue;
    const cleaned = rawItem.trim().replace(/^['"`]+|['"`]+$/g, '');
    if (!cleaned) continue;
    const fullPath = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(wsAbs, cleaned);
    const relPosix = path.relative(wsAbs, fullPath).replace(/\\/g, '/').replace(/^\.\//, '');
    if (!relPosix || relPosix.startsWith('..') || path.isAbsolute(relPosix)) continue;
    const lowerKey = relPosix.toLowerCase();
    if (!entriesByLower.has(lowerKey)) {
      entriesByLower.set(lowerKey, { relPosix, fullPath });
    }
  }
  const sortedKeys = Array.from(entriesByLower.keys()).sort();
  const lines = [];
  for (const key of sortedKeys) {
    const item = entriesByLower.get(key);
    let digest = 'MISSING';
    try {
      if (fs.existsSync(item.fullPath)) {
        const st = fs.statSync(item.fullPath);
        if (st.isFile()) {
          digest = crypto.createHash('sha256').update(fs.readFileSync(item.fullPath)).digest('hex');
        }
      }
    } catch (_) {
      digest = 'MISSING';
    }
    lines.push(`${item.relPosix}|${digest}`);
  }
  return crypto.createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex').substring(0, 16);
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
      } catch (_) {}
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  } catch (_) {
    return [];
  }
}

function getWaveManifestDir(workspaceRoot, laneIdOrOpts) {
  if (!WAVE_MANIFESTS_DIR || !workspaceRoot) return '';
  return path.join(WAVE_MANIFESTS_DIR, computeLanePartitionKey(workspaceRoot, laneIdOrOpts));
}

function archiveWaveManifest(workspaceRoot, manifestOrMeta = {}) {
  const laneId = normalizeLaneId(
    (manifestOrMeta && (manifestOrMeta.laneId || manifestOrMeta.lane_id || manifestOrMeta.lane)) ||
    (manifestOrMeta && manifestOrMeta.manifest && manifestOrMeta.manifest.lane_id)
  );
  const dir = getWaveManifestDir(workspaceRoot, laneId);
  if (!dir && !(sqliteManifestBridge && typeof sqliteManifestBridge.saveWaveManifest === 'function')) return '';
  try {
    const srcManifest = (manifestOrMeta && manifestOrMeta.manifest && typeof manifestOrMeta.manifest === 'object')
      ? manifestOrMeta.manifest
      : (readSprintManifest(workspaceRoot, { laneId }) || {});
    const rawWave = (manifestOrMeta && (manifestOrMeta.wave_num !== undefined ? manifestOrMeta.wave_num : manifestOrMeta.waveNum))
      ?? srcManifest.wave_num
      ?? 1;
    const waveNum = Math.max(1, parseInt(rawWave, 10) || 1);
    const filePath = dir ? path.join(dir, `wave-${waveNum}.json`) : '';
    let existing = null;
    if (isSqliteOnlyMode() && sqliteManifestBridge && typeof sqliteManifestBridge.listWaveManifests === 'function') {
      try {
        const sqlList = sqliteManifestBridge.listWaveManifests(workspaceRoot, { laneId });
        if (sqlList && sqlList.ok && Array.isArray(sqlList.manifests)) {
          existing = sqlList.manifests.find(w => w && Number(w.wave_num) === waveNum) || null;
        }
      } catch (_) {}
    }
    if (!existing && filePath && fs.existsSync(filePath)) {
      try { existing = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (_) { existing = null; }
    }
    if (!existing && !isSqliteOnlyMode() && sqliteManifestBridge && typeof sqliteManifestBridge.listWaveManifests === 'function') {
      try {
        const sqlList = sqliteManifestBridge.listWaveManifests(workspaceRoot, { laneId });
        if (sqlList && sqlList.ok && Array.isArray(sqlList.manifests)) {
          existing = sqlList.manifests.find(w => w && Number(w.wave_num) === waveNum) || null;
        }
      } catch (_) {}
    }
    const reqNonce = (manifestOrMeta && manifestOrMeta.plan_nonce) || srcManifest.plan_nonce || null;
    const sameArchivePlan = existing && (!reqNonce || !existing.plan_nonce || existing.plan_nonce === reqNonce);
    const existingWsNorm = existing && existing.workspace_root
      ? path.resolve(existing.workspace_root).toLowerCase().replace(/\\/g, '/')
      : null;
    const targetWsNorm = path.resolve(workspaceRoot || '.').toLowerCase().replace(/\\/g, '/');
    const sameWaveArchive = Boolean(
      existing &&
      (!existing.wave_num || Number(existing.wave_num) === waveNum) &&
      (!existingWsNorm || existingWsNorm === targetWsNorm)
    );
    const baseSrc = (srcManifest && (!srcManifest.wave_num || Number(srcManifest.wave_num) === waveNum))
      ? srcManifest
      : {};
    const merged = {
      ...(sameArchivePlan ? existing : {}),
      ...baseSrc,
      ...(manifestOrMeta && typeof manifestOrMeta === 'object' ? manifestOrMeta : {})
    };
    delete merged.manifest;
    merged.mutated_files = normalizeMutatedFilesList(
      sameWaveArchive ? existing.mutated_files : [],
      baseSrc.mutated_files,
      manifestOrMeta && manifestOrMeta.mutated_files
    );
    merged.version = SERVER_VERSION;
    merged.lane_id = laneId;
    merged.workspace_root = path.resolve(workspaceRoot);
    merged.wave_num = waveNum;
    merged.conversation_id = (manifestOrMeta && manifestOrMeta.conversation_id) || baseSrc.conversation_id || (sameArchivePlan && existing && existing.conversation_id) || null;
    merged.xplan_verdict = (manifestOrMeta && manifestOrMeta.xplan_verdict) || baseSrc.xplan_verdict || (sameArchivePlan && existing && existing.xplan_verdict) || null;
    merged.archived_at = new Date().toISOString();

    let sqliteOk = false;
    let sqlitePath = '';
    if (sqliteManifestBridge && typeof sqliteManifestBridge.saveWaveManifest === 'function') {
      try {
        const sqlSave = sqliteManifestBridge.saveWaveManifest(workspaceRoot, merged, { laneId });
        if (sqlSave && sqlSave.ok) {
          sqliteOk = true;
          sqlitePath = String(sqlSave.path || `sqlite://wave_manifests/${computeLanePartitionKey(workspaceRoot, laneId)}/wave-${waveNum}`);
        }
      } catch (_) {}
    }
    if (sqliteOk && isSqliteOnlyMode()) {
      return sqlitePath;
    }

    if (!filePath) return sqlitePath || '';
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
    return filePath;
  } catch (_) {
    return '';
  }
}

function listWaveManifests(workspaceRoot, opts = {}) {
  const laneId = resolveLaneOptLocal(opts);
  const dir = getWaveManifestDir(workspaceRoot, laneId);
  if (isSqliteOnlyMode() && sqliteManifestBridge && typeof sqliteManifestBridge.listWaveManifests === 'function') {
    try {
      const sqlList = sqliteManifestBridge.listWaveManifests(workspaceRoot, { laneId });
      if (sqlList && sqlList.ok && Array.isArray(sqlList.manifests)) {
        if (sqlList.manifests.length > 0 || !dir || !fs.existsSync(dir)) {
          return sqlList.manifests;
        }
      }
    } catch (_) {}
  }
  if (!dir || !fs.existsSync(dir)) {
    if (sqliteManifestBridge && typeof sqliteManifestBridge.listWaveManifests === 'function') {
      try {
        const sqlList = sqliteManifestBridge.listWaveManifests(workspaceRoot, { laneId });
        if (sqlList && sqlList.ok && Array.isArray(sqlList.manifests)) {
          return sqlList.manifests;
        }
      } catch (_) {}
    }
    return [];
  }
  const out = [];
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !/^wave-\d+\.json$/i.test(ent.name)) continue;
      const full = path.join(dir, ent.name);
      try {
        const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          out.push({ ...parsed, path: full });
        }
      } catch (_) {}
    }
  } catch (_) {}
  if (out.length === 0 && sqliteManifestBridge && typeof sqliteManifestBridge.listWaveManifests === 'function') {
    try {
      const sqlList = sqliteManifestBridge.listWaveManifests(workspaceRoot, { laneId });
      if (sqlList && sqlList.ok && Array.isArray(sqlList.manifests) && sqlList.manifests.length > 0) {
        return sqlList.manifests;
      }
    } catch (_) {}
  }
  return out.sort((a, b) => (Number(a.wave_num) || 0) - (Number(b.wave_num) || 0));
}

function syncWaveProgramState(state, opts = {}) {
  if (!state || typeof state !== 'object') return null;
  if (!state.wave_program || typeof state.wave_program !== 'object') {
    state.wave_program = { active_wave: 1, waves: [], updated_at: new Date().toISOString() };
  }
  const wp = state.wave_program;
  if (!Array.isArray(wp.waves)) wp.waves = [];
  const byWave = new Map();
  for (const w of wp.waves) {
    if (!w || !Number.isFinite(Number(w.wave_num))) continue;
    const n = Math.max(1, parseInt(w.wave_num, 10));
    byWave.set(n, { ...w, wave_num: n });
  }

  const upsertWave = (waveNum, patch = {}) => {
    const n = Math.max(1, parseInt(waveNum, 10) || 1);
    const prev = byWave.get(n) || {
      wave_num: n,
      label: `Wave ${n}`,
      status: 'PENDING',
      remediation_pass_count: 0,
      plan_path: null,
      plan_nonce: null,
      conversation_id: null,
      mutated_files: []
    };
    const next = { ...prev };
    if (patch.label && String(patch.label).trim()) next.label = String(patch.label).trim();
    if (patch.status && String(patch.status).trim()) next.status = String(patch.status).trim().toUpperCase();
    if (patch.plan_path) next.plan_path = patch.plan_path;
    if (patch.plan_nonce) next.plan_nonce = patch.plan_nonce;
    if (patch.conversation_id) next.conversation_id = patch.conversation_id;
    if (Array.isArray(patch.mutated_files)) {
      const seenF = new Set((next.mutated_files || []).map(f => String(f).toLowerCase()));
      const mergedF = [...(next.mutated_files || [])];
      for (const f of patch.mutated_files) {
        const s = String(f || '').trim().replace(/\\/g, '/');
        if (s && !seenF.has(s.toLowerCase())) {
          seenF.add(s.toLowerCase());
          mergedF.push(s);
        }
      }
      next.mutated_files = mergedF;
    }
    if (patch.incrementRemediation) {
      next.remediation_pass_count = (Number(prev.remediation_pass_count) || 0) + 1;
    } else if (Number.isFinite(Number(patch.remediation_pass_count))) {
      next.remediation_pass_count = Number(patch.remediation_pass_count);
    }
    next.updated_at = new Date().toISOString();
    byWave.set(n, next);
    return next;
  };

  const parseWaveQueueSpec = (rawSpec) => {
    if (!rawSpec) return;
    if (!Array.isArray(rawSpec) && typeof rawSpec === 'object' && Array.isArray(rawSpec.waves)) {
      rawSpec = rawSpec.waves;
    }
    if (typeof rawSpec === 'string') {
      const headerMatch = rawSpec.match(/\[WAVE_PROGRAM\s*:\s*([^\]]+)\]/i);
      const body = headerMatch ? headerMatch[1] : rawSpec;
      const parts = body.split(/\s*\|\s*(?=W\d+\s*[=:])/i);
      for (const part of parts) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const eqMatch = trimmed.match(/^W(\d+)\s*=\s*([A-Z_]+)\s*(?:\((.*)\))?$/i);
        if (eqMatch) {
          upsertWave(eqMatch[1], {
            status: eqMatch[2],
            label: (eqMatch[3] || '').trim() || undefined
          });
          continue;
        }
        const colonMatch = trimmed.match(/^(?:W|Wave\s*)(\d+)\s*[:\-]\s*(.+)$/i);
        if (colonMatch) {
          upsertWave(colonMatch[1], { label: colonMatch[2].trim() });
        }
      }
      return;
    }
    if (Array.isArray(rawSpec)) {
      for (let i = 0; i < rawSpec.length; i++) {
        const item = rawSpec[i];
        if (typeof item === 'string') {
          const mEq = item.trim().match(/^W(\d+)\s*=\s*([A-Z_]+)\s*(?:\((.*)\))?$/i);
          if (mEq) {
            upsertWave(mEq[1], { status: mEq[2], label: (mEq[3] || '').trim() || undefined });
          } else {
            const mCol = item.trim().match(/^(?:W|Wave\s*)(\d+)\s*[:\-]\s*(.+)$/i);
            if (mCol) {
              upsertWave(mCol[1], { label: mCol[2].trim() });
            } else if (item.trim()) {
              upsertWave(i + 1, { label: item.trim() });
            }
          }
        } else if (item && typeof item === 'object') {
          const wn = item.wave_num ?? item.waveNum ?? (i + 1);
          upsertWave(wn, {
            label: item.label || item.feature || item.title,
            status: item.status,
            remediation_pass_count: item.remediation_pass_count
          });
        }
      }
    }
  };

  if (opts.planContent) {
    const wpMatch = String(opts.planContent).match(/\[WAVE_PROGRAM\s*:\s*([^\]]+)\]/i);
    if (wpMatch) parseWaveQueueSpec(wpMatch[0]);
  }
  const qSpec = opts.waveQueue !== undefined ? opts.waveQueue : opts.wave_queue;
  if (qSpec !== undefined && qSpec !== null) parseWaveQueueSpec(qSpec);

  const explicitWaveNum = (opts.waveNum !== undefined && opts.waveNum !== null)
    ? opts.waveNum
    : (opts.wave_num !== undefined && opts.wave_num !== null ? opts.wave_num : null);
  const targetWave = explicitWaveNum !== null
    ? Math.max(1, parseInt(explicitWaveNum, 10) || 1)
    : (wp.active_wave || 1);

  if (explicitWaveNum !== null || opts.status || opts.incrementRemediation || opts.feature || opts.planPath || opts.planNonce || opts.conversationId || opts.mutatedFiles) {
    upsertWave(targetWave, {
      label: opts.feature,
      status: opts.status,
      plan_path: opts.planPath,
      plan_nonce: opts.planNonce,
      conversation_id: opts.conversationId,
      mutated_files: opts.mutatedFiles,
      incrementRemediation: Boolean(opts.incrementRemediation)
    });
  }

  const waves = Array.from(byWave.values()).sort((a, b) => a.wave_num - b.wave_num);
  let activeWave = explicitWaveNum !== null ? targetWave : (wp.active_wave || 1);
  if (String(opts.status || '').toUpperCase() === 'XPLAN_PASSED') {
    const nextPending = waves.find(w => w.wave_num > targetWave && w.status === 'PENDING');
    if (nextPending) {
      activeWave = nextPending.wave_num;
    }
  } else if (!explicitWaveNum && waves.length > 0) {
    const inFlight = waves.find(w => w.status === 'ACTIVE' || w.status === 'REMEDIATING' || w.status === 'EXECUTED_UNAUDITED');
    const firstPending = waves.find(w => w.status === 'PENDING');
    if (inFlight) activeWave = inFlight.wave_num;
    else if (firstPending) activeWave = firstPending.wave_num;
  }

  wp.active_wave = activeWave;
  wp.waves = waves;
  wp.updated_at = new Date().toISOString();
  return wp;
}

function formatWaveQueueAnir(waveProgram) {
  if (!waveProgram || !Array.isArray(waveProgram.waves) || waveProgram.waves.length === 0) return '';
  const items = waveProgram.waves.map(w => {
    const label = String(w.label || `Wave ${w.wave_num}`).replace(/[\[\]|]/g, ' ').trim();
    const shortLabel = label.length > 48 ? `${label.slice(0, 45)}...` : label;
    const passTag = (Number(w.remediation_pass_count) || 0) > 0 ? `,pass=${w.remediation_pass_count}` : '';
    return `W${w.wave_num}=${w.status || 'PENDING'}(${shortLabel}${passTag})`;
  });
  return `[WAVE_QUEUE: active=W${waveProgram.active_wave || 1} | ${items.join(' | ')}]`;
}

module.exports = {
  SERVER_VERSION,
  USER_HOME,
  PLANNING_GUARD_HOME_DIR,
  WORKSPACE_STATES_DIR,
  MANIFESTS_DIR,
  RUNNERS_DIR,
  WAVE_MANIFESTS_DIR,
  ACTIVE_STATUS_FILE,
  DEFECT_LEDGER_FILE,
  PLANS_DB_FILE,
  RECEIPTS_FILE,
  AWAITING_APPROVAL_GUARD_TTL_MS,
  PATCH_SLICE_MAX_LINES,
  MAX_AMENDMENTS_PER_SPRINT,
  MAX_AMENDED_FILES_PER_SPRINT,
  CONTEXT_RADAR_WARN_BYTES,
  CONTEXT_RADAR_PAUSE_BYTES,
  BLUEPRINT_WARN_BYTES,
  BLUEPRINT_WARN_STEPS,
  NEXT_STEP_CONTEXT_MAX_BYTES,
  NEXT_STEP_CONTEXT_MAX_LINES,
  SYNTHETIC_HOOK_REGEX,
  ANIR_PLAN_VERSION,
  ANIR_PLAN_HEADER_REGEX,
  CPLAN_COMMAND_REGEX,
  EXPLICIT_NEON_PROFILE_REGEX,
  QUICK_FIX_LEADING_FLAG_REGEX,
  QUICK_FIX_EXPLICIT_FLAG_REGEX,
  QUICK_FIX_NATURAL_FIX_REGEX,
  QUICK_FIX_TRAILING_CLI_LINE_REGEX,
  QUICK_FIX_QUESTION_MARK_REGEX,
  QUICK_FIX_PLAN_CMD_REGEX,
  QUICK_FIX_DESTRUCTIVE_REGEX,
  QUICK_FIX_COMMIT_ACTION_REGEX,
  QUICK_FIX_GIST_APPLY_REGEX,
  QUICK_FIX_USER_COMMIT_INTENT_REGEX,
  QUICK_FIX_USER_SYNC_INTENT_REGEX,
  QUICK_FIX_MAX_SOURCE_FILES,
  QUICK_FIX_MINIFIED_FILE_REGEX,
  BLOAT_THRESHOLD_BYTES,
  STAGE1_READ_SENTRY_LIMIT,
  NEON_SNIPER_TURN_LIMIT,
  HEAVY_HYDROGEN_UPSHIFT_BYTES,
  DB_ERROR_SIGNATURE_REGEX,
  MODEL_TIER_DROPDOWN_MAP,
  isSyntheticTestWorkspace,
  getStepBackupDir,
  clearWorkspaceBackups,
  extractStepTargetRelPaths,
  backupStepTargetFiles,
  hasStepBackup,
  restoreStepTargetFiles,
  SINGLE_STEP_REGEX,
  BOUNDED_SPRINT_REGEX,
  BATCH_REGEX,
  UNVERIFIED_PLACEBO_REGEX,
  normaliseConfirmationCommand,
  RESOLVED_BRAIN_DIR,
  resolveActiveTranscriptPath,
  sleepSharedBuf,
  sleepMsNonSpinning,
  treeHashCache,
  fileSha256Cache,
  registerFileHashCacheBackend,
  invalidateTreeHashCache,
  readVcsStatusRaw,
  extractModifiedTestFilesFromStatus,
  getSanitisedTreeHash,
  PROSE_TEST_CLAIM_REGEX,
  computeReceiptSignature,
  verifyReceiptSignature,
  snapshotStepTargetFiles,
  verifyStepTargetDeltas,
  workspaceCache,
  normaliseStepNumber,
  normaliseStepsArray,
  findVcsRootUpwards,
  isIdeBinaryDirectory,
  resolveDefaultWorkspaceRoot,
  resolveWorkspaceStateFile,
  getWorkspaceEntry,
  isSqliteOnlyMode,
  registerSqliteStateLoader,
  registerSqliteStateSaver,
  registerSqliteManifestBridge,
  registerSqliteSnapshotBridge,
  registerSqliteLaneResolver,
  registerSqliteLaneUpserter,
  normalizeLaneId,
  computeLanePartitionKey,
  computeWorkspaceHash,
  computeLaneScopedWorkingTreeHash,
  saveWorkspaceState,
  harvestBlastRadiusFiles,
  syncPlanMarkdownStep,
  resolvePlanDiskPath,
  snapshotRootEntries,
  checkNewRootPollution,
  auditTestDiffIntegrity,
  snapshotWorkspaceCodeStatus,
  resolveCompanionBundleSiblings,
  resolvePackageCompanionFiles,
  checkStepScopeBoundaryFence,
  detectUnversionedRootFiles,
  detectNewShellDebrisRootFiles,
  getSprintManifestPath,
  readSprintManifest,
  writeSprintManifest,
  initSprintManifest,
  evaluateXplanGate,
  getWorkspaceRunnerDir,
  listWorkspaceRunners,
  getWaveManifestDir,
  archiveWaveManifest,
  listWaveManifests,
  syncWaveProgramState,
  formatWaveQueueAnir,
  NEON_CONTEXT_RADAR_WARN_BYTES
};
