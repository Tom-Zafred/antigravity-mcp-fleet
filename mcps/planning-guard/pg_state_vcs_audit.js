/**
 * planning-guard v7.0.1 - L0 VCS Status, Debris & Test-Diff Audit (pg_state_vcs_audit.js)
 * Architecture: Flat 185-File Acyclic DAG (L0: Node builtins + bridges + workspace_paths + hash_cache)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { isSyntheticTestWorkspace } = require('./pg_state_bridges');
const { findVcsRootUpwards } = require('./pg_state_workspace_paths');
const {
  getCachedVcsRawStatus,
  hydrateFileHashCacheForWorkspace,
  persistFileHashCacheEntries,
  computeCachedFileSha256
} = require('./pg_state_hash_cache');

const TEST_FILE_PATH_RX = /(?:^|[\\/])(?:tests?|__tests__|spec)[\\/]|(?:verify|test_[^\\/]*|[^\\/]*[._-](?:test|spec))\.(?:js|ts|py|cs)$/i;
const CODE_FILE_RX = /\.(?:js|ts|cs|sql|py|json)$/i;
const IGNORED_TEST_OR_SCRATCH_RX = /(?:^|[\\\/])(?:scratch|temp|_tmp_|_git_diff_test_|_parent_git_repo_|__[^\\\/]+__|\.system_generated|\.gemini|node_modules)(?:[\\\/]|$)/i;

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
  } catch (err) {
    void err;
    return null;
  }
}

function extractModifiedTestFilesFromStatus(vcsStatusObj) {
  if (!vcsStatusObj || typeof vcsStatusObj.rawStatus !== 'string') return null;
  const out = [];
  for (const rawLine of vcsStatusObj.rawStatus.split(/\r?\n/)) {
    if (!rawLine || !rawLine.trim()) continue;
    if (vcsStatusObj.isSvn ? /^\?\s+/.test(rawLine) : /^\?\?\s+/.test(rawLine)) continue;
    const rel = vcsStatusObj.isSvn
      ? rawLine.slice(8).trim()
      : rawLine.slice(3).trim().replace(/^.*->\s*/, '');
    if (!rel || !TEST_FILE_PATH_RX.test(rel)) continue;
    out.push(rel);
  }
  return Array.from(new Set(out));
}

function snapshotRootEntries(workspaceRoot) {
  if (!workspaceRoot || !fs.existsSync(workspaceRoot)) return [];
  try {
    return fs.readdirSync(workspaceRoot).sort();
  } catch (err) {
    void err;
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
  const opLineRx = /^\[OP_[0-9]+(?:\.[0-9a-z_-]+)*:(?:EDIT|WRITE|CREATE):((?:[A-Za-z]:)?[^:\]]+)/i;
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
  } catch (err) {
    void err;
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

function stripDiffStringsAndComments(txt) {
  const s = String(txt || '');
  const hashTok = (tok) => `"__S_${crypto.createHash('sha1').update(tok).digest('hex').slice(0, 8)}__"`;
  const rxKw = /^(?:return|case|throw|in|of|typeof|void|delete|new|else|do|yield|await|export|default)$/;
  const rxChars = '=(,[:;!&|?{}~^+-*%<>';
  let out = '', prev = '', i = 0;
  while (i < s.length) {
    const c = s[i], n = s[i + 1];
    if (c === '/' && n === '/') { while (i < s.length && s[i] !== '\n') i++; continue; }
    if (c === '/' && n === '*') { const end = s.indexOf('*/', i + 2); i = end === -1 ? s.length : end + 2; continue; }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1, closed = false;
      while (j < s.length) { if (s[j] === '\\') { j += 2; continue; } if (s[j] === c) { closed = true; j++; break; } j++; }
      if (closed) { out += hashTok(s.slice(i, j)); prev = 'V'; i = j; continue; }
      out += c; prev = c; i++; continue;
    }
    if (c === '/' && (prev === '' || rxChars.includes(prev) || rxKw.test(prev))) {
      let j = i + 1, inCls = false, closed = false;
      while (j < s.length && s[j] !== '\n' && s[j] !== '\r') {
        if (s[j] === '\\') { if (s[j + 1] === '\n' || s[j + 1] === '\r') break; j += 2; continue; }
        if (s[j] === '[') inCls = true; else if (s[j] === ']') inCls = false;
        else if (s[j] === '/' && !inCls) { closed = true; j++; break; }
        j++;
      }
      if (closed) { while (j < s.length && /[a-zA-Z]/.test(s[j])) j++; out += hashTok(s.slice(i, j)); prev = 'V'; i = j; continue; }
    }
    if (/[A-Za-z_$]/.test(c)) { let j = i + 1; while (j < s.length && /[A-Za-z0-9_$]/.test(s[j])) j++; prev = s.slice(i, j); out += prev; i = j; continue; }
    out += c; if (!/\s/.test(c)) prev = c; i++;
  }
  return out;
}

function parseTestDiffBuckets(diffText) {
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
    if (!currentFile || !TEST_FILE_PATH_RX.test(currentFile)) continue;
    if (!perFile.has(currentFile)) perFile.set(currentFile, { added: [], removed: [] });
    if (line.startsWith('+') && !line.startsWith('+++')) {
      perFile.get(currentFile).added.push(line.slice(1));
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      perFile.get(currentFile).removed.push(line.slice(1));
    }
  }
  return perFile;
}

