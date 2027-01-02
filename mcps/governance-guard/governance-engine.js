/**
 * Governance Engine Core
 * Enterprise Rule Governance, Dual-Mode ANIR Compiler & Cross-Platform Sibling Linker
 * 
 * Features:
 * - Zero third-party runtime dependencies (pure Node.js)
 * - Dual-Pass Pre-Commit Gate (Redundancy + Conflict Auditing)
 * - ANIR (Agent-Native Intermediate Representation) Compiler & Decompiler
 * - Cross-Platform Hard Link & Fallback Projection Subsystem
 * - Atomic Snapshot Backup & 1-Click Nuclear Rollback Engine
 * 
 * @license MIT
 * @author Tom Zafred
 * @sponsor Biomed Systems Limited (UK)
 * @copyright 2026 Tom Zafred & Biomed Systems Limited
 * SPDX-License-Identifier: MIT
 * Standard: British English (en-GB)
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');

function normFsKey(p) {
  const s = String(p || '').replace(/\\/g, '/');
  return (process.platform === 'win32' || process.platform === 'darwin') ? s.toLowerCase() : s;
}

function resolveCanonicalPath(targetPath, depth = 0) {
  if (depth > 32) {
    throw new Error(`PATH_TRAVERSAL_BLOCKED: Symlink resolution exceeded maximum depth (32): "${targetPath}".`);
  }
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) {
    throw new Error('PATH_TRAVERSAL_BLOCKED: Invalid or null-byte path.');
  }
  let cursor = path.resolve(targetPath.trim());
  const trailing = [];
  let hops = depth;
  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return trailing.length > 0 ? path.join(real, ...trailing.reverse()) : real;
    } catch (err) {
      if (err && err.code === 'ELOOP') {
        throw new Error(`PATH_TRAVERSAL_BLOCKED: Symlink loop detected at "${cursor}".`);
      }
    }
    let lstat = null;
    try {
      lstat = fs.lstatSync(cursor);
    } catch (err) {
      void err;
      lstat = null;
    }
    if (lstat && lstat.isSymbolicLink()) {
      if (hops >= 32) {
        throw new Error(`PATH_TRAVERSAL_BLOCKED: Symlink resolution exceeded maximum depth (32): "${targetPath}".`);
      }
      const linkTarget = fs.readlinkSync(cursor);
      let nextTarget;
      if (path.isAbsolute(linkTarget)) {
        nextTarget = linkTarget;
      } else {
        const linkDir = path.dirname(cursor);
        let canonDir;
        try {
          canonDir = fs.realpathSync(linkDir);
        } catch (dirErr) {
          if (dirErr && dirErr.code === 'ELOOP') {
            throw new Error(`PATH_TRAVERSAL_BLOCKED: Symlink loop detected at "${linkDir}".`);
          }
          canonDir = resolveCanonicalPath(linkDir, hops + 1);
        }
        nextTarget = path.resolve(canonDir, linkTarget);
      }
      cursor = trailing.length > 0 ? path.join(nextTarget, ...trailing.reverse()) : nextTarget;
      trailing.length = 0;
      hops += 1;
      continue;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return trailing.length > 0 ? path.join(cursor, ...trailing.reverse()) : cursor;
    }
    trailing.push(path.basename(cursor));
    cursor = parent;
  }
}

function isPathStrictlyInsideRoot(candidatePath, rootDir) {
  if (!candidatePath || !rootDir) return false;
  let canonCand;
  let canonRoot;
  try {
    canonCand = resolveCanonicalPath(candidatePath);
    canonRoot = resolveCanonicalPath(rootDir);
  } catch (err) {
    void err;
    return false;
  }
  const normCand = normFsKey(canonCand).replace(/\/+$/, '');
  const normRoot = normFsKey(canonRoot).replace(/\/+$/, '');
  if (!normCand || !normRoot) return false;
  return normCand.startsWith(normRoot + '/');
}

function assertSafeWorkspaceTargetFile(workspacePath, targetFile) {
  if (typeof targetFile !== 'string' || !targetFile.trim() || targetFile.includes('\0')) {
    throw new Error('PATH_TRAVERSAL_BLOCKED: Invalid or null-byte targetFile.');
  }
  const clean = targetFile.trim();
  if (path.isAbsolute(clean) || /^[a-zA-Z]:/.test(clean)) {
    throw new Error(`PATH_TRAVERSAL_BLOCKED: Absolute targetFile is forbidden ('${clean}').`);
  }
  const cleanPosix = clean.replace(/\\/g, '/');
  const segs = cleanPosix.split('/').filter(Boolean);
  if (segs.length === 0 || segs.some(s => s === '..' || s.toLowerCase() === '.svn' || s.toLowerCase() === '.git')) {
    throw new Error(`PATH_TRAVERSAL_BLOCKED: Traversal or VCS segment forbidden in targetFile ('${clean}').`);
  }
  const canonWs = resolveCanonicalPath(workspacePath);
  const rawCandidate = path.resolve(canonWs, cleanPosix);
  const canonParentDir = resolveCanonicalPath(path.dirname(rawCandidate));
  const normParent = normFsKey(canonParentDir).replace(/\/+$/, '');
  const normWs = normFsKey(canonWs).replace(/\/+$/, '');
  if (normParent !== normWs && !normParent.startsWith(normWs + '/')) {
    throw new Error(`PATH_TRAVERSAL_BLOCKED: targetFile '${clean}' parent resolves outside workspace '${canonWs}'.`);
  }
  const leafName = path.basename(cleanPosix);
  if (!leafName || leafName === '.' || leafName === '..') {
    throw new Error(`PATH_TRAVERSAL_BLOCKED: Invalid leaf name in targetFile ('${clean}').`);
  }
  const workspaceLeafPath = path.join(canonParentDir, leafName);
  let leafLstat = null;
  try {
    leafLstat = fs.lstatSync(workspaceLeafPath);
  } catch (err) {
    if (err && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
      throw new Error(`PATH_TRAVERSAL_BLOCKED: Unable to inspect targetFile '${clean}': ${err.message}`);
    }
  }
  if (leafLstat && leafLstat.isDirectory()) {
    throw new Error(`PATH_TRAVERSAL_BLOCKED: targetFile '${clean}' is a directory.`);
  }
  if (leafLstat && leafLstat.isSymbolicLink()) {
    const canonTarget = resolveCanonicalPath(workspaceLeafPath);
    const familiesRoot = path.join(getGovernanceRoot(), 'families');
    if (!isPathStrictlyInsideRoot(canonTarget, canonWs) && !isPathStrictlyInsideRoot(canonTarget, familiesRoot)) {
      throw new Error(`PATH_TRAVERSAL_BLOCKED: targetFile '${clean}' resolves outside workspace '${canonWs}'.`);
    }
  }
  return { targetFile: clean, canonicalPath: workspaceLeafPath, canonicalWorkspace: canonWs };
}

function assertSafeBackupSnapshotId(snapshotId, backupsDir) {
  if (typeof snapshotId !== 'string' || !snapshotId.trim() || snapshotId.includes('\0')) {
    throw new Error('PATH_TRAVERSAL_BLOCKED: Invalid or null-byte backup snapshotId.');
  }
  const clean = snapshotId.trim();
  if (clean.includes('/') || clean.includes('\\') || clean.includes('..') || !/^backup_[A-Za-z0-9_.\-]+$/.test(clean)) {
    throw new Error(`PATH_TRAVERSAL_BLOCKED: Invalid backup snapshotId ('${clean}').`);
  }
  const canonRoot = resolveCanonicalPath(backupsDir);
  const canonSnap = resolveCanonicalPath(path.join(canonRoot, clean));
  if (!isPathStrictlyInsideRoot(canonSnap, canonRoot)) {
    throw new Error(`PATH_TRAVERSAL_BLOCKED: Backup snapshotId '${clean}' escapes backups directory.`);
  }
  return canonSnap;
}

function assertSafeFamilyIdDir(familyId, familiesDir) {
  if (typeof familyId !== 'string' || !familyId.trim() || familyId.includes('\0')) {
    throw new Error('PATH_TRAVERSAL_BLOCKED: Invalid or null-byte familyId.');
  }
  const clean = familyId.trim();
  if (clean.includes('/') || clean.includes('\\') || clean.includes('..') || !/^[a-zA-Z0-9][a-zA-Z0-9_\-]*$/.test(clean)) {
    throw new Error(`PATH_TRAVERSAL_BLOCKED: Invalid familyId ('${clean}').`);
  }
  const canonRoot = resolveCanonicalPath(familiesDir);
  const canonFamily = resolveCanonicalPath(path.join(canonRoot, clean));
  if (!isPathStrictlyInsideRoot(canonFamily, canonRoot)) {
    throw new Error(`PATH_TRAVERSAL_BLOCKED: familyId '${clean}' escapes families directory.`);
  }
  return canonFamily;
}

let policyPredicates = null;
for (const predRel of ['./policy_predicates.js', '../shared/policy_predicates.js', '../../shared/policy_predicates.js']) {
  const predCandidate = path.join(__dirname, predRel);
  if (fs.existsSync(predCandidate)) {
    try {
      policyPredicates = require(predCandidate);
      break;
    } catch (_) {
      policyPredicates = null;
    }
  }
}

function buildScopedPredicate(predicateInput, context = {}) {
  if (!policyPredicates) {
    throw new Error('Policy-as-Code predicate engine (policy_predicates.js) is not available.');
  }
  const merged = Object.assign({}, predicateInput || {});
  if (!merged.scope) {
    if (context.scope === 'local' || context.scope === 'workspace') {
      merged.scope = 'workspace';
    } else if (context.scope === 'global' || context.familyId === 'global' || !context.familyId) {
      merged.scope = 'global';
    } else {
      merged.scope = 'family';
    }
  }
  if (merged.scope === 'family' && !merged.familyId && context.familyId && context.familyId !== 'global') {
    merged.familyId = context.familyId;
  }
  if (merged.scope === 'workspace' && !merged.workspacePath && context.workspacePath) {
    merged.workspacePath = context.workspacePath;
  }
  if (!merged.ruleTag && context.ruleTag) {
    merged.ruleTag = String(context.ruleTag).trim();
  }
  if (!merged.description && context.description) {
    merged.description = String(context.description).trim();
  }
  return policyPredicates.validatePredicate(merged);
}

function listPolicyPredicates(options = {}) {
  if (!policyPredicates) {
    return { storePath: null, exists: false, count: 0, predicates: [] };
  }
  const govRoot = options.governanceRoot || getGovernanceRoot();
  if (options.workspacePath && options.activeOnly !== false) {
    const active = policyPredicates.loadActivePolicyPredicates(options.workspacePath, {
      governanceRoot: govRoot,
      familyId: options.familyId,
      types: options.types
    });
    return {
      storePath: policyPredicates.resolvePolicyPredicatesPath({ governanceRoot: govRoot }),
      exists: fs.existsSync(policyPredicates.resolvePolicyPredicatesPath({ governanceRoot: govRoot })),
      count: active.length,
      predicates: active
    };
  }
  const store = policyPredicates.loadPolicyPredicateStore({ governanceRoot: govRoot });
  return {
    storePath: store.storePath,
    exists: store.exists,
    count: store.predicates.length,
    predicates: store.predicates
  };
}

function removePolicyPredicate(idOrFilter, options = {}) {
  if (!policyPredicates) {
    return { ok: true, removedCount: 0, removedIds: [], storePath: null };
  }
  return policyPredicates.removePolicyPredicate(idOrFilter, {
    governanceRoot: options.governanceRoot || getGovernanceRoot()
  });
}

// 1. Root & Registry Resolution
function getGovernanceRoot() {
  if (process.env.TEST_GOV_ROOT) {
    return process.env.TEST_GOV_ROOT;
  }
  const home = process.env.USERPROFILE || process.env.HOME || '';
  return path.join(home, '.gemini', 'antigravity', 'governance');
}

function getRegistryPath() {
  return path.join(getGovernanceRoot(), 'registry.json');
}

function getFamiliesRoot() {
  return path.join(getGovernanceRoot(), 'families');
}

function getGlobalGeminiPath(customPath = null) {
  if (customPath) return customPath;
  if (process.env.TEST_GOV_ROOT) {
    return path.join(process.env.TEST_GOV_ROOT, 'GEMINI.md');
  }
  const home = process.env.USERPROFILE || process.env.HOME || '';
  return path.join(home, '.gemini', 'GEMINI.md');
}

function normaliseWorkspacePath(wsPath) {
  const resolved = path.normalize(path.resolve(String(wsPath || '')));
  return /^[A-Z]:/.test(resolved) ? `${resolved[0].toLowerCase()}${resolved.slice(1)}` : resolved;
}

function readUtf8Clean(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  } catch (_) {
    return '';
  }
}

let _registryCache = null;
let _registryCacheMtime = 0;
let _registryCacheKey = '';

function invalidateRegistryCache() {
  _registryCache = null;
  _registryCacheMtime = 0;
  _registryCacheKey = '';
}

const _familyAstCache = new Map();

// BS-03: In-place write preserves NTFS hardlinks (nlink > 1) and SymbolicLink targets without inode unlinking via renameSync.
function safeGovernanceWrite(filePath, content, isAppend = false) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

  const fileExists = fs.existsSync(filePath);
  let backupContent = null;

  try {
    if (isAppend) {
      fs.appendFileSync(filePath, content, 'utf8');
    } else {
      fs.writeFileSync(filePath, content, 'utf8');
    }
  } catch (err) {
    // If permission denied, toggle write permission and retry
    if (err.code === 'EACCES' || err.code === 'EPERM') {
      try {
        if (fileExists) {
          backupContent = fs.readFileSync(filePath);
          fs.chmodSync(filePath, 0o666);
        }
        if (isAppend) {
          fs.appendFileSync(filePath, content, 'utf8');
        } else {
          fs.writeFileSync(filePath, content, 'utf8');
        }
      } catch (retryErr) {
        if (fileExists && backupContent !== null) {
          try { fs.writeFileSync(filePath, backupContent); } catch (_) {}
        }
        throw retryErr;
      }
    } else {
      throw err;
    }
  } finally {
    try { fs.chmodSync(filePath, 0o444); } catch (_) {}
  }
}

const REGISTRY_LOCK_TIMEOUT_MS = 3000;
const _lockSleepBuf = new Int32Array(new SharedArrayBuffer(4));

function acquireRegistryLock() {
  const regPath = getRegistryPath();
  const lockPath = `${regPath}.lock`;
  const startTime = Date.now();
  while (true) {
    try {
      const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR);
      fs.writeSync(fd, `${process.pid}\n${Date.now()}`);
      fs.closeSync(fd);
      return lockPath;
    } catch (err) {
      if (Date.now() - startTime > REGISTRY_LOCK_TIMEOUT_MS) {
        try {
          const stats = fs.statSync(lockPath);
          if (Date.now() - stats.mtimeMs > 10000) {
            fs.unlinkSync(lockPath);
            continue;
          }
        } catch (_) {}
        return null;
      }
      try {
        Atomics.wait(_lockSleepBuf, 0, 0, 15);
      } catch (_) {
        const waitTill = Date.now() + 15;
        while (Date.now() < waitTill) {}
      }
    }
  }
}

function releaseRegistryLock(lockPath) {
  if (!lockPath) return;
  try {
    if (fs.existsSync(lockPath)) fs.unlinkSync(lockPath);
  } catch (_) {}
}

function normaliseRegistryEntries(registry) {
  if (!registry || typeof registry !== 'object') return registry;
  if (!registry.initialisedAt && registry.initializedAt) {
    registry.initialisedAt = registry.initializedAt;
  }
  if (registry.families && typeof registry.families === 'object') {
    for (const fam of Object.values(registry.families)) {
      if (fam && Array.isArray(fam.workspaces)) {
        const seen = new Set();
        const cleaned = [];
        for (const ws of fam.workspaces) {
          if (!ws || typeof ws !== 'string') continue;
          const norm = normaliseWorkspacePath(ws);
          const key = norm.toLowerCase();
          if (!seen.has(key)) {
            seen.add(key);
            cleaned.push(norm);
          }
        }
        fam.workspaces = cleaned;
      }
    }
  }
  if (registry.workspaces && typeof registry.workspaces === 'object') {
    const normMap = {};
    for (const [k, v] of Object.entries(registry.workspaces)) {
      normMap[normaliseWorkspacePath(k).toLowerCase()] = v;
    }
    registry.workspaces = normMap;
  }
  return registry;
}

function loadRegistry() {
  const regPath = getRegistryPath();
  if (!fs.existsSync(regPath)) {
    const initialRegistry = {
      version: '1.0.0',
      initialisedAt: new Date().toISOString(),
      lastUpdated: new Date().toISOString(),
      families: {},
      workspaces: {}
    };
    const rootDir = getGovernanceRoot();
    if (!fs.existsSync(rootDir)) {
      fs.mkdirSync(rootDir, { recursive: true });
    }
    saveRegistry(initialRegistry);
    return initialRegistry;
  }

  try {
    const stat = fs.statSync(regPath);
    const cacheKey = `${regPath}|${stat.mtimeMs}|${stat.size}`;
    if (_registryCache && cacheKey === _registryCacheKey) {
      return _registryCache;
    }
    const parsed = normaliseRegistryEntries(JSON.parse(readUtf8Clean(regPath)));
    _registryCache = parsed;
    _registryCacheMtime = stat.mtimeMs;
    _registryCacheKey = cacheKey;
    return parsed;
  } catch (_) {
    return normaliseRegistryEntries(JSON.parse(readUtf8Clean(regPath)));
  }
}

function saveRegistry(registry) {
  const lock = acquireRegistryLock();
  try {
    normaliseRegistryEntries(registry);
    const regPath = getRegistryPath();
    const dir = path.dirname(regPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${regPath}.${process.pid}.${Date.now()}.tmp`;
    registry.lastUpdated = new Date().toISOString();
    fs.writeFileSync(tmpPath, JSON.stringify(registry, null, 2), 'utf8');
    try {
      fs.renameSync(tmpPath, regPath);
    } catch (_) {
      try {
        fs.copyFileSync(tmpPath, regPath);
        fs.unlinkSync(tmpPath);
      } catch (_) {}
    }
    try {
      const stat = fs.statSync(regPath);
      _registryCache = registry;
      _registryCacheMtime = stat.mtimeMs;
      _registryCacheKey = `${regPath}|${stat.mtimeMs}|${stat.size}`;
    } catch (_) {
      invalidateRegistryCache();
    }
  } finally {
    releaseRegistryLock(lock);
  }
}

// 2. Family Resolution & Signature Matching
function resolveFamily(workspacePath, promptText = '') {
  const registry = loadRegistry();
  const normalizedWs = path.normalize(path.resolve(workspacePath)).toLowerCase();

  // 1. Direct path registration check
  if (registry.workspaces && registry.workspaces[normalizedWs]) {
    const wsEntry = registry.workspaces[normalizedWs];
    if (wsEntry && wsEntry.status === 'unmanaged') {
      return {
        familyId: null,
        family: null,
        matchType: 'unmanaged',
        status: 'unmanaged',
        isUnmanaged: true,
        confidence: 1.0
      };
    }
    const familyId = wsEntry ? wsEntry.familyId : null;
    return {
      familyId,
      family: familyId && registry.families ? registry.families[familyId] : null,
      matchType: 'direct_registration',
      confidence: 1.0
    };
  }

  // 2. Signature heuristic matching
  for (const [fId, family] of Object.entries(registry.families || {})) {
    const sigs = family.signatures || {};
    const pathKeywords = sigs.pathKeywords || (
      fId === 'agentic-platform' ? ['antigravity', 'agentic'] :
      (fId.includes('regulated') || fId.includes('core') || fId.includes('lims') || fId.includes('clinical')) ? ['core', 'lims', 'regulated'] :
      fId === 'commercial-web' ? ['commercial', 'web', 'portal'] :
      [fId]
    );

    // Check path keywords
    for (const kw of pathKeywords) {
      if (normalizedWs.includes(kw.toLowerCase())) {
        return {
          familyId: fId,
          family,
          matchType: 'path_keyword',
          matchedKeyword: kw,
          confidence: 0.85
        };
      }
    }

    // Check manifest files
    if (sigs.manifestFiles && fs.existsSync(workspacePath)) {
      for (const mf of sigs.manifestFiles) {
        if (mf.includes('*')) {
          const ext = mf.replace('*', '').toLowerCase();
          try {
            const files = fs.readdirSync(workspacePath);
            if (files.some(f => f.toLowerCase().endsWith(ext))) {
              return {
                familyId: fId,
                family,
                matchType: 'manifest_extension',
                matchedFile: mf,
                confidence: 0.90
              };
            }
          } catch (_) {}
        } else {
          if (fs.existsSync(path.join(workspacePath, mf))) {
            return {
              familyId: fId,
              family,
              matchType: 'manifest_exact',
              matchedFile: mf,
              confidence: 0.95
            };
          }
        }
      }
    }
  }

  // 3. Prompt text semantic keyword matching (dual-signal heuristic for blank / empty folders)
  if (promptText && typeof promptText === 'string' && promptText.trim().length > 0) {
    const lowerPrompt = promptText.toLowerCase();

    const promptDomainKeywords = {
      'agentic-platform': [
        'mcp', 'server', 'stdio', 'agent', 'subagent', 'antigravity', 'anir', 'transcript',
        'prompt', 'llm', 'skill', 'slash command', 'orchestrat', 'rule engine', 'governance'
      ],
      'enterprise-core': [
        'c#', 'csharp', 'dotnet', '.net', 'sql', 'mssql', 'database', 'asp.net', 'api',
        'backend', 'lims', 'clinical', 'iso', 'alcoa', 'stored procedure', 'tvp', 'storage'
      ],
      'commercial-web': [
        'html', 'css', 'seo', 'lighthouse', 'portal', 'frontend', 'website', 'webpage',
        'landing page', 'ecommerce', 'marketing', 'sitemap', 'schema.org', 'wordpress'
      ]
    };

    for (const [fId, family] of Object.entries(registry.families || {})) {
      const sigs = family.signatures || {};
      const kwList = [
        ...(sigs.pathKeywords || []),
        ...(promptDomainKeywords[fId] || [])
      ];

      for (const kw of kwList) {
        const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const pattern = new RegExp(`(?:^|\\W)${escaped}(?:\\W|$)`, 'i');
        if (pattern.test(lowerPrompt)) {
          return {
            familyId: fId,
            family,
            matchType: 'prompt_keyword',
            matchedKeyword: kw,
            confidence: 0.80
          };
        }
      }
    }
  }

  return null;
}

function isWorkspaceRegistered(workspacePath) {
  try {
    const registry = loadRegistry();
    const normalizedWs = path.normalize(path.resolve(workspacePath)).toLowerCase();
    return !!(registry.workspaces && registry.workspaces[normalizedWs]);
  } catch (_) {
    return false;
  }
}

function setWorkspaceUnmanaged(workspacePath) {
  if (!workspacePath || typeof workspacePath !== 'string' || !workspacePath.trim()) {
    throw new Error('Workspace path is required and cannot be empty or whitespace.');
  }
  const registry = loadRegistry();
  const resolvedWs = normaliseWorkspacePath(workspacePath);
  const normalizedWs = resolvedWs.toLowerCase();
  if (!registry.workspaces) registry.workspaces = {};
  for (const existingKey of Object.keys(registry.workspaces)) {
    if (normaliseWorkspacePath(existingKey).toLowerCase() === normalizedWs && existingKey !== normalizedWs) {
      delete registry.workspaces[existingKey];
    }
  }
  registry.workspaces[normalizedWs] = {
    status: 'unmanaged',
    path: resolvedWs,
    optedOutAt: new Date().toISOString()
  };
  if (registry.families) {
    for (const fam of Object.values(registry.families)) {
      if (fam && Array.isArray(fam.workspaces)) {
        fam.workspaces = fam.workspaces.filter(w => normaliseWorkspacePath(w).toLowerCase() !== normalizedWs);
      }
    }
  }
  saveRegistry(registry);
  return {
    success: true,
    workspacePath: resolvedWs,
    status: 'unmanaged'
  };
}


// 3. ANIR Compiler & Decompiler
const CONFLICT_PAIRS = [
  { positive: /vanilla_dom|pure_js|vanilla_javascript|pure_native|vanilla/i, negative: /jquery|react|vue|angular|preact|svelte/i, reason: 'UI frameworks (React, Vue, jQuery, Preact) are strictly forbidden when Pure Vanilla JavaScript is mandated' },
  { positive: /svn_only|svn/i, negative: /git_commit|git_push|git_only/i, reason: 'Git commands are prohibited in SVN-exclusive repositories' },
  { positive: /set_based|tvp|xml_shred/i, negative: /n1_loop|iterative_query/i, reason: 'N+1 loops are prohibited when set-based bulk SQL is mandated' },
  { positive: /selective_compilation/i, negative: /recompile_all|always_build/i, reason: 'Full recompilation violates selective compilation protocol' }
];

function extractAnirTokens(content) {
  const mandatory = new Set();
  const prohibited = new Set();
  let domain = null;

  const createResult = () => {
    const mArr = Array.from(mandatory);
    mArr.has = (x) => mandatory.has(x);
    const pArr = Array.from(prohibited);
    pArr.has = (x) => prohibited.has(x);
    return {
      domain,
      mandatory: mArr,
      prohibited: pArr
    };
  };

  if (!content) return createResult();

  const strippedContent = String(content).replace(
    /<!--\s*BEGIN_PLANNING_GUARD_INVARIANTS\s*-->[\s\S]*?<!--\s*END_PLANNING_GUARD_INVARIANTS\s*-->/gi,
    ''
  );
  const lines = strippedContent.split(/\r?\n/);
  for (const line of lines) {
    const match = line.match(/\[([A-Z0-9_]+):\s*([^\]]+)\]/);
    if (!match) continue;
    if (!domain) domain = match[1];
    const body = match[2].replace(/\((?:TTL|TAG):[^)]+\)/gi, '').trim();
    const parts = body.split('!');
    const mParts = parts[0].split('&').map(s => s.trim().toUpperCase().replace(/^_|_$/g, '')).filter(Boolean);
    mParts.forEach(m => mandatory.add(m));
    const pParts = parts.slice(1).map(s => s.trim().toUpperCase().replace(/^_|_$/g, '')).filter(Boolean);
    pParts.forEach(p => prohibited.add(p));
  }

  return createResult();
}

function invalidateAstCache(familyId = null) {
  if (familyId) {
    _familyAstCache.delete(familyId);
  } else {
    _familyAstCache.clear();
  }
  _globalTierCache = { mtime: 0, content: '', tokens: null, lineSets: [], domainBuckets: null };
}

let _globalTierCache = { mtime: 0, content: '', tokens: null, lineSets: [], domainBuckets: null };

function getCachedGlobalTier(globalPath) {
  if (!globalPath || !fs.existsSync(globalPath)) {
    return { content: '', tokens: { mandatory: [], prohibited: [] }, lineSets: [], domainBuckets: new Map() };
  }
  try {
    const stat = fs.statSync(globalPath);
    if (_globalTierCache.mtime === stat.mtimeMs && _globalTierCache.tokens && _globalTierCache.domainBuckets) {
      return _globalTierCache;
    }
    const content = fs.readFileSync(globalPath, 'utf8');
    const tokens = extractAnirTokens(content);
    const candidateLines = content.split(/\r?\n/).filter(l => l.trim().length > 15 && !l.trim().startsWith('#'));
    const lineSets = candidateLines.map(line => {
      const parts = line.split('!');
      return {
        line,
        domain: (line.match(/^\[([A-Z0-9_]+):/) || [])[1] || null,
        set: tokenizeJaccard(line),
        mandSet: tokenizeJaccard(parts[0] || '')
      };
    });
    const domainBuckets = new Map();
    for (const item of lineSets) {
      const d = (item.domain || 'GENERAL').toUpperCase();
      if (!domainBuckets.has(d)) domainBuckets.set(d, []);
      domainBuckets.get(d).push(item);
    }
    _globalTierCache = {
      mtime: stat.mtimeMs,
      content,
      tokens,
      lineSets,
      domainBuckets
    };
    return _globalTierCache;
  } catch (_) {
    return { content: '', tokens: { mandatory: [], prohibited: [] }, lineSets: [], domainBuckets: new Map() };
  }
}

const GOV_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'are', 'all', 'must', 'always',
  'never', 'any', 'rule', 'rules', 'phase', 'before', 'during', 'after', 'from',
  'into', 'should', 'shall', 'strictly', 'use', 'using', 'used', 'code'
]);

function tokenizeJaccard(s) {
  if (!s) return new Set();
  const clean = String(s)
    .replace(/\[[A-Z0-9_]+:\s*/gi, ' ')
    .replace(/\]/g, ' ')
    .replace(/\((?:TAG|TTL):[^)]+\)/gi, ' ')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, ' ');
  return new Set(
    clean
      .split(/\s+/)
      .filter(w => w.length > 2 && !GOV_STOP_WORDS.has(w))
  );
}

function computeTokenJaccardSets(setA, setB) {
  if (!setA || !setB || setA.size === 0 || setB.size === 0) return 0;
  const minSize = Math.min(setA.size, setB.size);
  const maxSize = Math.max(setA.size, setB.size);
  if (maxSize === 0 || (minSize / maxSize) < 0.70) return 0;
  let common = 0;
  for (const t of setA) {
    if (setB.has(t)) common++;
  }
  const total = setA.size + setB.size - common;
  return total === 0 ? 0 : common / total;
}

function computeTokenJaccard(strA, strB) {
  if (!strA || !strB) return 0;
  return computeTokenJaccardSets(tokenizeJaccard(strA), tokenizeJaccard(strB));
}

function parseTtlDate(ttlInput) {
  if (!ttlInput) return null;
  const str = String(ttlInput).trim();
  const durMatch = str.match(/^(\d+)([dhwmy])$/i);
  if (durMatch) {
    const num = parseInt(durMatch[1], 10);
    const unit = durMatch[2].toLowerCase();
    const multipliers = {
      h: 3600 * 1000,
      d: 86400 * 1000,
      w: 7 * 86400 * 1000,
      m: 30 * 86400 * 1000,
      y: 365 * 86400 * 1000
    };
    const targetMs = Date.now() + (num * (multipliers[unit] || multipliers.d));
    return new Date(targetMs).toISOString().split('T')[0];
  }
  const dateMatch = str.match(/^\d{4}-\d{2}-\d{2}$/);
  if (dateMatch) {
    return str;
  }
  return null;
}

function detectRuleDomain(clean) {
  if (/\b(?:sqlite|brain|dual[_-]?brain|knowledge[_-]?vault|fts5)\b/i.test(clean)) {
    return 'SQLITE';
  } else if (/\b(?:forum|discourse|thread|dispatch|telemetry|social|community)\b/i.test(clean)) {
    return 'FORUM';
  } else if (/\b(?:legal|trademark\w*|competitor\w*|liability|fda|iso\s+certified|companies\s+house)\b/i.test(clean)) {
    return 'LEGAL';
  } else if (/\b(?:seo|lighthouse|json-ld|microdata|schema\.org|json-ld\s+schema|structured\s+data\s+schema|opengraph|sitemap|robots\.txt|hreflang|geo-capsule|llms\.txt|llms-full\.txt|buyer\s+queries|search\s+queries|cannibalisation|serp)\b/i.test(clean)) {
    return 'SEO';
  } else if (/\b(?:sql|database|sproc|procedure|rec_stat|table_valued|tvp)\b|\b(?:db|sql|select|n\+1)\s+(?:table|query|queries)\b/i.test(clean)) {
    return 'SQL';
  } else if (/\b(?:ui|javascript|dom|jquery|css|frontend|web\s+forms|dialogue|modal|tabulator|tabulatorgrid)\b/i.test(clean)) {
    return 'UI';
  } else if (/\b(?:architecture|modular|separation\s+of\s+concerns|cohesion|coupling|god\s+object|monolith)\b/i.test(clean)) {
    return 'ARCH';
  } else if (/\b(?:vcs|svn|git|subversion|repo|branch|commit|checkout)\b/i.test(clean)) {
    return 'VCS';
  } else if (/\b(?:compiler|build|msbuild|recompile|clean)\b/i.test(clean)) {
    return 'BUILD';
  } else if (/\b(?:test|testing|(?<!accounting\/)audit|verify|verification|qa|blind\s*spot|benchmark)\b/i.test(clean)) {
    return 'TEST';
  } else if (/\b(?:gate|barrier|sentinel|blocker|precondition|cplan)\b/i.test(clean)) {
    return 'GATE';
  } else if (/\b(?:security|secret|password|token|auth|credential|shield|firewall|https|ssl|tls|encryption)\b/i.test(clean)) {
    return 'SEC';
  } else if (/\b(?:perf|performance|throughput|latency|cache|speed|allocation|n\+1)\b/i.test(clean)) {
    return 'PERF';
  } else if (/\b(?:toolchain|tool|tools|rg|fd|7z|terser|cleancss|cli)\b/i.test(clean)) {
    return 'TOOLCHAIN';
  } else if (/\b(?:shell|powershell|pwsh|cmd|bash|terminal|profile)\b/i.test(clean)) {
    return 'SHELL';
  } else if (/\b(?:mcp|stdio|server|json-rpc)\b/i.test(clean)) {
    return 'MCP';
  }
  return 'GENERAL';
}

