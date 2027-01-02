/**
 * planning-guard v7.0.1 - L0 Step Backups, Snapshots & Delta Verifier (pg_state_backups.js)
 * Architecture: Flat 185-File Acyclic DAG (L0: Node builtins + pg_state_constants + pg_state_bridges)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  PLANNING_GUARD_HOME_DIR,
  tryResolveCanonicalPath,
  isPathStrictlyInsideRoot
} = require('./pg_state_constants');
const {
  getSqliteBridges,
  isSqliteOnlyMode,
  computeLanePartitionKey,
  resolveLaneOptLocal
} = require('./pg_state_bridges');

function resolveInsideWorkspaceCanonical(rawPath, workspaceRoot) {
  if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0') || !workspaceRoot) return null;
  const canonWs = tryResolveCanonicalPath(workspaceRoot);
  if (!canonWs.ok) return null;
  const rawAbs = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(workspaceRoot, rawPath);
  const canonTarget = tryResolveCanonicalPath(rawAbs);
  if (!canonTarget.ok) return null;
  return isPathStrictlyInsideRoot(canonTarget.value, canonWs.value) ? canonTarget.value : null;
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
  const sqliteSnapshotBridge = getSqliteBridges().snapshotBridge;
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
    } catch (sqlErr) {
      void sqlErr;
    }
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
      const canonTarget = resolveInsideWorkspaceCanonical(relFile, workspaceRoot);
      if (!canonTarget) continue;
      if (fs.existsSync(canonTarget) && fs.statSync(canonTarget).isFile()) {
        const bakName = `file_${i}.bak`;
        fs.copyFileSync(canonTarget, path.join(filesDir, bakName));
        entries.push({ relFile, fullPath: canonTarget, existed: true, backupName: bakName });
      } else {
        entries.push({ relFile, fullPath: canonTarget, existed: false, backupName: null });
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
  const sqliteSnapshotBridge = getSqliteBridges().snapshotBridge;
  if (isSqliteOnlyMode() && sqliteSnapshotBridge && typeof sqliteSnapshotBridge.hasBackup === 'function') {
    try {
      if (sqliteSnapshotBridge.hasBackup(workspaceRoot, stepNum, { ...opts, laneId })) return true;
    } catch (sqlErr) {
      void sqlErr;
    }
  }
  const backupDir = getStepBackupDir(workspaceRoot, stepNum, laneId);
  return Boolean(backupDir && fs.existsSync(path.join(backupDir, 'manifest.json')));
}

function restoreStepTargetFiles(workspaceRoot, stepNum, opts = {}) {
  const laneId = resolveLaneOptLocal(opts);
  const sqliteSnapshotBridge = getSqliteBridges().snapshotBridge;
  if (isSqliteOnlyMode() && sqliteSnapshotBridge && typeof sqliteSnapshotBridge.restore === 'function') {
    try {
      const sqlRes = sqliteSnapshotBridge.restore(workspaceRoot, stepNum, { ...opts, laneId });
      if (sqlRes && (sqlRes.ok === false || sqlRes.hasSnapshots)) {
        return sqlRes;
      }
    } catch (sqlErr) {
      void sqlErr;
    }
  }
  const backupDir = getStepBackupDir(workspaceRoot, stepNum, laneId);
  const manifestPath = backupDir ? path.join(backupDir, 'manifest.json') : '';
  if (!manifestPath || !fs.existsSync(manifestPath)) {
    return { ok: true, restored: [], removed: [], skipped: true };
  }
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const restored = [];
    const removed = [];
    const canonBackupDir = tryResolveCanonicalPath(backupDir);
    for (const item of (manifest.entries || [])) {
      const rawTarget = item && (item.relFile || item.fullPath);
      const canonTarget = resolveInsideWorkspaceCanonical(rawTarget, workspaceRoot);
      if (!canonTarget) continue;
      if (item.existed && item.backupName) {
        if (typeof item.backupName !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(item.backupName) || item.backupName.includes('..')) continue;
        const srcBakRes = tryResolveCanonicalPath(path.join(backupDir, 'files', item.backupName));
        if (!srcBakRes.ok || !canonBackupDir.ok || !isPathStrictlyInsideRoot(srcBakRes.value, canonBackupDir.value)) continue;
        if (fs.existsSync(srcBakRes.value)) {
          fs.mkdirSync(path.dirname(canonTarget), { recursive: true });
          fs.copyFileSync(srcBakRes.value, canonTarget);
          restored.push(item.relFile || canonTarget);
        }
      } else if (!item.existed && fs.existsSync(canonTarget)) {
        try {
          fs.unlinkSync(canonTarget);
          removed.push(item.relFile || canonTarget);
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

function snapshotStepTargetFiles(workspaceRoot, stepOps = []) {
  const snap = {};
  if (!workspaceRoot || !fs.existsSync(workspaceRoot) || !Array.isArray(stepOps)) return snap;
  const wsAbs = path.resolve(workspaceRoot);
  const MAX_BASELINE_TEXT_BYTES = 512 * 1024;
  const opLineRx = /^\[OP_[0-9]+(?:\.[0-9a-z_-]+)*:\s*(EDIT|WRITE)(?::|\s+)((?:[A-Za-z]:)?[^:\]|]+)/i;
  for (const item of stepOps) {
    const m = String(item || '').match(opLineRx);
    if (!m) continue;
    const verb = m[1].toUpperCase();
    const rawTarget = m[2].replace(/\s+#L\d+(?:-L?\d+)?.*$/i, '').trim().replace(/^['"`]+|['"`]+$/g, '').trim();
    if (!rawTarget) continue;
    const isAbsTarget = path.isAbsolute(rawTarget) || /^[A-Za-z]:(?:[\\/]|$)/.test(rawTarget);
    const fullPath = resolveInsideWorkspaceCanonical(rawTarget, wsAbs);
    if (!fullPath) continue;
    const canonWs = tryResolveCanonicalPath(wsAbs);
    if (!canonWs.ok) continue;
    const relFromWs = path.relative(canonWs.value, fullPath);
    const snapKey = isAbsTarget ? relFromWs.replace(/\\/g, '/') : rawTarget;
    try {
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        const buf = fs.readFileSync(fullPath);
        const digest = crypto.createHash('sha256').update(buf).digest('hex').substring(0, 16);
        const hasBom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
        const entry = { verb, existed: true, sha256: digest, hasBom };
        if (buf.length <= MAX_BASELINE_TEXT_BYTES) {
          let text = buf.toString('utf8');
          if (hasBom && text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
          entry.baselineText = text;
        }
        snap[snapKey] = entry;
      } else if (verb === 'WRITE' && fs.existsSync(path.dirname(fullPath))) {
        snap[snapKey] = { verb, existed: false, sha256: null, hasBom: false };
      }
    } catch (statErr) {
      void statErr;
    }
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
    } catch (statErr) {
      void statErr;
    }
  }
  return unchanged;
}

function splitDiffLines(text) {
  const norm = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!norm) return [];
  return (norm.endsWith('\n') ? norm.slice(0, -1) : norm).split('\n');
}

function computeLineDiffCount(oldText, newText) {
  const a = splitDiffLines(oldText);
  const b = splitDiffLines(newText);
  let start = 0;
  const minLen = Math.min(a.length, b.length);
  while (start < minLen && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }
  const remOld = Math.max(0, endA - start + 1);
  const remNew = Math.max(0, endB - start + 1);
  if (remOld === 0 || remNew === 0) return remOld + remNew;
  if (remOld * remNew > 250000) return remOld + remNew;
  let prev = new Int32Array(remNew + 1);
  let curr = new Int32Array(remNew + 1);
  for (let i = 1; i <= remOld; i++) {
    const ai = a[start + i - 1];
    curr[0] = 0;
    for (let j = 1; j <= remNew; j++) {
      if (ai === b[start + j - 1]) curr[j] = prev[j - 1] + 1;
      else curr[j] = prev[j] >= curr[j - 1] ? prev[j] : curr[j - 1];
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  const lcs = prev[remNew];
  return (remOld - lcs) + (remNew - lcs);
}

function computeStepChangedLines(workspaceRoot, stepFileBaselines, batchSteps, mutatedFiles) {
  if (!Array.isArray(mutatedFiles) || mutatedFiles.length === 0) return 0;
  if (!workspaceRoot || !stepFileBaselines || typeof stepFileBaselines !== 'object') return -1;
  const MAX_BASELINE_TEXT_BYTES = 512 * 1024;
  const normKey = (p) => String(p || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  const sortedSteps = (Array.isArray(batchSteps) ? batchSteps : [])
    .map(n => Number(n))
    .filter(n => Number.isFinite(n))
    .sort((x, y) => x - y);
  const baselineMap = new Map();
  for (const sNum of sortedSteps) {
    const bucket = stepFileBaselines[sNum] || stepFileBaselines[String(sNum)];
    if (!bucket || typeof bucket !== 'object') continue;
    for (const [k, entry] of Object.entries(bucket)) {
      const nk = normKey(k);
      if (nk && !baselineMap.has(nk)) baselineMap.set(nk, entry);
    }
  }
  let total = 0;
  for (const relFile of mutatedFiles) {
    const baseline = baselineMap.get(normKey(relFile));
    if (!baseline || typeof baseline !== 'object') return -1;
    const fullPath = path.isAbsolute(relFile) ? path.resolve(relFile) : path.resolve(workspaceRoot, relFile);
    try {
      let oldText = '';
      if (baseline.existed) {
        if (typeof baseline.baselineText !== 'string') return -1;
        oldText = baseline.baselineText;
      }
      let newText = '';
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        const buf = fs.readFileSync(fullPath);
        if (buf.length > MAX_BASELINE_TEXT_BYTES) return -1;
        const hasBom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
        newText = buf.toString('utf8');
        if (hasBom && newText.charCodeAt(0) === 0xFEFF) newText = newText.slice(1);
      } else if (!baseline.existed) {
        continue;
      }
      total += computeLineDiffCount(oldText, newText);
    } catch (err) {
      void err;
      return -1;
    }
  }
  return total;
}

module.exports = {
  getStepBackupDir,
  clearWorkspaceBackups,
  extractStepTargetRelPaths,
  backupStepTargetFiles,
  hasStepBackup,
  restoreStepTargetFiles,
  snapshotStepTargetFiles,
  verifyStepTargetDeltas,
  computeStepChangedLines
};