function inspectTestDiffBucket(file, bucket, flags, details) {
  const addedCode = stripDiffStringsAndComments(bucket.added.join('\n'));
  const removedCode = stripDiffStringsAndComments(bucket.removed.join('\n'));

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
      } catch (headErr) {
        void headErr;
        diffText = execFileSync('git', scopedFiles ? ['diff', '--', ...scopedFiles] : ['diff'], execOpts).toString() + '\n' +
          execFileSync('git', scopedFiles ? ['diff', '--cached', '--', ...scopedFiles] : ['diff', '--cached'], execOpts).toString();
      }
    }
  } catch (diffErr) {
    void diffErr;
    return { ok: true, flags: [], details: [] };
  }
  if (!diffText || !diffText.trim()) return { ok: true, flags: [], details: [] };

  const perFile = parseTestDiffBuckets(diffText);
  const flags = new Set();
  const details = [];
  for (const [file, bucket] of perFile.entries()) {
    inspectTestDiffBucket(file, bucket, flags, details);
  }
  return { ok: flags.size === 0, flags: Array.from(flags), details };
}

function snapshotVcsCodeFiles(scanRoot, precomputedVcsStatus) {
  const isSvn = fs.existsSync(path.join(scanRoot, '.svn'));
  const execOpts = { cwd: scanRoot, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 10 * 1024 * 1024, timeout: 5000, windowsHide: true };
  const rawStatus = (precomputedVcsStatus && precomputedVcsStatus.root && path.resolve(precomputedVcsStatus.root).toLowerCase() === path.resolve(scanRoot).toLowerCase() && typeof precomputedVcsStatus.rawStatus === 'string')
    ? precomputedVcsStatus.rawStatus
    : (isSvn
      ? execFileSync('svn', ['status'], execOpts).toString()
      : execFileSync('git', ['status', '--porcelain'], execOpts).toString());
  hydrateFileHashCacheForWorkspace(scanRoot);
  const files = {};
  const dirtyEntries = [];
  const addedFiles = {};
  for (const rawLine of rawStatus.split(/\r?\n/)) {
    if (!rawLine || !rawLine.trim()) continue;
    if (isSvn ? /^\?\s+/.test(rawLine) : /^\?\?\s+/.test(rawLine)) continue;
    const rel = isSvn
      ? rawLine.slice(8).trim()
      : rawLine.slice(3).trim().replace(/^.*->\s*/, '');
    if (!rel || !CODE_FILE_RX.test(rel) || IGNORED_TEST_OR_SCRATCH_RX.test(rel)) continue;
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
}

function snapshotShallowFsCodeFiles(workspaceRoot) {
  const files = {};
  const walkShallow = (dir, depth) => {
    if (depth > 4) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (rdErr) { void rdErr; return; }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      const relFromWs = path.relative(workspaceRoot, full);
      if (IGNORED_TEST_OR_SCRATCH_RX.test(relFromWs)) continue;
      if (ent.isDirectory()) {
        if (fs.existsSync(path.join(full, '.git')) || fs.existsSync(path.join(full, '.svn'))) continue;
        walkShallow(full, depth + 1);
      } else if (ent.isFile() && CODE_FILE_RX.test(ent.name)) {
        const key = path.resolve(full).replace(/\\/g, '/').toLowerCase();
        files[key] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex').substring(0, 16);
      }
    }
  };
  walkShallow(workspaceRoot, 0);
  return { mode: 'fs', scanRoot: path.resolve(workspaceRoot).replace(/\\/g, '/').toLowerCase(), files };
}