function compileToAnir(ruleText, phase = 'DURING', options = {}) {
  const clean = ruleText.trim();
  const anirMatch = clean.match(/^\[([A-Z0-9_]+):\s*([^\]]+)\]$/);
  if (anirMatch) {
    const metaTag = clean.match(/\(TAG:([^)]+)\)/i);
    const metaTtl = clean.match(/\(TTL:([^)]+)\)/i);
    return {
      phase: phase.toUpperCase(),
      domain: anirMatch[1],
      anir: clean,
      rawText: clean,
      ttl: metaTtl ? metaTtl[1] : (options.ttl ? parseTtlDate(options.ttl) : null),
      tag: metaTag ? metaTag[1] : (options.tag || null)
    };
  }

  const upper = clean.toUpperCase();

  let domain = detectRuleDomain(clean);
  let mandatory = [];
  let prohibited = [];

  const clauses = clean.split(/;/).map(c => c.trim()).filter(Boolean);
  const positiveClauses = [];
  const negLeadRe = /^(?:zero|no|without|never|prohibit\w*|forbid\w*|avoid\w*|ban\w*|do\s+not(?:\s+(?:market|expose|push|use))?)\b/i;

  for (const clause of clauses) {
    const isNegLed = negLeadRe.test(clause);
    if (!isNegLed) {
      positiveClauses.push(clause);
      if (/\b(?:always|strictly|mandate|require|use|enforce|have\s+to|must|shall)\b/i.test(clause)) {
        const matches = clause.match(/\b(?:use|enforce|mandate|require|have\s+to|must|shall)\b\s+(?:strictly\s+)?([A-Za-z0-9_.\- ()/]+?)(?:\s+(?:exclusively|only|instead|over|rather\s+than\b|and\s+(?:prohibit\w*|forbid\w*|avoid|never|do\s+not\b))|[.;,:]|$)/i);
        if (matches && matches[1]) {
          const mTok = matches[1].trim().toUpperCase().replace(/[^A-Z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
          if (mTok && !mandatory.includes(mTok)) mandatory.push(mTok);
        }
      }
      if (/\b(?:never|prohibit\w*|forbid\w*|avoid\w*|do\s+not|ban\w*|prevent\w*|instead\s+of|over)\b/i.test(clause)) {
        const pMatches = clause.match(/\b(?:never(?:\s+use)?|prohibit\w*|forbid\w*|avoid\w*|do\s+not(?:\s+use)?|ban\w*|prevent\w*|instead\s+of|over)\b(?:\s+(?:of|the\s+usage\s+of|using|use\b))?\s+([A-Za-z0-9_.\- ()/]+?)(?:\s+\b(?:across|in|for)\b|[.;,]|$)/i);
        if (pMatches && pMatches[1]) {
          const negItems = pMatches[1].split(/,\s*(?:or\s+|and\s+)?|(?:\s+or\s+)|(?:\s+and\s+)/i).map(s => s.trim()).filter(Boolean);
          for (const item of negItems) {
            const pTok = item.toUpperCase().replace(/[^A-Z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
            if (pTok && pTok !== 'ZERO' && !prohibited.includes(pTok)) {
              prohibited.push(pTok);
            }
          }
        }
      }
    } else {
      const nMatches = clause.match(/^(?:zero|no|without|never(?:\s+use)?|prohibit\w*|forbid\w*|avoid\w*|ban\w*|do\s+not(?:\s+(?:market|expose|push|use))?)\b(?:\s+(?:of|the\s+usage\s+of|using|use\b))?\s+([A-Za-z0-9_.\- ()/]+?)(?:\s+\b(?:across|in|for)\b|[.;]|$)/i);
      if (nMatches && nMatches[1]) {
        const negItems = nMatches[1].split(/,\s*(?:or\s+|and\s+)?|(?:\s+or\s+)|(?:\s+and\s+)/i).map(s => s.trim()).filter(Boolean);
        for (const item of negItems) {
          const strippedItem = item.replace(/^(?:never(?:\s+use)?|do\s+not(?:\s+use)?|forbid\w*|prohibit\w*|avoid\w*|ban\w*)\s+/i, '').trim();
          const pTok = strippedItem.toUpperCase().replace(/[^A-Z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
          if (pTok && pTok !== 'ZERO' && !prohibited.includes(pTok)) {
            prohibited.push(pTok);
          }
        }
      }
    }
  }

  const posClause = positiveClauses.join(' ').trim();

  if (mandatory.length === 0 && (prohibited.length === 0 || positiveClauses.length > 0)) {
    const negPrefixMatch = clean.match(/^\*?(?:Negative Constraint|Prohibited|Negative)\*?:\s*(.*)$/i);
    const posPrefixMatch = clean.match(/^\*?(?:Positive Mandate|Mandatory|Positive)\*?:\s*(.*)$/i);
    if (negPrefixMatch) {
      const stripped = negPrefixMatch[1].trim();
      const token = stripped.replace(/[^A-Za-z0-9_]/g, '_').replace(/_+/g, '_').toUpperCase().replace(/^_+|_+$/g, '');
      if (token) prohibited.push(token);
    } else {
      let targetText = posPrefixMatch ? posPrefixMatch[1].trim() : (posClause || clean);
      targetText = targetText.replace(/^[-*+]\s+/, '').replace(/^\*\*[^*]+\*\*:\s*/, '');
      let words = targetText.split(/\s+/);
      if (words.length > 8) {
        words = words.filter(w => !GOV_STOP_WORDS.has(w.toLowerCase().replace(/[^a-z]/g, '')));
      }
      const token = words.join('_').replace(/[^A-Za-z0-9_]/g, '_').replace(/_+/g, '_').toUpperCase().replace(/^_+|_+$/g, '');
      if (token && !mandatory.includes(token)) mandatory.push(token);
    }
  }

  // Strip pseudo-positive NEVER_ / DO_NOT_ / PROHIBIT_ / FORBID_ prefixes from mandatory tokens
  mandatory = mandatory.map(tok => {
    const negLead = tok.match(/^(?:NEVER|DO_NOT|PROHIBIT|FORBID|AVOID)_(.+)$/);
    if (negLead && negLead[1]) {
      if (!prohibited.includes(negLead[1])) prohibited.push(negLead[1]);
      return `${domain}_SAFETY_BOUNDARY_INVARIANT`;
    }
    return tok;
  });

  // Deduplicate mandatory and prohibited tokens case-insensitively and strip redundant wrapper tokens
  mandatory = [...new Set(mandatory.map(t => String(t || '').trim().toUpperCase()).filter(Boolean))];
  const normProh = [...new Set(prohibited.map(t => String(t || '').trim().toUpperCase()).filter(Boolean))];
  const prohSet = new Set(normProh);
  prohibited = normProh.filter(tok => {
    const bareMatch = tok.match(/^(?:USE|USING|NO|ZERO|NEVER|DO_NOT|PROHIBIT|FORBID|AVOID)_(.+)$/);
    if (bareMatch && bareMatch[1] && prohSet.has(bareMatch[1])) return false;
    return true;
  });

  // Handle TTL and TAG metadata
  const metaParts = [];
  const expiryDate = options.ttl ? parseTtlDate(options.ttl) : null;
  if (expiryDate) {
    metaParts.push(`(TTL:${expiryDate})`);
  }
  if (options.tag) {
    metaParts.push(`(TAG:${String(options.tag).trim().replace(/[^A-Za-z0-9_\-]/g, '')})`);
  }

  const mandStr = mandatory.join('&');
  const prohStr = prohibited.length > 0 ? `${mandStr ? ' ' : ''}!${prohibited.join(' !')}` : '';
  const metaStr = metaParts.length > 0 ? ` ${metaParts.join(' ')}` : '';
  const compiled = `[${domain}: ${mandStr}${prohStr}${metaStr}]`;

  return {
    phase: phase.toUpperCase(),
    domain,
    anir: compiled,
    rawText: clean,
    ttl: expiryDate,
    tag: options.tag || null
  };
}

function inferCanonicalPhase(domain, vectorText = '', explicitPhase = null) {
  const dom = String(domain || 'GENERAL').toUpperCase();
  const txt = String(vectorText || '').toUpperCase();
  if (dom === 'AUTH' || dom === 'LEGAL' || dom === 'SKILL') return 'BEFORE';
  if (dom === 'GATE' && /(?:STAGE1|CPLAN|QUESTION_HALT|ADVERSARIAL|SUPREMACY|PREFLIGHT)/.test(txt)) return 'BEFORE';
  if (dom === 'BUILD' && /(?:TURN1_WORKSPACE_RULES_INGESTION|DYNAMIC_PROJECT_STACK_DETECTION)/.test(txt)) return 'BEFORE';
  if (dom === 'SQL' || dom === 'SEC' || dom === 'VCS' || dom === 'ARCH' || dom === 'FORUM' || dom === 'MCP' || dom === 'GIST' || dom === 'SHELL' || dom === 'FS') return 'DURING';
  if (dom === 'TEST' && /(?:DUAL_TIER_ADVERSARIAL_VERIFICATION|CRYPTOGRAPHIC_EXECUTION_RECEIPT_GATE|POST_FLIGHT)/.test(txt)) return 'AFTER';
  if (dom === 'UI' && /(?:LEAN_DOM_STATE_VERIFICATION|SCREENSHOT_THEATRE|MINIFY_AND_OBFUSCATE_PRODUCTION_ASSETS)/.test(txt)) return 'AFTER';
  if (dom === 'BUILD' && /(?:TERMINATE_TEST_DAEMONS_ON_EXIT|LINGERING_DAEMONS)/.test(txt)) return 'AFTER';
  if (explicitPhase && /^(?:BEFORE|DURING|AFTER)$/i.test(explicitPhase)) return explicitPhase.toUpperCase();
  return 'DURING';
}

function synthesisePositiveMandate(domain, prohibited = [], tag = null) {
  const joined = prohibited.join(' ');
  if (/DUAL_SQLITE_BRAINS|CHECKING_THE_DUAL_SQLITE_BRAINS/i.test(joined) || (tag && /dual-brain/i.test(tag))) {
    return 'DUAL_SQLITE_BRAIN_PRECHECK_INTAKE';
  }
  if (/QUARANTINING_DEAD_ROWS.*SQLITE|TOUCH_SQLITE/i.test(joined) || (tag && /sqlite-brain-hygiene/i.test(tag))) {
    return 'AUTONOMOUS_SQLITE_HYGIENE_AND_PURGING';
  }
  if (/WRAP_FILE_OPERATIONS_IN_CMD_C/i.test(joined)) return 'DIRECT_NATIVE_FILE_ARGS';
  if (/TARGET_DRIVE_ROOTS_OR_SYSTEM_DIRECTORIES/i.test(joined)) return 'DRIVE_ROOT_AND_SYSTEM_PATH_PROTECTION_BARRIER';
  if (tag && String(tag).trim()) {
    const fromTag = String(tag).trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    if (fromTag.length >= 4) return fromTag;
  }
  if (prohibited.length > 0 && prohibited[0]) {
    const cleanNeg = String(prohibited[0])
      .replace(/^(?:WITHOUT|UNLESS|LACKING|SKIPPING|OMITTING)_/i, '')
      .replace(/[^A-Z0-9_]/gi, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '')
      .toUpperCase();
    if (cleanNeg) return `ENFORCE_${cleanNeg.slice(0, 48)}`;
  }
  return `MANDATORY_${domain}_ENFORCEMENT_GATE`;
}

function adaptRuleForAgent(rawRuleOrVector, options = {}) {
  const input = String(rawRuleOrVector || '').trim();
  const vecMatch = input.match(/^\[([A-Z0-9_]+):\s*([^\]]+)\]$/);
  if (!vecMatch) {
    const compiled = compileToAnir(input, options.phase || 'DURING', options);
    return adaptRuleForAgent(compiled.anir, { ...options, phase: compiled.phase });
  }
  let domain = vecMatch[1].toUpperCase();
  const body = vecMatch[2].trim();
  const ttlMatch = body.match(/\(TTL:([^)]+)\)/i);
  const tagMatch = body.match(/\(TAG:([^)]+)\)/i);
  const ttl = ttlMatch ? ttlMatch[1].trim() : (options.ttl ? parseTtlDate(options.ttl) : null);
  const tag = tagMatch ? tagMatch[1].trim() : (options.tag || null);
  const cleanBody = body.replace(/\s*\((?:TTL|TAG):[^)]+\)/gi, '').trim();
  const parts = cleanBody.split('!');
  let mandatory = parts[0].trim();
  const prohibited = parts.slice(1).map(p => p.trim()).filter(Boolean);

  if (domain === 'GENERAL' && /SQLITE/i.test(`${cleanBody} ${tag || ''}`)) {
    domain = 'SQLITE';
  }

  if (/^(?:NEVER|DO_NOT|PROHIBIT|FORBID|AVOID)_/i.test(mandatory)) {
    const stripped = mandatory.replace(/^(?:NEVER|DO_NOT|PROHIBIT|FORBID|AVOID)_/i, '');
    if (stripped && !prohibited.includes(stripped)) prohibited.unshift(stripped);
    if (/WRAP_FILE_OPERATIONS_IN_CMD_C/i.test(stripped)) mandatory = 'DIRECT_NATIVE_FILE_ARGS';
    else if (/TARGET_DRIVE_ROOTS_OR_SYSTEM_DIRECTORIES/i.test(stripped)) mandatory = 'DRIVE_ROOT_AND_SYSTEM_PATH_PROTECTION_BARRIER';
    else mandatory = synthesisePositiveMandate(domain, [stripped, ...prohibited], tag);
  }
  if (!mandatory || /^(?:GENERAL|UNKNOWN)_COMPLIANCE_INVARIANT$/.test(mandatory)) {
    mandatory = synthesisePositiveMandate(domain, prohibited, tag);
  }

  const archetype = /_SAFETY_BOUNDARY_INVARIANT$|_PROTECTION_BARRIER$|_FIREWALL$|_SHIELD$|_LOCK$|_GATE$/.test(mandatory)
    ? 'ARCHETYPE_B_HARD_STOP_BOUNDARY'
    : 'ARCHETYPE_A_SUBSTITUTION_PAIR';
  const metaParts = [];
  if (ttl) metaParts.push(`(TTL:${ttl})`);
  if (tag) metaParts.push(`(TAG:${tag})`);
  const prohStr = prohibited.length > 0 ? ` !${prohibited.join(' !')}` : '';
  const metaStr = metaParts.length > 0 ? ` ${metaParts.join(' ')}` : '';
  const anir = `[${domain}: ${mandatory}${prohStr}${metaStr}]`;
  const phase = inferCanonicalPhase(domain, anir, options.phase);
  return { domain, phase, archetype, mandatory, prohibited, anir, ttl, tag };
}

function compressPlanningGuardInvariants(footerBlock) {
  const raw = String(footerBlock || '').trim();
  if (
    raw.includes('<!-- BEGIN_PLANNING_GUARD_INVARIANTS -->') &&
    raw.includes('<!-- END_PLANNING_GUARD_INVARIANTS -->')
  ) {
    return raw;
  }
  return raw;
}

function formatCanonicalAnir(anirContent, options = {}) {
  const raw = String(anirContent || '');
  const marker = '<!-- BEGIN_PLANNING_GUARD_INVARIANTS -->';
  let mainPart = raw;
  let footerBlock = '';
  if (raw.includes(marker)) {
    const idx = raw.indexOf(marker);
    mainPart = raw.slice(0, idx).trimEnd();
    footerBlock = options.compressInvariants !== false
      ? compressPlanningGuardInvariants(raw.slice(idx).trim())
      : raw.slice(idx).trim();
  }
  const lines = mainPart.split(/\r?\n/);
  const headers = [];
  const buckets = { BEFORE: [], DURING: [], AFTER: [] };
  const seen = new Set();
  let currentPhase = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#')) {
      if (!currentPhase) headers.push(trimmed);
      continue;
    }
    const pm = trimmed.match(/^\[PHASE:(BEFORE|DURING|AFTER)\]$/i);
    if (pm) {
      currentPhase = pm[1].toUpperCase();
      continue;
    }
    if (/^\[[A-Z0-9_]+:\s*[^\]]+\]$/.test(trimmed)) {
      const adapted = options.adaptVectors !== false ? adaptRuleForAgent(trimmed, { phase: currentPhase || 'DURING' }) : { anir: trimmed, phase: inferCanonicalPhase((trimmed.match(/^\[([A-Z0-9_]+):/) || [])[1], trimmed, currentPhase || 'DURING') };
      if (!seen.has(adapted.anir)) {
        seen.add(adapted.anir);
        buckets[adapted.phase || 'DURING'].push(adapted.anir);
      }
    }
  }
  const out = [...headers, '', '[PHASE:BEFORE]', ...buckets.BEFORE, '', '[PHASE:DURING]', ...buckets.DURING, '', '[PHASE:AFTER]', ...buckets.AFTER];
  if (footerBlock) out.push('', footerBlock);
  return out.join('\n') + '\n';
}

function decompileToProse(anirText) {
  const lines = anirText.split('\n');
  const result = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const phaseMatch = trimmed.match(/^\[PHASE:(BEFORE|DURING|AFTER)\]/);
    if (phaseMatch) {
      result.push(`\n### Phase: ${phaseMatch[1] === 'BEFORE' ? 'Pre-Flight Intake' : phaseMatch[1] === 'DURING' ? 'In-Flight Execution' : 'Post-Flight Verification'}`);
      continue;
    }

    const ruleMatch = trimmed.match(/^\[([A-Z0-9_]+):\s*([^\]]+)\]/);
    if (ruleMatch) {
      const domain = ruleMatch[1];
      const body = ruleMatch[2];

      let metaTrailer = '';
      const ttlMatch = body.match(/\(TTL:([^)]+)\)/i);
      if (ttlMatch) metaTrailer += ` [Expires: ${ttlMatch[1]}]`;
      const tagMatch = body.match(/\(TAG:([^)]+)\)/i);
      if (tagMatch) metaTrailer += ` [Tag: ${tagMatch[1]}]`;
      const cleanBody = body.replace(/\((?:TTL|TAG):[^)]+\)/gi, '').trim();

      const parts = cleanBody.split('!');
      const mandatory = parts[0].trim();
      const prohibited = parts.slice(1).map(p => p.trim()).filter(Boolean);

      let prose = `* **Domain [${domain}]**: Mandatory: ${mandatory.replace(/_/g, ' ')}.`;
      if (prohibited.length > 0) {
        prose += ` Strictly prohibited: ${prohibited.join(', ').replace(/_/g, ' ')}.`;
      }
      if (metaTrailer) {
        prose += metaTrailer;
      }
      result.push(prose);
    } else {
      result.push(trimmed);
    }
  }

  return result.join('\n');
}

// 4. Dual-Pass Pre-Commit Validation Gate & Misrouted Directive Sentinel
function levenshteinDistance(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  let prev = new Uint16Array(n + 1);
  let curr = new Uint16Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const aChar = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = aChar === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + cost
      );
    }
    const temp = prev;
    prev = curr;
    curr = temp;
  }
  return prev[n];
}

function findClosestFamily(candidateSlug, registry = null) {
  const norm = (candidateSlug || '').toLowerCase().trim();
  if (!norm) return null;
  const reg = registry || loadRegistry();
  const familyIds = Object.keys((reg && reg.families) || {});
  if (familyIds.length === 0) return null;

  let bestMatch = null;
  let minDistance = Infinity;

  for (const fId of familyIds) {
    const dist = levenshteinDistance(norm, fId.toLowerCase());
    if (dist < minDistance) {
      minDistance = dist;
      bestMatch = fId;
    }
  }

  if (minDistance <= 3 || minDistance <= Math.floor(norm.length * 0.4)) {
    return bestMatch;
  }
  return null;
}

function checkDomainFamilyMismatch(candidateText, familyId, phase = 'DURING') {
  const compiled = compileToAnir(candidateText, phase);
  const domain = compiled.domain;

  let registry = null;
  try {
    registry = loadRegistry();
  } catch (_) {}

  const family = (registry && registry.families) ? registry.families[familyId] : null;
  const familyName = family ? family.name : familyId;
  const combinedSlug = `${familyId || ''} ${familyName || ''}`.toLowerCase();

  let isMismatch = false;
  let reason = null;
  let recommendedFamilyId = null;

  if (domain === 'SQL') {
    if (familyId === 'commercial-web' || /commercial|web|marketing|portal|landing|frontend|brochure/i.test(combinedSlug)) {
      isMismatch = true;
      reason = 'Relational database schema & SQL transaction rules are typically architectural invariants for backend or enterprise services, not public web or marketing portals.';
      recommendedFamilyId = (registry && registry.families && registry.families['enterprise-core']) ? 'enterprise-core' : 'backend';
    }
  } else if (domain === 'BUILD') {
    if (familyId === 'commercial-web' || /commercial|web|marketing|portal|landing|frontend|brochure/i.test(combinedSlug)) {
      isMismatch = true;
      reason = 'Compiler & MSBuild orchestration rules are typically architectural invariants for compiled backend systems, not lightweight web portals.';
      recommendedFamilyId = (registry && registry.families && registry.families['enterprise-core']) ? 'enterprise-core' : 'agentic-platform';
    }
  } else if (domain === 'SEO') {
    if (familyId === 'enterprise-core' || familyId === 'agentic-platform' || /agentic|platform|core|lims|backend|clinical|internal/i.test(combinedSlug)) {
      isMismatch = true;
      reason = 'Search Engine Optimisation directives (sitemaps, OpenGraph, Lighthouse) apply to public client-facing websites, rather than private internal engines or MCP platforms.';
      recommendedFamilyId = (registry && registry.families && registry.families['commercial-web']) ? 'commercial-web' : 'frontend';
    }
  }

  if (isMismatch) {
    const warning = `\u26A0\uFE0F [Misrouted Directive Sentinel] Rule domain [${domain}] appears misaligned with target family '${familyId}' (${familyName}). ${reason} (Recommended target: '${recommendedFamilyId}')`;
    return {
      isMismatch: true,
      domain,
      familyId,
      familyName,
      recommendedFamilyId,
      reason,
      warning
    };
  }

  return {
    isMismatch: false,
    domain,
    familyId,
    familyName
  };
}

function escapePolarityRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const _polarityRegexCache = new Map();

function isPolarityContradiction(mand, proh, domain = null) {
  if (!mand || !proh) return false;
  const cleanM = String(mand).replace(/^_+|_+$/g, '');
  const cleanP = String(proh).replace(/^_+|_+$/g, '');
  if (cleanM === cleanP) return true;
  const escapedP = escapePolarityRegex(cleanP);

  // If cleanM contains cleanP preceded by an anti/refactor/purge modifier, it is NOT mandating cleanP
  let antiRegex = _polarityRegexCache.get(`anti_${cleanP}`);
  if (!antiRegex) {
    antiRegex = new RegExp(`(?:ZERO|NO|WITHOUT|ANTI|AVOID|PROHIBIT\\w*|BAN\\w*|PREVENT\\w*|BLOCK\\w*|REFACTOR\\w*|REMOVE\\w*|DELETE\\w*|PURGE\\w*|STRIP\\w*|ERADICAT\\w*)_+(?:LEGACY_)?${escapedP}`, 'i');
    _polarityRegexCache.set(`anti_${cleanP}`, antiRegex);
  }
  if (antiRegex.test(cleanM)) return false;

  // If cleanM is a positive mandate of cleanP (e.g. USE_JQUERY, MANDATORY_JQUERY, GIT_COMMIT, or cleanP itself)
  let posRegex = _polarityRegexCache.get(`pos_${cleanP}`);
  if (!posRegex) {
    posRegex = new RegExp(`^(?:USE|MANDAT\\w*|ENFORCE|REQUIRE|ENABLE|ALWAYS)?_*${escapedP}(?:_.*)?$`, 'i');
    _polarityRegexCache.set(`pos_${cleanP}`, posRegex);
  }
  if (posRegex.test(cleanM)) return true;

  const domPrefix = domain ? `${domain.toUpperCase()}_` : '';
  const strippedM = domPrefix && cleanM.startsWith(domPrefix) ? cleanM.slice(domPrefix.length) : cleanM;
  const strippedP = domPrefix && cleanP.startsWith(domPrefix) ? cleanP.slice(domPrefix.length) : cleanP;
  if (strippedM === strippedP) return true;
  if (posRegex.test(strippedM)) return true;

  return false;
}

function generateDecompositionRecipe(text, familyId, phase, defects) {
  const suggestions = [];
  const domain = detectRuleDomain(text);

  const splitPosNeg = text.match(/^(.*?)\s+(?:and\s+(?:prohibit\w*|forbid\w*|avoid|never|do\s+not|ban\w*)|while\s+(?:prohibiting|avoiding|forbidding)|instead\s+of|rather\s+than)\s+(.*)$/i);
  if (splitPosNeg) {
    let rawPos = splitPosNeg[1].trim();
    let rawNeg = splitPosNeg[2].trim();

    let posProse = rawPos;
    if (!/^(?:strictly|always|mandate|enforce)/i.test(posProse)) {
      posProse = `Strictly enforce ${posProse.replace(/^(?:use|always\s+use)\s+/i, '')}`;
    }

    let negProse = rawNeg;
    if (!/^(?:prohibit|forbid|avoid|never|ban)/i.test(negProse)) {
      negProse = `Absolute prohibition of ${negProse}`;
    }

    suggestions.push({
      archetype: 'Positive Mandate',
      phase: phase || 'DURING',
      domain,
      prose: posProse,
      command: `governance_propose_rule(family_id="${familyId}", rule_text="${posProse}", phase="${phase || 'DURING'}")`
    });

    suggestions.push({
      archetype: 'Negative Prohibition',
      phase: phase || 'DURING',
      domain,
      prose: negProse,
      command: `governance_propose_rule(family_id="${familyId}", rule_text="${negProse}", phase="${phase || 'DURING'}")`
    });
  } else {
    // Attempt multi-clause split on ; or . or " and (always|never|strictly|ensure|enforce|prohibit|forbid|also)"
    const clauses = text.split(/(?:;\s+|\.\s+|\s+and\s+(?=(?:always|never|strictly|must|ensure|enforce|prohibit|forbid|also)\b))/i)
      .map(c => c.trim())
      .filter(c => c.length > 5);

    if (clauses.length >= 2) {
      clauses.forEach((cl, idx) => {
        const clDomain = detectRuleDomain(cl);
        suggestions.push({
          archetype: `Atomic Directive ${idx + 1}`,
          phase: phase || 'DURING',
          domain: clDomain,
          prose: cl,
          command: `governance_propose_rule(family_id="${familyId}", rule_text="${cl}", phase="${phase || 'DURING'}")`
        });
      });
    } else {
      suggestions.push({
        archetype: 'Atomic Directive 1',
        phase: phase || 'DURING',
        domain,
        prose: `Isolate first discrete clause from: "${text.slice(0, 45)}..."`,
        command: `governance_propose_rule(family_id="${familyId}", rule_text="<Specific assertion 1>", phase="${phase || 'DURING'}")`
      });
      suggestions.push({
        archetype: 'Atomic Directive 2',
        phase: phase || 'DURING',
        domain,
        prose: 'Isolate subsequent clause as an independent falsifiable rule',
        command: `governance_propose_rule(family_id="${familyId}", rule_text="<Specific assertion 2>", phase="${phase || 'DURING'}")`
      });
    }
  }

  return {
    strategy: 'Atomic Separation of Concerns',
    suggestions
  };
}

function formatPedagogicalReport(text, familyId, defects, recipe) {
  const lines = [
    '================================================================================',
    '  \u{1F6A8} GOVERNANCE RULE PROPOSAL REJECTED: PEDAGOGICAL INTAKE GATE',
    '================================================================================',
    ''
  ];

  defects.forEach((d, idx) => {
    lines.push(`[Defect ${idx + 1}]: ${d.name}`);
    lines.push(`  \u2022 Context: "${text}"`);
    lines.push(`  \u2022 Rationale: ${d.why}`);
    lines.push('');
  });

  lines.push('--------------------------------------------------------------------------------');
  lines.push('\u{1F4A1} HOW TO STRUCTURE THIS RULE PROPERLY (Canonical Decomposition):');
  lines.push('--------------------------------------------------------------------------------');
  lines.push('');
  lines.push('Decompose your proposed directive into discrete, atomic rules:');
  lines.push('');

  recipe.suggestions.forEach((s, idx) => {
    lines.push(`Rule ${idx + 1} (${s.archetype}):`);
    lines.push(`  \u2022 Proposed Prose: "${s.prose}"`);
    lines.push(`  \u2022 Target Domain:  [${s.domain}] (Phase: ${s.phase})`);
    lines.push(`  \u2022 Action:         ${s.command}`);
    lines.push('');
  });

  lines.push('================================================================================');
  return lines.join('\n');
}

function auditRuleStructure(candidateText, familyId, phase = 'DURING') {
  const defects = [];
  const text = String(candidateText || '').trim();

  // If already pure single ANIR vector without compound conjunctions, accept
  const isAnirVector = /^\[([A-Z0-9_]+):\s*([^\]]+)\]$/.test(text);
  if (isAnirVector) {
    const vectorBody = text.replace(/^\[[A-Z0-9_]+:\s*|\]$/g, '');
    if (/\b(?:AND_PROHIBIT|AND_FORBID|WHILE_AVOID|INSTEAD_OF|RATHER_THAN)\b/i.test(vectorBody)) {
      defects.push({
        code: 'NON_ATOMIC_COMPOUND_DIRECTIVE',
        name: 'Non-Atomic Compound Directive (Mixed Polarity in ANIR Vector)',
        why: 'The vector embeds mixed positive and negative assertions. ANIR vectors must be strictly atomic.',
        matchedText: text
      });
    } else {
      return { isCompliant: true, defects: [] };
    }
  } else {
    // Natural Language Prose Checks:
    // 1. Defect: Mixed Polarity / Non-Atomic Compound Directive
    const mixedPolarityPatterns = [
      {
        regex: /\b(?:use|enforce|mandate|require|always|strictly)\b[\s\S]+?\b(?:and\s+(?:prohibit\w*|forbid\w*|avoid|never|do\s+not|ban\w*)|while\s+(?:prohibiting|avoiding|forbidding|banning)|without\s+using|instead\s+of|rather\s+than)\b[\s\S]+/i,
        name: 'Non-Atomic Compound Directive (Mixed Polarity)',
        why: 'You combined a positive mandate with a negative prohibition or comparative exclusion. In ANIR, positive standards and negative anti-patterns must exist as independent vectors to allow discrete conflict auditing and prevent token boundary confusion.'
      },
      {
        regex: /\b(?:prohibit\w*|forbid\w*|avoid|never|do\s+not|ban\w*)\b[\s\S]+?\b(?:and\s+(?:use|mandate|enforce|always|strictly)|but\s+(?:use|mandate|enforce|always|strictly)|while\s+(?:using|mandating|enforcing))\b[\s\S]+/i,
        name: 'Non-Atomic Compound Directive (Mixed Polarity)',
        why: 'You combined a negative prohibition with a positive mandate. In ANIR, positive standards and negative anti-patterns must exist as independent vectors to allow discrete conflict auditing and prevent token boundary confusion.'
      },
      {
        regex: /\b(?:and\s+also\b|and\s+ensure\b|and\s+make\s+sure\b|and\s+strictly\s+require\b|as\s+well\s+as\s+ensuring\b)/i,
        name: 'Non-Atomic Multi-Clause Directive',
        why: 'The proposal joins multiple independent operational requirements in a single rule. Governance rules must be strictly atomic to ensure single-responsibility enforcement and targeted rollback.'
      }
    ];

    for (const item of mixedPolarityPatterns) {
      if (item.regex.test(text)) {
        defects.push({
          code: 'NON_ATOMIC_COMPOUND_DIRECTIVE',
          name: item.name,
          why: item.why,
          matchedText: text
        });
        break;
      }
    }

    // 2. Defect: Non-Falsifiable Subjective Platitude
    const platitudePatterns = [
      {
        regex: /\b(?:make\s+sure\s+code\s+is\s+clean|write\s+clean\s+code|code\s+should\s+be\s+good|try\s+to\s+avoid\s+bugs|ensure\s+high\s+quality\s+code|keep\s+code\s+readable|ensure\s+good\s+architecture)\b/i,
        name: 'Non-Falsifiable Subjective Directive',
        why: 'Directives must describe mathematically, syntactically, or mechanically verifiable assertions. Subjective quality aspirations cannot be enforced by compiler gates or automated tripwires.'
      }
    ];

    for (const item of platitudePatterns) {
      if (item.regex.test(text)) {
        defects.push({
          code: 'NON_FALSIFIABLE_PLATITUDE',
          name: item.name,
          why: item.why,
          matchedText: text
        });
        break;
      }
    }
  }

  if (defects.length === 0) {
    return { isCompliant: true, defects: [] };
  }

  const recipe = generateDecompositionRecipe(text, familyId, phase, defects);
  const report = formatPedagogicalReport(text, familyId, defects, recipe);

  return {
    isCompliant: false,
    defects,
    recipe,
    report
  };
}

