/**
 * planning-guard v7.0.1 - L0 Tree & File SHA-256 Hash Cache (pg_state_hash_cache.js)
 * Architecture: Flat 185-File Acyclic DAG (L0: Node builtins + pg_state_constants + pg_state_workspace_paths)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { ROOT_SENSITIVE_CONFIG_REGEX, ROOT_MANIFEST_LOCKFILE_REGEX } = require('./pg_state_constants');
const { findVcsRootUpwards } = require('./pg_state_workspace_paths');

const treeHashCache = new Map();
const fileSha256Cache = new Map();
const vcsRawStatusCache = new Map();
let _fileHashCacheBackend = null;
const _hydratedFileHashWorkspaces = new Map();

function normaliseVcsCacheKey(root) {
  return path.resolve(String(root || '.')).toLowerCase().replace(/\\/g, '/');
}

function getCachedVcsRawStatus(root, ttlMs = 1500) {
  if (!root) return null;
  const key = normaliseVcsCacheKey(root);
  const entry = vcsRawStatusCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.computedAt > ttlMs) {
    vcsRawStatusCache.delete(key);
    return null;
  }
  return entry;
}

function setCachedVcsRawStatus(root, isSvn, isGit, rawStatus) {
  if (!root || typeof rawStatus !== 'string') return;
  const resolved = path.resolve(String(root));
  const key = normaliseVcsCacheKey(resolved);
  vcsRawStatusCache.set(key, {
    root: resolved,
    isSvn: Boolean(isSvn),
    isGit: Boolean(isGit),
    rawStatus,
    computedAt: Date.now()
  });
}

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
  } catch (err) {
    void err;
  }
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
  } catch (err) {
    void err;
  }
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
    vcsRawStatusCache.clear();
    _hydratedFileHashWorkspaces.clear();
    if (_fileHashCacheBackend && typeof _fileHashCacheBackend.invalidateWorkspace === 'function') {
      try { _fileHashCacheBackend.invalidateWorkspace(null); } catch (err) { void err; }
    }
    return;
  }
  const resolved = path.resolve(workspaceRoot);
  const root = findVcsRootUpwards(workspaceRoot) || resolved;
  const key = resolved.toLowerCase().replace(/\\/g, '/');
  const rootKey = root.toLowerCase().replace(/\\/g, '/');
  treeHashCache.delete(key);
  treeHashCache.delete(rootKey);
  vcsRawStatusCache.delete(key);
  vcsRawStatusCache.delete(rootKey);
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
    try { _fileHashCacheBackend.invalidateWorkspace(root); } catch (err) { void err; }
    if (key !== rootKey) {
      try { _fileHashCacheBackend.invalidateWorkspace(resolved); } catch (err) { void err; }
    }
  }
}

function collectTreeHashEntries(root, workspaceRoot, rawStatus, extrasNorm) {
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
      } catch (statErr) {
        void statErr;
        continue;
      }
      entries.push(`C       ${name}`);
      trackedRelSet.add(name.toLowerCase());
    }
  } catch (rdErr) {
    void rdErr;
  }

  // RFC-003 v3.7.0 (BS-03): Include declared [OP_k.m] target paths (even in unversioned tests/ or nested */docs/ directories)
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
      } catch (statErr) {
        void statErr;
      }
    }
  }
  entries.sort();
  return entries;
}

function enrichTreeHashEntries(root, entries) {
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
    } catch (statErr) {
      void statErr;
    }
    return e;
  }).join('\n');
  if (dirtyEntries.length > 0) {
    persistFileHashCacheEntries(root, dirtyEntries);
  }
  return enriched;
}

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
      setCachedVcsRawStatus(root, isSvn, isGit, rawStatus);
    } else {
      const rawCached = getCachedVcsRawStatus(root, 1500);
      if (rawCached && rawCached.isSvn === isSvn && rawCached.isGit === isGit) {
        rawStatus = rawCached.rawStatus;
      } else if (isSvn) {
        rawStatus = execFileSync('svn', ['status'], execOpts).toString();
        setCachedVcsRawStatus(root, true, false, rawStatus);
      } else if (isGit) {
        rawStatus = execFileSync('git', ['status', '--porcelain'], execOpts).toString();
        setCachedVcsRawStatus(root, false, true, rawStatus);
      }
    }

    const entries = collectTreeHashEntries(root, workspaceRoot, rawStatus, extrasNorm);
    const enriched = enrichTreeHashEntries(root, entries);
    const hash = crypto.createHash('sha256').update(enriched).digest('hex').substring(0, 16);
    treeHashCache.set(key, { hash, computedAt: now });
    return hash;
  } catch (err) {
    void err;
    return 'untracked';
  }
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
    } catch (err) {
      void err;
      digest = 'MISSING';
    }
    lines.push(`${item.relPosix}|${digest}`);
  }
  return crypto.createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex').substring(0, 16);
}

module.exports = {
  treeHashCache,
  fileSha256Cache,
  getCachedVcsRawStatus,
  setCachedVcsRawStatus,
  registerFileHashCacheBackend,
  hydrateFileHashCacheForWorkspace,
  persistFileHashCacheEntries,
  computeCachedFileSha256,
  invalidateTreeHashCache,
  getSanitisedTreeHash,
  computeLaneScopedWorkingTreeHash
};