function snapshotWorkspaceCodeStatus(workspaceRoot, precomputedVcsStatus = null) {
  const empty = { mode: 'none', scanRoot: '', files: {} };
  if (!workspaceRoot || !fs.existsSync(workspaceRoot)) return empty;
  const isSynth = isSyntheticTestWorkspace(workspaceRoot);
  const directSvn = fs.existsSync(path.join(workspaceRoot, '.svn'));
  const directGit = fs.existsSync(path.join(workspaceRoot, '.git'));
  const scanRoot = isSynth
    ? ((directSvn || directGit) ? path.resolve(workspaceRoot) : null)
    : (findVcsRootUpwards(workspaceRoot) || path.resolve(workspaceRoot));

  if (scanRoot && (fs.existsSync(path.join(scanRoot, '.svn')) || fs.existsSync(path.join(scanRoot, '.git')))) {
    try {
      return snapshotVcsCodeFiles(scanRoot, precomputedVcsStatus);
    } catch (vcsErr) {
      void vcsErr;
    }
  }
  return snapshotShallowFsCodeFiles(workspaceRoot);
}

function detectUnversionedRootFiles(workspaceRoot) {
  if (!workspaceRoot || !fs.existsSync(workspaceRoot) || isSyntheticTestWorkspace(workspaceRoot)) return [];
  const vcsRoot = findVcsRootUpwards(workspaceRoot) || workspaceRoot;
  const execOpts = { cwd: vcsRoot, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 4 * 1024 * 1024, timeout: 3000, windowsHide: true };
  const found = [];
  const collectMatches = (out, rx) => {
    for (const ln of String(out || '').split(/\r?\n/)) {
      const m = ln.match(rx);
      if (m) {
        const name = m[1].trim();
        const full = path.join(vcsRoot, name);
        if (fs.existsSync(full) && fs.statSync(full).isFile()) found.push(name);
      }
    }
  };
  try {
    const cachedVcs = getCachedVcsRawStatus(vcsRoot);
    if (fs.existsSync(path.join(vcsRoot, '.svn'))) {
      const out = (cachedVcs && cachedVcs.isSvn)
        ? cachedVcs.rawStatus
        : execFileSync('svn', ['status', '--depth', 'immediates'], execOpts).toString();
      collectMatches(out, /^\?\s+([^\r\n\\\/]+)$/);
    } else if (fs.existsSync(path.join(vcsRoot, '.git'))) {
      const out = (cachedVcs && cachedVcs.isGit)
        ? cachedVcs.rawStatus
        : execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], execOpts).toString();
      collectMatches(out, /^\?\?\s+([^\r\n\\\/]+)$/);
    }
  } catch (statusErr) {
    void statusErr;
  }
  return found.sort();
}

module.exports = {
  readVcsStatusRaw,
  extractModifiedTestFilesFromStatus,
  snapshotRootEntries,
  detectNewShellDebrisRootFiles,
  checkNewRootPollution,
  stripDiffStringsAndComments,
  auditTestDiffIntegrity,
  snapshotWorkspaceCodeStatus,
  detectUnversionedRootFiles
};