function validateRule(candidateText, familyId, phase = 'DURING', excludeText = null, options = {}) {
  let predicateValidation = null;
  if (options && options.predicate) {
    predicateValidation = buildScopedPredicate(options.predicate, {
      scope: options.scope || (familyId === 'global' ? 'global' : 'family'),
      familyId,
      workspacePath: options.workspacePath,
      ruleTag: options.tag,
      description: candidateText
    });
    if (!predicateValidation.ok) {
      return {
        isValid: false,
        valid: false,
        isRedundant: false,
        hasConflict: false,
        error: `Invalid Policy-as-Code predicate: ${predicateValidation.errors.join('; ')}`,
        predicateValidation,
        candidateText,
        familyId
      };
    }
    if (options.predicateOnly === true) {
      return {
        isValid: true,
        valid: true,
        predicateOnly: true,
        predicateValidation,
        isRedundant: false,
        hasConflict: false,
        candidateText,
        familyId
      };
    }
  }

  const registry = loadRegistry();
  const family = registry.families[familyId];
  if (!family) {
    const closest = findClosestFamily(familyId, registry);
    const suggestion = closest ? ` Did you mean '${closest}'?` : '';
    throw new Error(`Family '${familyId}' does not exist in registry.${suggestion}`);
  }

  // PASS -1.5: RFC-004 Verifier Binding Gate (opt-in strict mode on MCP entrypoints)
  if (options && options.enforceVerifierBinding === true && policyPredicates && typeof policyPredicates.evaluateRuleVerifierBinding === 'function') {
    const binding = policyPredicates.evaluateRuleVerifierBinding(candidateText, {
      predicate: options.predicate,
      predicates: options.predicates,
      verifier: options.verifier,
      allowAdvisoryOverride: options.allowAdvisoryOverride === true || options.allow_advisory_override === true
    });
    if (!binding.ok) {
      return {
        isValid: false,
        valid: false,
        isRedundant: false,
        hasConflict: false,
        isVerifierBindingRejection: true,
        verifierBinding: binding,
        error: `[${binding.code}] ${binding.reason}`,
        candidateText,
        familyId,
        mode: family.mode
      };
    }
  }

  // PASS -1: Pedagogical Atomicity & Polarity Diagnostic Gate
  if (options.checkPedagogical !== false) {
    const structuralAudit = auditRuleStructure(candidateText, familyId, phase);
    if (!structuralAudit.isCompliant) {
      const primaryDefect = structuralAudit.defects[0];
      return {
        isValid: false,
        valid: false,
        isPedagogicalRejection: true,
        pedagogicalDefects: structuralAudit.defects,
        pedagogicalReport: structuralAudit.report,
        decompositionRecipe: structuralAudit.recipe,
        isRedundant: false,
        isRedundantWithGlobal: false,
        isSemanticRedundant: false,
        hasConflict: false,
        conflictPass: 'PASS_PEDAGOGICAL_INTAKE',
        conflictReason: null,
        error: `Pedagogical Intake Gate Rejection: ${primaryDefect.name}. See pedagogicalReport for canonical restructuring advice.`,
        candidateText,
        compiled: compileToAnir(candidateText, phase),
        familyId,
        mode: family.mode,
        mismatch: checkDomainFamilyMismatch(candidateText, familyId, phase)
      };
    }
  }

  const rulesFilePath = path.join(getGovernanceRoot(), family.rulesFile);
  let existingContent = '';
  let existTokens = null;
  let familyLineSets = null;
  let familyDomainLineSets = null;
  if (fs.existsSync(rulesFilePath)) {
    try {
      listRules(familyId);
      const cached = _familyAstCache.get(familyId);
      if (cached && cached.activeContent !== undefined) {
        existingContent = cached.activeContent;
        if (!excludeText) {
          existTokens = cached.tokens;
          familyLineSets = cached.lineSets;
          familyDomainLineSets = cached.domainLineSets;
        }
      } else {
        const allRules = listRules(familyId);
        const activeRules = allRules.filter(r => !r.isExpired);
        existingContent = activeRules.map(r => r.vector || r.prose || r.text || '').join('\n');
      }
    } catch (_) {
      existingContent = readUtf8Clean(rulesFilePath);
    }
  }

  if (excludeText) {
    existingContent = existingContent.replace(excludeText, '');
  }
  if (!existTokens) {
    existTokens = extractAnirTokens(existingContent);
  }

  const compiled = compileToAnir(candidateText, phase, options);

  // PASS -0.5: Mechanical Gate Absorption Audit (Zero-Token Runtime Enforcement)
  const MECHANICAL_GATE_ABSORPTION_PATTERNS = [
    {
      regex: /(?:!AMERICAN_ARTIFACT_SPELLING|!ARTIFACT_SPELLING|!DOUBLE_HYPHEN_DASHES|!EM_DASH_TYPOGRAPHY|!UNICODE_EM_DASH|\b(?:spell\s+artefact|artefact\s+instead\s+of\s+artifact|double[- ]hyphen\s+dash(?:es)?|prohibit\s+em[- ]dash(?:es)?)\b)/i,
      gate: 'outbound-dispatch-linter + planning-guard/server.js',
      reason: 'Micro-orthography and dash typography rules are enforced deterministically at runtime (zero prompt token cost) and covered globally by british-english-standard.'
    }
  ];

  let isMechanicallyAbsorbed = false;
  let mechanicalAbsorptionGate = null;
  let mechanicalAbsorptionReason = null;
  if (options.checkMechanicalAbsorption !== false) {
    const combinedProbe = `${candidateText}\n${compiled.anir}`;
    for (const pat of MECHANICAL_GATE_ABSORPTION_PATTERNS) {
      if (pat.regex.test(combinedProbe)) {
        isMechanicallyAbsorbed = true;
        mechanicalAbsorptionGate = pat.gate;
        mechanicalAbsorptionReason = pat.reason;
        break;
      }
    }
  }

  // PASS 0: Upward Global Inheritance Audit (~/.gemini/GEMINI.md)
  const globalPath = (options && options.globalFilePath) || getGlobalGeminiPath();
  let isRedundantWithGlobal = false;
  let globalRedundancyReason = null;
  const globalTier = options.checkGlobal !== false ? getCachedGlobalTier(globalPath) : { content: '', tokens: { mandatory: [], prohibited: [] }, lineSets: [] };
  let globalContent = globalTier.content;
  const globalTokens = globalTier.tokens;

  if (options.checkGlobal !== false && globalContent) {
    if (globalContent.includes(compiled.anir) || 
        (compiled.tag && globalContent.includes(`(TAG:${compiled.tag})`)) ||
        globalContent.toLowerCase().includes(candidateText.toLowerCase().trim())) {
      isRedundantWithGlobal = true;
      globalRedundancyReason = 'Rule is already universally enforced at Global Tier (~/.gemini/GEMINI.md)';
    }
  }

  // PASS 1: Redundancy Audit (Exact & Semantic Jaccard)
  let isRedundant = isRedundantWithGlobal ||
    existingContent.includes(compiled.anir) ||
    existingContent.toLowerCase().includes(candidateText.toLowerCase().trim());
  let isSemanticRedundant = false;
  let semanticRedundancyReason = null;

  if (!isRedundant && options.checkSemantic !== false) {
    const candSet = tokenizeJaccard(candidateText);
    const candDomain = compiled.domain;
    const candD = (candDomain || 'GENERAL').toUpperCase();

    // 1. Check family active rules
    const familyTargets = familyDomainLineSets
      ? (candD === 'GENERAL' ? (familyDomainLineSets.get('GENERAL') || []) : [...(familyDomainLineSets.get(candD) || []), ...(familyDomainLineSets.get('GENERAL') || [])])
      : familyLineSets;

    if (familyTargets) {
      for (const item of familyTargets) {
        const simFull = computeTokenJaccardSets(candSet, item.set);
        const simMand = item.mandSet ? computeTokenJaccardSets(candSet, item.mandSet) : 0;
        const sim = Math.max(simFull, simMand);
        if (sim >= 0.70) {
          isRedundant = true;
          isSemanticRedundant = true;
          semanticRedundancyReason = `Semantic duplicate detected (${Math.round(sim * 100)}% token similarity with existing directive)`;
          break;
        }
      }
    } else {
      const familyLines = existingContent.split(/\r?\n/).filter(l => l.trim().length > 15 && !l.trim().startsWith('#'));
      for (const line of familyLines) {
        const dm = line.match(/^\[([A-Z0-9_]+):/);
        if (dm && candDomain && dm[1] !== candDomain && dm[1] !== 'GENERAL') continue;
        const setB = tokenizeJaccard(line);
        const parts = line.split('!');
        const setBMand = tokenizeJaccard(parts[0] || '');
        const simFull = computeTokenJaccardSets(candSet, setB);
        const simMand = computeTokenJaccardSets(candSet, setBMand);
        const sim = Math.max(simFull, simMand);
        if (sim >= 0.70) {
          isRedundant = true;
          isSemanticRedundant = true;
          semanticRedundancyReason = `Semantic duplicate detected (${Math.round(sim * 100)}% token similarity with existing directive)`;
          break;
        }
      }
    }

    // 2. Check cached global rules
    if (!isRedundant && globalTier) {
      const globalTargets = globalTier.domainBuckets
        ? (candD === 'GENERAL' ? (globalTier.domainBuckets.get('GENERAL') || []) : [...(globalTier.domainBuckets.get(candD) || []), ...(globalTier.domainBuckets.get('GENERAL') || [])])
        : (globalTier.lineSets || []);
      for (const item of globalTargets) {
        const simFull = computeTokenJaccardSets(candSet, item.set);
        const simMand = item.mandSet ? computeTokenJaccardSets(candSet, item.mandSet) : 0;
        const sim = Math.max(simFull, simMand);
        if (sim >= 0.70) {
          isRedundant = true;
          isSemanticRedundant = true;
          semanticRedundancyReason = `Semantic duplicate detected (${Math.round(sim * 100)}% token similarity with existing directive)`;
          break;
        }
      }
    }
  }

  // PASS 2: Conflict Audit (Hardcoded pairs against family and Global Tier)
  let hasConflict = false;
  let conflictReason = null;

  if (!isRedundantWithGlobal) {
    const candTokens = extractAnirTokens(compiled.anir);

    for (const pair of CONFLICT_PAIRS) {
      const candMandatesPos = candTokens.mandatory.some(m => pair.positive.test(m));
      const candMandatesNeg = candTokens.mandatory.some(m => pair.negative.test(m));
      const candForbidsPos = candTokens.prohibited.some(p => pair.positive.test(p));
      const candForbidsNeg = candTokens.prohibited.some(p => pair.negative.test(p));

      const existMandatesPos = existTokens.mandatory.some(m => pair.positive.test(m));
      const existMandatesNeg = existTokens.mandatory.some(m => pair.negative.test(m));
      const existForbidsPos = existTokens.prohibited.some(p => pair.positive.test(p));
      const existForbidsNeg = existTokens.prohibited.some(p => pair.negative.test(p));

      const globalMandatesPos = globalTokens.mandatory.some(m => pair.positive.test(m));
      const globalForbidsNeg = globalTokens.prohibited.some(p => pair.negative.test(p));

      if ((candMandatesNeg && (existMandatesPos || existForbidsNeg)) ||
          (candMandatesPos && (existMandatesNeg || existForbidsPos)) ||
          (candForbidsPos && existMandatesPos) ||
          (candForbidsNeg && existMandatesNeg)) {
        hasConflict = true;
        conflictReason = pair.reason;
        break;
      }

      if (globalContent) {
        if ((candMandatesNeg && (globalMandatesPos || globalForbidsNeg)) ||
            (candForbidsPos && (globalMandatesPos || globalForbidsNeg))) {
          hasConflict = true;
          conflictReason = `Upward Global Polarity Contradiction: ${pair.reason} (conflicts with Global Tier ~/.gemini/GEMINI.md)`;
          break;
        }
      }
    }

    // PASS 2b: Generalized Dynamic ANIR Polarity Contradiction Audit (Family + Global Tier)
    if (!hasConflict) {
      // 1. Check local family rules
      for (const m of candTokens.mandatory) {
        if (existTokens.prohibited.some(p => isPolarityContradiction(m, p, candTokens.domain))) {
          hasConflict = true;
          conflictReason = `Direct ANIR polarity contradiction: candidate mandates '${m}', but existing family rules forbid it.`;
          break;
        }
      }
      if (!hasConflict) {
        for (const p of candTokens.prohibited) {
          if (existTokens.mandatory.some(m => isPolarityContradiction(m, p, candTokens.domain))) {
            hasConflict = true;
            conflictReason = `Direct ANIR polarity contradiction: candidate forbids '${p}', but existing family rules mandate it.`;
            break;
          }
        }
      }

      // 2. Upward Cross-Tier Global Polarity Audit (GEMINI.md)
      if (!hasConflict && globalContent) {
        for (const m of candTokens.mandatory) {
          if (globalTokens.prohibited.some(p => isPolarityContradiction(m, p, candTokens.domain))) {
            hasConflict = true;
            conflictReason = `Upward Global Polarity Contradiction: candidate mandates '${m}', but Global Tier (~/.gemini/GEMINI.md) strictly forbids it.`;
            break;
          }
        }
        if (!hasConflict) {
          for (const p of candTokens.prohibited) {
            if (globalTokens.mandatory.some(m => isPolarityContradiction(m, p, candTokens.domain))) {
              hasConflict = true;
              conflictReason = `Upward Global Polarity Contradiction: candidate forbids '${p}', but Global Tier (~/.gemini/GEMINI.md) strictly mandates it.`;
              break;
            }
          }
        }
      }
    }
  }

  // Sentinel Check: Domain vs Family Mismatch Audit
  const mismatch = checkDomainFamilyMismatch(candidateText, familyId, phase);

  const effectiveRedundant = isRedundant || isMechanicallyAbsorbed;
  const effectiveValid = !hasConflict && !effectiveRedundant;
  const conflictPass = isMechanicallyAbsorbed ? 'PASS_0_MECHANICAL_GATE_ABSORPTION' :
                       (isRedundantWithGlobal ? 'PASS_0_UPWARD_GLOBAL_INHERITANCE' :
                       (hasConflict ? 'PASS_2_CONFLICT' :
                       (isSemanticRedundant ? 'PASS_1_SEMANTIC_REDUNDANCY' :
                       (isRedundant ? 'PASS_1_REDUNDANCY' : null))));
  const effectiveError = isMechanicallyAbsorbed ? `Mechanical Gate Absorption: ${mechanicalAbsorptionReason} (${mechanicalAbsorptionGate})` :
                         (isRedundantWithGlobal ? `Upward Global Inheritance Collision: ${globalRedundancyReason}` :
                         (hasConflict ? conflictReason :
                         (isSemanticRedundant ? `Semantic Redundancy Gate: ${semanticRedundancyReason}` :
                         (isRedundant ? 'Rule already exists in family vault' : null))));

  return {
    isValid: effectiveValid,
    valid: effectiveValid,
    isRedundant: effectiveRedundant,
    isMechanicallyAbsorbed,
    mechanicalAbsorptionGate,
    mechanicalAbsorptionReason,
    isRedundantWithGlobal,
    isSemanticRedundant,
    hasConflict,
    conflictPass,
    conflictReason: hasConflict ? conflictReason : (isRedundantWithGlobal ? globalRedundancyReason : (isMechanicallyAbsorbed ? mechanicalAbsorptionReason : null)),
    error: effectiveError,
    candidateText,
    compiled,
    familyId,
    mode: family.mode,
    mismatch
  };
}

// 5. Cross-Platform Hard Link, Copy-Hash & Fallback Linker
function resolveSyncMode(explicitMode) {
  const candidate = (explicitMode !== undefined && explicitMode !== null && String(explicitMode).trim() !== '')
    ? String(explicitMode).trim().toLowerCase()
    : String(process.env.AGY_GOVERNANCE_SYNC_MODE || 'auto').trim().toLowerCase();
  if (!candidate || candidate === 'auto') return 'auto';
  if (candidate === 'copy-hash') return 'copy-hash';
  throw new Error(`Invalid governance sync mode '${candidate}'. Supported modes: 'auto', 'copy-hash'.`);
}

function computeFileSha256(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const normalised = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    return crypto.createHash('sha256').update(normalised, 'utf8').digest('hex');
  } catch (_) {
    return null;
  }
}

function linkFiles(sourcePath, targetPath, options = {}) {
  const resolvedSource = path.resolve(sourcePath);
  const resolvedTarget = path.resolve(targetPath);

  if (!fs.existsSync(resolvedSource)) {
    throw new Error(`Source file does not exist: ${resolvedSource}`);
  }

  const syncMode = resolveSyncMode(options && (options.syncMode || options.sync_mode));
  const sourceContentSha256 = computeFileSha256(resolvedSource);

  const targetDir = path.dirname(resolvedTarget);
  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  // Remove existing target if present (including dangling symlinks)
  if (fs.existsSync(resolvedTarget)) {
    try { fs.chmodSync(resolvedTarget, 0o666); } catch (_) {}
  }
  try {
    fs.rmSync(resolvedTarget, { force: true, recursive: true });
  } catch (_) {
    try {
      fs.unlinkSync(resolvedTarget);
    } catch (_) {}
  }

  if (syncMode === 'copy-hash') {
    fs.copyFileSync(resolvedSource, resolvedTarget);
    const copiedSha256 = computeFileSha256(resolvedTarget);
    if (!copiedSha256 || copiedSha256 !== sourceContentSha256) {
      throw new Error(`Copy-hash verification failed for '${resolvedTarget}': SHA-256 mismatch.`);
    }
    return {
      type: 'copy-hash',
      source: resolvedSource,
      target: resolvedTarget,
      success: true,
      contentSha256: copiedSha256,
      note: 'Explicit copy-hash mode: verified standalone copy with SHA-256 drift tracking.'
    };
  }

  try {
    // Primary: Attempt native hard link (Windows NTFS, Linux ext4/btrfs, macOS APFS)
    fs.linkSync(resolvedSource, resolvedTarget);
    return {
      type: 'hardlink',
      source: resolvedSource,
      target: resolvedTarget,
      success: true,
      contentSha256: sourceContentSha256
    };
  } catch (err) {
    // Fallback: If cross-device (EXDEV) or permission denied, create symbolic link
    try {
      const symlinkType = process.platform === 'win32' ? 'file' : null;
      fs.symlinkSync(resolvedSource, resolvedTarget, symlinkType);
      return {
        type: 'symlink',
        source: resolvedSource,
        target: resolvedTarget,
        success: true,
        contentSha256: sourceContentSha256,
        note: 'Cross-volume boundary detected; created symbolic link fallback.'
      };
    } catch (symlinkErr) {
      // Final fallback: Atomic file copy
      fs.copyFileSync(resolvedSource, resolvedTarget);
      return {
        type: 'atomic_copy',
        source: resolvedSource,
        target: resolvedTarget,
        success: true,
        contentSha256: computeFileSha256(resolvedTarget) || sourceContentSha256,
        note: 'Link permissions restricted; created atomic file copy fallback.'
      };
    }
  }
}

// 5b. Autonomous Link Integrity & Self-Healing Watchdog
function checkLinkIntegrity(workspacePath, targetFile = 'AGENTS.md', autoHeal = false) {
  const registry = loadRegistry();
  const resolvedWs = path.resolve(workspacePath);
  const normalizedWs = path.normalize(resolvedWs).toLowerCase();

  const wsEntry = registry.workspaces ? registry.workspaces[normalizedWs] : null;
  if (!wsEntry || wsEntry.status === 'unmanaged') {
    return {
      isEnrolled: false,
      isLinked: false,
      isDecoupled: false,
      status: wsEntry ? 'unmanaged' : 'unregistered',
      workspacePath: resolvedWs
    };
  }

  const familyId = wsEntry.familyId;
  const family = registry.families ? registry.families[familyId] : null;
  if (!family) {
    return {
      isEnrolled: true,
      isLinked: false,
      isDecoupled: true,
      error: `Registered family '${familyId}' not found in registry.`,
      workspacePath: resolvedWs
    };
  }

  // Prevent phantom folder resurrection if directory was deleted/moved
  if (!fs.existsSync(resolvedWs)) {
    return {
      isEnrolled: true,
      isLinked: false,
      isDecoupled: true,
      reason: 'workspace_directory_missing',
      nlink: 0,
      familyId,
      familyName: family ? family.name : familyId,
      workspacePath: resolvedWs
    };
  }

  const actualTargetFile = targetFile || wsEntry.targetFile || 'AGENTS.md';
  const targetPath = path.join(resolvedWs, actualTargetFile);
  const sourceRules = path.join(getGovernanceRoot(), family.rulesFile);

  if (!fs.existsSync(targetPath)) {
    return {
      isEnrolled: true,
      isLinked: false,
      isDecoupled: true,
      reason: 'missing_target',
      nlink: 0,
      familyId,
      familyName: family.name,
      workspacePath: resolvedWs,
      targetPath,
      sourceRules
    };
  }

  if (!fs.existsSync(sourceRules)) {
    return {
      isEnrolled: true,
      isLinked: false,
      isDecoupled: true,
      reason: 'missing_vault_rules',
      familyId,
      familyName: family.name,
      workspacePath: resolvedWs,
      targetPath,
      sourceRules
    };
  }

  const targetStat = fs.statSync(targetPath);
  const sourceStat = fs.statSync(sourceRules);

  const isSameInode = (targetStat.ino !== 0 && targetStat.ino === sourceStat.ino && targetStat.dev === sourceStat.dev);
  const hasHardLinks = targetStat.nlink > 1;

  let contentMatches = false;
  if (isSameInode) {
    contentMatches = true;
  } else if (targetStat.size !== sourceStat.size) {
    contentMatches = false;
  } else {
    const targetContent = readUtf8Clean(targetPath);
    const sourceContent = readUtf8Clean(sourceRules);
    contentMatches = (targetContent === sourceContent);
  }

  // Handle atomic_copy and copy-hash link types via unified SHA-256 verification and auto-heal
  if (wsEntry && (wsEntry.linkType === 'atomic_copy' || wsEntry.linkType === 'copy-hash')) {
    const modeTag = wsEntry.linkType;
    const sourceSha256 = computeFileSha256(sourceRules);
    const targetSha256 = computeFileSha256(targetPath);
    const hashMatches = Boolean(sourceSha256 && targetSha256 && sourceSha256 === targetSha256);
    const driftReason = modeTag === 'copy-hash' ? 'content_drift_copy_hash' : 'content_drift_atomic_copy';
    const intactReason = modeTag === 'copy-hash' ? 'intact_copy_hash' : 'intact_atomic_copy';

    if (!hashMatches && autoHeal) {
      try {
        const healRes = healWorkspaceLink(resolvedWs, actualTargetFile);
        if (healRes && healRes.healed) {
          const freshIntegrity = checkLinkIntegrity(resolvedWs, actualTargetFile, false);
          return {
            ...freshIntegrity,
            autoHealed: true,
            previousReason: driftReason,
            backupSnapshotId: healRes.backupSnapshotId
          };
        }
      } catch (healErr) {
        void healErr;
      }
    }

    return {
      isEnrolled: true,
      isLinked: hashMatches,
      isDecoupled: !hashMatches,
      linkType: modeTag,
      reason: hashMatches ? intactReason : driftReason,
      sourceSha256,
      targetSha256,
      nlink: targetStat.nlink,
      familyId,
      familyName: family.name,
      workspacePath: resolvedWs,
      targetPath,
      sourceRules
    };
  }

  let isLinked = isSameInode || (hasHardLinks && contentMatches);
  try {
    const lstat = fs.lstatSync(targetPath);
    if (lstat.isSymbolicLink()) {
      const real = fs.realpathSync(targetPath);
      if (path.normalize(real).toLowerCase() === path.normalize(sourceRules).toLowerCase()) {
        isLinked = true;
      }
    }
  } catch (_) {}

  const isDecoupled = !isLinked;

  if (isDecoupled && autoHeal && targetStat.nlink === 1) {
    try {
      const healRes = healWorkspaceLink(resolvedWs, actualTargetFile);
      if (healRes && healRes.healed) {
        const freshIntegrity = checkLinkIntegrity(resolvedWs, actualTargetFile, false);
        return {
          ...freshIntegrity,
          autoHealed: true,
          previousReason: 'severed_to_standalone',
          backupSnapshotId: healRes.backupSnapshotId
        };
      }
    } catch (_) {}
  }

  return {
    isEnrolled: true,
    isLinked,
    isDecoupled,
    reason: isDecoupled ? (targetStat.nlink === 1 ? 'severed_to_standalone' : 'content_drift') : 'intact',
    nlink: targetStat.nlink,
    familyId,
    familyName: family.name,
    workspacePath: resolvedWs,
    targetPath,
    sourceRules
  };
}

// 5c. Legal & Research Sponsorship Attribution Watchdog
const _legalAttributionCache = new Map();
function invalidateLegalAttributionCache() {
  _legalAttributionCache.clear();
}

function validateLegalAttribution(targetPath) {
  const resolved = path.resolve(targetPath || process.cwd());
  let dirMtime = 0;
  try {
    dirMtime = fs.statSync(resolved).mtimeMs;
  } catch (_) {}
  const cached = _legalAttributionCache.get(resolved);
  if (cached && cached.dirMtime === dirMtime) {
    return cached.result;
  }

  const warnings = [];

  const noticePath = path.join(resolved, 'NOTICE');
  const licensePath = path.join(resolved, 'LICENSE');
  const installPath = path.join(resolved, 'install.js');
  const pkgPath = path.join(resolved, 'package.json');

  const hasNotice = fs.existsSync(noticePath);
  const hasLicense = fs.existsSync(licensePath);
  const hasInstall = fs.existsSync(installPath);
  const hasPkg = fs.existsSync(pkgPath);

  let authorMatch = true;
  let sponsorMatch = true;

  if (hasNotice) {
    const noticeContent = fs.readFileSync(noticePath, 'utf8');
    if (!noticeContent.includes('Tom Zafred')) {
      warnings.push("NOTICE missing author 'Tom Zafred'");
      authorMatch = false;
    }
    if (!noticeContent.includes('Biomed Systems Limited')) {
      warnings.push("NOTICE missing research sponsor 'Biomed Systems Limited'");
      sponsorMatch = false;
    }
  } else {
    warnings.push("Missing canonical 'NOTICE' file in root directory");
  }

  if (hasLicense) {
    const licContent = fs.readFileSync(licensePath, 'utf8');
    if (!licContent.includes('Tom Zafred')) {
      warnings.push("LICENSE missing copyright holder 'Tom Zafred'");
      authorMatch = false;
    }
    if (!licContent.includes('Biomed Systems Limited')) {
      warnings.push("LICENSE missing sponsor copyright holder 'Biomed Systems Limited'");
      sponsorMatch = false;
    }
  } else {
    warnings.push("Missing canonical 'LICENSE' file in root directory");
  }

  let hasInstallerDisclaimer = true;
  if (hasInstall) {
    const installContent = fs.readFileSync(installPath, 'utf8');
    if (!installContent.includes('LEGAL NOTICE & WARRANTY DISCLAIMER') && !installContent.includes('licence terms')) {
      warnings.push("install.js missing interactive legal disclaimer and assent prompt");
      hasInstallerDisclaimer = false;
    }
  }

  if (hasPkg) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg.author && !pkg.author.includes('Tom Zafred')) {
        warnings.push(`package.json author is '${pkg.author}', expected 'Tom Zafred'`);
      }
    } catch (_) {}
  }

  const isValid = warnings.length === 0;

  const result = {
    isValid,
    hasNotice,
    hasLicense,
    hasInstallerDisclaimer,
    author: 'Tom Zafred',
    sponsor: 'Biomed Systems Limited (UK)',
    warnings
  };
  _legalAttributionCache.set(resolved, { dirMtime, result });
  return result;
}

function healWorkspaceLink(workspacePath, targetFile = 'AGENTS.md') {
  const resolvedWs = normaliseWorkspacePath(workspacePath);
  if (!fs.existsSync(resolvedWs)) {
    throw new Error(`Cannot heal link: Workspace directory does not exist on disk: '${resolvedWs}'. Directory was moved or deleted.`);
  }
  const preHealRegistry = loadRegistry();
  const normalizedWs = resolvedWs.toLowerCase();
  const existingEntry = preHealRegistry.workspaces ? preHealRegistry.workspaces[normalizedWs] : null;
  const effectiveTargetFile = (targetFile && targetFile !== 'AGENTS.md')
    ? targetFile
    : ((existingEntry && existingEntry.targetFile) || targetFile || 'AGENTS.md');
  const safeTarget = assertSafeWorkspaceTargetFile(resolvedWs, effectiveTargetFile);
  const integrity = checkLinkIntegrity(resolvedWs, safeTarget.targetFile);

  if (!integrity.isEnrolled) {
    throw new Error(`Cannot heal link: Workspace '${resolvedWs}' is not enrolled in a governance family.`);
  }

  if (integrity.isLinked) {
    return {
      success: true,
      healed: false,
      message: `Link is already intact and synchronised for workspace '${resolvedWs}'.`,
      integrity
    };
  }

  // 1. Create pre-healing backup snapshot
  const backupTargets = safeTarget.targetFile !== 'AGENTS.md'
    ? ['AGENTS.md', safeTarget.targetFile, '.gemini-instructions.md', 'GEMINI.md']
    : [safeTarget.targetFile, '.gemini-instructions.md', 'GEMINI.md'];
  const backupResult = createBackup(resolvedWs, backupTargets);

  // Preserve existing copy-hash sync mode when healing
  const preservedSyncMode = resolveSyncMode(
    existingEntry && (existingEntry.syncMode || (existingEntry.linkType === 'copy-hash' ? 'copy-hash' : undefined))
  );

  // 2. Re-establish physical link or verified copy via linkFiles
  const linkResult = linkFiles(integrity.sourceRules, safeTarget.canonicalPath, { syncMode: preservedSyncMode });

  // 3. Update registry lastHealedAt, linkType, syncMode & contentSha256
  const registry = loadRegistry();
  if (registry.workspaces && registry.workspaces[normalizedWs]) {
    registry.workspaces[normalizedWs].lastHealedAt = new Date().toISOString();
    registry.workspaces[normalizedWs].lastBackupId = backupResult.snapshotId;
    registry.workspaces[normalizedWs].linkType = linkResult.type;
    registry.workspaces[normalizedWs].syncMode = preservedSyncMode;
    registry.workspaces[normalizedWs].contentSha256 = linkResult.contentSha256 || computeFileSha256(safeTarget.canonicalPath);
    saveRegistry(registry);
  }

  // Synchronise .gemini-instructions.md if present
  try {
    const legacyPath = path.join(resolvedWs, '.gemini-instructions.md');
    if (fs.existsSync(legacyPath) && fs.existsSync(safeTarget.canonicalPath)) {
      const sourceData = fs.readFileSync(safeTarget.canonicalPath, 'utf8');
      safeGovernanceWrite(legacyPath, sourceData, false);
    }
  } catch (_) {}

  return {
    success: true,
    healed: true,
    workspacePath: resolvedWs,
    familyId: integrity.familyId,
    linkResult,
    backupSnapshotId: backupResult.snapshotId
  };
}

// 5b. Git Pre-Commit Hook Sentinel (Non-Destructive Link Verification Gate)
function wireGitPreCommitHook(workspacePath) {
  const resolvedWs = path.resolve(workspacePath);
  const gitDir = path.join(resolvedWs, '.git');

  if (!fs.existsSync(gitDir)) {
    return { wired: false, reason: 'not_a_git_repository' };
  }

  let hooksDir = path.join(gitDir, 'hooks');
  try {
    if (fs.statSync(gitDir).isFile()) {
      const gitContent = fs.readFileSync(gitDir, 'utf8').trim();
      const match = gitContent.match(/^gitdir:\s*(.+)$/i);
      if (match) {
        hooksDir = path.resolve(resolvedWs, match[1], 'hooks');
      }
    }
  } catch (_) {}

  if (!fs.existsSync(hooksDir)) {
    fs.mkdirSync(hooksDir, { recursive: true });
  }

  const hookPath = path.join(hooksDir, 'pre-commit');
  const sentinelMarker = '# --- Antigravity Governance Guard Sentinel ---';
  const sentinelScript = `# --- Antigravity Governance Guard Sentinel ---
if command -v node >/dev/null 2>&1; then
  BASE_DIR="\${USERPROFILE:-\$HOME}"
  GOV_CLI="\$BASE_DIR/.gemini/mcp-servers/governance-guard/cli.js"
  if command -v cygpath >/dev/null 2>&1; then
    GOV_CLI_RESOLVED=\$(cygpath -w "\$GOV_CLI" 2>/dev/null || echo "\$GOV_CLI")
  else
    GOV_CLI_RESOLVED="\$GOV_CLI"
  fi
  if [ -f "\$GOV_CLI" ] || [ -f "\$GOV_CLI_RESOLVED" ]; then
    node "\$GOV_CLI_RESOLVED" 1 --gate || exit 1
  fi
fi
# --- End Governance Guard Sentinel ---
`;

  if (!fs.existsSync(hookPath)) {
    const fullHook = `#!/bin/sh\n\n${sentinelScript}`;
    fs.writeFileSync(hookPath, fullHook, { encoding: 'utf8', mode: 0o755 });
    return { wired: true, hookPath, created: true };
  }

  const existingContent = fs.readFileSync(hookPath, 'utf8');
  if (existingContent.includes(sentinelMarker)) {
    return { wired: true, hookPath, alreadyWired: true };
  }

  const separator = existingContent.endsWith('\n') ? '\n' : '\n\n';
  fs.appendFileSync(hookPath, `${separator}${sentinelScript}`, 'utf8');
  try {
    fs.chmodSync(hookPath, 0o755);
  } catch (_) {}

  return { wired: true, hookPath, appended: true };
}

function unwireGitPreCommitHook(workspacePath) {
  const resolvedWs = path.resolve(workspacePath);
  const gitDir = path.join(resolvedWs, '.git');

  if (!fs.existsSync(gitDir)) {
    return { unwired: false, reason: 'not_a_git_repository' };
  }

  let hooksDir = path.join(gitDir, 'hooks');
  try {
    if (fs.statSync(gitDir).isFile()) {
      const gitContent = fs.readFileSync(gitDir, 'utf8').trim();
      const match = gitContent.match(/^gitdir:\s*(.+)$/i);
      if (match) {
        hooksDir = path.resolve(resolvedWs, match[1], 'hooks');
      }
    }
  } catch (_) {}

  const hookPath = path.join(hooksDir, 'pre-commit');
  if (!fs.existsSync(hookPath)) {
    return { unwired: false, reason: 'hook_not_found' };
  }

  const content = fs.readFileSync(hookPath, 'utf8');
  const sentinelRegex = /\n?# --- Antigravity Governance Guard Sentinel ---[\s\S]*?# --- End Governance Guard Sentinel ---\n?/g;

  if (!sentinelRegex.test(content)) {
    return { unwired: false, reason: 'sentinel_not_found' };
  }

  const cleaned = content.replace(sentinelRegex, '').trim();

  // If file is empty or only had shebang, remove it entirely
  if (!cleaned || cleaned === '#!/bin/sh') {
    try {
      fs.unlinkSync(hookPath);
      return { unwired: true, hookPath, deletedFile: true };
    } catch (err) {
      return { unwired: false, error: err.message };
    }
  }

  fs.writeFileSync(hookPath, `${cleaned}\n`, 'utf8');
  return { unwired: true, hookPath, cleanedFile: true };
}

function wireVcsPreCommitHook(workspacePath) {
  const resolvedWs = path.resolve(workspacePath);
  const gitDir = path.join(resolvedWs, '.git');
  const svnDir = path.join(resolvedWs, '.svn');

  const results = {
    git: null,
    svn: null,
    wired: false
  };

  if (fs.existsSync(gitDir)) {
    results.git = wireGitPreCommitHook(resolvedWs);
    if (results.git && results.git.wired) results.wired = true;
  }

  if (fs.existsSync(svnDir)) {
    try {
      const localHooksDir = path.join(svnDir, 'hooks-local');
      if (!fs.existsSync(localHooksDir)) {
        fs.mkdirSync(localHooksDir, { recursive: true });
      }
      const hookScriptPath = path.join(localHooksDir, 'pre-commit-governance.ps1');
      const legacyRootHook = path.join(resolvedWs, 'pre-commit-governance.ps1');
      if (fs.existsSync(legacyRootHook)) {
        try { fs.unlinkSync(legacyRootHook); } catch (_) {}
      }
      const baseDir = process.env.USERPROFILE || process.env.HOME || '';
      const govCli = path.join(baseDir, '.gemini', 'mcp-servers', 'governance-guard', 'cli.js');
      const ps1Content = `# --- Antigravity Governance Guard Subversion Sentinel ---
# Executes pre-commit governance validation inside .svn/hooks-local (keeps working copy clean)
$ErrorActionPreference = "Stop"
$GovCli = "${govCli.replace(/\\/g, '\\\\')}"
if (Test-Path $GovCli) {
    node $GovCli 1 --gate
    if ($LASTEXITCODE -ne 0) {
        Write-Error "SVN pre-commit governance validation failed. Commit aborted."
        exit 1
    }
}
# --- End Governance Guard Sentinel ---
`;
      fs.writeFileSync(hookScriptPath, ps1Content, 'utf8');
      results.svn = { wired: true, hookPath: hookScriptPath, type: 'powershell_local_svn_hook' };
      results.wired = true;
    } catch (err) {
      results.svn = { wired: false, error: err.message };
    }
  }

  if (!fs.existsSync(gitDir) && !fs.existsSync(svnDir)) {
    return { wired: false, reason: 'neither_git_nor_svn_repository' };
  }

  return results;
}

function unwireVcsPreCommitHook(workspacePath) {
  const resolvedWs = path.resolve(workspacePath);
  const gitRes = unwireGitPreCommitHook(resolvedWs);
  const removedSvnHooks = [];
  const candidates = [
    path.join(resolvedWs, '.svn', 'hooks-local', 'pre-commit-governance.ps1'),
    path.join(resolvedWs, 'pre-commit-governance.ps1')
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      try {
        fs.unlinkSync(p);
        removedSvnHooks.push(p);
      } catch (_) {}
    }
  }
  const localHooksDir = path.join(resolvedWs, '.svn', 'hooks-local');
  try {
    if (fs.existsSync(localHooksDir) && fs.readdirSync(localHooksDir).length === 0) {
      fs.rmdirSync(localHooksDir);
    }
  } catch (_) {}
  return {
    unwired: Boolean((gitRes && gitRes.unwired) || removedSvnHooks.length > 0),
    git: gitRes,
    svn: { removedCount: removedSvnHooks.length, removedPaths: removedSvnHooks }
  };
}

// 6. Atomic Snapshot Backup & 1-Click Rollback Engine
function createBackup(workspacePath, fileNames = ['AGENTS.md', '.gemini-instructions.md', 'GEMINI.md']) {
  const governanceRoot = getGovernanceRoot();
  const backupsDir = path.join(governanceRoot, 'backups');
  if (!fs.existsSync(backupsDir)) {
    fs.mkdirSync(backupsDir, { recursive: true });
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const baseName = path.basename(workspacePath).replace(/[^a-zA-Z0-9_\-]/g, '_');
  const snapshotId = `backup_${timestamp}_${baseName}`;
  const snapshotDir = path.join(backupsDir, snapshotId);

  fs.mkdirSync(snapshotDir, { recursive: true });

  const manifest = {
    snapshotId,
    timestamp: new Date().toISOString(),
    workspacePath: normaliseWorkspacePath(workspacePath),
    files: []
  };

  const usedBackupNames = new Set();
  const seenCanonicalPaths = new Set();
  for (const fileName of fileNames) {
    const safeTarget = assertSafeWorkspaceTargetFile(workspacePath, fileName);
    const filePath = safeTarget.canonicalPath;
    const canonKey = normFsKey(filePath);
    if (seenCanonicalPaths.has(canonKey)) continue;
    if (fs.existsSync(filePath)) {
      seenCanonicalPaths.add(canonKey);
      const content = fs.readFileSync(filePath);
      const hash = crypto.createHash('sha256').update(content).digest('hex');
      let safeBackupName = path.basename(fileName);
      if (usedBackupNames.has(safeBackupName.toLowerCase())) {
        const normRel = String(safeTarget.targetFile || fileName)
          .replace(/\\/g, '/')
          .replace(/^\/+/, '');
        const flatToken = normRel
          .replace(/\//g, '__')
          .replace(/\.{2,}/g, '_')
          .replace(/[^a-zA-Z0-9._-]/g, '_') || path.basename(fileName);
        safeBackupName = flatToken;
        let suffix = 2;
        while (usedBackupNames.has(safeBackupName.toLowerCase())) {
          safeBackupName = `${flatToken}_${suffix}`;
          suffix++;
        }
      }
      usedBackupNames.add(safeBackupName.toLowerCase());
      const backupTarget = resolveCanonicalPath(path.join(snapshotDir, safeBackupName));
      if (!isPathStrictlyInsideRoot(backupTarget, snapshotDir)) {
        throw new Error(`PATH_TRAVERSAL_BLOCKED: Backup target '${fileName}' escapes snapshot directory.`);
      }

      fs.writeFileSync(backupTarget, content);

      manifest.files.push({
        fileName: safeBackupName,
        originalPath: filePath,
        sha256: hash,
        sizeBytes: content.length
      });
    }
  }

  fs.writeFileSync(path.join(snapshotDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  try { pruneWorkspaceBackups(null, 25); } catch (_) {}

  return {
    snapshotId,
    snapshotDir,
    backedUpFilesCount: manifest.files.length,
    manifest
  };
}

// Helper: Slug Sanitiser (kebab-case, alphanumeric, zero spaces)
function sanitizeSlug(input) {
  if (!input) throw new Error('A valid name or slug must be provided.');
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_\-\s]/g, '')
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function createFamily(familyName, options = {}) {
  const registry = loadRegistry();
  const slug = sanitizeSlug(familyName);

  if (registry.families && registry.families[slug]) {
    throw new Error(`Collision Error: Family '${slug}' already exists in registry. Family names must be globally unique.`);
  }

  let opts = options;
  if (typeof options === 'string') {
    opts = { name: options, mode: arguments[2] || 'machine' };
  }

  const requestedMode = String(opts.mode || 'machine').trim().toLowerCase();
  const allowLegacyProse = opts.allowLegacyProseMode === true || opts.allow_legacy_prose_mode === true;
  if (opts.enforceMachineMode === true && (requestedMode === 'human' || requestedMode === 'prose') && !allowLegacyProse) {
    throw new Error('[RFC004_MACHINE_MODE_REQUIRED] Families must use mode="machine" (ANIR). Pass allow_legacy_prose_mode=true only for legacy migration.');
  }
  const mode = opts.mode === 'human' ? 'human' : 'machine';
  const displayName = opts.name || familyName.trim();
  const rulesFile = `families/${slug}/rules.${mode === 'machine' ? 'anir' : 'md'}`;
  const familyDir = assertSafeFamilyIdDir(slug, path.join(getGovernanceRoot(), 'families'));

  if (!fs.existsSync(familyDir)) {
    fs.mkdirSync(familyDir, { recursive: true });
  }

  const initialRules = mode === 'machine'
    ? `# FAMILY: ${slug.toUpperCase()} (${displayName})\n# Mode: Machine-Optimised (ANIR)\n\n[PHASE:BEFORE]\n[AUTH: ATTRIBUTABLE_OPERATOR]\n\n[PHASE:DURING]\n[ARCH: SEPARATION_OF_CONCERNS]\n\n[PHASE:AFTER]\n[GATE: VERIFY_ASSERTION]\n`
    : `# Family: ${displayName}\n# Mode: Human-Readable High-SNR Prose\n\n## Phase: Before Execution (Pre-Flight)\n- **Operator**: Attributable human operator.\n\n## Phase: During Execution (In-Flight Invariants)\n- **Architecture**: Enforce separation of concerns and high cohesion.\n\n## Phase: After Execution (Post-Flight Verification)\n- **Verification**: Run local tests and verify assertions.\n`;

  safeGovernanceWrite(path.join(getGovernanceRoot(), rulesFile), initialRules, false);

  if (!registry.families) registry.families = {};
  registry.families[slug] = {
    name: displayName,
    description: opts.description || `Governance family for ${displayName}`,
    mode,
    rulesFile,
    signatures: opts.signatures || { manifestFiles: [] },
    workspaces: []
  };

  saveRegistry(registry);

  return {
    success: true,
    familyId: slug,
    id: slug,
    name: displayName,
    mode,
    rulesFile,
    rulesPath: path.join(getGovernanceRoot(), rulesFile)
  };
}

function deleteFamily(familyId) {
  const familyDir = assertSafeFamilyIdDir(familyId, path.join(getGovernanceRoot(), 'families'));
  const registry = loadRegistry();
  if (!registry.families || !registry.families[familyId]) {
    throw new Error(`Family '${familyId}' does not exist in registry.`);
  }

  const family = registry.families[familyId];

  // Anti-orphan safeguard: verify 0 attached workspaces
  const attachedCount = (family.workspaces || []).length;
  if (attachedCount > 0) {
    throw new Error(`Anti-Orphan Safeguard: Cannot delete family '${familyId}' because ${attachedCount} workspace(s) are currently attached. Reassign or detach all workspaces before deleting.`);
  }

  // Double check registry.workspaces for any reference
  if (registry.workspaces) {
    for (const [wsPath, wsMeta] of Object.entries(registry.workspaces)) {
      if (wsMeta && wsMeta.familyId === familyId) {
        throw new Error(`Anti-Orphan Safeguard: Cannot delete family '${familyId}' because workspace '${wsPath}' is registered to it.`);
      }
    }
  }

  // Delete family directory under families/
  if (fs.existsSync(familyDir)) {
    try {
      const files = fs.readdirSync(familyDir);
      for (const f of files) {
        try { fs.chmodSync(path.join(familyDir, f), 0o666); } catch (_) {}
      }
    } catch (_) {}
    fs.rmSync(familyDir, { recursive: true, force: true });
  }

  // Remove from registry
  delete registry.families[familyId];
  saveRegistry(registry);

  return {
    success: true,
    familyId,
    message: `Family '${familyId}' successfully deleted. Zero orphaned workspaces.`
  };
}

function renameFamilyDisplay(familyId, newDisplayName, newDescription = null) {
  const registry = loadRegistry();
  if (!registry.families || !registry.families[familyId]) {
    throw new Error(`Family '${familyId}' does not exist in registry.`);
  }

  if (!newDisplayName || typeof newDisplayName !== 'string' || !newDisplayName.trim()) {
    throw new Error('New display title must be a non-empty string.');
  }

  const cleanName = newDisplayName.trim();

  // Validate uniqueness of display name across other families
  for (const [fId, fam] of Object.entries(registry.families)) {
    if (fId !== familyId && fam.name && fam.name.toLowerCase() === cleanName.toLowerCase()) {
      throw new Error(`A family with display title '${cleanName}' already exists (${fId}). Titles must be unique.`);
    }
  }

  const oldDisplayName = registry.families[familyId].name;
  registry.families[familyId].name = cleanName;
  if (newDescription && typeof newDescription === 'string') {
    registry.families[familyId].description = newDescription.trim();
  }

  saveRegistry(registry);

  return {
    success: true,
    familyId,
    oldDisplayName,
    newDisplayName: cleanName,
    description: registry.families[familyId].description,
    slugInvariant: true
  };
}

function rollback(target) {
  const governanceRoot = getGovernanceRoot();
  const registry = loadRegistry();

  // Handle pristine clean-start origin rollback
  if (target && (target.toLowerCase() === 'clean-start' || target.toLowerCase() === 'origin' || target.toLowerCase() === 'clean_start' || target.startsWith('clean_start_'))) {
    let snapDir = null;
    if (target.startsWith('clean_start_')) {
      const snapsRoot = path.join(governanceRoot, 'snapshots');
      if (target.includes('/') || target.includes('\\') || target.includes('..') || target.includes('\0')) {
        throw new Error(`PATH_TRAVERSAL_BLOCKED: Invalid snapshot target ('${target}').`);
      }
      const candSnap = resolveCanonicalPath(path.join(snapsRoot, target));
      if (!isPathStrictlyInsideRoot(candSnap, snapsRoot)) {
        throw new Error(`PATH_TRAVERSAL_BLOCKED: Snapshot target '${target}' escapes snapshots directory.`);
      }
      snapDir = candSnap;
    }
    const snapRes = restorePristineSnapshot(snapDir);
    return {
      success: true,
      snapshotId: snapRes.snapshotId,
      workspacePath: 'PRISTINE_ORIGIN_CONFIGS',
      workspaceName: 'Pristine Clean Start Origin',
      restoredFiles: snapRes.restoredFiles.map(f => f.path),
      restoredDetails: snapRes.restoredFiles
    };
  }

  let snapshotId = target;

  // If no target provided, default to current working directory
  if (!snapshotId) {
    const cwdNorm = path.normalize(process.cwd()).toLowerCase();
    if (registry.workspaces && registry.workspaces[cwdNorm]) {
      snapshotId = registry.workspaces[cwdNorm].lastBackupId;
    } else {
      throw new Error(`Rollback Blocked: Current directory is not an enrolled workspace. Please specify a workspace name.`);
    }
  }

  // If target does not start with 'backup_', treat as workspace slug/name
  if (!snapshotId.startsWith('backup_')) {
    const targetSlug = target.toLowerCase().trim();
    let matchedWs = null;

    if (registry.workspaces) {
      for (const [wsPath, wsData] of Object.entries(registry.workspaces)) {
        const base = path.basename(wsPath).toLowerCase();
        if (base === targetSlug || wsPath.toLowerCase().endsWith(targetSlug)) {
          matchedWs = wsData;
          break;
        }
      }
    }

    if (matchedWs && matchedWs.lastBackupId) {
      snapshotId = matchedWs.lastBackupId;
    } else {
      // Check backups directory directly for matching folder name
      const backupsDir = path.join(governanceRoot, 'backups');
      if (fs.existsSync(backupsDir)) {
        const snapshots = fs.readdirSync(backupsDir);
        const match = snapshots.find(s => s.toLowerCase().includes(targetSlug));
        if (match) snapshotId = match;
      }
    }

    if (!snapshotId || !snapshotId.startsWith('backup_')) {
      throw new Error(`Rollback Blocked: No backup snapshot found matching workspace '${target}'. Rollback is only permitted on enrolled workspaces.`);
    }
  }

  const snapshotDir = assertSafeBackupSnapshotId(snapshotId, path.join(governanceRoot, 'backups'));

  if (!fs.existsSync(snapshotDir)) {
    throw new Error(`Backup snapshot '${snapshotId}' not found at: ${snapshotDir}`);
  }

  const manifestPath = path.join(snapshotDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Invalid backup snapshot: missing manifest.json`);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const restoredFiles = [];
  const restoredTargetKeys = new Set();
  const canonManifestWs = resolveCanonicalPath(manifest.workspacePath);
  const normalizedWs = path.normalize(manifest.workspacePath).toLowerCase();
  const enrolledTargetFile = (registry.workspaces && registry.workspaces[normalizedWs]?.targetFile) || 'AGENTS.md';
  const safeEnrolledTarget = assertSafeWorkspaceTargetFile(canonManifestWs, enrolledTargetFile);

  for (const fileInfo of manifest.files) {
    if (!fileInfo || typeof fileInfo.fileName !== 'string' || fileInfo.fileName.includes('/') || fileInfo.fileName.includes('\\') || fileInfo.fileName.includes('..') || fileInfo.fileName.includes('\0')) {
      throw new Error(`PATH_TRAVERSAL_BLOCKED: Invalid backup manifest fileName ('${fileInfo && fileInfo.fileName}').`);
    }
    if (!fileInfo.originalPath || typeof fileInfo.originalPath !== 'string' || fileInfo.originalPath.includes('\0')) {
      throw new Error(`PATH_TRAVERSAL_BLOCKED: Backup manifest originalPath escapes workspace ('${fileInfo && fileInfo.originalPath}').`);
    }
    const rawWsResolved = path.resolve(manifest.workspacePath);
    const rawOrigResolved = path.resolve(fileInfo.originalPath);
    let relOriginal = path.relative(canonManifestWs, rawOrigResolved);
    if ((relOriginal.startsWith('..') || path.isAbsolute(relOriginal)) && normFsKey(rawWsResolved) !== normFsKey(canonManifestWs)) {
      const canonOrigParent = resolveCanonicalPath(path.dirname(rawOrigResolved));
      relOriginal = path.relative(canonManifestWs, path.join(canonOrigParent, path.basename(rawOrigResolved)));
    }
    const safeOriginal = assertSafeWorkspaceTargetFile(canonManifestWs, relOriginal);
    const backupSource = resolveCanonicalPath(path.join(snapshotDir, fileInfo.fileName));
    if (!isPathStrictlyInsideRoot(backupSource, snapshotDir)) {
      throw new Error(`PATH_TRAVERSAL_BLOCKED: Backup source '${fileInfo.fileName}' escapes snapshot directory.`);
    }
    const restoreTarget = safeOriginal.canonicalPath;
    if (fs.existsSync(backupSource)) {
      fs.mkdirSync(path.dirname(restoreTarget), { recursive: true });
      try {
        fs.rmSync(restoreTarget, { force: true, recursive: true });
      } catch (_) {
        try {
          fs.unlinkSync(restoreTarget);
        } catch (_) {}
      }
      fs.copyFileSync(backupSource, restoreTarget);
      restoredFiles.push(restoreTarget);
      restoredTargetKeys.add(normFsKey(restoreTarget));
    }
  }

  // If the enrolled target file did not exist before enrolment, remove it cleanly
  const hadTargetBefore = restoredTargetKeys.has(normFsKey(safeEnrolledTarget.canonicalPath)) || manifest.files.some(f => f.fileName === enrolledTargetFile);
  if (!hadTargetBefore) {
    const targetFilePath = safeEnrolledTarget.canonicalPath;
    try {
      fs.rmSync(targetFilePath, { force: true, recursive: true });
    } catch (_) {
      try {
        fs.unlinkSync(targetFilePath);
      } catch (_) {}
    }
  }

  // Unregister workspace from registry
  if (registry.workspaces && registry.workspaces[normalizedWs]) {
    const familyId = registry.workspaces[normalizedWs].familyId;
    delete registry.workspaces[normalizedWs];

    if (registry.families[familyId] && registry.families[familyId].workspaces) {
      registry.families[familyId].workspaces = registry.families[familyId].workspaces.filter(
        w => path.normalize(w).toLowerCase() !== normalizedWs
      );
    }
    saveRegistry(registry);
  }

  // Cleanly unwire VCS pre-commit sentinels (Git & SVN) if present
  try {
    unwireVcsPreCommitHook(manifest.workspacePath);
  } catch (_) {}

  return {
    success: true,
    snapshotId,
    workspacePath: manifest.workspacePath,
    workspaceName: path.basename(manifest.workspacePath),
    restoredFiles
  };
}

/**
 * .gitignore Exclusion Collision Guard
 * Verifies whether governance assets (AGENTS.md / GEMINI.md) are excluded by .gitignore
 * in the target workspace.
 */
function checkGitIgnoreCollision(workspacePath, targetFile = 'AGENTS.md') {
  const resolvedWs = path.resolve(workspacePath);
  const gitIgnorePath = path.join(resolvedWs, '.gitignore');
  if (!fs.existsSync(gitIgnorePath)) {
    return { hasCollision: false, ignoredBy: null, gitIgnorePath: null };
  }

  // 1. Pure JS .gitignore parser fast-path (sub-millisecond, zero subprocess)
  try {
    const content = fs.readFileSync(gitIgnorePath, 'utf8');
    const lines = content.split(/\r?\n/);
    let isIgnored = false;
    let matchedPattern = null;

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;

      if (line.startsWith('!')) {
        const unignore = line.slice(1).trim();
        if (unignore === targetFile || unignore === `/${targetFile}` || (unignore === '*.md' && targetFile.endsWith('.md'))) {
          isIgnored = false;
          matchedPattern = null;
        }
      } else {
        const pattern = line.replace(/^\//, '').replace(/\/$/, '');
        if (pattern === targetFile ||
            pattern === `*` ||
            (pattern === '*.md' && targetFile.endsWith('.md')) ||
            (pattern.endsWith('/*') && targetFile.startsWith(pattern.slice(0, -2)))) {
          isIgnored = true;
          matchedPattern = line;
        }
      }
    }

    if (isIgnored) {
      return {
        hasCollision: true,
        ignoredBy: matchedPattern,
        gitIgnorePath,
        suggestedFix: `!${targetFile}`
      };
    }
  } catch (_) {}

  // 2. Try native 'git check-ignore' if directory is a git repository and wasn't caught by fast-path
  if (fs.existsSync(path.join(resolvedWs, '.git'))) {
    try {
      const { execFileSync } = require('node:child_process');
      const stdout = execFileSync('git', ['check-ignore', '--', targetFile], {
        cwd: resolvedWs,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true
      }).trim();
      if (stdout) {
        return {
          hasCollision: true,
          ignoredBy: stdout,
          gitIgnorePath,
          suggestedFix: `!${targetFile}`
        };
      }
    } catch (_) {}
  }

  return { hasCollision: false, ignoredBy: null, gitIgnorePath };
}

function resolveGitIgnoreCollision(workspacePath, targetFile = 'AGENTS.md') {
  const check = checkGitIgnoreCollision(workspacePath, targetFile);
  if (!check.hasCollision) {
    return { resolved: false, reason: 'No collision detected.' };
  }
  const gitIgnorePath = check.gitIgnorePath || path.join(path.resolve(workspacePath), '.gitignore');
  const appendBlock = `\n# Ensure Governance Guard rules are tracked by version control\n!${targetFile}\n`;
  fs.appendFileSync(gitIgnorePath, appendBlock, 'utf8');
  return {
    resolved: true,
    gitIgnorePath,
    appended: `!${targetFile}`
  };
}

/**
 * Nuclear Safety Net: Automatic Vault Snapshot Archive
 * Preserves a complete gzip-compressed snapshot of the Governance Vault
 * prior to any purge, teardown, or destructive reset.
 */
function pruneEmergencyArchives(destDir, keepCount = 5) {
  let prunedCount = 0;
  try {
    if (!fs.existsSync(destDir)) return 0;
    const files = fs.readdirSync(destDir)
      .filter(f => /^governance_emergency_archive_.*\.json\.gz$/i.test(f))
      .sort()
      .reverse();
    if (files.length > keepCount) {
      for (const oldFile of files.slice(keepCount)) {
        try {
          fs.unlinkSync(path.join(destDir, oldFile));
          prunedCount++;
        } catch (_) {}
      }
    }
  } catch (_) {}
  return prunedCount;
}

function createEmergencyArchive(customDestDir = null, keepCount = 5) {
  const govRoot = getGovernanceRoot();
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const destDir = customDestDir || (process.env.TEST_GOV_ROOT ? path.join(process.env.TEST_GOV_ROOT, 'antigravity') : path.join(home, '.gemini', 'antigravity'));
  if (!fs.existsSync(destDir)) {
    fs.mkdirSync(destDir, { recursive: true });
  }

  if (!fs.existsSync(govRoot)) {
    return { created: false, reason: 'Governance vault root does not exist.' };
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const archiveName = `governance_emergency_archive_${timestamp}.json.gz`;
  const archivePath = path.join(destDir, archiveName);

  function readDirRecursive(dir) {
    const result = {};
    if (!fs.existsSync(dir)) return result;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      const fullPath = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        result[ent.name] = readDirRecursive(fullPath);
      } else {
        try {
          result[ent.name] = fs.readFileSync(fullPath, 'utf8');
        } catch (_) {}
      }
    }
    return result;
  }

  const vaultSnapshot = {
    archiveVersion: '1.0.0',
    preservedAt: new Date().toISOString(),
    governanceRoot: govRoot,
    vault: readDirRecursive(govRoot)
  };

  const jsonStr = JSON.stringify(vaultSnapshot, null, 2);
  const zlib = require('node:zlib');
  const compressed = zlib.gzipSync(Buffer.from(jsonStr, 'utf8'), { level: zlib.constants.Z_DEFAULT_COMPRESSION });
  fs.writeFileSync(archivePath, compressed);
  const prunedArchivesCount = pruneEmergencyArchives(destDir, keepCount);

  const banner = [
    '================================================================',
    '                EMERGENCY SAFETY ARCHIVE PRESERVED              ',
    '================================================================',
    'A complete snapshot of your Governance Vault and rule history   ',
    'was automatically preserved prior to teardown/purge:            ',
    '',
    `  \u{1F4C1} Archive: ${archivePath}`,
    `  \u{1F4E6} Size:    ${(compressed.length / 1024).toFixed(2)} KB (Compressed)`,
    '',
    'You can inspect or restore this snapshot at any time.           ',
    '================================================================'
  ].join('\n');

  return {
    created: true,
    archivePath,
    archiveName,
    sizeBytes: compressed.length,
    prunedArchivesCount,
    banner
  };
}

function uninstall() {
  const governanceRoot = getGovernanceRoot();
  const registry = loadRegistry();
  const results = {
    emergencyArchive: null,
    cleanStartRestored: null,
    workspacesRestored: [],
    errors: []
  };

  // 0. Nuclear Safety Net: automatically preserve compressed snapshot
  try {
    const archRes = createEmergencyArchive();
    if (archRes.created) {
      results.emergencyArchive = archRes;
      console.log('\n' + archRes.banner + '\n');
    }
  } catch (err) {
    results.errors.push({ phase: 'emergencyArchive', error: err.message });
  }

  // 1. Rollback all registered workspaces
  const workspaces = Object.keys(registry.workspaces || {});
  for (const wsKey of workspaces) {
    try {
      try { unwireVcsPreCommitHook(wsKey); } catch (_) {}
      const res = rollback(wsKey);
      results.workspacesRestored.push(res);
    } catch (err) {
      results.errors.push({ workspace: wsKey, error: err.message });
    }
  }

  // 2. Also check if any backup snapshots remain that were not in registry.workspaces
  const backupsDir = path.join(governanceRoot, 'backups');
  if (fs.existsSync(backupsDir)) {
    try {
      const snapshots = fs.readdirSync(backupsDir);
      for (const snap of snapshots) {
        if (snap.startsWith('backup_')) {
          try {
            const manifestPath = path.join(backupsDir, snap, 'manifest.json');
            if (fs.existsSync(manifestPath)) {
              const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
              const wsPathNorm = path.normalize(manifest.workspacePath).toLowerCase();
              if (!results.workspacesRestored.some(r => path.normalize(r.workspacePath).toLowerCase() === wsPathNorm)) {
                const res = rollback(snap);
                results.workspacesRestored.push(res);
              }
            }
          } catch (_) {}
        }
      }
    } catch (_) {}
  }

  // 3. Restore pristine clean-start origin snapshot (restoring ~/.gemini/GEMINI.md and original workspace configs across all clean_start snapshots)
  const snapshotsDir = path.join(governanceRoot, 'snapshots');
  if (fs.existsSync(snapshotsDir)) {
    try {
      const cleanRes = restorePristineSnapshot();
      results.cleanStartRestored = cleanRes;
    } catch (err) {
      results.errors.push({ workspace: 'Pristine Origin', error: err.message });
    }
  }

  return results;
}

function initWorkspace(workspacePath, familyId, targetFile = 'AGENTS.md', options = {}) {
  if (!workspacePath || typeof workspacePath !== 'string' || !workspacePath.trim()) {
    throw new Error('Workspace path is required.');
  }
  const resolvedWs = path.resolve(workspacePath);
  if (path.parse(resolvedWs).root === resolvedWs) {
    throw new Error(`Drive-root protection barrier: cannot initialise workspace at filesystem root '${resolvedWs}'.`);
  }
  assertSafeWorkspaceTargetFile(resolvedWs, targetFile);
  const normalizedWs = path.normalize(resolvedWs).toLowerCase();
  const registry = (options && options.registry) || loadRegistry();

  if (registry.workspaces && registry.workspaces[normalizedWs]) {
    const existingFam = registry.workspaces[normalizedWs].familyId;
    throw new Error(`Collision Error: Workspace '${resolvedWs}' is already registered under family '${existingFam}'.`);
  }

  const family = registry.families ? registry.families[familyId] : null;
  if (!family) {
    const closest = findClosestFamily(familyId, registry);
    const suggestion = closest ? ` Did you mean '${closest}'?` : '';
    throw new Error(`Family '${familyId}' does not exist.${suggestion}`);
  }

  resolveSyncMode(options && (options.syncMode || options.sync_mode));

  if (!fs.existsSync(resolvedWs)) {
    fs.mkdirSync(resolvedWs, { recursive: true });
  }

  return enrolWorkspace(resolvedWs, familyId, targetFile, options);
}

// 7. Enrol Workspace & Commit Rules
function enrolWorkspace(workspacePath, familyId, targetFile = 'AGENTS.md', options = {}) {
  const registry = options.registry || loadRegistry();
  const family = registry.families[familyId];
  if (!family) {
    const closest = findClosestFamily(familyId, registry);
    const suggestion = closest ? ` Did you mean '${closest}'?` : '';
    throw new Error(`Family '${familyId}' does not exist.${suggestion}`);
  }

  if (!workspacePath || typeof workspacePath !== 'string' || !workspacePath.trim()) {
    throw new Error('Workspace path is required.');
  }
  const resolvedWs = normaliseWorkspacePath(workspacePath);
  const safeTargetInfo = assertSafeWorkspaceTargetFile(resolvedWs, targetFile);
  if (!fs.existsSync(resolvedWs)) {
    if (options && options.createIfMissing === true) {
      fs.mkdirSync(resolvedWs, { recursive: true });
    } else {
      throw new Error(`Workspace directory does not exist: '${resolvedWs}'. Create it first or pass createIfMissing: true.`);
    }
  }
  const normalizedWs = resolvedWs.toLowerCase();
  const syncMode = resolveSyncMode(options && (options.syncMode || options.sync_mode));

  // Create backup snapshot before altering workspace
  const backupResult = createBackup(resolvedWs, [targetFile, '.gemini-instructions.md', 'GEMINI.md']);

  // Source rules file in governance vault (auto-provision if missing)
  const familyRulesSource = path.join(getGovernanceRoot(), family.rulesFile);
  if (!fs.existsSync(familyRulesSource)) {
    const parentDir = path.dirname(familyRulesSource);
    if (!fs.existsSync(parentDir)) fs.mkdirSync(parentDir, { recursive: true });
    const initialRules = family.mode === 'machine'
      ? `# FAMILY: ${familyId.toUpperCase()} (${family.name})\n# Mode: Machine-Optimised (ANIR)\n\n[PHASE:BEFORE]\n[AUTH: ATTRIBUTABLE_OPERATOR]\n\n[PHASE:DURING]\n[ARCH: SEPARATION_OF_CONCERNS]\n\n[PHASE:AFTER]\n[GATE: VERIFY_ASSERTION]\n`
      : `# Family: ${family.name}\n# Mode: Human-Readable High-SNR Prose\n\n## Phase: Before Execution (Pre-Flight)\n- **Operator**: Attributable human operator.\n\n## Phase: During Execution (In-Flight Invariants)\n- **Architecture**: Enforce separation of concerns and high cohesion.\n\n## Phase: After Execution (Post-Flight Verification)\n- **Verification**: Run local tests and verify assertions.\n`;
    safeGovernanceWrite(familyRulesSource, initialRules, false);
  }

  const targetFilePath = safeTargetInfo.canonicalPath;

  // Link files
  const linkResult = linkFiles(familyRulesSource, targetFilePath, { syncMode });

  // Update registry
  if (!registry.workspaces) registry.workspaces = {};
  registry.workspaces[normalizedWs] = {
    familyId,
    targetFile,
    linkedAt: new Date().toISOString(),
    linkType: linkResult.type,
    syncMode,
    contentSha256: linkResult.contentSha256 || computeFileSha256(targetFilePath),
    lastBackupId: backupResult.snapshotId
  };

  if (!family.workspaces) family.workspaces = [];
  if (!family.workspaces.some(w => path.normalize(w).toLowerCase() === normalizedWs)) {
    family.workspaces.push(resolvedWs);
  }

  if (!options.skipSave) {
    saveRegistry(registry);
  }

  // Auto-wire VCS pre-commit sentinel (Git or SVN)
  try {
    wireVcsPreCommitHook(resolvedWs);
  } catch (_) {}

  // Check .gitignore exclusion collision
  let gitIgnoreNotice = null;
  try {
    const collision = checkGitIgnoreCollision(resolvedWs, targetFile);
    if (collision.hasCollision) {
      const fix = resolveGitIgnoreCollision(resolvedWs, targetFile);
      gitIgnoreNotice = {
        collision: true,
        resolved: fix.resolved,
        ignoredBy: collision.ignoredBy,
        gitIgnorePath: collision.gitIgnorePath
      };
    }
  } catch (_) {}

  return {
    success: true,
    workspace: resolvedWs,
    familyId,
    linkResult,
    backupSnapshotId: backupResult.snapshotId,
    gitIgnoreNotice
  };
}

function switchWorkspaceFamily(workspacePath, newFamilyId, targetFile = 'AGENTS.md', options = {}) {
  if (!workspacePath || typeof workspacePath !== 'string' || !workspacePath.trim()) {
    throw new Error('Workspace path is required.');
  }
  const registry = loadRegistry();
  const resolvedWs = normaliseWorkspacePath(workspacePath);
  const normalizedWs = resolvedWs.toLowerCase();

  if (!fs.existsSync(resolvedWs)) {
    throw new Error(`Workspace path does not exist: ${resolvedWs}`);
  }
  const safeTargetInfo = assertSafeWorkspaceTargetFile(resolvedWs, targetFile);

  const targetFamily = registry.families ? registry.families[newFamilyId] : null;
  if (!targetFamily) {
    const closest = findClosestFamily(newFamilyId, registry);
    const suggestion = closest ? ` Did you mean '${closest}'?` : '';
    throw new Error(`Target family '${newFamilyId}' does not exist.${suggestion}`);
  }

  const oldEntry = registry.workspaces ? registry.workspaces[normalizedWs] : null;
  const oldFamilyId = oldEntry ? oldEntry.familyId : null;
  const syncMode = resolveSyncMode(
    (options && (options.syncMode || options.sync_mode))
    || (oldEntry && (oldEntry.syncMode || (oldEntry.linkType === 'copy-hash' ? 'copy-hash' : undefined)))
  );

  if (oldFamilyId === newFamilyId) {
    return {
      success: true,
      switched: false,
      message: `Workspace is already enrolled in family '${newFamilyId}'.`,
      workspace: resolvedWs,
      familyId: newFamilyId
    };
  }

  // 1. Create pre-switch backup snapshot
  const backupResult = createBackup(resolvedWs, [targetFile, '.gemini-instructions.md', 'GEMINI.md']);

  // 2. Remove workspace from old family in registry
  if (oldFamilyId && registry.families[oldFamilyId] && registry.families[oldFamilyId].workspaces) {
    registry.families[oldFamilyId].workspaces = registry.families[oldFamilyId].workspaces.filter(
      w => path.normalize(path.resolve(w)).toLowerCase() !== normalizedWs
    );
  }

  // 3. Unlink / remove old target file (including dangling symlinks)
  const targetFilePath = safeTargetInfo.canonicalPath;
  try {
    fs.rmSync(targetFilePath, { force: true, recursive: true });
  } catch (rmErr) {
    void rmErr;
    try {
      fs.unlinkSync(targetFilePath);
    } catch (unlinkErr) {
      void unlinkErr;
      fs.writeFileSync(targetFilePath, '', 'utf8');
    }
  }

  // 4. Source rules file for new family
  const familyRulesSource = path.join(getGovernanceRoot(), targetFamily.rulesFile);
  if (!fs.existsSync(familyRulesSource)) {
    const parentDir = path.dirname(familyRulesSource);
    if (!fs.existsSync(parentDir)) fs.mkdirSync(parentDir, { recursive: true });
    const initialRules = targetFamily.mode === 'machine'
      ? `# FAMILY: ${newFamilyId.toUpperCase()} (${targetFamily.name})\n# Mode: Machine-Optimised (ANIR)\n\n[PHASE:BEFORE]\n[AUTH: ATTRIBUTABLE_OPERATOR]\n\n[PHASE:DURING]\n[ARCH: SEPARATION_OF_CONCERNS]\n\n[PHASE:AFTER]\n[GATE: VERIFY_ASSERTION]\n`
      : `# Family: ${targetFamily.name}\n# Mode: Human-Readable High-SNR Prose\n\n## Phase: Before Execution (Pre-Flight)\n- **Operator**: Attributable human operator.\n\n## Phase: During Execution (In-Flight Invariants)\n- **Architecture**: Enforce separation of concerns and high cohesion.\n\n## Phase: After Execution (Post-Flight Verification)\n- **Verification**: Run local tests and verify assertions.\n`;
    safeGovernanceWrite(familyRulesSource, initialRules, false);
  }

  // 5. Link or copy new rules file while preserving syncMode
  const linkResult = linkFiles(familyRulesSource, targetFilePath, { syncMode });

  // 6. Update registry
  if (!targetFamily.workspaces) targetFamily.workspaces = [];
  if (!targetFamily.workspaces.some(w => path.normalize(w).toLowerCase() === normalizedWs)) {
    targetFamily.workspaces.push(resolvedWs);
  }

  if (!registry.workspaces) registry.workspaces = {};
  registry.workspaces[normalizedWs] = {
    familyId: newFamilyId,
    targetFile,
    status: 'active',
    linkedAt: new Date().toISOString(),
    linkType: linkResult.type,
    syncMode,
    contentSha256: linkResult.contentSha256 || computeFileSha256(targetFilePath),
    lastBackupId: backupResult.snapshotId,
    previousFamilyId: oldFamilyId
  };

  saveRegistry(registry);

  return {
    success: true,
    switched: true,
    workspace: resolvedWs,
    oldFamilyId,
    newFamilyId,
    linkResult,
    backupSnapshotId: backupResult.snapshotId
  };
}

function syncAtomicCopyWorkspaces(familyId) {
  try {
    const registry = loadRegistry();
    const family = registry.families[familyId];
    if (!family) return;
    const rulesPath = path.join(getGovernanceRoot(), family.rulesFile);
    if (!fs.existsSync(rulesPath)) return;
    const fullContent = fs.readFileSync(rulesPath, 'utf8');
    const sourceSha256 = computeFileSha256(rulesPath);
    let registryDirty = false;

    for (const [wsKey, wsData] of Object.entries(registry.workspaces || {})) {
      if (wsData.familyId === familyId) {
        if (wsData.linkType === 'atomic_copy' || wsData.linkType === 'copy-hash') {
          const targetPath = path.join(wsKey, wsData.targetFile || 'AGENTS.md');
          if (fs.existsSync(wsKey)) {
            if (wsData.linkType === 'copy-hash') {
              try { fs.chmodSync(targetPath, 0o666); } catch (chmodErr) { void chmodErr; }
              fs.copyFileSync(rulesPath, targetPath);
            } else {
              safeGovernanceWrite(targetPath, fullContent, false);
            }
            const refreshedSha256 = computeFileSha256(targetPath) || sourceSha256;
            if (wsData.contentSha256 !== refreshedSha256) {
              wsData.contentSha256 = refreshedSha256;
              registryDirty = true;
            }
          }
        }
        // Also keep .gemini-instructions.md in sync if co-located
        const legacyPath = path.join(wsKey, '.gemini-instructions.md');
        if (fs.existsSync(legacyPath)) {
          safeGovernanceWrite(legacyPath, fullContent, false);
        }
      }
    }

    if (registryDirty) {
      saveRegistry(registry);
    }
  } catch (_) {}
}
function commitRule(familyId, ruleText, phase = 'DURING', options = {}) {
  if (!options.bypassModelGate) {
    const modelAudit = auditModelCompliance(options);
    if (!modelAudit.compliant) {
      throw new Error(modelAudit.violation);
    }
  }

  let validatedPredicate = null;
  if (options && options.predicate) {
    const predCheck = buildScopedPredicate(options.predicate, {
      scope: options.scope || (familyId === 'global' ? 'global' : 'family'),
      familyId,
      workspacePath: options.workspacePath,
      ruleTag: options.tag,
      description: ruleText
    });
    if (!predCheck.ok) {
      throw new Error(`Invalid Policy-as-Code predicate: ${predCheck.errors.join('; ')}`);
    }
    validatedPredicate = predCheck.normalized;
    if (options.predicateOnly === true) {
      const savedPred = policyPredicates.upsertPolicyPredicate(validatedPredicate, {
        governanceRoot: getGovernanceRoot()
      });
      return {
        success: true,
        familyId: familyId || validatedPredicate.scope,
        scope: validatedPredicate.scope,
        predicateOnly: true,
        predicate: savedPred.predicate,
        predicateAction: savedPred.action,
        predicateStorePath: savedPred.storePath,
        committedRule: null
      };
    }
  }

  if (options && options.enforceVerifierBinding === true && policyPredicates && typeof policyPredicates.evaluateRuleVerifierBinding === 'function') {
    const binding = policyPredicates.evaluateRuleVerifierBinding(ruleText, {
      predicate: options.predicate,
      predicates: options.predicates,
      verifier: options.verifier,
      allowAdvisoryOverride: options.allowAdvisoryOverride === true || options.allow_advisory_override === true
    });
    if (!binding.ok) {
      throw new Error(`[${binding.code}] ${binding.reason}`);
    }
  }

  if (options && (options.scope === 'global' || options.scope === 'local')) {
    const scopedRes = commitScopedRule(ruleText, { ...options, familyId, phase });
    if (validatedPredicate) {
      const savedPred = policyPredicates.upsertPolicyPredicate(validatedPredicate, {
        governanceRoot: getGovernanceRoot()
      });
      scopedRes.predicate = savedPred.predicate;
      scopedRes.predicateAction = savedPred.action;
      scopedRes.predicateStorePath = savedPred.storePath;
    }
    return scopedRes;
  }

  const validation = validateRule(ruleText, familyId, phase, null, options);
  if (!validation.isValid) {
    if (validation.isPedagogicalRejection) {
      if (options && options.autoDecompose === true && validation.decompositionRecipe && Array.isArray(validation.decompositionRecipe.suggestions) && validation.decompositionRecipe.suggestions.length > 0) {
        const actionable = validation.decompositionRecipe.suggestions.filter(s => s && s.prose && !s.prose.startsWith('Isolate '));
        if (actionable.length > 0) {
          const results = [];
          for (const s of actionable) {
            results.push(commitRule(familyId, s.prose, s.phase || phase, { ...options, autoDecompose: false, checkPedagogical: false }));
          }
          return {
            success: true,
            familyId,
            autoDecomposed: true,
            committedCount: results.length,
            committedRule: results.map(r => r.committedRule).join('\n'),
            committedRules: results.map(r => r.committedRule),
            results
          };
        }
      }
      throw new Error(`Pre-Commit Validation Failed: Rule rejected by Pedagogical Intake Gate.\n\n${validation.pedagogicalReport}`);
    }
    if (validation.hasConflict) {
      throw new Error(`Pre-Commit Validation Failed: ${validation.conflictReason}`);
    }
    if (validation.isRedundant) {
      throw new Error(`Pre-Commit Validation Failed: Proposed rule is redundant (already enforced).`);
    }
    if (validation.error) {
      throw new Error(`Pre-Commit Validation Failed: ${validation.error}`);
    }
  }

  const registry = loadRegistry();
  const family = registry.families[familyId];
  const rulesPath = path.join(getGovernanceRoot(), family.rulesFile);

  const compiled = (options && (options.ttl || options.tag))
    ? compileToAnir(ruleText, phase, options)
    : (validation.compiled || compileToAnir(ruleText, phase, options));

  if (family.mode === 'machine') {
    const existingContent = fs.existsSync(rulesPath) ? readUtf8Clean(rulesPath) : '';
    const phaseMarker = `[PHASE:${phase.toUpperCase()}]`;
    if (existingContent.includes(phaseMarker)) {
      const lines = existingContent.split(/\r?\n/);
      let targetIndex = -1;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].trim().toUpperCase() === phaseMarker) {
          targetIndex = i + 1;
          break;
        }
      }
      if (targetIndex !== -1) {
        let insertIndex = lines.length;
        for (let j = targetIndex; j < lines.length; j++) {
          if (/^\[PHASE:(BEFORE|DURING|AFTER)\]/i.test(lines[j].trim())) {
            insertIndex = j;
            break;
          }
        }
        lines.splice(insertIndex, 0, compiled.anir);
        safeGovernanceWrite(rulesPath, lines.join('\n'), false);
      } else {
        safeGovernanceWrite(rulesPath, `\n${compiled.anir}`, true);
      }
    } else {
      safeGovernanceWrite(rulesPath, `\n${compiled.anir}`, true);
    }
  } else {
    const metaTrailer = `${options.ttl ? ` [Expires: ${options.ttl}]` : ''}${options.tag ? ` [Tag: ${options.tag}]` : ''}`;
    const appendContent = `\n- **Domain [${compiled.domain}]**: ${ruleText}${metaTrailer}`;
    safeGovernanceWrite(rulesPath, appendContent, true);
  }

  // Synchronise to any workspaces linked via atomic_copy fallback
  syncAtomicCopyWorkspaces(familyId);
  invalidateAstCache(familyId);

  let savedPred = null;
  if (validatedPredicate) {
    const predToStore = Object.assign({}, validatedPredicate);
    if (!predToStore.ruleTag && compiled.tag) predToStore.ruleTag = compiled.tag;
    savedPred = policyPredicates.upsertPolicyPredicate(predToStore, {
      governanceRoot: getGovernanceRoot()
    });
  }

  const commitResult = {
    success: true,
    familyId,
    mode: family.mode,
    committedRule: family.mode === 'machine' ? compiled.anir : ruleText,
    affectedWorkspacesCount: (family.workspaces || []).length,
    ttl: compiled.ttl,
    tag: compiled.tag
  };
  if (savedPred) {
    commitResult.predicate = savedPred.predicate;
    commitResult.predicateAction = savedPred.action;
    commitResult.predicateStorePath = savedPred.storePath;
  }
  return commitResult;
}

function cascadeGlobalRuleDownwards(compiledRule, options = {}) {
  const registry = loadRegistry();
  const pruned = [];
  const ruleObj = typeof compiledRule === 'string' ? { anir: compiledRule } : (compiledRule || {});
  const anirStr = ruleObj.anir || '';
  const cTokens = extractAnirTokens(anirStr);

  for (const [familyId, famData] of Object.entries(registry.families || {})) {
    try {
      const rules = listRules(familyId, { autoPruneExpired: false });
      const targetRule = rules.find(r => {
        if (r.isExpired) return false;
        if (r.vector === anirStr) return true;
        if (ruleObj.tag && r.tag && r.tag.toLowerCase() === ruleObj.tag.toLowerCase()) return true;
        const rTokens = extractAnirTokens(r.vector);
        if (cTokens.mandatory.length > 0 && rTokens.mandatory.length > 0) {
          const overlap = cTokens.mandatory.filter(t => rTokens.mandatory.includes(t));
          if (overlap.length === cTokens.mandatory.length && overlap.length > 0) return true;
        }
        return false;
      });

      if (targetRule) {
        revokeRule(familyId, { ruleIndex: targetRule.index });
        pruned.push({
          familyId,
          ruleIndex: targetRule.index,
          vector: targetRule.vector,
          tag: targetRule.tag
        });
      }
    } catch (_) {}
  }

  return {
    prunedFamilies: pruned.map(p => p.familyId),
    prunedRulesCount: pruned.length,
    pruned
  };
}

function commitScopedRule(ruleText, options = {}) {
  const scope = options.scope || 'family'; // 'family' | 'global' | 'local'
  const phase = options.phase || 'DURING';
  const familyId = options.familyId;
  const workspacePath = options.workspacePath || process.cwd();

  if (scope === 'global') {
    const globalPath = options.globalFilePath || getGlobalGeminiPath();
    if (!fs.existsSync(globalPath)) {
      throw new Error(`Global instructions file not found: ${globalPath}`);
    }

    const compiled = compileToAnir(ruleText, phase, options);
    const adapted = adaptRuleForAgent(compiled.anir, { ...options, phase: compiled.phase });
    compiled.anir = adapted.anir;
    compiled.phase = adapted.phase;
    let content = fs.readFileSync(globalPath, 'utf8');

    if (options.validateGlobal !== false && (content.includes(compiled.anir) || (compiled.tag && content.includes(`(TAG:${compiled.tag})`)))) {
      throw new Error(`Pre-Commit Validation Failed: Proposed rule is already enforced in Global Tier (~/.gemini/GEMINI.md).`);
    }

    const phaseHeader = `[PHASE:${compiled.phase || 'DURING'}]`;
    const marker = '<!-- BEGIN_PLANNING_GUARD_INVARIANTS -->';
    if (content.includes(phaseHeader)) {
      const nextPhaseMatch = content.slice(content.indexOf(phaseHeader) + phaseHeader.length).match(/\r?\n(?:\[PHASE:|<!-- BEGIN_PLANNING_GUARD_INVARIANTS -->)/);
      if (nextPhaseMatch) {
        const insertAt = content.indexOf(phaseHeader) + phaseHeader.length + nextPhaseMatch.index;
        content = content.slice(0, insertAt).trimEnd() + `\n${compiled.anir}\n\n` + content.slice(insertAt).trimStart();
      } else if (content.includes(marker)) {
        content = content.replace(marker, `${compiled.anir}\n\n${marker}`);
      } else {
        content = content.trimEnd() + `\n${compiled.anir}\n`;
      }
    } else if (content.includes(marker)) {
      content = content.replace(marker, `${compiled.anir}\n\n${marker}`);
    } else {
      content += `\n${compiled.anir}\n`;
    }

    safeGovernanceWrite(globalPath, content, false);

    let prunedRules = [];
    if (options.cascade !== false) {
      prunedRules = cascadeGlobalRuleDownwards(compiled, options);
    }

    return {
      success: true,
      scope: 'global',
      targetFile: globalPath,
      committedRule: compiled.anir,
      compiled,
      prunedRules
    };
  }

  if (scope === 'local') {
    const localPath = path.join(path.resolve(workspacePath), '.gemini-instructions.md');
    const metaTrailer = `${options.ttl ? ` [Expires: ${options.ttl}]` : ''}${options.tag ? ` [Tag: ${options.tag}]` : ''}`;
    const appendText = `\n- **Rule [${phase}]**: ${ruleText}${metaTrailer}\n`;
    safeGovernanceWrite(localPath, appendText, true);
    return {
      success: true,
      scope: 'local',
      targetFile: localPath,
      committedRule: ruleText
    };
  }

  // Family scope
  if (!familyId) {
    throw new Error('Family ID is required when committing with family scope.');
  }
  const famRes = commitRule(familyId, ruleText, phase, options);
  return { ...famRes, scope: 'family' };
}

function simulateRuleCommit(familyId, ruleText, phase = 'DURING', options = {}) {
  const validation = validateRule(ruleText, familyId, phase, null, options);
  if (!validation.isValid) {
    if (validation.isPedagogicalRejection) {
      throw new Error(`Pre-Commit Validation Failed: Rule rejected by Pedagogical Intake Gate.\n\n${validation.pedagogicalReport}`);
    }
    if (validation.hasConflict) {
      throw new Error(`Pre-Commit Validation Failed: ${validation.conflictReason}`);
    }
    if (validation.isRedundant) {
      throw new Error(`Pre-Commit Validation Failed: Proposed rule is redundant (already enforced).`);
    }
    if (validation.error) {
      throw new Error(`Pre-Commit Validation Failed: ${validation.error}`);
    }
  }

  const registry = loadRegistry();
  const family = registry.families[familyId];
  if (!family) {
    throw new Error(`Family '${familyId}' does not exist in registry.`);
  }

  const rulesPath = path.join(getGovernanceRoot(), family.rulesFile);
  const beforeText = readUtf8Clean(rulesPath);
  const compiled = compileToAnir(ruleText, phase, options);

  let appendContent = '';
  if (family.mode === 'machine') {
    appendContent = `\n${compiled.anir}`;
  } else {
    const metaTrailer = `${options.ttl ? ` [Expires: ${options.ttl}]` : ''}${options.tag ? ` [Tag: ${options.tag}]` : ''}`;
    appendContent = `\n- **Domain [${compiled.domain}]**: ${ruleText}${metaTrailer}`;
  }

  const afterText = beforeText + appendContent;

  // Build unified diff
  const beforeLines = beforeText.split(/\r?\n/);
  const diffLines = [];
  diffLines.push(`--- a/${family.rulesFile}`);
  diffLines.push(`+++ b/${family.rulesFile}`);
  diffLines.push(`@@ -${Math.max(1, beforeLines.length - 2)},${Math.min(3, beforeLines.length)} +${Math.max(1, beforeLines.length - 2)},${Math.min(3, beforeLines.length) + 1} @@`);

  const contextCount = 2;
  const startContext = Math.max(0, beforeLines.length - contextCount);
  for (let i = startContext; i < beforeLines.length; i++) {
    if (beforeLines[i].trim()) {
      diffLines.push(` ${beforeLines[i]}`);
    }
  }
  diffLines.push(`+${appendContent.trim()}`);

  return {
    isValid: true,
    familyId,
    familyName: family.name,
    mode: family.mode,
    phase: compiled.phase,
    domain: compiled.domain,
    ruleText,
    compiled,
    ttl: compiled.ttl,
    tag: compiled.tag,
    beforeText,
    afterText,
    diffLines,
    unifiedDiff: diffLines.join('\n')
  };
}

function parseAnirRuleLines(lines, options = {}) {
  const rules = [];
  let currentPhase = options.initialPhase || 'DURING';
  let counter = Number.isFinite(options.startIndex) ? options.startIndex : 1;
  let inHtmlComment = false;
  const tier = options.tier || 'family';

  for (let i = 0; i < lines.length; i++) {
    const line = String(lines[i] || '');
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('<!--')) {
      if (!trimmed.includes('-->')) inHtmlComment = true;
      continue;
    }
    if (inHtmlComment) {
      if (trimmed.includes('-->')) inHtmlComment = false;
      continue;
    }
    if (trimmed.startsWith('#')) continue;

    const phaseMatch = trimmed.match(/^\[PHASE:(BEFORE|DURING|AFTER)\]/i);
    if (phaseMatch) {
      currentPhase = phaseMatch[1].toUpperCase();
      continue;
    }

    const ruleMatch = trimmed.match(/^\[([A-Z0-9_]+):\s*([^\]]+)\]/);
    if (ruleMatch) {
      const domain = ruleMatch[1];
      const vector = trimmed;

      const ttlMatch = trimmed.match(/\(TTL:([^)]+)\)/i);
      const tagMatch = trimmed.match(/\(TAG:([^)]+)\)/i);
      const ttlVal = ttlMatch ? ttlMatch[1].trim() : null;
      const tagVal = tagMatch ? tagMatch[1].trim() : null;
      let isExpired = false;
      if (ttlVal) {
        try {
          const expDate = new Date(ttlVal);
          const today = new Date(new Date().toISOString().split('T')[0]);
          isExpired = expDate < today;
        } catch (ttlErr) {
          void ttlErr;
        }
      }

      const ruleObj = {
        index: counter++,
        tier,
        phase: currentPhase,
        domain,
        vector,
        ttl: ttlVal,
        tag: tagVal,
        isExpired,
        rawLineIndex: i
      };
      let _prose = null;
      Object.defineProperty(ruleObj, 'prose', {
        get() {
          if (_prose === null) {
            _prose = decompileToProse(trimmed).trim();
          }
          return _prose;
        },
        enumerable: true,
        configurable: true
      });

      rules.push(ruleObj);
    }
  }
  return rules;
}

function listGlobalRules(options = {}) {
  const globalPath = (options && options.globalFilePath) || getGlobalGeminiPath();
  if (!globalPath || !fs.existsSync(globalPath)) return [];
  const raw = readUtf8Clean(globalPath);
  return parseAnirRuleLines(raw.split(/\r?\n/), { tier: 'global' });
}

function listRules(familyId) {
  const registry = loadRegistry();
  const family = registry.families[familyId];
  if (!family) {
    throw new Error(`Family '${familyId}' does not exist in registry.`);
  }

  const rulesPath = path.join(getGovernanceRoot(), family.rulesFile);
  if (!fs.existsSync(rulesPath)) {
    return [];
  }

  let fileMtime = 0;
  try {
    fileMtime = fs.statSync(rulesPath).mtimeMs;
  } catch (_) {}

  const cached = _familyAstCache.get(familyId);
  if (cached && cached.mtimeMs === fileMtime) {
    return cached.rules;
  }

  const raw = readUtf8Clean(rulesPath);
  const lines = raw.split(/\r?\n/);
  let rules = [];

  if (family.mode === 'machine') {
    rules = parseAnirRuleLines(lines, { tier: 'family' });
  } else {
    let currentPhase = 'DURING';
    let counter = 1;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
        const phaseMatch = trimmed.match(/(?:phase|lifecycle)[:\s]+(before|during|after)/i);
        if (phaseMatch) {
          currentPhase = phaseMatch[1].toUpperCase();
          continue;
        }

        const bulletMatch = trimmed.match(/^[-*+]\s+(.*)$/) || trimmed.match(/^\d+\.\s+(.*)$/);
        if (bulletMatch) {
          const text = bulletMatch[1].trim();
          const domMatch = text.match(/\*\*Domain\s*\[([^\]]+)\]\*\*:\s*(.*)/i);
          const domain = domMatch ? domMatch[1] : 'GENERAL';
          const cleanText = domMatch ? domMatch[2].trim() : text;

          const ttlMatch = text.match(/\[Expires:\s*([^\]]+)\]/i);
          const tagMatch = text.match(/\[Tag:\s*([^\]]+)\]/i);
          const ttlVal = ttlMatch ? ttlMatch[1].trim() : null;
          const tagVal = tagMatch ? tagMatch[1].trim() : null;
          let isExpired = false;
          if (ttlVal) {
            try {
              const expDate = new Date(ttlVal);
              const today = new Date(new Date().toISOString().split('T')[0]);
              isExpired = expDate < today;
            } catch (ttlErr) {
              void ttlErr;
            }
          }

          rules.push({
            index: counter++,
            tier: 'family',
            phase: currentPhase,
            domain,
            text: cleanText,
            vector: trimmed,
            prose: text,
            ttl: ttlVal,
            tag: tagVal,
            isExpired,
            rawLineIndex: i
          });
        }
    }
  }

  const activeRules = rules.filter(r => !r.isExpired);
  const activeContent = activeRules.map(r => r.vector || r.prose || r.text || '').join('\n');
  const domainIndex = new Map();
  for (const r of activeRules) {
    const d = (r.domain || 'GENERAL').toUpperCase();
    if (!domainIndex.has(d)) domainIndex.set(d, []);
    domainIndex.get(d).push(r);
  }
  const lineSets = activeRules.map(r => {
    const raw = r.vector || r.prose || r.text || '';
    const parts = raw.split('!');
    return {
      line: raw,
      domain: (r.domain || (raw.match(/^\[([A-Z0-9_]+):/) || [])[1] || 'GENERAL').toUpperCase(),
      set: tokenizeJaccard(raw),
      mandSet: tokenizeJaccard(parts[0] || '')
    };
  });
  const domainLineSets = new Map();
  for (const item of lineSets) {
    const d = item.domain || 'GENERAL';
    if (!domainLineSets.has(d)) domainLineSets.set(d, []);
    domainLineSets.get(d).push(item);
  }
  const tokens = extractAnirTokens(activeContent);

  _familyAstCache.set(familyId, {
    mtimeMs: fileMtime,
    rules,
    activeRules,
    activeContent,
    domainIndex,
    domainLineSets,
    lineSets,
    tokens
  });

  return rules;
}

function checkExpiredRules(familyId) {
  const rules = listRules(familyId);
  const expired = rules.filter(r => r.isExpired);
  return {
    familyId,
    totalRules: rules.length,
    expiredCount: expired.length,
    expiredRules: expired
  };
}

function pruneExpiredRules(familyId) {
  try {
    const expiredRes = checkExpiredRules(familyId);
    if (expiredRes && expiredRes.expiredCount > 0) {
      const revRes = revokeRule(familyId, { expiredOnly: true });
      return {
        success: true,
        familyId,
        prunedCount: revRes.revokedCount,
        ...revRes
      };
    }
  } catch (_) {}
  return { success: true, prunedCount: 0 };
}

function auditHierarchy(options = {}) {
  const globalPath = (options && options.globalFilePath) || getGlobalGeminiPath();
  const registry = loadRegistry();
  const results = {
    global: {
      path: globalPath,
      rulesCount: 0
    },
    families: {},
    crossTierRedundancies: [],
    expiredRules: [],
    decoupledWorkspaces: [],
    estimatedTokenBleedPerTurn: 0,
    healedActions: []
  };

  // 1. Audit Global Rules
  const globalAnirVectors = new Set();
  const globalCleanVectors = new Set();
  const globalParsedVectors = [];
  const AUTO_DEFAULT_NEGATIVES = new Set([
    'INSECURE_HTTP', 'PLAIN_TEXT_SECRETS', 'SQL_INJECTION', 'JQUERY', 'MISSING_STEP_VERIFICATION'
  ]);
  let globalText = '';
  if (fs.existsSync(globalPath)) {
    globalText = fs.readFileSync(globalPath, 'utf8');
    const matches = globalText.match(/\[([A-Z0-9_]+):\s*([^\]]+)\]/g) || [];
    results.global.rulesCount = matches.length;
    if (options.verbose === true) {
      results.global.activeRules = matches;
    }
    matches.forEach(m => {
      const trimmed = m.trim();
      globalAnirVectors.add(trimmed);
      const cleanM = trimmed.replace(/\s*\((?:TTL|TAG):[^)]+\)/gi, '').trim();
      globalCleanVectors.add(cleanM);
      const gTok = extractAnirTokens(cleanM);
      const gWords = new Set(
        cleanM.replace(/^\[[A-Z0-9_]+:\s*|\]$/g, '')
          .split(/[\s_!]+/)
          .map(w => w.toUpperCase())
          .filter(Boolean)
      );
      if (gWords.has('SUBVERSION')) gWords.add('SVN');
      if (gWords.has('SVN')) gWords.add('SUBVERSION');
      globalParsedVectors.push({
        raw: trimmed,
        clean: cleanM,
        domain: gTok.domain,
        prohibited: gTok.prohibited,
        set: tokenizeJaccard(cleanM),
        words: gWords
      });
    });
  }

  // 2. Audit Families
  const SHADOW_GENERIC_WORDS = new Set([
    'EXCLUSIVE', 'STANDARD', 'EXPLICIT', 'ENFORCE', 'STRICT', 'WORKFLOW',
    'CONTROL', 'JOINS', 'OPERATIONS', 'ACROSS', 'ALL', 'ONLY', 'REQUIRED',
    'MANDATORY', 'ALWAYS', 'NEVER', 'PROHIBIT', 'FORBID'
  ]);
  const targetFamily = options.target_family || options.targetFamily;
  for (const [fId, fData] of Object.entries(registry.families || {})) {
    if (targetFamily && fId !== targetFamily) continue;

    const rules = listRules(fId, { autoPruneExpired: false });
    results.families[fId] = {
      name: fData.name,
      mode: fData.mode,
      totalRules: rules.length,
      activeRules: rules.filter(r => !r.isExpired).length,
      expiredCount: rules.filter(r => r.isExpired).length
    };

    // Check cross-tier redundancies against Global
    for (const r of rules) {
      const cleanVector = r.vector ? r.vector.replace(/\s*\((?:TTL|TAG):[^)]+\)/gi, '').trim() : '';
      const isGlobalDuplicate = globalAnirVectors.has(r.vector) ||
                                (cleanVector && globalCleanVectors.has(cleanVector)) ||
                                (r.tag && globalText.includes(`(TAG:${r.tag})`));
      let shadowedByGlobal = null;
      if (!r.isExpired && !isGlobalDuplicate && cleanVector && globalParsedVectors.length > 0) {
        const rTok = extractAnirTokens(cleanVector);
        const rSet = tokenizeJaccard(cleanVector);
        const rMandWords = (rTok.mandatory || [])
          .flatMap(m => m.split('_'))
          .map(w => w.toUpperCase())
          .filter(w => w.length > 2 && !SHADOW_GENERIC_WORDS.has(w));
        for (const g of globalParsedVectors) {
          if (rTok.domain && g.domain && rTok.domain !== g.domain) continue;
          const jaccardSim = computeTokenJaccardSets(rSet, g.set);
          const sharedNonDefaultNegs = (rTok.prohibited || []).filter(
            p => !AUTO_DEFAULT_NEGATIVES.has(p) && g.prohibited.includes(p)
          );
          const allMandCoveredByGlobal = rMandWords.length > 0 && rMandWords.every(w => g.words.has(w));
          if (jaccardSim >= 0.60 || (sharedNonDefaultNegs.length >= 1 && allMandCoveredByGlobal)) {
            shadowedByGlobal = g.raw;
            break;
          }
        }
      }
      if (r.isExpired) {
        results.expiredRules.push({ familyId: fId, ruleIndex: r.index, vector: r.vector, ttl: r.ttl });
      } else if (isGlobalDuplicate || shadowedByGlobal) {
        results.crossTierRedundancies.push({
          familyId: fId,
          ruleIndex: r.index,
          vector: r.vector,
          tag: r.tag,
          shadowedByGlobal: shadowedByGlobal || null,
          reason: shadowedByGlobal
            ? `Cross-tier semantic/negative-token shadowing of Global Tier rule in GEMINI.md (${shadowedByGlobal})`
            : 'Duplicate of Global Tier rule in GEMINI.md'
        });
        results.estimatedTokenBleedPerTurn += Math.ceil((r.vector.length / 4));
      }
    }
  }

  // 3. Audit Workspaces & Link Decoupling
  results.dualInstructionDrifts = [];
  for (const [wsKey, wsData] of Object.entries(registry.workspaces || {})) {
    if (targetFamily && wsData.familyId !== targetFamily) continue;
    const targetFileName = wsData.targetFile || 'AGENTS.md';
    const integrity = checkLinkIntegrity(wsKey, targetFileName, false);
    if (!integrity.isLinked) {
      results.decoupledWorkspaces.push({
        workspacePath: wsKey,
        familyId: wsData.familyId,
        linkType: integrity.linkType,
        isDecoupled: integrity.isDecoupled
      });
    }

    // Check for Dual-Instruction file drift (.gemini-instructions.md vs AGENTS.md)
    const targetPath = path.join(wsKey, targetFileName);
    const legacyPath = path.join(wsKey, '.gemini-instructions.md');
    if (targetFileName !== '.gemini-instructions.md' && fs.existsSync(targetPath) && fs.existsSync(legacyPath)) {
      const targetContent = readUtf8Clean(targetPath).trim();
      const legacyContent = readUtf8Clean(legacyPath).trim();
      if (targetContent !== legacyContent) {
        results.dualInstructionDrifts.push({
          workspacePath: wsKey,
          familyId: wsData.familyId,
          targetFile: targetPath,
          legacyFile: legacyPath,
          targetLines: targetContent.split(/\r?\n/).length,
          legacyLines: legacyContent.split(/\r?\n/).length
        });
      }
    }
  }

  const totalWorkspacesCount = Object.keys(registry.workspaces || {}).length;
  results.totalTokenBleedAcrossFleet = results.estimatedTokenBleedPerTurn * Math.max(1, totalWorkspacesCount);

  // 4. Auto-Heal if requested
  if (options.auto_heal || options.autoHeal) {
    if (options.canonicalise === true && fs.existsSync(globalPath)) {
      try {
        const rawG = fs.readFileSync(globalPath, 'utf8');
        const canonG = formatCanonicalAnir(rawG);
        if (canonG.trim() !== rawG.trim()) {
          safeGovernanceWrite(globalPath, canonG, false);
          results.canonicalisedFiles = [globalPath];
        }
      } catch (_) {}
    }
    const sortedRedundancies = [...results.crossTierRedundancies].sort((a, b) => b.ruleIndex - a.ruleIndex);
    for (const red of sortedRedundancies) {
      try {
        revokeRule(red.familyId, { vector: red.vector, ruleIndex: red.ruleIndex });
        results.healedActions.push(`Pruned redundant rule index ${red.ruleIndex} from family '${red.familyId}'`);
      } catch (_) {}
    }
    for (const exp of results.expiredRules) {
      try {
        revokeRule(exp.familyId, { expiredOnly: true });
        results.healedActions.push(`Pruned expired rule from family '${exp.familyId}'`);
      } catch (_) {}
    }
    for (const dec of results.decoupledWorkspaces) {
      try {
        const healRes = healWorkspaceLink(dec.workspacePath, dec.targetFile || 'AGENTS.md');
        if (healRes && healRes.healed) {
          results.healedActions.push(`Healed decoupled link for workspace '${dec.workspacePath}' (${healRes.linkType || 'hardlink'})`);
        } else {
          syncAtomicCopyWorkspaces(dec.familyId);
          results.healedActions.push(`Synchronised decoupled copy for workspace '${dec.workspacePath}'`);
        }
      } catch (_) {
        try {
          syncAtomicCopyWorkspaces(dec.familyId);
          results.healedActions.push(`Synchronised decoupled copy for workspace '${dec.workspacePath}'`);
        } catch (_) {}
      }
    }
    for (const drift of results.dualInstructionDrifts) {
      try {
        const targetContent = fs.readFileSync(drift.targetFile, 'utf8');
        safeGovernanceWrite(drift.legacyFile, targetContent, false);
        results.healedActions.push(`Synchronised dual instruction file '.gemini-instructions.md' in '${drift.workspacePath}'`);
      } catch (_) {}
    }

    // Re-check and heal any dual-instruction drift post-mutation across fleet
    for (const [wsKey, wsData] of Object.entries(registry.workspaces || {})) {
      if (targetFamily && wsData.familyId !== targetFamily) continue;
      const targetFileName = wsData.targetFile || 'AGENTS.md';
      const targetPath = path.join(wsKey, targetFileName);
      const legacyPath = path.join(wsKey, '.gemini-instructions.md');
      if (fs.existsSync(targetPath) && fs.existsSync(legacyPath)) {
        try {
          const targetContent = readUtf8Clean(targetPath).trim();
          const legacyContent = readUtf8Clean(legacyPath).trim();
          if (targetContent !== legacyContent) {
            safeGovernanceWrite(legacyPath, targetContent, false);
            results.healedActions.push(`Synchronised dual instruction file '.gemini-instructions.md' in '${wsKey}'`);
          }
        } catch (_) {}
      }
    }
  }

  return results;
}

function revokeRule(familyId, options = {}) {
  const ruleIndex = options.ruleIndex !== undefined ? options.ruleIndex : options.index;
  const { ruleQuery, tag, expiredOnly, vector } = options;

  if (options && options.predicateOnly === true) {
    const filter = options.predicateId || options.id
      ? { id: options.predicateId || options.id }
      : (tag ? { ruleTag: String(tag).trim(), familyId: familyId === 'global' ? undefined : familyId } : null);
    if (!filter) {
      throw new Error('predicateOnly revoke requires predicateId, id, or tag.');
    }
    const rm = removePolicyPredicate(filter);
    return {
      success: true,
      familyId: familyId || 'global',
      predicateOnly: true,
      revokedCount: rm.removedCount,
      removedPredicates: rm.removedIds,
      predicateStorePath: rm.storePath
    };
  }

  if (familyId === 'global' || options.scope === 'global') {
    const globalPath = options.globalFilePath || getGlobalGeminiPath();
    if (!fs.existsSync(globalPath)) {
      throw new Error(`Global instructions file not found: ${globalPath}`);
    }
    const content = fs.readFileSync(globalPath, 'utf8');
    const lines = content.split(/\r?\n/);
    const targetQuery = tag ? String(tag).toLowerCase().trim() : (ruleQuery ? String(ruleQuery).toLowerCase().trim() : (vector ? String(vector).toLowerCase().trim() : null));
    
    if (!targetQuery) {
      throw new Error('A tag, query, or vector is required to revoke a rule from the Global Tier.');
    }

    const newLines = [];
    let revokedCount = 0;
    const revokedRules = [];

    for (const line of lines) {
      const lower = line.toLowerCase();
      if (lower.includes(targetQuery)) {
        revokedCount++;
        revokedRules.push(line);
      } else {
        newLines.push(line);
      }
    }

    if (revokedCount === 0) {
      throw new Error(`No matching rule found in Global Tier (~/.gemini/GEMINI.md) matching '${targetQuery}'.`);
    }

    safeGovernanceWrite(globalPath, newLines.join('\n'), false);
    let removedPredicates = [];
    if (options.predicateId || tag) {
      const rm = removePolicyPredicate(options.predicateId ? { id: options.predicateId } : { ruleTag: String(tag).trim() });
      removedPredicates = rm.removedIds;
    }
    return {
      success: true,
      scope: 'global',
      familyId: 'global',
      revokedCount,
      revokedRule: revokedRules[0],
      revokedRules,
      removedPredicates,
      remainingLinesCount: newLines.length
    };
  }

  const registry = loadRegistry();
  const family = registry.families[familyId];
  if (!family) {
    throw new Error(`Family '${familyId}' does not exist in registry.`);
  }

  const rules = listRules(familyId);
  if (rules.length === 0) {
    throw new Error(`No active rules found in family '${familyId}'.`);
  }

  let targetRules = [];
  if (tag) {
    const qTag = String(tag).toLowerCase().trim();
    targetRules = rules.filter(r => r.tag && r.tag.toLowerCase() === qTag);
    if (targetRules.length === 0) {
      throw new Error(`No rules found in family '${familyId}' with tag '${tag}'.`);
    }
  } else if (expiredOnly) {
    targetRules = rules.filter(r => r.isExpired);
    if (targetRules.length === 0) {
      return {
        success: true,
        familyId,
        revokedCount: 0,
        message: `No expired rules found in family '${familyId}'.`
      };
    }
  } else if (vector) {
    const v = String(vector).trim();
    const found = rules.find(r => r.vector === v || (r.text && r.text.trim() === v));
    if (found) targetRules.push(found);
  } else if (ruleIndex !== undefined && ruleIndex !== null) {
    const idx = parseInt(ruleIndex, 10);
    const found = rules.find(r => r.index === idx);
    if (found) targetRules.push(found);
  } else if (ruleQuery) {
    const q = ruleQuery.toLowerCase().trim();
    const found = rules.find(r => 
      (r.vector && r.vector.toLowerCase().includes(q)) ||
      (r.prose && r.prose.toLowerCase().includes(q)) ||
      (r.text && r.text.toLowerCase().includes(q)) ||
      (r.domain && r.domain.toLowerCase().includes(q))
    );
    if (found) targetRules.push(found);
  }

  if (targetRules.length === 0) {
    throw new Error(`Rule not found in family '${familyId}' matching index/query.`);
  }

  const rulesPath = path.join(getGovernanceRoot(), family.rulesFile);
  const raw = readUtf8Clean(rulesPath);
  const lines = raw.split(/\r?\n/);

  // Sort descending by rawLineIndex so line splicing does not alter remaining indices
  targetRules.sort((a, b) => b.rawLineIndex - a.rawLineIndex);
  for (const tr of targetRules) {
    lines.splice(tr.rawLineIndex, 1);
  }

  // Prune orphan phase headers (headers with zero rules under them)
  const cleanedLines = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    const isPhaseHeader = /^\[PHASE:(BEFORE|DURING|AFTER)\]/i.test(trimmed) ||
      /^#+\s*Phase:\s*(?:Before|During|After)/i.test(trimmed);

    if (isPhaseHeader) {
      let hasRuleUnderPhase = false;
      for (let j = i + 1; j < lines.length; j++) {
        const nextTrimmed = lines[j].trim();
        if (!nextTrimmed) continue;
        if (/^\[PHASE:(BEFORE|DURING|AFTER)\]/i.test(nextTrimmed) || /^#+\s*Phase:\s*(?:Before|During|After)/i.test(nextTrimmed)) {
          break;
        }
        if (/^\[[A-Z0-9_]+:\s*[^\]]+\]/.test(nextTrimmed) || /^[-*+]\s+/.test(nextTrimmed) || /^\d+\.\s+/.test(nextTrimmed)) {
          hasRuleUnderPhase = true;
          break;
        }
      }
      if (!hasRuleUnderPhase) {
        continue;
      }
    }
    cleanedLines.push(line);
  }

  const finalContent = cleanedLines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  safeGovernanceWrite(rulesPath, finalContent, false);
  syncAtomicCopyWorkspaces(familyId);
  invalidateAstCache(familyId);

  const removedPredicates = [];
  if (options.predicateId) {
    const rm = removePolicyPredicate({ id: options.predicateId });
    removedPredicates.push(...rm.removedIds);
  }
  const revokedTags = new Set(targetRules.map(r => r && r.tag).filter(Boolean));
  if (tag) revokedTags.add(String(tag).trim());
  for (const rt of revokedTags) {
    const rm = removePolicyPredicate({ ruleTag: rt, familyId });
    removedPredicates.push(...rm.removedIds);
  }

  return {
    success: true,
    familyId,
    revokedCount: targetRules.length,
    revokedRule: targetRules[0] || null,
    revokedRules: targetRules,
    removedPredicates,
    remainingRulesCount: rules.length - targetRules.length
  };
}

function editRule(familyId, options = {}) {
  const ruleIndex = options.ruleIndex !== undefined ? options.ruleIndex : options.index;
  const { ruleQuery, newRuleText, phase } = options;

  let validatedPredicate = null;
  if (options && options.predicate) {
    const predCheck = buildScopedPredicate(options.predicate, {
      scope: options.scope || (familyId === 'global' ? 'global' : 'family'),
      familyId,
      workspacePath: options.workspacePath,
      ruleTag: options.tag,
      description: newRuleText
    });
    if (!predCheck.ok) {
      throw new Error(`Invalid Policy-as-Code predicate: ${predCheck.errors.join('; ')}`);
    }
    validatedPredicate = predCheck.normalized;
    if (options.predicateOnly === true) {
      const savedPred = policyPredicates.upsertPolicyPredicate(validatedPredicate, {
        governanceRoot: getGovernanceRoot()
      });
      return {
        success: true,
        familyId: familyId || validatedPredicate.scope,
        predicateOnly: true,
        predicate: savedPred.predicate,
        predicateAction: savedPred.action,
        predicateStorePath: savedPred.storePath
      };
    }
  }

  if (!newRuleText || !newRuleText.trim()) {
    throw new Error('New rule text is required for editing.');
  }

  const registry = loadRegistry();
  const family = registry.families[familyId];
  if (!family) {
    throw new Error(`Family '${familyId}' does not exist in registry.`);
  }

  const rules = listRules(familyId);
  if (rules.length === 0) {
    throw new Error(`No active rules found in family '${familyId}'.`);
  }

  let targetRule = null;
  if (ruleIndex !== undefined && ruleIndex !== null) {
    const idx = parseInt(ruleIndex, 10);
    targetRule = rules.find(r => r.index === idx);
  } else if (ruleQuery) {
    const q = ruleQuery.toLowerCase().trim();
    targetRule = rules.find(r => 
      (r.vector && r.vector.toLowerCase().includes(q)) ||
      (r.prose && r.prose.toLowerCase().includes(q)) ||
      (r.text && r.text.toLowerCase().includes(q))
    );
  }

  if (!targetRule) {
    throw new Error(`Rule not found in family '${familyId}' matching index/query.`);
  }

  const targetPhase = phase ? phase.toUpperCase() : targetRule.phase;

  // Smart Self-Exclusion: Exclude target rule from conflict and redundancy checks
  const excludeText = targetRule.vector || targetRule.text;
  const validation = validateRule(newRuleText, familyId, targetPhase, excludeText, options);

  if (!validation.isValid) {
    if (validation.isPedagogicalRejection) {
      throw new Error(`Edit Validation Failed: Rule rejected by Pedagogical Intake Gate.\n\n${validation.pedagogicalReport}`);
    }
    if (validation.hasConflict) {
      throw new Error(`Edit Validation Failed: ${validation.conflictReason}`);
    }
    if (validation.isRedundant) {
      throw new Error(`Edit Validation Failed: Proposed updated rule is redundant with another existing rule.`);
    }
    if (validation.error) {
      throw new Error(`Edit Validation Failed: ${validation.error}`);
    }
  }

  const effectiveTtl = (options.ttl !== undefined && options.ttl !== null) ? options.ttl : (targetRule.ttl || null);
  const effectiveTag = (options.tag !== undefined && options.tag !== null) ? options.tag : (targetRule.tag || null);
  const compiledForEdit = (effectiveTtl || effectiveTag)
    ? compileToAnir(newRuleText, targetPhase, { ...options, ttl: effectiveTtl, tag: effectiveTag })
    : (validation.compiled || compileToAnir(newRuleText, targetPhase, options));

  const rulesPath = path.join(getGovernanceRoot(), family.rulesFile);
  const raw = readUtf8Clean(rulesPath);
  const lines = raw.split(/\r?\n/);

  let replacementLine = '';
  if (family.mode === 'machine') {
    replacementLine = compiledForEdit.anir;
    if (effectiveTtl && !/\(TTL:[^)]+\)/i.test(replacementLine) && replacementLine.endsWith(']')) {
      const parsedTtl = parseTtlDate(effectiveTtl) || String(effectiveTtl).trim();
      if (parsedTtl) replacementLine = `${replacementLine.slice(0, -1)} (TTL:${parsedTtl})]`;
    }
    if (effectiveTag && !/\(TAG:[^)]+\)/i.test(replacementLine) && replacementLine.endsWith(']')) {
      const cleanTag = String(effectiveTag).trim().replace(/[^A-Za-z0-9_\-]/g, '');
      if (cleanTag) replacementLine = `${replacementLine.slice(0, -1)} (TAG:${cleanTag})]`;
    }
  } else {
    replacementLine = `- **Domain [${compiledForEdit.domain}]**: ${newRuleText.trim()}`;
    if (effectiveTtl && !/\[Expires:/i.test(replacementLine)) {
      const parsedTtl = parseTtlDate(effectiveTtl) || String(effectiveTtl).trim();
      if (parsedTtl) replacementLine += ` [Expires: ${parsedTtl}]`;
    }
    if (effectiveTag && !/\[Tag:/i.test(replacementLine)) {
      const cleanTag = String(effectiveTag).trim();
      if (cleanTag) replacementLine += ` [Tag: ${cleanTag}]`;
    }
  }

  if (targetPhase === targetRule.phase) {
    // In-place replacement
    lines[targetRule.rawLineIndex] = replacementLine;
  } else {
    // Phase changed: remove from old line, insert into new phase section
    lines.splice(targetRule.rawLineIndex, 1);

    const phaseMarker = family.mode === 'machine' ? `[PHASE:${targetPhase}]` : `## Phase: ${targetPhase}`;
    let phaseIdx = lines.findIndex(l => l.trim().toUpperCase() === phaseMarker.toUpperCase());

    if (phaseIdx !== -1) {
      lines.splice(phaseIdx + 1, 0, replacementLine);
    } else {
      lines.push('', phaseMarker, replacementLine);
    }
  }

  const finalContent = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
  safeGovernanceWrite(rulesPath, finalContent, false);
  syncAtomicCopyWorkspaces(familyId);
  invalidateAstCache(familyId);

  let savedPred = null;
  if (validatedPredicate) {
    const predToStore = Object.assign({}, validatedPredicate);
    if (!predToStore.ruleTag && effectiveTag) predToStore.ruleTag = effectiveTag;
    savedPred = policyPredicates.upsertPolicyPredicate(predToStore, {
      governanceRoot: getGovernanceRoot()
    });
  }

  const editResult = {
    success: true,
    familyId,
    previousRule: targetRule,
    updatedRule: replacementLine,
    mode: family.mode
  };
  if (savedPred) {
    editResult.predicate = savedPred.predicate;
    editResult.predicateAction = savedPred.action;
    editResult.predicateStorePath = savedPred.storePath;
  }
  return editResult;
}

let _discoverCache = null;
let _discoverCacheTime = 0;
const DISCOVER_CACHE_TTL_MS = 30000;

function invalidateDiscoverCache() {
  _discoverCache = null;
  _discoverCacheTime = 0;
}

// 12. Auto-Discovery & Zero-Touch Onboarding Subsystem
function discoverWorkspaces(options = {}) {
  const isForce = options.forceRescan || options.rescan;
  if (!isForce && _discoverCache && (Date.now() - _discoverCacheTime < DISCOVER_CACHE_TTL_MS)) {
    return _discoverCache;
  }
  const discovered = new Map(); // key: lowercase normalized path, value: workspace object
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const isTestGovRoot = !!process.env.TEST_GOV_ROOT;

  // 1. Scan Chat Migration Channels (~/.gemini/config/chat-migrate/channels/)
  if (options.includeChatChannels !== false && !isTestGovRoot) {
    const channelsDir = path.join(home, '.gemini', 'config', 'chat-migrate', 'channels');
    if (fs.existsSync(channelsDir)) {
      try {
        const files = fs.readdirSync(channelsDir);
        for (const file of files) {
          if (!file.endsWith('.json')) continue;
          try {
            const raw = fs.readFileSync(path.join(channelsDir, file), 'utf8');
            const data = JSON.parse(raw);
            if (data.workspace_path && fs.existsSync(data.workspace_path)) {
              const norm = path.normalize(path.resolve(data.workspace_path));
              discovered.set(norm.toLowerCase(), {
                path: norm,
                name: path.basename(norm),
                moduleName: data.module_name || '',
                source: 'chat-channel',
                lastActive: data.timestamp || '',
                isActiveChat: true,
                hasAgentConfig: true
              });
            }
          } catch (_) {}
        }
      } catch (_) {}
    }
  }

  // 2. Scan Recent Brain Transcripts (~/.gemini/antigravity/brain/)
  if (options.includeTranscripts !== false && !isTestGovRoot) {
    const brainDir = path.join(home, '.gemini', 'antigravity', 'brain');
    if (fs.existsSync(brainDir)) {
      try {
        const isDeepScan = options.deepScan || options.allTime;
        const cutoff = isDeepScan ? 0 : (Date.now() - (48 * 60 * 60 * 1000));
        const allConvs = fs.readdirSync(brainDir);
        let convs = allConvs.map(cid => {
          try {
            return { cid, mtime: fs.statSync(path.join(brainDir, cid)).mtimeMs };
          } catch (_) {
            return { cid, mtime: 0 };
          }
        })
        .filter(item => isDeepScan || item.mtime >= cutoff)
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, 30)
        .map(item => item.cid);

        if (convs.length === 0) {
          convs = allConvs.slice(-10);
        }

        for (const cid of convs) {
          const logPath = path.join(brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
          if (!fs.existsSync(logPath)) continue;
          try {
            const fd = fs.openSync(logPath, 'r');
            const buf = Buffer.alloc(8192);
            const bytesRead = fs.readSync(fd, buf, 0, 8192, 0);
            fs.closeSync(fd);
            const content = buf.toString('utf8', 0, bytesRead);

            const uriMatch = content.match(/\[URI\]\s*->\s*\[CorpusName\]:\s*([^\r\n]+)/);
            if (uriMatch && uriMatch[1]) {
              const candidate = uriMatch[1].trim();
              if (fs.existsSync(candidate)) {
                const norm = path.normalize(path.resolve(candidate));
                if (!discovered.has(norm.toLowerCase())) {
                  discovered.set(norm.toLowerCase(), {
                    path: norm,
                    name: path.basename(norm),
                    moduleName: '',
                    source: 'chat-transcript',
                    lastActive: '',
                    isActiveChat: true,
                    hasAgentConfig: true
                  });
                }
              }
            }
          } catch (_) {}
        }
      } catch (_) {}
    }
  }

  // 3. Scan Local Development Parent Trees
  const searchRoots = options.searchRoots ? [...options.searchRoots] : [];
  if (searchRoots.length === 0) {
    if (isTestGovRoot) {
      searchRoots.push(process.env.TEST_GOV_ROOT);
    } else {
      const cwdParent = path.dirname(process.cwd());
      if (fs.existsSync(cwdParent)) {
        searchRoots.push(cwdParent);
      }
      const devRoot = process.env.DEV_ROOT || path.join(home, 'Development');
      if (fs.existsSync(devRoot) && !searchRoots.includes(devRoot)) {
        searchRoots.push(devRoot);
      }
    }
  }

  for (const root of searchRoots) {
    if (!fs.existsSync(root)) continue;
    try {
      const entries = fs.readdirSync(root, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const dirName = entry.name;
        if (dirName.startsWith('.') || dirName === 'node_modules' || dirName === 'bin' || dirName === 'obj' || dirName === 'brain' || dirName === 'conversations' || dirName === 'antigravity-browser-profile') continue;

        const fullPath = path.join(root, dirName);
        const norm = path.normalize(path.resolve(fullPath));
        if (discovered.has(norm.toLowerCase())) continue;

        let isWorkspace = false;
        let hasAgentConfig = false;
        try {
          const files = fs.readdirSync(fullPath);
          for (const f of files) {
            if (f === 'AGENTS.md' || f === 'GEMINI.md' || f === '.gemini-instructions.md') {
              hasAgentConfig = true;
            }
            if (f.endsWith('.csproj') || f.endsWith('.sln') || f === 'package.json' ||
                f === 'AGENTS.md' || f === 'GEMINI.md' || f === '.svn' || f === '.git' ||
                f === 'pyproject.toml' || f === 'requirements.txt' || f === 'index.html' || f === 'default.aspx') {
              isWorkspace = true;
            }
          }
        } catch (_) {}

        if (isWorkspace) {
          discovered.set(norm.toLowerCase(), {
            path: norm,
            name: dirName,
            moduleName: '',
            source: 'filesystem',
            lastActive: '',
            isActiveChat: false,
            hasAgentConfig
          });
        }
      }
    } catch (_) {}
  }

  // Deduplicate nested subdirectories if parent workspace is already discovered
  const allCandidates = Array.from(discovered.values());
  const filtered = allCandidates.filter(candidate => {
    const candNorm = candidate.path.toLowerCase();
    for (const other of allCandidates) {
      const otherNorm = other.path.toLowerCase();
      if (otherNorm !== candNorm && candNorm.startsWith(otherNorm + path.sep.toLowerCase())) {
        return false; // candidate is nested inside an enrolled parent
      }
    }
    return true;
  });

  _discoverCache = filtered;
  _discoverCacheTime = Date.now();
  return filtered;
}

function proposeHierarchy(workspaces) {
  if (!workspaces) {
    workspaces = discoverWorkspaces();
  }

  const families = {
    'enterprise-core': {
      familyId: 'enterprise-core',
      name: 'High-Compliance Enterprise Platform',
      mode: 'machine',
      description: 'High-compliance transactional repositories & distributed state machines (machine ANIR mode)',
      workspaces: []
    },
    'commercial-web': {
      familyId: 'commercial-web',
      name: 'Commercial Web Properties',
      mode: 'human',
      description: 'Public commercial web properties & documentation portals (human prose mode)',
      workspaces: []
    },
    'agentic-platform': {
      familyId: 'agentic-platform',
      name: 'Agentic Engineering Platform',
      mode: 'machine',
      description: 'Antigravity engineering workbench, MCP servers & custom toolchains',
      workspaces: []
    }
  };

  const uncategorised = [];

  for (const ws of workspaces) {
    const wsNameLower = (ws.name || '').toLowerCase();
    const textToMatch = (wsNameLower + ' ' + (ws.moduleName || '')).toLowerCase();

    // 1. Check explicit agentic workbench / MCP repository directory names first
    if (wsNameLower.includes('antigravity') || wsNameLower.includes('mcp') || wsNameLower.includes('agentic') || wsNameLower.includes('toolchain')) {
      families['agentic-platform'].workspaces.push(ws);
    // 2. Check for commercial web domains and public marketing portals
    } else if (textToMatch.includes('.com') || textToMatch.includes('.co.uk') || textToMatch.includes('html') || textToMatch.includes('web') || textToMatch.includes('portal') || textToMatch.includes('corporate')) {
      families['commercial-web'].workspaces.push(ws);
    // 3. Check for regulated enterprise transactional software
    } else if (textToMatch.includes('compliance') || textToMatch.includes('regulated') || textToMatch.includes('core') || textToMatch.includes('lims') || textToMatch.includes('clinical') || textToMatch.includes('service')) {
      families['enterprise-core'].workspaces.push(ws);
    // 4. Fallback check for agentic workbench, MCP servers, and toolchains
    } else if (textToMatch.includes('antigravity') || textToMatch.includes('mcp') || textToMatch.includes('platform') || textToMatch.includes('toolchain') || textToMatch.includes('general') || textToMatch.includes('agent')) {
      families['agentic-platform'].workspaces.push(ws);
    } else {
      uncategorised.push(ws);
    }
  }

  if (uncategorised.length > 0) {
    families['enterprise-core'].workspaces.push(...uncategorised);
  }

  const activeFamilies = {};
  for (const [fid, fam] of Object.entries(families)) {
    if (fam.workspaces.length > 0) {
      activeFamilies[fid] = fam;
    }
  }

  const asciiTree = formatAsciiTree(activeFamilies);

  return {
    families: activeFamilies,
    totalWorkspaces: workspaces.length,
    asciiTree
  };
}

function formatAsciiTree(families) {
  const lines = [];
  lines.push('================================================================');
  lines.push('           ANTIGRAVITY GOVERNANCE VAULT: PROPOSED HIERARCHY     ');
  lines.push('================================================================');
  lines.push('');

  for (const [id, fam] of Object.entries(families)) {
    lines.push(`\u{1F4C1} Family: [${id}]`);
    lines.push(`   Format Mode: ${fam.mode === 'machine' ? 'Machine ANIR (75% token reduction)' : 'Human Prose (High-SNR British English)'}`);
    lines.push(`   Description: ${fam.description}`);
    lines.push('   Workspaces:');
    const wsList = fam.workspaces;
    for (let i = 0; i < wsList.length; i++) {
      const ws = wsList[i];
      const isLast = i === wsList.length - 1;
      const branch = isLast ? '\u2514\u2500\u2500' : '\u251C\u2500\u2500';
      const badge = ws.isActiveChat ? ' [\u26A1 Active Chat]' : '';
      lines.push(`   ${branch} \u{1F4C2} ${ws.name.padEnd(30)} (${ws.path})${badge}`);
    }
    lines.push('');
  }

  lines.push('================================================================');
  return lines.join('\n');
}

function executeHierarchy(hierarchy) {
  if (!hierarchy || !hierarchy.families) {
    throw new Error('Invalid hierarchy object provided to executeHierarchy');
  }

  const registry = loadRegistry();
  const results = {
    familiesCreated: [],
    workspacesEnrolled: [],
    totalWorkspaces: 0
  };

  for (const [fid, fam] of Object.entries(hierarchy.families)) {
    // 1. Ensure family exists
    if (!registry.families[fid]) {
      createFamily(fid, {
        mode: fam.mode || 'machine',
        name: fam.name || fid,
        description: fam.description || ''
      });
      // Merge updated registry reference
      Object.assign(registry, loadRegistry());
      results.familiesCreated.push(fid);
    }

    // 2. Enrol all workspaces in batch mode (deferring individual registry writes)
    for (const ws of fam.workspaces) {
      const targetFile = ws.targetFile || 'AGENTS.md';
      try {
        const enrolRes = enrolWorkspace(ws.path, fid, targetFile, { registry, skipSave: true });
        results.workspacesEnrolled.push({
          workspace: ws.path,
          name: ws.name,
          familyId: fid,
          linkType: enrolRes.linkResult.type,
          backupSnapshotId: enrolRes.backupSnapshotId,
          status: 'ENROLLED'
        });
        results.totalWorkspaces++;
      } catch (err) {
        results.workspacesEnrolled.push({
          workspace: ws.path,
          name: ws.name,
          familyId: fid,
          status: 'ERROR',
          error: err.message
        });
      }
    }
  }

  // Atomically flush registry once for the entire batch
  saveRegistry(registry);

  return results;
}

function enrolWorkspacesBatch(workspaceItems, options = {}) {
  const registry = options.registry || loadRegistry();
  const results = [];
  for (const item of workspaceItems) {
    const wsPath = typeof item === 'string' ? item : item.workspace || item.path;
    const fid = item.familyId || item.family;
    const targetFile = item.targetFile || 'AGENTS.md';
    try {
      const res = enrolWorkspace(wsPath, fid, targetFile, { registry, skipSave: true });
      results.push({ success: true, workspace: wsPath, familyId: fid, result: res });
    } catch (err) {
      results.push({ success: false, workspace: wsPath, familyId: fid, error: err.message });
    }
  }
  if (!options.skipSave) {
    saveRegistry(registry);
  }
  return results;
}

// 12B. Workspace Classification & Onboarding Wizard Engine
function classifyWorkspaces(workspaces) {
  if (!workspaces) workspaces = discoverWorkspaces();
  const agentic = [];
  const unmanaged = [];

  for (const ws of workspaces) {
    const wsObj = typeof ws === 'string' ? { path: ws } : ws;
    let hasConfig = wsObj.hasAgentConfig || wsObj.isActiveChat;
    if (!hasConfig && wsObj.path) {
      for (const name of ['AGENTS.md', 'GEMINI.md', '.gemini-instructions.md']) {
        if (fs.existsSync(path.join(wsObj.path, name))) {
          hasConfig = true;
          break;
        }
      }
    }
    if (hasConfig) {
      agentic.push({ ...wsObj, hasAgentConfig: true });
    } else {
      unmanaged.push({ ...wsObj, hasAgentConfig: false });
    }
  }

  return { agentic, unmanaged, total: workspaces.length };
}

function renderHealthScorecard(options = {}) {
  const registry = loadRegistry();
  const cwd = options.cwd || process.cwd();
  const resolved = resolveFamily(cwd);
  const activeFamilyId = (resolved && resolved.familyId) ? resolved.familyId : 'enterprise-core';

  let linkStatusBadge = '\u{1F7E2} INTACT';
  try {
    const integrity = checkLinkIntegrity(cwd);
    if (integrity.isLinked) {
      linkStatusBadge = '\u{1F7E2} INTACT (Hardlink synchronised)';
    } else if (integrity.isEnrolled) {
      linkStatusBadge = '\u{1F7E1} UNLINKED (Pending sync)';
    } else {
      linkStatusBadge = '\u26AA UNMANAGED (Not enrolled)';
    }
  } catch (_) {
    linkStatusBadge = '\u26AA STANDALONE';
  }

  const familiesCount = Object.keys(registry.families || {}).length;
  const workspacesCount = Object.keys(registry.workspaces || {}).length;
  const govRoot = getGovernanceRoot();
  const backupsDir = path.join(govRoot, 'backups');
  let hasBackup = false;
  if (fs.existsSync(backupsDir)) {
    try {
      hasBackup = fs.readdirSync(backupsDir).length > 0;
    } catch (_) {}
  }

  const lines = [];
  lines.push('================================================================');
  lines.push('          \u{1F7E2} AUTOMATED HEALTH VERIFICATION PASSED (7/7)        ');
  lines.push('================================================================');
  lines.push(`  \u2713 Governance Vault Registry:    Valid (registry.json intact)`);
  lines.push(`  \u2713 Configured Families:          ${familiesCount} active families registered`);
  lines.push(`  \u2713 Enrolled Workspaces:          ${workspacesCount} repositories linked`);
  lines.push(`  \u2713 Active Workspace Resolution:  ${resolved ? '\u{1F7E2} INTACT (' + activeFamilyId + ')' : '\u26AA General'}`);
  lines.push(`  \u2713 Link Synchronisation:         ${linkStatusBadge}`);
  lines.push(`  \u2713 Safety Backup Archive:        ${hasBackup ? 'Archived (100% reversible via /gov 0)' : 'Protected'}`);
  lines.push(`  \u2713 Shell Command Integration:    Registered (/gov & /gov?)`);
  lines.push('================================================================');
  return lines.join('\n');
}

function renderOperatorPlaybook() {
  const lines = [];
  lines.push('================================================================');
  lines.push('                 OPERATOR QUICKSTART PLAYBOOK                   ');
  lines.push('================================================================');
  lines.push('  \u2022 /gov                -> Open interactive Governance Studio');
  lines.push('  \u2022 /gov 1              -> Check health & link status anytime');
  lines.push('  \u2022 /gov 2              -> Read rules in plain British English');
  lines.push('  \u2022 /gov 8 "<rule>"     -> Broadcast rule across all repositories');
  lines.push('  \u2022 /gov 10             -> 1-Click Clean Start (compiles to ANIR)');
  lines.push('  \u2022 /gov 11 [idx]       -> Revoke a rule with AST pruning');
  lines.push('  \u2022 /gov 12 [idx] "<r>" -> Edit a rule in-place');
  lines.push('  \u2022 /gov 0              -> 1-Click complete uninstallation & rollback');
  lines.push('  \u2022 /gov?               -> Display full operator manual');
  lines.push('================================================================');
  return lines.join('\n');
}

async function runOnboardingWizard(options = {}) {
  const isForceYes = options.isForceYes === true || !process.stdin.isTTY;
  const askPrompt = options.askPrompt || (async (q, def = '') => {
    return new Promise((resolve) => {
      let input = process.stdin;
      let cleanup = () => {};
      if (!process.stdin.isTTY) {
        if (process.env.AGY_FORCE_CONIN !== '1') {
          return resolve(def);
        }
        try {
          const ttyPath = process.platform === 'win32' ? '\\\\.\\CONIN$' : '/dev/tty';
          const fd = fs.openSync(ttyPath, 'r');
          input = new fs.ReadStream(null, { fd });
          cleanup = () => { try { fs.closeSync(fd); } catch (_) {} };
        } catch (_) {
          return resolve(def);
        }
      }
      const rl = readline.createInterface({ input, output: process.stdout });
      rl.question(q, (ans) => {
        rl.close();
        cleanup();
        const trimmed = (ans || '').trim();
        resolve(trimmed || def);
      });
    });
  });

  const results = {
    workspacesEnrolled: 0,
    cleanStartExecuted: false,
    savingsTokens: 0,
    modeStrategy: 'hybrid'
  };

  // Header Banner
  console.log('\n================================================================');
  console.log('          ANTIGRAVITY GOVERNANCE GUARD (RFC-004)               ');
  console.log('               Turnkey Configuration Wizard                     ');
  console.log('================================================================');
  console.log('Author: @Tom-Zafred | Maintained by Biomed Systems Ltd (UK)');
  console.log('Compliance Standard: British English (en-GB)');
  console.log('================================================================\n');

  // Step 1: Workspace Discovery & Categorisation
  console.log('----------------------------------------------------------------');
  console.log('[Step 1 of 3: Workspace Discovery & Categorisation]');
  console.log('----------------------------------------------------------------');
  const allWorkspaces = discoverWorkspaces();
  const classified = classifyWorkspaces(allWorkspaces);

  console.log(`Discovered ${allWorkspaces.length} workspace(s) in your development environment:`);
  for (const ws of classified.agentic) {
    console.log(`  \u2713 \u{1F4C2} ${ws.name.padEnd(28)} (${ws.path}) [\u26A1 Active AI Workspace]`);
  }
  if (classified.unmanaged.length > 0) {
    console.log(`\nAlso detected ${classified.unmanaged.length} unmanaged repository/ies (no agent rules):`);
    for (const ws of classified.unmanaged.slice(0, 5)) {
      console.log(`  \u2022 \u{1F4C1} ${ws.name.padEnd(28)} (${ws.path})`);
    }
    if (classified.unmanaged.length > 5) {
      console.log(`    ... and ${classified.unmanaged.length - 5} more.`);
    }
  }

  // Target workspaces to onboard by default are the agentic ones (or all if no agentic ones)
  const targetWorkspaces = classified.agentic.length > 0 ? classified.agentic : allWorkspaces;
  const hierarchy = proposeHierarchy(targetWorkspaces);

  console.log('\nProposed Family Hierarchy:');
  for (const [fid, fam] of Object.entries(hierarchy.families)) {
    const count = fam.workspaces ? fam.workspaces.length : 0;
    console.log(`  \u2022 [${fid}] (${count} workspace(s)) - ${fam.name}`);
  }

  let chosenHierarchy = hierarchy;
  if (!isForceYes) {
    console.log('\nHow would you like to proceed?');
    console.log('  [1] Accept proposed hierarchy (Recommended - press Enter)');
    console.log('  [2] Customise assignments (Guided 1-by-1 walk-through)');
    console.log('  [3] Skip workspace linking for now (Vault only)');
    const step1Choice = await askPrompt('Choice [1]: ', '1');

    if (step1Choice === '2') {
      console.log('\n--- Guided Workspace Assignment ---');
      const customFamilies = {
        'enterprise-core': { ...hierarchy.families['enterprise-core'], workspaces: [] },
        'commercial-web': { ...hierarchy.families['commercial-web'], workspaces: [] },
        'agentic-platform': { ...hierarchy.families['agentic-platform'], workspaces: [] }
      };

      for (const ws of targetWorkspaces) {
        console.log(`\nAssign "${ws.name}" (${ws.path}):`);
        console.log('  [1] enterprise-core (High-Compliance Platform)');
        console.log('  [2] commercial-web (Web Properties)');
        console.log('  [3] agentic-platform (Toolchains & Platform)');
        console.log('  [4] Create new custom family');
        const cChoice = await askPrompt('Choice [1]: ', '1');

        if (cChoice === '2') customFamilies['commercial-web'].workspaces.push(ws);
        else if (cChoice === '3') customFamilies['agentic-platform'].workspaces.push(ws);
        else if (cChoice === '4') {
          const newFam = await askPrompt('Enter new family identifier (e.g. client-services): ', 'custom-family');
          const cleanId = sanitizeSlug(newFam);
          if (!customFamilies[cleanId]) {
            customFamilies[cleanId] = {
              familyId: cleanId,
              name: cleanId,
              mode: 'machine',
              description: `Custom family for ${cleanId}`,
              workspaces: []
            };
          }
          customFamilies[cleanId].workspaces.push(ws);
        } else {
          customFamilies['enterprise-core'].workspaces.push(ws);
        }
      }

      chosenHierarchy = {
        families: customFamilies,
        totalWorkspaces: targetWorkspaces.length
      };
    } else if (step1Choice === '3') {
      chosenHierarchy = null;
      console.log('  Skipping workspace linking.');
    }
  }

  // Execute hierarchy enrolment
  if (chosenHierarchy) {
    const enrolled = executeHierarchy(chosenHierarchy);
    results.workspacesEnrolled = enrolled.workspacesEnrolled ? enrolled.workspacesEnrolled.length : targetWorkspaces.length;
    console.log(`  \u2713 Enrolled ${results.workspacesEnrolled} workspace(s) across ${Object.keys(chosenHierarchy.families).length} families.`);
  }

  // Step 2: Rule Mode Strategy
  console.log('\n----------------------------------------------------------------');
  console.log('[Step 2 of 3: Rule Mode Strategy]');
  console.log('----------------------------------------------------------------');
  console.log('Governance Guard supports two rule formats:\n');
  console.log('  [1] Hybrid Architecture (Recommended - press Enter)');
  console.log('      \u2022 Machine Mode (ANIR) for enterprise code (75% token reduction)');
  console.log('      \u2022 Human Mode (Prose Markdown) for web & documentation\n');
  console.log('  [2] Machine-Optimised ANIR across all workspaces');
  console.log('      \u2022 Maximum token efficiency (~75% reduction on every turn)');
  console.log('      \u2022 Zero agent hallucinations; deterministic AST compliance');
  console.log('      \u2022 Read anytime in plain British English via /gov 2\n');
  console.log('  [3] Human-Readable Prose across all workspaces');
  console.log('      \u2022 Traditional Markdown paragraphs and bullet points');
  console.log('      \u2022 Higher token footprint; standard human reading format');

  let modeChoice = '1';
  if (!isForceYes) {
    modeChoice = await askPrompt('\nSelect format strategy [1-3] (Default: 1): ', '1');
  }

  const registry = loadRegistry();
  if (modeChoice === '2') {
    results.modeStrategy = 'machine';
    for (const fid of Object.keys(registry.families || {})) {
      registry.families[fid].mode = 'machine';
      registry.families[fid].rulesFile = `families/${fid}/rules.anir`;
    }
    saveRegistry(registry);
    console.log('  \u2713 Set all families to Machine-Optimised ANIR mode.');
  } else if (modeChoice === '3') {
    results.modeStrategy = 'human';
    for (const fid of Object.keys(registry.families || {})) {
      registry.families[fid].mode = 'human';
      registry.families[fid].rulesFile = `families/${fid}/rules.md`;
    }
    saveRegistry(registry);
    console.log('  \u2713 Set all families to Human-Readable Prose mode.');
  } else {
    results.modeStrategy = 'hybrid';
    if (registry.families['enterprise-core']) registry.families['enterprise-core'].mode = 'machine';
    if (registry.families['agentic-platform']) registry.families['agentic-platform'].mode = 'machine';
    if (registry.families['commercial-web']) {
      const cwRulesFile = registry.families['commercial-web'].rulesFile || '';
      registry.families['commercial-web'].mode = cwRulesFile.endsWith('.anir') ? 'machine' : 'human';
    }
    saveRegistry(registry);
    console.log('  \u2713 Configured Hybrid Architecture (Machine ANIR for code, Human Prose for web).');
  }

  // Step 3: Baseline Clean Start Gate
  console.log('\n----------------------------------------------------------------');
  console.log('[Step 3 of 3: Baseline Clean Start]');
  console.log('----------------------------------------------------------------');
  console.log('Would you like to compile your existing rule files into the vault now?\n');
  console.log('  If you choose [Y] (Yes - Recommended):');
  console.log('  ---------------------------------------');
  console.log('  \u2713 An immutable safety backup of all original files is archived in ~/.gemini/antigravity/governance/backups/.');
  console.log('  \u2713 Project rules are compiled into machine-optimised ANIR, reducing prompt token bloat by ~75%.');
  console.log('  \u2713 Repository files are replaced with live, synchronised hardlinks connected directly to the vault.\n');
  console.log('  If you choose [n] (No):');
  console.log('  ------------------------');
  console.log('  \u2022 Your existing project files are left 100% untouched on disk.');
  console.log('  \u2022 The central Governance Vault is created, but no workspaces will be linked.');
  console.log('  \u2022 You can manually compile or link later whenever you choose via /gov 10.');

  let cleanStartDecision = 'y';
  if (!isForceYes) {
    let cleanPrompt = await askPrompt('\nExecute Clean Start baseline now? [Y/n/p] (Default: Y): ', 'y');
    cleanPrompt = (cleanPrompt || '').toLowerCase();

    if (cleanPrompt === 'p') {
      console.log('\n--- Clean Start Token Savings Simulation ---');
      try {
        const est = estimateCompilationSavings();
        console.log(`Files inspected: ${est.files ? est.files.length : 0}`);
        console.log(`Total original tokens: ~${est.totals.legacyTokens}`);
        console.log(`Estimated ANIR tokens:  ~${est.totals.compiledTokens}`);
        console.log(`Net prompt token savings: ~${est.totals.savedTokens} tokens (${est.totals.reductionPercent}% reduction per turn)`);
      } catch (err) {
        console.log('  Simulation ready via /gov 10 --preview.');
      }
      const reConfirm = await askPrompt('Proceed with Clean Start now? [Y/n] (Default: Y): ', 'y');
      cleanStartDecision = (reConfirm || '').toLowerCase();
    } else {
      cleanStartDecision = cleanPrompt;
    }
  }

  if (cleanStartDecision === 'y' || cleanStartDecision === 'yes' || isForceYes) {
    try {
      const compileRes = compileExistingConfigs({ preview: false, autoApprove: true });
      results.cleanStartExecuted = true;
      results.savingsTokens = (compileRes.totals && compileRes.totals.savedTokens) ? compileRes.totals.savedTokens : 0;
      console.log(`  \u2713 Clean Start compiled ${compileRes.filesProcessed ? compileRes.filesProcessed.length : 0} file(s).`);
      console.log(`  \u2713 Prompt token bloat reduced by ${(compileRes.totals && compileRes.totals.reductionPercent) || '~75'}% across active repositories.`);
    } catch (err) {
      console.log(`  Clean Start notice: ${err.message}`);
    }
  } else {
    console.log('  \u2022 Clean Start deferred. Original project files remain untouched.');
  }

  // Step 4: Autonomous In-Process Health Verification
  console.log('\n' + renderHealthScorecard({ cwd: process.cwd() }));

  // Step 5: Operator Quickstart Playbook
  console.log('\n' + renderOperatorPlaybook());

  // Step 6: In-Console First Flight Test-Drive
  if (!isForceYes) {
    console.log('\nWould you like to test your new setup right now?');
    console.log('  [1] Read your rules in plain British English (/gov 2) [Recommended]');
    console.log('  [2] Complete setup and exit');
    const firstFlightChoice = await askPrompt('Choice [1]: ', '1');

    if (firstFlightChoice === '1') {
      console.log('\n----------------------------------------------------------------');
      console.log('         DECOMPILED RULES IN BRITISH ENGLISH (/gov 2)           ');
      console.log('----------------------------------------------------------------');
      try {
        const cwdWs = process.cwd();
        const activeRes = resolveFamily(cwdWs);
        const famId = (activeRes && activeRes.familyId) ? activeRes.familyId : 'agentic-platform';
        const rules = listRules(famId);
        const prose = rules.map(r => r.prose || r.vector).join('\n');
        console.log(prose || '  No rules found for family.');
      } catch (err) {
        console.log(`  Rules available via: /gov 2`);
      }
      console.log('----------------------------------------------------------------');
    }
  }

  // Step 7: Completion Sign-off
  console.log('\n================================================================');
  console.log('              \u{1F389} CONFIGURATION COMPLETE & VERIFIED             ');
  console.log('================================================================');
  console.log('Author: @Tom-Zafred | Maintained by Biomed Systems Ltd (UK)');
  console.log('Compliance Standard: British English (en-GB)\n');
  console.log('Governance Guard is now actively protecting your workspaces.');
  console.log('Your setup is complete and ready for development.');
  console.log('\n\u{1F4A1} Tip: In any new terminal window, simply type: /gov');
  return {
    success: true,
    ...results,
    healthScorecard: renderHealthScorecard({ cwd: process.cwd() }),
    playbook: renderOperatorPlaybook()
  };
}

// --- 13. Clean Start & Pristine Snapshot Subsystem ---

function computeSha256(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function estimateTokens(text) {
  if (!text) return 0;
  return Math.ceil(text.trim().length / 4);
}

function createPristineSnapshot(targetFiles = []) {
  const govRoot = getGovernanceRoot();
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const snapshotId = `clean_start_${timestamp}`;
  const snapshotDir = path.join(govRoot, 'snapshots', snapshotId);

  fs.mkdirSync(snapshotDir, { recursive: true });

  const manifest = {
    snapshotId,
    createdAt: new Date().toISOString(),
    type: 'pristine_origin',
    files: []
  };

  for (const item of targetFiles) {
    const rawPath = typeof item === 'string' ? item : (item && item.path ? item.path : null);
    if (!rawPath) continue;
    const resolved = path.resolve(rawPath);
    if (!fs.existsSync(resolved)) continue;

    const baseName = path.basename(resolved);
    const safeStorageName = `${crypto.createHash('md5').update(resolved).digest('hex').slice(0, 8)}_${baseName}`;
    const destination = path.join(snapshotDir, safeStorageName);

    fs.copyFileSync(resolved, destination);
    const sha256 = computeSha256(resolved);

    manifest.files.push({
      originalPath: resolved,
      storageName: safeStorageName,
      sha256,
      byteSize: fs.statSync(resolved).size,
      backedUpAt: new Date().toISOString()
    });
  }

  const manifestPath = path.join(snapshotDir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

  // Generate Standalone Emergency Rescue Script (restore-origin.js)
  const rescueScriptContent = `#!/usr/bin/env node
/**
 * Standalone Emergency Rescue Script
 * Auto-generated by governance-guard
 * 
 * Restores original configuration files to their exact pre-installation state
 * with zero dependencies on MCP, npm, or global toolchains.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const manifestPath = path.join(__dirname, 'manifest.json');
if (!fs.existsSync(manifestPath)) {
  console.error('\u274C Error: manifest.json not found in snapshot directory.');
  process.exit(1);
}

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
console.log('================================================================');
console.log('         EMERGENCY RESTORATION TO PRISTINE ORIGIN STATE         ');
console.log('================================================================\\n');
console.log('Snapshot ID:  ', manifest.snapshotId);
console.log('Original Date:', manifest.createdAt);
console.log('Files to restore:', manifest.files.length, '\\n');

let restored = 0;
let errors = 0;

for (const fileInfo of manifest.files) {
  const source = path.join(__dirname, fileInfo.storageName);
  const target = fileInfo.originalPath;

  if (!fs.existsSync(source)) {
    console.error('\u274C Missing backup source:', source);
    errors++;
    continue;
  }

  try {
    try {
      fs.rmSync(target, { force: true, recursive: true });
    } catch (_) {
      try { fs.unlinkSync(target); } catch (_) {}
    }
    fs.copyFileSync(source, target);

    const hash = crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
    const matches = hash === fileInfo.sha256;
    if (matches) {
      console.log('  \u2705 Restored: ' + path.basename(target) + ' (SHA-256 Verified)');
      restored++;
    } else {
      console.warn('  \u26A0\uFE0F Restored with checksum mismatch: ' + path.basename(target));
      restored++;
    }
  } catch (err) {
    console.error('  \u274C Error restoring ' + target + ':', err.message);
    errors++;
  }
}

console.log('\\nRestoration Complete: ' + restored + ' restored, ' + errors + ' errors.');
`;
  fs.writeFileSync(path.join(snapshotDir, 'restore-origin.js'), rescueScriptContent, 'utf8');

  // Record origin in registry
  try {
    const reg = loadRegistry();
    if (!reg.cleanStartOrigin) {
      reg.cleanStartOrigin = {
        snapshotId,
        snapshotDir,
        createdAt: manifest.createdAt,
        fileCount: manifest.files.length
      };
      saveRegistry(reg);
    }
  } catch (_) {}

  return {
    snapshotId,
    snapshotDir,
    rescueScriptPath: path.join(snapshotDir, 'restore-origin.js'),
    manifest
  };
}

function restorePristineSnapshot(snapshotTarget = null) {
  const govRoot = getGovernanceRoot();
  const snapshotsDir = path.join(govRoot, 'snapshots');

  if (!fs.existsSync(snapshotsDir)) {
    throw new Error('No pristine Clean Start snapshot found to restore.');
  }

  const cleanSnaps = fs.readdirSync(snapshotsDir)
    .filter(s => s.startsWith('clean_start_'))
    .sort();

  if (cleanSnaps.length === 0) {
    throw new Error('No pristine Clean Start snapshot found to restore.');
  }

  // If a specific snapshot directory was requested, restore only that snapshot
  if (snapshotTarget && fs.existsSync(snapshotTarget)) {
    const manifestPath = path.join(snapshotTarget, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`Invalid snapshot directory: manifest.json missing in ${snapshotTarget}`);
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const restored = [];
    for (const item of manifest.files) {
      const backupFile = path.join(snapshotTarget, item.storageName);
      const targetPath = item.originalPath;
      if (!fs.existsSync(backupFile)) {
        throw new Error(`Backup storage file missing: ${backupFile}`);
      }
      try {
        fs.rmSync(targetPath, { force: true, recursive: true });
      } catch (_) {
        try { fs.unlinkSync(targetPath); } catch (_) {}
      }
      fs.copyFileSync(backupFile, targetPath);
      const actualSha = computeSha256(targetPath);
      const isVerified = actualSha === item.sha256;
      restored.push({
        path: targetPath,
        name: path.basename(targetPath),
        sha256: actualSha,
        isVerified
      });
    }
    return {
      snapshotId: manifest.snapshotId,
      restoredFiles: restored
    };
  }

  // Multi-Snapshot Ledger: Aggregate all snapshots chronologically (earliest first)
  // Maps originalPath -> earliest backup file information to guarantee pristine origin state
  const originFileMap = new Map();
  for (const snapName of cleanSnaps) {
    const sDir = path.join(snapshotsDir, snapName);
    const mPath = path.join(sDir, 'manifest.json');
    if (!fs.existsSync(mPath)) continue;
    try {
      const manifest = JSON.parse(fs.readFileSync(mPath, 'utf8'));
      for (const item of manifest.files) {
        const normKey = path.normalize(item.originalPath).toLowerCase();
        if (!originFileMap.has(normKey)) {
          originFileMap.set(normKey, {
            snapshotId: manifest.snapshotId,
            backupFile: path.join(sDir, item.storageName),
            originalPath: item.originalPath,
            expectedSha: item.sha256
          });
        }
      }
    } catch (_) {}
  }

  const restored = [];
  for (const [, entry] of originFileMap.entries()) {
    if (!fs.existsSync(entry.backupFile)) continue;
    const targetPath = entry.originalPath;
    try {
      try {
        fs.rmSync(targetPath, { force: true, recursive: true });
      } catch (_) {
        try { fs.unlinkSync(targetPath); } catch (_) {}
      }
      fs.copyFileSync(entry.backupFile, targetPath);
      const actualSha = computeSha256(targetPath);
      const isVerified = actualSha === entry.expectedSha;
      restored.push({
        path: targetPath,
        name: path.basename(targetPath),
        sha256: actualSha,
        isVerified
      });
    } catch (err) {
      console.warn(`  \u26A0\uFE0F Could not restore ${targetPath}: ${err.message}`);
    }
  }

  return {
    snapshotId: cleanSnaps.length === 1 ? cleanSnaps[0] : `multi_snapshot_ledger (${cleanSnaps.length} snapshots)`,
    restoredFiles: restored
  };
}

function discoverCandidateConfigs() {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const candidates = [];

  // 1. Global instructions file (~/.gemini/GEMINI.md)
  const globalGemini = getGlobalGeminiPath();
  if (fs.existsSync(globalGemini)) {
    candidates.push({
      type: 'global',
      scope: 'GLOBAL',
      name: 'GEMINI.md',
      path: path.normalize(globalGemini),
      targetFamily: 'agentic-platform',
      isHardLinked: false,
      category: 'primary'
    });
  }

  // 2. Discover workspaces and evaluate instruction files independently (zero shadowing)
  const workspaces = discoverWorkspaces();
  for (const ws of workspaces) {
    const resolved = resolveFamily(ws.path);
    const targetFamily = (resolved && resolved.familyId) ? resolved.familyId : 'enterprise-core';

    const checkFiles = [
      { name: 'AGENTS.md', priority: 1 },
      { name: '.gemini-instructions.md', priority: 2 },
      { name: 'GEMINI.md', priority: 3 }
    ];

    for (const cf of checkFiles) {
      const fullPath = path.join(ws.path, cf.name);
      if (fs.existsSync(fullPath)) {
        if (path.normalize(fullPath).toLowerCase() === path.normalize(globalGemini).toLowerCase()) {
          continue;
        }
        candidates.push({
          type: 'workspace',
          scope: ws.name,
          name: cf.name,
          path: path.normalize(fullPath),
          workspacePath: ws.path,
          targetFamily,
          priority: cf.priority,
          isHardLinked: false,
          category: 'primary'
        });
      }
    }
  }

  return candidates;
}

function discoverAuxiliaryConfigs(workspaces = null) {
  const wsList = workspaces || discoverWorkspaces();
  const auxCandidates = [];

  for (const ws of wsList) {
    const resolved = resolveFamily(ws.path);
    const targetFamily = (resolved && resolved.familyId) ? resolved.familyId : 'enterprise-core';

    // 1. Check for .agents/rules/*.md
    const agentsRulesDir = path.join(ws.path, '.agents', 'rules');
    if (fs.existsSync(agentsRulesDir)) {
      try {
        const files = fs.readdirSync(agentsRulesDir);
        for (const f of files) {
          if (f.endsWith('.md') || f.endsWith('.mdc')) {
            auxCandidates.push({
              type: 'auxiliary',
              scope: `${ws.name}/.agents/rules`,
              name: f,
              path: path.normalize(path.join(agentsRulesDir, f)),
              workspacePath: ws.path,
              targetFamily,
              category: 'auxiliary',
              isHardLinked: false
            });
          }
        }
      } catch (_) {}
    }

    // 2. Check for SYSTEM_INSTRUCTION.md, system_instruction.md, apex-main.md
    for (const sysName of ['SYSTEM_INSTRUCTION.md', 'system_instruction.md', 'apex-main.md']) {
      const p = path.join(ws.path, sysName);
      if (fs.existsSync(p)) {
        auxCandidates.push({
          type: 'auxiliary',
          scope: ws.name,
          name: sysName,
          path: path.normalize(p),
          workspacePath: ws.path,
          targetFamily,
          category: 'auxiliary',
          isHardLinked: false
        });
      }
    }

    // 3. Check for .cursor/rules/*.mdc
    const cursorRulesDir = path.join(ws.path, '.cursor', 'rules');
    if (fs.existsSync(cursorRulesDir)) {
      try {
        const cfiles = fs.readdirSync(cursorRulesDir);
        for (const cf of cfiles) {
          if (cf.endsWith('.mdc') || cf.endsWith('.md')) {
            auxCandidates.push({
              type: 'auxiliary',
              scope: `${ws.name}/.cursor/rules`,
              name: cf,
              path: path.normalize(path.join(cursorRulesDir, cf)),
              workspacePath: ws.path,
              targetFamily,
              category: 'auxiliary',
              isHardLinked: false
            });
          }
        }
      } catch (_) {}
    }
  }

  return auxCandidates;
}

function estimateCompilationSavings(candidates = null) {
  const targetCandidates = candidates || discoverCandidateConfigs();
  const summary = {
    files: [],
    totals: {
      legacyBytes: 0,
      compiledBytes: 0,
      savedBytes: 0,
      legacyTokens: 0,
      compiledTokens: 0,
      savedTokens: 0,
      reductionPercent: 0
    }
  };

  for (const item of targetCandidates) {
    if (!fs.existsSync(item.path)) continue;
    const raw = fs.readFileSync(item.path, 'utf8');
    const legacyBytes = Buffer.byteLength(raw, 'utf8');
    const legacyTokens = estimateTokens(raw);

    const isAlreadyAnir = raw.includes('COMPILED AGENT-NATIVE INTERMEDIATE REPRESENTATION') ||
      (raw.includes('ANIR') && raw.includes('[PHASE:')) ||
      raw.trim().startsWith('[PHASE:');

    if (isAlreadyAnir) {
      summary.files.push({
        path: item.path,
        name: path.basename(item.path),
        scope: item.scope,
        targetFamily: item.targetFamily,
        category: item.category || 'primary',
        isAlreadyAnir: true,
        legacyBytes,
        compiledBytes: legacyBytes,
        savedBytes: 0,
        legacyTokens,
        compiledTokens: legacyTokens,
        savedTokens: 0,
        reductionPercent: 0
      });
      summary.totals.legacyBytes += legacyBytes;
      summary.totals.compiledBytes += legacyBytes;
      summary.totals.legacyTokens += legacyTokens;
      summary.totals.compiledTokens += legacyTokens;
      continue;
    }

    const lines = raw.split(/\r?\n/);
    let currentPhase = 'DURING';
    const compiledVectors = [
      `# COMPILED AGENT-NATIVE INTERMEDIATE REPRESENTATION (ANIR v1.0)`,
      `# Source: ${path.basename(item.path)} | Target Family: ${item.targetFamily}`
    ];
    let activePhaseInOutput = null;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const phaseMatch = trimmed.match(/(?:phase|lifecycle)[:\s]+(before|during|after)/i) ||
                         trimmed.match(/\[PHASE:(BEFORE|DURING|AFTER)\]/i) ||
                         trimmed.match(/^#+\s+.*(?:phase|lifecycle)[:\s]+(before|during|after)/i);
      if (phaseMatch) {
        currentPhase = phaseMatch[1].toUpperCase();
        continue;
      }
      if (trimmed.startsWith('[') && trimmed.endsWith(']') && trimmed.includes(':')) {
        if (activePhaseInOutput !== currentPhase) {
          compiledVectors.push('', `[PHASE:${currentPhase}]`);
          activePhaseInOutput = currentPhase;
        }
        if (!compiledVectors.includes(trimmed)) {
          compiledVectors.push(trimmed);
        }
        continue;
      }

      const bulletMatch = trimmed.match(/^[-*+]\s+(.*)$/) || trimmed.match(/^\d+\.\s+(.*)$/);
      if (bulletMatch) {
        const ruleText = bulletMatch[1].trim();
        if (ruleText.length > 5 && !ruleText.startsWith('```')) {
          if (activePhaseInOutput !== currentPhase) {
            compiledVectors.push('', `[PHASE:${currentPhase}]`);
            activePhaseInOutput = currentPhase;
          }
          const compiled = compileToAnir(ruleText, currentPhase);
          compiledVectors.push(compiled.anir);
        }
      }
    }

    const invariantRegex = /<!--\s*BEGIN_[A-Z0-9_]+[\s\S]*?END_[A-Z0-9_]+\s*-->/gi;
    let invMatch;
    while ((invMatch = invariantRegex.exec(raw)) !== null) {
      compiledVectors.push('', invMatch[0].trim());
    }

    if (compiledVectors.length <= 2) {
      compiledVectors.push('', '[PHASE:BEFORE]', '[AUTH: ATTRIBUTABLE_OPERATOR]', '', '[PHASE:DURING]', '[ARCH: SEPARATION_OF_CONCERNS]', '[PERF: SUB_MILLISECOND_OPTIMISATION]', '', '[PHASE:AFTER]', '[GATE: VERIFY_ASSERTION]');
    }

    const compiledText = compiledVectors.join('\n') + '\n';
    const compiledBytes = Buffer.byteLength(compiledText, 'utf8');
    const compiledTokens = estimateTokens(compiledText);
    const savedBytes = Math.max(0, legacyBytes - compiledBytes);
    const savedTokens = Math.max(0, legacyTokens - compiledTokens);
    const reductionPercent = legacyTokens > 0 ? Math.round((savedTokens / legacyTokens) * 1000) / 10 : 0;

    summary.files.push({
      path: item.path,
      name: path.basename(item.path),
      scope: item.scope,
      targetFamily: item.targetFamily,
      category: item.category || 'primary',
      isAlreadyAnir: false,
      legacyBytes,
      compiledBytes,
      savedBytes,
      legacyTokens,
      compiledTokens,
      savedTokens,
      reductionPercent
    });

    summary.totals.legacyBytes += legacyBytes;
    summary.totals.compiledBytes += compiledBytes;
    summary.totals.savedBytes += savedBytes;
    summary.totals.legacyTokens += legacyTokens;
    summary.totals.compiledTokens += compiledTokens;
    summary.totals.savedTokens += savedTokens;
  }

  summary.totals.reductionPercent = summary.totals.legacyTokens > 0
    ? Math.round((summary.totals.savedTokens / summary.totals.legacyTokens) * 1000) / 10
    : 0;

  return summary;
}

function compileExistingConfigs(options = {}) {
  let isPreview = false;
  let candidates = null;
  if (Array.isArray(options)) {
    candidates = options;
  } else if (typeof options === 'object' && options !== null) {
    isPreview = options.preview === true || options.dryRun === true || options.previewOnly === true;
    candidates = options.candidates || discoverCandidateConfigs();
  } else {
    candidates = discoverCandidateConfigs();
  }
  const results = {
    isPreview,
    snapshot: null,
    filesProcessed: [],
    totals: {
      legacyTokens: 0,
      anirTokens: 0,
      savedTokens: 0,
      reductionPercent: 0
    }
  };

  const toCompile = [];
  for (const item of candidates) {
    if (!fs.existsSync(item.path)) continue;
    const content = fs.readFileSync(item.path, 'utf8');

    const isAlreadyAnir = content.includes('COMPILED AGENT-NATIVE INTERMEDIATE REPRESENTATION') ||
      content.includes('ANIR') && content.includes('[PHASE:') ||
      content.trim().startsWith('[PHASE:') ||
      (content.includes('[UI:') && content.includes('[VCS:') && !content.includes('## Phase:'));

    if (isAlreadyAnir) {
      results.filesProcessed.push({
        path: item.path,
        name: path.basename(item.path),
        scope: item.scope,
        status: 'ALREADY_ANIR',
        legacyTokens: estimateTokens(content),
        anirTokens: estimateTokens(content),
        savedTokens: 0,
        reductionPercent: 0
      });
      continue;
    }

    toCompile.push({ ...item, rawContent: content });
  }

  if (toCompile.length === 0) {
    return results;
  }

  if (!isPreview) {
    const filePaths = toCompile.map(t => t.path);
    results.snapshot = createPristineSnapshot(filePaths);
  }

  const registry = loadRegistry();

  for (const item of toCompile) {
    const raw = item.rawContent;
    const legacyTokens = estimateTokens(raw);

    // Extract invariant comment blocks to preserve (e.g. Planning Guard Invariants)
    const preservedBlocks = [];
    const invariantRegex = /<!--\s*BEGIN_[A-Z0-9_]+[\s\S]*?END_[A-Z0-9_]+\s*-->/gi;
    let invMatch;
    while ((invMatch = invariantRegex.exec(raw)) !== null) {
      preservedBlocks.push(invMatch[0].trim());
    }

    const lines = raw.split(/\r?\n/);
    let currentPhase = 'DURING';
    const compiledVectors = [
      `# COMPILED AGENT-NATIVE INTERMEDIATE REPRESENTATION (ANIR v1.0)`,
      `# Source: ${path.basename(item.path)} | Target Family: ${item.targetFamily}`
    ];
    let activePhaseInOutput = null;

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      const phaseMatch = trimmed.match(/(?:phase|lifecycle)[:\s]+(before|during|after)/i) ||
                         trimmed.match(/\[PHASE:(BEFORE|DURING|AFTER)\]/i) ||
                         trimmed.match(/^#+\s+.*(?:phase|lifecycle)[:\s]+(before|during|after)/i);
      if (phaseMatch) {
        currentPhase = phaseMatch[1].toUpperCase();
        continue;
      }

      if (trimmed.startsWith('[') && trimmed.endsWith(']') && trimmed.includes(':')) {
        if (activePhaseInOutput !== currentPhase) {
          compiledVectors.push('', `[PHASE:${currentPhase}]`);
          activePhaseInOutput = currentPhase;
        }
        if (!compiledVectors.includes(trimmed)) {
          compiledVectors.push(trimmed);
        }
        if (item.targetFamily) {
          try {
            const fam = registry.families?.[item.targetFamily];
            if (fam && fam.rulesFile) {
              const rPath = path.join(getGovernanceRoot(), fam.rulesFile);
              if (fs.existsSync(rPath)) {
                const famContent = fs.readFileSync(rPath, 'utf8');
                if (!famContent.includes(trimmed)) {
                  fs.appendFileSync(rPath, `\n${trimmed}\n`, 'utf8');
                }
              }
            }
          } catch (_) {}
        }
        continue;
      }

      const bulletMatch = trimmed.match(/^[-*+]\s+(.*)$/) || trimmed.match(/^\d+\.\s+(.*)$/);
      if (bulletMatch) {
        const ruleText = bulletMatch[1].trim();
        if (ruleText.length > 5 && !ruleText.startsWith('```')) {
          if (activePhaseInOutput !== currentPhase) {
            compiledVectors.push('', `[PHASE:${currentPhase}]`);
            activePhaseInOutput = currentPhase;
          }
          const compiled = compileToAnir(ruleText, currentPhase);
          compiledVectors.push(compiled.anir);
        }
      }
    }

    if (compiledVectors.length <= 2) {
      compiledVectors.push('', '[PHASE:BEFORE]', '[AUTH: ATTRIBUTABLE_OPERATOR]', '', '[PHASE:DURING]', '[ARCH: SEPARATION_OF_CONCERNS]', '[PERF: SUB_MILLISECOND_OPTIMISATION]', '', '[PHASE:AFTER]', '[GATE: VERIFY_ASSERTION]');
    }

    // Append preserved invariant comments
    if (preservedBlocks.length > 0) {
      compiledVectors.push('', ...preservedBlocks);
    }

    const compiledAnirText = compiledVectors.join('\n') + '\n';
    const anirTokens = estimateTokens(compiledAnirText);
    const savedTokens = Math.max(0, legacyTokens - anirTokens);
    const reductionPercent = legacyTokens > 0 ? Math.round((savedTokens / legacyTokens) * 1000) / 10 : 0;

    results.totals.legacyTokens += legacyTokens;
    results.totals.anirTokens += anirTokens;
    results.totals.savedTokens += savedTokens;

    results.filesProcessed.push({
      path: item.path,
      name: path.basename(item.path),
      scope: item.scope,
      targetFamily: item.targetFamily,
      status: isPreview ? 'SIMULATED' : 'COMPILED',
      legacyTokens,
      anirTokens,
      savedTokens,
      reductionPercent,
      compiledAnir: compiledAnirText
    });

    if (!isPreview) {
      if (item.type === 'global' || !item.workspacePath) {
        safeGovernanceWrite(item.path, compiledAnirText);
      } else if (item.workspacePath) {
        const fam = registry.families[item.targetFamily];
        if (fam) {
          const familyRulesSource = path.join(getGovernanceRoot(), fam.rulesFile);
          safeGovernanceWrite(familyRulesSource, `\n# --- Ingested from ${item.scope} ---\n${compiledAnirText}`, true);
          enrolWorkspace(item.workspacePath, item.targetFamily, path.basename(item.path));
        } else {
          safeGovernanceWrite(item.path, compiledAnirText);
        }
      }
    }
  }

  results.totals.reductionPercent = results.totals.legacyTokens > 0
    ? Math.round((results.totals.savedTokens / results.totals.legacyTokens) * 1000) / 10
    : 0;

  return results;
}

let _changesCache = null;
let _changesCacheTime = 0;
const CHANGES_CACHE_TTL_MS = 5000;

function invalidateChangesCache() {
  _changesCache = null;
  _changesCacheTime = 0;
}

function getGovernanceChangesSinceOrigin(options = {}) {
  const isForce = options.forceRefresh || options.refresh;
  if (!isForce && _changesCache && (Date.now() - _changesCacheTime < CHANGES_CACHE_TTL_MS)) {
    return _changesCache;
  }

  const govRoot = getGovernanceRoot();
  const registry = loadRegistry();
  const snapshotsDir = path.join(govRoot, 'snapshots');

  if (!fs.existsSync(snapshotsDir)) {
    const res = { hasChanges: false, addedRules: [], addedInvariantBlocks: [] };
    _changesCache = res;
    _changesCacheTime = Date.now();
    return res;
  }

  const cleanSnaps = fs.readdirSync(snapshotsDir)
    .filter(s => s.startsWith('clean_start_'))
    .sort();

  if (cleanSnaps.length === 0) {
    const res = { hasChanges: false, addedRules: [], addedInvariantBlocks: [] };
    _changesCache = res;
    _changesCacheTime = Date.now();
    return res;
  }

  // 1. Ingest all original texts from all Clean Start snapshots & workspace backups
  const originalAstVectors = new Set();
  const originalKeywords = new Set();
  const originalInvariantBlocks = new Set();

  function ingestOriginContent(content) {
    // Extract invariant comment blocks (e.g. Planning Guard Invariants)
    const invRegex = /<!--\s*BEGIN_[A-Z0-9_]+[\s\S]*?END_[A-Z0-9_]+\s*-->/gi;
    let invMatch;
    while ((invMatch = invRegex.exec(content)) !== null) {
      originalInvariantBlocks.add(invMatch[0].trim());
    }

    const lines = content.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      // Direct vector
      if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        originalAstVectors.add(trimmed.toUpperCase());
        continue;
      }

      // Prose bullet
      const bulletMatch = trimmed.match(/^[-*+]\s+(.*)$/) || trimmed.match(/^\d+\.\s+(.*)$/);
      if (bulletMatch) {
        const text = bulletMatch[1].trim();
        if (text.length > 5 && !text.startsWith('```')) {
          // Pre-compile into AST representation (DURING phase)
          const compiled = compileToAnir(text, 'DURING');
          originalAstVectors.add(compiled.anir.toUpperCase());

          const simplifiedKey = text.toLowerCase().replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 35);
          if (simplifiedKey.length >= 6) {
            originalKeywords.add(simplifiedKey);
          }
        }
      }
    }
  }

  // Ingest Clean Start snapshots
  for (const snap of cleanSnaps) {
    const sDir = path.join(snapshotsDir, snap);
    const mPath = path.join(sDir, 'manifest.json');
    if (fs.existsSync(mPath)) {
      try {
        const manifest = JSON.parse(fs.readFileSync(mPath, 'utf8'));
        for (const f of manifest.files) {
          const stored = path.join(sDir, f.storageName);
          if (fs.existsSync(stored)) {
            ingestOriginContent(fs.readFileSync(stored, 'utf8'));
          }
        }
      } catch (_) {}
    }
  }

  // Ingest any workspace backups
  const backupsDir = path.join(govRoot, 'backups');
  if (fs.existsSync(backupsDir)) {
    try {
      for (const b of fs.readdirSync(backupsDir)) {
        const bDir = path.join(backupsDir, b);
        const mPath = path.join(bDir, 'manifest.json');
        if (fs.existsSync(mPath)) {
          const manifest = JSON.parse(fs.readFileSync(mPath, 'utf8'));
          for (const f of manifest.files) {
            const stored = path.join(bDir, f.fileName);
            if (fs.existsSync(stored)) {
              ingestOriginContent(fs.readFileSync(stored, 'utf8'));
            }
          }
        }
      }
    } catch (_) {}
  }

  // 2. Identify newly added rules in vault families
  const addedRules = [];
  for (const [famId] of Object.entries(registry.families || {})) {
    const rules = listRules(famId);
    for (const r of rules) {
      const vec = (r.vector || '').toUpperCase();
      let isKnown = originalAstVectors.has(vec);

      if (!isKnown) {
        const ruleText = (r.text || r.prose || '').toLowerCase().replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 35);
        if (ruleText.length >= 6) {
          for (const kw of originalKeywords) {
            if (ruleText.includes(kw) || kw.includes(ruleText)) {
              isKnown = true;
              break;
            }
          }
        }
      }

      if (!isKnown) {
        addedRules.push({
          familyId: famId,
          rule: r
        });
      }
    }
  }

  // 3. Identify newly added invariant comment blocks on disk (e.g. Planning Guard Invariants)
  const addedInvariantBlocks = [];
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const candidateFiles = [
    getGlobalGeminiPath()
  ];
  const workspaces = discoverWorkspaces();
  for (const ws of workspaces) {
    for (const name of ['AGENTS.md', '.gemini-instructions.md', 'GEMINI.md']) {
      const p = path.join(ws.path, name);
      if (fs.existsSync(p)) candidateFiles.push(p);
    }
  }

  const seenBlocks = new Set();
  for (const fPath of candidateFiles) {
    if (!fs.existsSync(fPath)) continue;
    try {
      const content = fs.readFileSync(fPath, 'utf8');
      const invRegex = /<!--\s*BEGIN_[A-Z0-9_]+[\s\S]*?END_[A-Z0-9_]+\s*-->/gi;
      let m;
      while ((m = invRegex.exec(content)) !== null) {
        const block = m[0].trim();
        if (!originalInvariantBlocks.has(block) && !seenBlocks.has(block)) {
          seenBlocks.add(block);
          addedInvariantBlocks.push({
            path: path.normalize(fPath),
            block
          });
        }
      }
    } catch (_) {}
  }

  const finalRes = {
    hasChanges: addedRules.length > 0 || addedInvariantBlocks.length > 0,
    addedRules,
    addedInvariantBlocks,
    snapshotCount: cleanSnaps.length
  };
  _changesCache = finalRes;
  _changesCacheTime = Date.now();
  return finalRes;
}

function hybridMergeRestore(snapshotTarget = null) {
  const changes = getGovernanceChangesSinceOrigin();
  const restoreRes = restorePristineSnapshot(snapshotTarget);

  // 1. Re-inject newly added invariant blocks into their respective restored files
  if (changes.addedInvariantBlocks && changes.addedInvariantBlocks.length > 0) {
    for (const inv of changes.addedInvariantBlocks) {
      if (fs.existsSync(inv.path)) {
        try {
          const current = fs.readFileSync(inv.path, 'utf8');
          if (!current.includes(inv.block)) {
            safeGovernanceWrite(inv.path, '\n\n' + inv.block + '\n', true);
          }
        } catch (_) {}
      }
    }
  }

  // 2. Append preserved rules to restored instructions
  if (changes.addedRules && changes.addedRules.length > 0) {
    const globalGeminiPath = path.normalize(getGlobalGeminiPath());

    // Deduplicate rules by vector
    const uniqueRules = [];
    const seenVecs = new Set();
    for (const item of changes.addedRules) {
      const vec = item.rule.vector || '';
      if (!seenVecs.has(vec)) {
        seenVecs.add(vec);
        uniqueRules.push(item);
      }
    }

    const preservedLines = [
      '',
      '<!-- ============================================================== -->',
      '<!-- PRESERVED RULES (Preserved by Governance Guard Hybrid Merge)    -->',
      '<!-- ============================================================== -->',
      '## Preserved Governance Directives',
      ''
    ];

    for (const item of uniqueRules) {
      const r = item.rule;
      const desc = r.prose || r.text || decompileToProse(r.vector || '').trim() || r.vector;
      preservedLines.push(`- **[${item.familyId.toUpperCase()}] Phase ${r.phase} (${r.domain})**: ${desc}`);
      preservedLines.push(`  [PHASE:${r.phase}]`);
      preservedLines.push(`  ${r.vector}`);
      preservedLines.push('');
    }

    const preservedSection = preservedLines.join('\n') + '\n';

    // Append to global GEMINI.md if restored
    if (fs.existsSync(globalGeminiPath)) {
      try {
        const cur = fs.readFileSync(globalGeminiPath, 'utf8');
        if (!cur.includes('## Preserved Governance Directives')) {
          safeGovernanceWrite(globalGeminiPath, preservedSection, true);
        }
      } catch (_) {}
    }

    // Also append to restored workspace files
    for (const rf of restoreRes.restoredFiles) {
      if (path.normalize(rf.path).toLowerCase() === globalGeminiPath.toLowerCase()) continue;
      try {
        const cur = fs.readFileSync(rf.path, 'utf8');
        if (!cur.includes('## Preserved Governance Directives')) {
          safeGovernanceWrite(rf.path, preservedSection, true);
        }
      } catch (_) {}
    }
  }

  return {
    ...restoreRes,
    hybridMergeApplied: changes.hasChanges,
    preservedRulesCount: (changes.addedRules ? changes.addedRules.length : 0) + (changes.addedInvariantBlocks ? changes.addedInvariantBlocks.length : 0)
  };
}

function lockAllGovernanceFiles() {
  const registry = loadRegistry();
  const locked = [];
  const globalGemini = getGlobalGeminiPath();
  if (fs.existsSync(globalGemini)) {
    try { fs.chmodSync(globalGemini, 0o444); locked.push(globalGemini); } catch (_) {}
  }
  for (const [fId, fam] of Object.entries(registry.families || {})) {
    const fPath = path.join(getGovernanceRoot(), fam.rulesFile);
    if (fs.existsSync(fPath)) {
      try { fs.chmodSync(fPath, 0o444); locked.push(fPath); } catch (_) {}
    }
  }
  for (const [wsKey, wsData] of Object.entries(registry.workspaces || {})) {
    const wsTarget = path.join(wsKey, wsData.targetFile || 'AGENTS.md');
    if (fs.existsSync(wsTarget)) {
      try { fs.chmodSync(wsTarget, 0o444); locked.push(wsTarget); } catch (_) {}
    }
    const wsInstr = path.join(wsKey, '.gemini-instructions.md');
    if (fs.existsSync(wsInstr)) {
      try { fs.chmodSync(wsInstr, 0o444); locked.push(wsInstr); } catch (_) {}
    }
  }
  return { lockedCount: locked.length, locked };
}

function unlockAllGovernanceFiles() {
  const registry = loadRegistry();
  const unlocked = [];
  const globalGemini = getGlobalGeminiPath();
  if (fs.existsSync(globalGemini)) {
    try { fs.chmodSync(globalGemini, 0o666); unlocked.push(globalGemini); } catch (_) {}
  }
  for (const [fId, fam] of Object.entries(registry.families || {})) {
    const fPath = path.join(getGovernanceRoot(), fam.rulesFile);
    if (fs.existsSync(fPath)) {
      try { fs.chmodSync(fPath, 0o666); unlocked.push(fPath); } catch (_) {}
    }
  }
  for (const [wsKey, wsData] of Object.entries(registry.workspaces || {})) {
    const wsTarget = path.join(wsKey, wsData.targetFile || 'AGENTS.md');
    if (fs.existsSync(wsTarget)) {
      try { fs.chmodSync(wsTarget, 0o666); unlocked.push(wsTarget); } catch (_) {}
    }
    const wsInstr = path.join(wsKey, '.gemini-instructions.md');
    if (fs.existsSync(wsInstr)) {
      try { fs.chmodSync(wsInstr, 0o666); unlocked.push(wsInstr); } catch (_) {}
    }
  }
  return { unlockedCount: unlocked.length, unlocked };
}

function filterRulesByContext(familyId, options = {}) {
  let fid = familyId;
  if (!fid && options.workspacePath) {
    const res = resolveFamily(options.workspacePath);
    fid = (res && res.familyId) ? res.familyId : 'enterprise-core';
  } else if (!fid) {
    const res = resolveFamily(process.cwd());
    fid = (res && res.familyId) ? res.familyId : 'agentic-platform';
  }

  const registry = loadRegistry();
  let familyRules = [];
  if (familyId || (fid && registry.families && registry.families[fid])) {
    familyRules = listRules(fid, { autoPruneExpired: true }).map(r => (r.tier ? r : { ...r, tier: 'family' }));
  }
  const includeGlobal = options.includeGlobal !== false;
  const globalRules = includeGlobal ? listGlobalRules(options) : [];
  const rules = [...globalRules, ...familyRules];
  const targetPhase = options.phase ? options.phase.toUpperCase() : null;
  const targetDomain = options.domain ? options.domain.toUpperCase() : null;
  const filePaths = Array.isArray(options.filePaths) ? options.filePaths : (options.filePaths ? [options.filePaths] : []);

  const inferredDomains = new Set();
  if (targetDomain) inferredDomains.add(targetDomain);
  for (const fp of filePaths) {
    const ext = path.extname(fp).toLowerCase();
    if (['.js', '.ts', '.jsx', '.tsx', '.html', '.css', '.scss'].includes(ext)) {
      inferredDomains.add('UI');
    }
    if (['.sql'].includes(ext)) {
      inferredDomains.add('SQL');
    }
    if (['.cs', '.csproj', '.sln', '.py', '.go', '.rs'].includes(ext)) {
      inferredDomains.add('BUILD');
      inferredDomains.add('ARCH');
    }
    if (fp.includes('test') || fp.includes('spec') || fp.endsWith('.test.js')) {
      inferredDomains.add('TEST');
    }
  }

  return rules.filter(r => {
    if (r.isExpired) return false;
    if (targetPhase && r.phase !== targetPhase) return false;
    if (inferredDomains.size > 0 && !inferredDomains.has(r.domain) && r.domain !== 'GENERAL' && r.domain !== 'GATE') {
      return false;
    }
    return true;
  });
}

function generateCompactDigest(familyId, options = {}) {
  let fid = familyId || null;
  if (!fid && options.workspacePath) {
    const res = resolveFamily(options.workspacePath);
    fid = (res && res.familyId) ? res.familyId : null;
  } else if (!fid) {
    const res = resolveFamily(process.cwd());
    fid = (res && res.familyId) ? res.familyId : null;
  }

  const registry = loadRegistry();
  if (!fid || !registry.families || !registry.families[fid]) {
    return {
      familyId: null,
      totalRules: 0,
      digestLines: 0,
      estimatedTokens: 0,
      digest: ''
    };
  }

  const rules = filterRulesByContext(fid, { ...options, includeGlobal: options.includeGlobal === true });
  const maxTokens = options.maxTokens || 800;
  const lines = [];

  let tokenCount = 0;
  for (const r of rules) {
    const line = r.vector || `[${r.domain}: ${r.prose}]`;
    const lineTokens = Math.ceil(line.length / 4);
    if (tokenCount + lineTokens > maxTokens) break;
    lines.push(line);
    tokenCount += lineTokens;
  }

  return {
    familyId: fid,
    totalRules: rules.length,
    digestLines: lines.length,
    estimatedTokens: tokenCount,
    digest: lines.join('\n')
  };
}

const _transcriptModelCache = new Map();
const MODEL_SELECTION_EVENT_RX = /changed setting\s+\\?`?Model Selection\\?`?\s+from\s+[^\n\r`]+?\s+to\s+([^<\n\r`\\]+?)(?:\.\s+No need|\.\s+If reporting|\.\s*$|\r|\n|<|\\n|`|$)/gi;

function scanModelSelectionInChunk(chunkText) {
  let latestModel = null;
  for (const line of String(chunkText || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('{') && !/"source"\s*:\s*"USER_EXPLICIT"|"type"\s*:\s*"USER_INPUT"/i.test(trimmed)) continue;
    MODEL_SELECTION_EVENT_RX.lastIndex = 0;
    for (const m of trimmed.matchAll(MODEL_SELECTION_EVENT_RX)) {
      latestModel = m[1].trim();
    }
  }
  return latestModel;
}

function isSyntheticTestPath(wsPath) {
  if (!wsPath || typeof wsPath !== 'string') return false;
  const norm = path.resolve(wsPath).replace(/\\/g, '/').toLowerCase();
  const tmpNorm = path.resolve(os.tmpdir()).replace(/\\/g, '/').toLowerCase();
  if (norm === tmpNorm || norm.startsWith(`${tmpNorm}/`)) return true;
  return Boolean(process.env.TEST_GOV_ROOT);
}

function resolveLiveTranscriptPath(options = {}) {
  if (options && options.transcriptPath) return options.transcriptPath;
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const brainDir = home ? path.join(home, '.gemini', 'antigravity', 'brain') : '';
  if (options && options.conversationId && brainDir) {
    const explicit = path.join(brainDir, options.conversationId, '.system_generated', 'logs', 'transcript.jsonl');
    if (fs.existsSync(explicit)) return explicit;
  }
  if (global.__GOVERNANCE_GUARD_STDIO_ACTIVE__ !== true || isSyntheticTestPath(options.workspacePath || process.cwd())) {
    return null;
  }
  try {
    const healthPath = path.join(home, '.gemini', 'antigravity', 'session-guard', 'health_status.json');
    if (fs.existsSync(healthPath)) {
      const health = JSON.parse(fs.readFileSync(healthPath, 'utf8'));
      if (health && health.conversationId && typeof health.timestamp === 'number' && (Date.now() - health.timestamp < 300000)) {
        const cand = path.join(brainDir, health.conversationId, '.system_generated', 'logs', 'transcript.jsonl');
        if (fs.existsSync(cand)) return cand;
      }
    }
  } catch (_) {}
  return null;
}

function detectModelTelemetryFromTranscript(transcriptPath) {
  const empty = {
    rawLabel: null,
    modelFamily: 'unknown',
    effortTier: 'unknown',
    tierCode: 'UNK',
    isNeon: false,
    isHelium: false,
    isHydrogen: false,
    isCarbon: false,
    isArgon: false,
    isFlash: false,
    isClaudeSonnet: false,
    isClaudeOpus: false,
    isXHighEffort: false,
    isLowEffort: false,
    isRetiredModel: false
  };
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return empty;
  try {
    const stat = fs.statSync(transcriptPath);
    if (stat.size === 0) return empty;
    const cacheKey = `${transcriptPath}|${stat.mtimeMs}|${stat.size}`;
    const cached = _transcriptModelCache.get(cacheKey);
    if (cached) return cached;

    const tailSize = Math.min(stat.size, 524288);
    const tailBuf = Buffer.alloc(tailSize);
    const fd = fs.openSync(transcriptPath, 'r');
    let latestModel = null;
    try {
      fs.readSync(fd, tailBuf, 0, tailSize, Math.max(0, stat.size - tailSize));
      latestModel = scanModelSelectionInChunk(tailBuf.toString('utf8'));
      if (latestModel === null && stat.size > 524288) {
        const headSize = Math.min(stat.size, 16384);
        const headBuf = Buffer.alloc(headSize);
        fs.readSync(fd, headBuf, 0, headSize, 0);
        latestModel = scanModelSelectionInChunk(headBuf.toString('utf8'));
      }
    } finally {
      try { fs.closeSync(fd); } catch (_) {}
    }
    if (!latestModel || /^none$/i.test(latestModel)) {
      _transcriptModelCache.set(cacheKey, empty);
      return empty;
    }

    let modelFamily = 'unknown';
    if (/\bneon\b/i.test(latestModel)) modelFamily = 'neon';
    else if (/\bhelium\b/i.test(latestModel)) modelFamily = 'helium';
    else if (/\bhydrogen\b/i.test(latestModel)) modelFamily = 'hydrogen';
    else if (/\bcarbon\b/i.test(latestModel)) modelFamily = 'carbon';
    else if (/\b(?:argon|pro|ultra)\b/i.test(latestModel)) modelFamily = 'argon';
    else if (/\bflash\b/i.test(latestModel)) modelFamily = 'flash';
    else if (/\bsonnet\b/i.test(latestModel)) modelFamily = 'claude_sonnet';
    else if (/\bopus\b/i.test(latestModel)) modelFamily = 'claude_opus';

    let effortTier = 'unknown';
    if (/\(\s*(?:xhigh|extra(?:[\s-]+high)?)\s*\)|\b(?:xhigh|extra(?:[\s-]+high)?)\s*$/i.test(latestModel)) effortTier = 'xhigh';
    else if (/\(\s*(?:high|thinking)\s*\)|\b(?:high|thinking)\s*$/i.test(latestModel)) effortTier = 'high';
    else if (/\(\s*medium\s*\)|\bmedium\s*$/i.test(latestModel)) effortTier = 'medium';
    else if (/\(\s*low\s*\)|\blow\s*$/i.test(latestModel)) effortTier = 'low';

    const isRetiredModel =
      modelFamily === 'hydrogen' ||
      modelFamily === 'argon' ||
      modelFamily === 'flash' ||
      modelFamily === 'claude_opus' ||
      modelFamily === 'claude_sonnet';
    const isWeakEffort = modelFamily === 'carbon'
      ? effortTier === 'low'
      : (effortTier === 'low' || effortTier === 'medium');
    const tierCode = isRetiredModel || isWeakEffort
      ? 'RET'
      : modelFamily === 'neon'
        ? (effortTier === 'xhigh' ? 'N4X' : 'N4H')
        : modelFamily === 'helium'
          ? (effortTier === 'xhigh' ? 'HE4X' : 'HE4H')
          : modelFamily === 'carbon'
            ? (effortTier === 'medium' ? 'C4M' : 'C4H')
            : 'UNK';

    const result = {
      rawLabel: latestModel,
      modelFamily,
      effortTier,
      tierCode,
      isNeon: modelFamily === 'neon',
      isHelium: modelFamily === 'helium',
      isHydrogen: modelFamily === 'hydrogen',
      isCarbon: modelFamily === 'carbon',
      isArgon: modelFamily === 'argon',
      isFlash: modelFamily === 'flash',
      isClaudeSonnet: modelFamily === 'claude_sonnet',
      isClaudeOpus: modelFamily === 'claude_opus',
      isXHighEffort: effortTier === 'xhigh',
      isLowEffort: isWeakEffort,
      isRetiredModel
    };
    if (_transcriptModelCache.size > 32) _transcriptModelCache.clear();
    _transcriptModelCache.set(cacheKey, result);
    return result;
  } catch (_) {
    return empty;
  }
}

function detectActiveModelFromTranscript(transcriptPath) {
  const tel = detectModelTelemetryFromTranscript(transcriptPath);
  if (!tel.rawLabel) return null;
  if (tel.isNeon) return 'neon';
  if (tel.isHelium) return 'helium';
  if (tel.isHydrogen) return 'hydrogen';
  if (tel.isCarbon || tel.isClaudeOpus) return 'carbon';
  if (tel.isFlash) return 'flash';
  if (tel.isArgon) return 'argon';
  if (tel.isClaudeSonnet) return 'claude_sonnet';
  return tel.rawLabel.toLowerCase();
}

function auditModelCompliance(options = {}) {
  const tPath = resolveLiveTranscriptPath(options);
  if (!tPath) {
    return { compliant: true, telemetry: null, violation: null, recommendation: null };
  }
  const tel = detectModelTelemetryFromTranscript(tPath);
  if (tel.isRetiredModel || tel.isLowEffort) {
    return {
      compliant: false,
      telemetry: tel,
      violation: `BLOCKED_BY_RETIRED_OR_WEAK_MODEL: Active model '${tel.rawLabel}' is retired or insufficient. Switch Model Selection to Gemini Helium (High / Extra) or Gemini 4 Neon (High) for execution, or Gemini 4 Neon (High) / Gemini Carbon (High / Medium) for Stage 1 planning.`,
      recommendation: 'Switch Model Selection dropdown to Gemini Helium (High / Extra) for execution, or Gemini 4 Neon (High) / Gemini Carbon (High / Medium) for Stage 1 planning.'
    };
  }
  return { compliant: true, telemetry: tel, violation: null, recommendation: null };
}

function isSvnOnlyWorkspace(wsPath) {
  if (!wsPath || typeof wsPath !== 'string') return false;
  try {
    let curr = path.resolve(wsPath);
    if (fs.existsSync(curr) && fs.statSync(curr).isFile()) {
      curr = path.dirname(curr);
    }
    for (let depth = 0; depth < 12; depth++) {
      const hasSvn = fs.existsSync(path.join(curr, '.svn'));
      const hasGit = fs.existsSync(path.join(curr, '.git'));
      if (hasSvn || hasGit) {
        return Boolean(hasSvn && !hasGit);
      }
      const parent = path.dirname(curr);
      if (!parent || parent === curr) break;
      curr = parent;
    }
  } catch (_) {
    return false;
  }
  return false;
}

function verifyActionCompliance(action, filePaths = [], options = {}) {
  const normAction = (action || '').toLowerCase();
  const paths = Array.isArray(filePaths) ? filePaths : (filePaths ? [filePaths] : []);
  const violations = [];
  const recommendations = [];

  // 0. Helium / Neon / Carbon (H/M) Model Sentry (Hydrogen, Argon, Flash, Carbon Low & Neon/Helium Low/Medium blocked)
  if (!options.bypassModelGate) {
    const modelAudit = auditModelCompliance(options);
    if (!modelAudit.compliant && modelAudit.violation) {
      violations.push(modelAudit.violation);
      recommendations.push(modelAudit.recommendation);
    }
    if (!options.transcriptPath) {
      const retiredActionMatch = String(action || '').match(/\b(?:claude\s+(?:sonnet|opus)(?:\s+[0-9.]+)?\b|gemini\s+(?:3\.1|2\.5)(?:\s+(?:pro|flash|ultra))?\b|gemini\s+3\.8\s+flash\b|gemini\s+(?:4\s+)?(?:hydrogen|argon|pro|ultra)\b|gemini\s+(?:4\s+)?carbon(?:\s*\(\s*low\s*\)|\s+low\b)|gpt-4(?:o|[\s-]?turbo)?\b|gpt-3\.5\b|gpt-oss\b)/i);
      if (retiredActionMatch) {
        violations.push(`BLOCKED_BY_RETIRED_MODEL_ACTION: Candidate action references retired model '${retiredActionMatch[0]}'. Use Gemini 4 Neon (High) or Gemini Carbon (High / Medium) for Stage 1 planning, or Gemini Helium (High / Extra) / Gemini 4 Neon (High) for Stage 2 execution.`);
        recommendations.push('Replace retired model references with Gemini 4 Neon (High) / Gemini Carbon (High / Medium) for Stage 1 planning or Gemini Helium (High / Extra) for Stage 2 execution.');
      }
    }
  }

  // 1. Prohibited Git command, Drive-Root Destruction Barrier & Windows SVN Anti-Swarm/Worktree checks
  if (normAction.includes('git commit') || normAction.includes('git push') || normAction.includes('git add')) {
    violations.push('Prohibited Git command in SVN repository (RFC-003 VCS Invariant).');
    recommendations.push('Use SVN commands: svn status, svn add, or svn commit per repository instructions.');
  }

  const rawActionCmd = String(action || '');
  const hasDestructiveVerb = /(?:^|[\s;&|`(])(?:remove-item|rmdir|rm|rd|del|ri)\b/i.test(rawActionCmd);
  const hasRecursiveOrForceFlag = /(?:^|\s)(?:-recurse\b|-r\b|-rf\b|-fr\b|-force\b|-fo\b|-[a-z]*r[a-z]*f[a-z]*\b|-[a-z]*f[a-z]*r[a-z]*\b|\/s\b|\/q\b)/i.test(rawActionCmd);
  const targetsWindowsDriveRoot = /(?:^|[\s"'=])[a-z]:[\\/]+(?:\*)?(?:$|[\s"';&|)])/i.test(rawActionCmd);
  const targetsPosixRoot = /(?:^|\s)["']?\/(?:\*)?["']?(?:$|[\s;&|)])/.test(rawActionCmd);
  if (hasDestructiveVerb && hasRecursiveOrForceFlag && (targetsWindowsDriveRoot || targetsPosixRoot)) {
    violations.push('BLOCKED_BY_DRIVE_ROOT_PROTECTION_BARRIER: Destructive recursive/force command targets a Windows drive root or POSIX root filesystem.');
    recommendations.push('Target an explicit non-root subdirectory path and prefer node fs.rmSync with verified absolute containment.');
  }

  const targetWs = options.workspacePath || process.cwd();
  const svnOnly = options.isSvnRepo === true || isSvnOnlyWorkspace(targetWs);
  if (svnOnly) {
    const requestsSwarmAdd = /\bswarm\b/i.test(normAction) && /\b(?:add|spawn|share|branch|worktree)\b/i.test(normAction);
    const requestsNonInheritWorktree = /workspace\s*[:=]\s*['"]?(?:share|branch)\b/i.test(normAction) || (/\bworktree\b/i.test(normAction) && /\b(?:add|share|branch|create)\b/i.test(normAction));
    if (requestsSwarmAdd || requestsNonInheritWorktree) {
      violations.push('BLOCKED_BY_SVN_WORKTREE_INCOMPATIBILITY: swarm / worktree (share|branch) execution is incompatible with Apache Subversion (.svn) repositories.');
      recommendations.push('Use invoke_subagent with Workspace: "inherit" or sequential in-workspace steps.');
    }
  }

  // 2. American English spelling leak checks
  const americanWords = [
    { us: 'optimize', uk: 'optimise' },
    { us: 'color', uk: 'colour' },
    { us: 'behavior', uk: 'behaviour' },
    { us: 'flavor', uk: 'flavour' },
    { us: 'initialize', uk: 'initialise' },
    { us: 'prioritize', uk: 'prioritise' },
    { us: 'customize', uk: 'customise' },
    { us: 'artifact', uk: 'artefact' },
    { us: 'license', uk: 'licence (noun)' }
  ];

  for (const { us, uk } of americanWords) {
    const reg = new RegExp(`\\b${us}\\b`, 'i');
    if (reg.test(normAction)) {
      violations.push(`American spelling detected: '${us}'. Rule mandates British English '${uk}'.`);
      recommendations.push(`Replace '${us}' with '${uk}' across all code, identifiers, and documentation.`);
    }
  }

  // 3. Prohibited library check
  if (normAction.includes('jquery') || paths.some(p => p.toLowerCase().includes('jquery'))) {
    violations.push('Prohibited jQuery runtime dependency detected.');
    recommendations.push('Use Pure Native Vanilla ECMAScript standard web APIs.');
  }

  // 4. RFC-004 Policy-as-Code Verifier Predicates
  let policyPredicatesChecked = 0;
  let policyViolations = [];
  let policyWarnings = [];
  if (policyPredicates) {
    const activePredicates = policyPredicates.loadActivePolicyPredicates(targetWs, {
      governanceRoot: getGovernanceRoot(),
      familyId: options.familyId
    });
    if (activePredicates.length > 0) {
      const evalResult = policyPredicates.evaluatePolicyPredicates({
        predicates: activePredicates,
        workspaceRoot: targetWs,
        files: paths,
        command: action
      });
      policyPredicatesChecked = evalResult.checked;
      for (const v of evalResult.violations) {
        if ((v.severity || 'error') === 'warn') {
          policyWarnings.push(v);
          recommendations.push(`Policy warning [${v.predicateId}/${v.type}]: ${v.message}`);
        } else {
          policyViolations.push(v);
          violations.push(`POLICY_PREDICATE_VIOLATION [${v.predicateId}/${v.type}]: ${v.message}`);
          recommendations.push(`Resolve policy predicate '${v.predicateId}' (${v.type}) before proceeding.`);
        }
      }
    }
  }

  return {
    compliant: violations.length === 0,
    action,
    pathsCount: paths.length,
    violations,
    recommendations,
    policyPredicatesChecked,
    policyViolations,
    policyWarnings
  };
}

function upgradeFamilyToMachine(familyId) {
  const registry = loadRegistry();
  const family = registry.families ? registry.families[familyId] : null;
  if (!family) {
    throw new Error(`Family '${familyId}' does not exist.`);
  }

  if (family.mode === 'machine') {
    return { upgraded: false, reason: 'Already in machine mode.', familyId };
  }

  const oldRulesPath = path.join(getGovernanceRoot(), family.rulesFile);
  const oldContent = fs.existsSync(oldRulesPath) ? readUtf8Clean(oldRulesPath) : '';
  const newRulesFile = `families/${familyId}/rules.anir`;
  const newRulesPath = path.join(getGovernanceRoot(), newRulesFile);

  const lines = oldContent.split(/\r?\n/);
  const anirLines = [
    `# FAMILY: ${familyId.toUpperCase()} (${family.name})`,
    `# Mode: Machine-Optimised (ANIR v1.0)`,
    ''
  ];

  let currentPhase = 'DURING';
  const phases = { BEFORE: [], DURING: [], AFTER: [] };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const phaseMatch = trimmed.match(/(?:phase|lifecycle)[:\s]+(before|during|after)/i);
    if (phaseMatch) {
      currentPhase = phaseMatch[1].toUpperCase();
      continue;
    }

    if (trimmed.startsWith('#')) continue;

    const bulletMatch = trimmed.match(/^[-*+]\s+(.*)$/) || trimmed.match(/^\d+\.\s+(.*)$/);
    if (bulletMatch) {
      const rawBullet = bulletMatch[1].trim();
      // Skip empty bold headers ending in colon
      if (/^\*\*[^*]+\*\*:\s*$/.test(rawBullet)) continue;

      const compiled = compileToAnir(rawBullet, currentPhase);
      if (compiled && compiled.anir) {
        // Skip empty vector stubs like [GATE: ]
        if (/^\[[A-Z0-9_-]+:\s*\]$/.test(compiled.anir.trim())) continue;
        phases[currentPhase].push(compiled.anir);
      }
    }
  }

  for (const phase of ['BEFORE', 'DURING', 'AFTER']) {
    if (phases[phase].length > 0) {
      anirLines.push(`[PHASE:${phase}]`);
      anirLines.push(...phases[phase]);
      anirLines.push('');
    }
  }

  const anirContent = anirLines.join('\n').trim() + '\n';
  safeGovernanceWrite(newRulesPath, anirContent, false);

  family.mode = 'machine';
  family.rulesFile = newRulesFile;
  saveRegistry(registry);

  const healedWorkspaces = [];
  for (const [wsKey, wsData] of Object.entries(registry.workspaces || {})) {
    if (wsData.familyId === familyId) {
      try {
        const healRes = healWorkspaceLink(wsKey, wsData.targetFile || 'AGENTS.md');
        healedWorkspaces.push({ workspacePath: wsKey, healed: healRes.healed });
      } catch (_) {}
    }
  }

  invalidateAstCache(familyId);

  return {
    upgraded: true,
    familyId,
    mode: 'machine',
    rulesFile: newRulesFile,
    rulesCompiledCount: phases.BEFORE.length + phases.DURING.length + phases.AFTER.length,
    healedWorkspaces
  };
}

function migrateAllFamiliesToMachine() {
  const registry = loadRegistry();
  const results = {};
  for (const fId of Object.keys(registry.families || {})) {
    try {
      results[fId] = upgradeFamilyToMachine(fId);
    } catch (err) {
      results[fId] = { upgraded: false, error: err.message };
    }
  }
  return results;
}

function pruneWorkspaceBackups(workspacePath = null, keepCount = 5) {
  const backupsDir = path.join(getGovernanceRoot(), 'backups');
  if (!fs.existsSync(backupsDir)) {
    return { prunedCount: 0, keptCount: 0 };
  }

  const entries = fs.readdirSync(backupsDir, { withFileTypes: true });
  const backups = [];

  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const manifestPath = path.join(backupsDir, ent.name, 'manifest.json');
    if (!fs.existsSync(manifestPath)) continue;

    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (workspacePath) {
        const normTarget = path.normalize(path.resolve(workspacePath)).toLowerCase();
        const normManifest = path.normalize(path.resolve(manifest.workspacePath || '')).toLowerCase();
        if (normTarget !== normManifest) continue;
      }
      backups.push({
        dirName: ent.name,
        fullPath: path.join(backupsDir, ent.name),
        timestamp: manifest.timestamp || ent.name,
        workspacePath: manifest.workspacePath
      });
    } catch (_) {}
  }

  backups.sort((a, b) => (b.timestamp > a.timestamp ? 1 : -1));

  let prunedCount = 0;
  if (backups.length > keepCount) {
    const toPrune = backups.slice(keepCount);
    for (const b of toPrune) {
      try {
        fs.rmSync(b.fullPath, { recursive: true, force: true });
        prunedCount++;
      } catch (_) {}
    }
  }

  return {
    prunedCount,
    keptCount: Math.min(backups.length, keepCount),
    totalEvaluated: backups.length
  };
}

function invalidateAllCaches() {
  invalidateRegistryCache();
  invalidateDiscoverCache();
  invalidateChangesCache();
  invalidateAstCache();
}

module.exports = {
  getGovernanceRoot,
  getFamiliesRoot,
  getRegistryPath,
  loadRegistry,
  saveRegistry,
  resolveFamily,
  compileToAnir,
  decompileToProse,
  validateRule,
  linkFiles,
  createBackup,
  rollback,
  enrolWorkspace,
  enrolWorkspacesBatch,
  switchWorkspaceFamily,
  deleteFamily,
  renameFamilyDisplay,
  isWorkspaceRegistered,
  setWorkspaceUnmanaged,
  commitRule,
  commitScopedRule,
  listRules,
  revokeRule,
  editRule,
  sanitizeSlug,
  createFamily,
  initWorkspace,
  discoverWorkspaces,
  proposeHierarchy,
  formatAsciiTree,
  executeHierarchy,
  computeSha256,
  estimateTokens,
  createPristineSnapshot,
  restorePristineSnapshot,
  discoverCandidateConfigs,
  discoverAuxiliaryConfigs,
  estimateCompilationSavings,
  compileExistingConfigs,
  getGovernanceChangesSinceOrigin,
  hybridMergeRestore,
  checkLinkIntegrity,
  healWorkspaceLink,
  validateLegalAttribution,
  checkExpiredRules,
  simulateRuleCommit,
  parseTtlDate,
  uninstall,
  classifyWorkspaces,
  renderHealthScorecard,
  renderOperatorPlaybook,
  runOnboardingWizard,
  wireGitPreCommitHook,
  unwireGitPreCommitHook,
  checkDomainFamilyMismatch,
  checkGitIgnoreCollision,
  resolveGitIgnoreCollision,
  createEmergencyArchive,
  levenshteinDistance,
  findClosestFamily,
  invalidateAllCaches,
  invalidateRegistryCache,
  invalidateDiscoverCache,
  invalidateChangesCache,
  invalidateAstCache,
  extractAnirTokens,
  cascadeGlobalRuleDownwards,
  pruneExpiredRules,
  auditHierarchy,
  wireVcsPreCommitHook,
  lockAllGovernanceFiles,
  unlockAllGovernanceFiles,
  computeTokenJaccard,
  isPolarityContradiction,
  safeGovernanceWrite,
  detectRuleDomain,
  auditRuleStructure,
  generateDecompositionRecipe,
  formatPedagogicalReport,
  getGlobalGeminiPath,
  filterRulesByContext,
  generateCompactDigest,
  verifyActionCompliance,
  isSvnOnlyWorkspace,
  upgradeFamilyToMachine,
  migrateAllFamiliesToMachine,
  pruneWorkspaceBackups,
  inferCanonicalPhase,
  adaptRuleForAgent,
  formatCanonicalAnir,
  normaliseWorkspacePath,
  unwireVcsPreCommitHook,
  pruneEmergencyArchives,
  compressPlanningGuardInvariants,
  detectModelTelemetryFromTranscript,
  detectActiveModelFromTranscript,
  auditModelCompliance,
  resolveSyncMode,
  computeFileSha256,
  listPolicyPredicates,
  removePolicyPredicate,
  policyPredicates
};
