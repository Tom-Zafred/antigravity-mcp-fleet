'use strict';
/**
 * policy_predicates.js
 * RFC-004 Zero-Dependency L0 Policy-as-Code Verifier Predicate Engine.
 *
 * Canonical build-time source: shared/policy_predicates.js
 * Materialised into: governance-guard, planning-guard, workbench-guard
 * Standard: British English (en-GB) | Pure 7-Bit ASCII | LF | Zero Dependencies
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const SCHEMA_VERSION = 'agy-policy-predicates-v1';
const MAX_PATTERN_LENGTH = 512;
const MAX_HITS_PER_FILE = 10;

const PREDICATE_TYPES = Object.freeze({
  ASCII_ONLY: 'ascii_only',
  REGEX_ABSENT: 'regex_absent',
  MIRROR_PARITY: 'mirror_parity',
  COMMAND_FORBID: 'command_forbid',
  FILE_SCOPE: 'file_scope'
});

const PREDICATE_TYPE_LIST = Object.freeze(Object.values(PREDICATE_TYPES));
const VALID_SCOPES = Object.freeze(['global', 'family', 'workspace']);
const VALID_SEVERITIES = Object.freeze(['error', 'warn']);

function normaliseWorkspacePath(wsPath) {
  if (!wsPath) return '';
  const resolved = path.normalize(path.resolve(String(wsPath)));
  return /^[A-Z]:/.test(resolved) ? `${resolved[0].toLowerCase()}${resolved.slice(1)}` : resolved;
}

function isWindowsStylePath(wsPath) {
  return process.platform === 'win32' || /^[a-z]:[\\/]/i.test(String(wsPath || ''));
}

function workspacePathsEqual(a, b) {
  const normA = normaliseWorkspacePath(a);
  const normB = normaliseWorkspacePath(b);
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  if (isWindowsStylePath(normA) || isWindowsStylePath(normB)) {
    return normA.toLowerCase() === normB.toLowerCase();
  }
  return false;
}

function toPosixRelative(filePath, workspaceRoot) {
  const raw = String(filePath || '').trim();
  if (!raw) return '';
  if (workspaceRoot && path.isAbsolute(raw)) {
    const rel = path.relative(workspaceRoot, raw);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.replace(/\\/g, '/');
    }
  }
  return raw.replace(/\\/g, '/').replace(/^\.\//, '');
}

function resolveFileAbsolute(filePath, workspaceRoot) {
  const raw = String(filePath || '').trim();
  if (!raw) return '';
  if (path.isAbsolute(raw)) return path.resolve(raw);
  return workspaceRoot ? path.resolve(workspaceRoot, raw) : path.resolve(raw);
}

function sha256Lf(text) {
  const lf = String(text).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(lf, 'utf8').digest('hex');
}

function globToRegExp(glob) {
  const norm = String(glob || '').replace(/\\/g, '/');
  let re = '^';
  for (let i = 0; i < norm.length; i++) {
    const ch = norm[i];
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      re += '\\' + ch;
    } else {
      re += ch;
    }
  }
  re += '$';
  return new RegExp(re, process.platform === 'win32' ? 'i' : '');
}

function matchesAnyGlob(relPosix, globs) {
  if (!Array.isArray(globs) || globs.length === 0) return false;
  const base = path.posix.basename(relPosix);
  for (const g of globs) {
    if (typeof g !== 'string' || !g.trim()) continue;
    const rx = globToRegExp(g.trim());
    if (rx.test(relPosix) || (!g.includes('/') && rx.test(base))) return true;
  }
  return false;
}

function matchesPredicateFiles(relPosix, predicate) {
  if (Array.isArray(predicate.excludeGlobs) && predicate.excludeGlobs.length > 0) {
    if (matchesAnyGlob(relPosix, predicate.excludeGlobs)) return false;
  }
  const hasGlobs = Array.isArray(predicate.fileGlobs) && predicate.fileGlobs.length > 0;
  const hasPaths = Array.isArray(predicate.paths) && predicate.paths.length > 0;
  if (!hasGlobs && !hasPaths) return true;
  if (hasGlobs && matchesAnyGlob(relPosix, predicate.fileGlobs)) return true;
  if (hasPaths) {
    const lowerRel = relPosix.toLowerCase();
    for (const p of predicate.paths) {
      const normP = String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
      if (normP === relPosix || (process.platform === 'win32' && normP.toLowerCase() === lowerRel)) {
        return true;
      }
    }
  }
  return false;
}

function validateStringArray(arr, fieldName, errors) {
  if (arr === undefined) return undefined;
  if (!Array.isArray(arr)) {
    errors.push(`${fieldName} must be an array of strings`);
    return undefined;
  }
  const out = [];
  for (let i = 0; i < arr.length; i++) {
    const val = arr[i];
    if (typeof val !== 'string' || !val.trim()) {
      errors.push(`${fieldName}[${i}] must be a non-empty string`);
    } else if (val.length > MAX_PATTERN_LENGTH) {
      errors.push(`${fieldName}[${i}] exceeds max length ${MAX_PATTERN_LENGTH}`);
    } else {
      out.push(val.trim());
    }
  }
  return out;
}

function validateRegexPattern(pattern, flags, fieldName, errors) {
  if (typeof pattern !== 'string' || !pattern.trim()) {
    errors.push(`${fieldName} must be a non-empty string`);
    return null;
  }
  if (pattern.length > MAX_PATTERN_LENGTH) {
    errors.push(`${fieldName} exceeds maximum length of ${MAX_PATTERN_LENGTH} characters`);
    return null;
  }
  const safeFlags = typeof flags === 'string' ? flags : '';
  if (!/^[gimsu]*$/.test(safeFlags)) {
    errors.push(`Invalid regex flags '${safeFlags}' (allowed: g, i, m, s, u)`);
    return null;
  }
  try {
    new RegExp(pattern, safeFlags);
  } catch (err) {
    errors.push(`Invalid regular expression in ${fieldName}: ${err.message}`);
    return null;
  }
  return { pattern, flags: safeFlags };
}

function validatePredicate(predicate) {
  const errors = [];
  if (!predicate || typeof predicate !== 'object' || Array.isArray(predicate)) {
    return { ok: false, errors: ['Predicate must be a plain object'], normalized: null };
  }

  const type = typeof predicate.type === 'string' ? predicate.type.trim() : '';
  if (!PREDICATE_TYPE_LIST.includes(type)) {
    errors.push(`Unsupported predicate type '${type}'. Expected one of: ${PREDICATE_TYPE_LIST.join(', ')}`);
  }

  const scope = typeof predicate.scope === 'string' && predicate.scope.trim()
    ? predicate.scope.trim().toLowerCase()
    : 'global';
  if (!VALID_SCOPES.includes(scope)) {
    errors.push(`Invalid scope '${scope}'. Expected one of: ${VALID_SCOPES.join(', ')}`);
  }

  const severity = typeof predicate.severity === 'string' && predicate.severity.trim()
    ? predicate.severity.trim().toLowerCase()
    : 'error';
  if (!VALID_SEVERITIES.includes(severity)) {
    errors.push(`Invalid severity '${severity}'. Expected one of: ${VALID_SEVERITIES.join(', ')}`);
  }

  if (scope === 'family' && !predicate.familyId && (!Array.isArray(predicate.families) || predicate.families.length === 0)) {
    errors.push("Scope 'family' requires 'familyId' or non-empty 'families'");
  }
  if (scope === 'workspace' && !predicate.workspacePath && !predicate.workspaceRoot) {
    errors.push("Scope 'workspace' requires 'workspacePath'");
  }

  const fileGlobs = validateStringArray(predicate.fileGlobs, 'fileGlobs', errors);
  const paths = validateStringArray(predicate.paths, 'paths', errors);
  const excludeGlobs = validateStringArray(predicate.excludeGlobs, 'excludeGlobs', errors);

  const normalized = {
    id: typeof predicate.id === 'string' && predicate.id.trim()
      ? predicate.id.trim()
      : `pred-${type || 'unknown'}-${crypto.createHash('sha1').update(JSON.stringify(predicate)).digest('hex').slice(0, 8)}`,
    type,
    description: typeof predicate.description === 'string' ? predicate.description.trim() : '',
    ruleTag: typeof predicate.ruleTag === 'string' ? predicate.ruleTag.trim() : '',
    scope,
    severity,
    enabled: predicate.enabled !== false
  };

  if (predicate.familyId) normalized.familyId = String(predicate.familyId).trim();
  if (Array.isArray(predicate.families) && predicate.families.length > 0) {
    normalized.families = predicate.families.map((f) => String(f).trim()).filter(Boolean);
  }
  if (predicate.workspacePath || predicate.workspaceRoot) {
    normalized.workspacePath = normaliseWorkspacePath(predicate.workspacePath || predicate.workspaceRoot);
  }
  if (fileGlobs && fileGlobs.length > 0) normalized.fileGlobs = fileGlobs;
  if (paths && paths.length > 0) normalized.paths = paths;
  if (excludeGlobs && excludeGlobs.length > 0) normalized.excludeGlobs = excludeGlobs;

  if (type === PREDICATE_TYPES.REGEX_ABSENT) {
    const rx = validateRegexPattern(predicate.pattern, predicate.flags !== undefined ? predicate.flags : '', 'pattern', errors);
    if (rx) {
      normalized.pattern = rx.pattern;
      normalized.flags = rx.flags;
    }
  } else if (type === PREDICATE_TYPES.COMMAND_FORBID) {
    if (predicate.literal === true) {
      if (typeof predicate.pattern !== 'string' || !predicate.pattern.trim()) {
        errors.push('pattern must be a non-empty string');
      } else if (predicate.pattern.length > MAX_PATTERN_LENGTH) {
        errors.push(`pattern exceeds maximum length of ${MAX_PATTERN_LENGTH} characters`);
      } else {
        normalized.pattern = predicate.pattern;
        normalized.literal = true;
      }
    } else {
      const rx = validateRegexPattern(predicate.pattern, predicate.flags !== undefined ? predicate.flags : 'i', 'pattern', errors);
      if (rx) {
        normalized.pattern = rx.pattern;
        normalized.flags = rx.flags;
      }
    }
  } else if (type === PREDICATE_TYPES.MIRROR_PARITY) {
    const rawPairs = Array.isArray(predicate.pairs)
      ? predicate.pairs
      : (predicate.source && predicate.target ? [{ source: predicate.source, target: predicate.target }] : []);
    if (rawPairs.length === 0) {
      errors.push("mirror_parity requires 'source' and 'target' or non-empty 'pairs'");
    } else {
      const cleanPairs = [];
      for (let i = 0; i < rawPairs.length; i++) {
        const pair = rawPairs[i];
        if (!pair || typeof pair.source !== 'string' || !pair.source.trim() || typeof pair.target !== 'string' || !pair.target.trim()) {
          errors.push(`pairs[${i}] must have non-empty string 'source' and 'target'`);
        } else {
          cleanPairs.push({ source: pair.source.trim(), target: pair.target.trim() });
        }
      }
      normalized.pairs = cleanPairs;
      if (cleanPairs.length === 1) {
        normalized.source = cleanPairs[0].source;
        normalized.target = cleanPairs[0].target;
      }
    }
  } else if (type === PREDICATE_TYPES.FILE_SCOPE) {
    const allowGlobs = validateStringArray(predicate.allowGlobs, 'allowGlobs', errors);
    const forbidGlobs = validateStringArray(predicate.forbidGlobs, 'forbidGlobs', errors);
    const allowPrefixes = validateStringArray(predicate.allowPrefixes, 'allowPrefixes', errors);
    const forbidPrefixes = validateStringArray(predicate.forbidPrefixes, 'forbidPrefixes', errors);
    const totalConstraints = (allowGlobs ? allowGlobs.length : 0)
      + (forbidGlobs ? forbidGlobs.length : 0)
      + (allowPrefixes ? allowPrefixes.length : 0)
      + (forbidPrefixes ? forbidPrefixes.length : 0);
    if (totalConstraints === 0) {
      errors.push('file_scope requires at least one of allowGlobs, forbidGlobs, allowPrefixes, forbidPrefixes');
    }
    if (allowGlobs && allowGlobs.length > 0) normalized.allowGlobs = allowGlobs;
    if (forbidGlobs && forbidGlobs.length > 0) normalized.forbidGlobs = forbidGlobs;
    if (allowPrefixes && allowPrefixes.length > 0) normalized.allowPrefixes = allowPrefixes;
    if (forbidPrefixes && forbidPrefixes.length > 0) normalized.forbidPrefixes = forbidPrefixes;
  }

  return {
    ok: errors.length === 0,
    errors,
    normalized: errors.length === 0 ? normalized : null
  };
}

function resolveGovernanceRoot(options = {}) {
  if (options.governanceRoot) return path.resolve(String(options.governanceRoot));
  if (process.env.TEST_GOV_ROOT) return path.resolve(process.env.TEST_GOV_ROOT);
  if (process.env.AGY_GOVERNANCE_ROOT) return path.resolve(process.env.AGY_GOVERNANCE_ROOT);
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir() || '';
  return path.join(home, '.gemini', 'antigravity', 'governance');
}

function resolvePolicyPredicatesPath(options = {}) {
  if (options.storePath) return path.resolve(String(options.storePath));
  return path.join(resolveGovernanceRoot(options), 'policy_predicates.json');
}

function loadPolicyPredicateStore(options = {}) {
  const storePath = resolvePolicyPredicatesPath(options);
  if (!fs.existsSync(storePath)) {
    return {
      schema: SCHEMA_VERSION,
      updatedAt: null,
      predicates: [],
      storePath,
      exists: false
    };
  }
  try {
    const raw = fs.readFileSync(storePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    const predicates = Array.isArray(parsed && parsed.predicates) ? parsed.predicates : [];
    return {
      schema: (parsed && parsed.schema) || SCHEMA_VERSION,
      updatedAt: (parsed && parsed.updatedAt) || null,
      predicates,
      storePath,
      exists: true
    };
  } catch (err) {
    throw new Error(`Failed to load policy predicates store at ${storePath}: ${err.message}`);
  }
}

function savePolicyPredicateStore(store, options = {}) {
  const storePath = resolvePolicyPredicatesPath(options);
  const dir = path.dirname(storePath);
  fs.mkdirSync(dir, { recursive: true });
  const payload = {
    schema: SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    predicates: Array.isArray(store && store.predicates) ? store.predicates : []
  };
  const jsonText = JSON.stringify(payload, null, 2).replace(/\r\n/g, '\n') + '\n';
  const rand = crypto.randomBytes(4).toString('hex');
  const tmpPath = path.join(dir, `.${path.basename(storePath)}.tmp.${process.pid}.${Date.now()}.${rand}`);
  fs.writeFileSync(tmpPath, Buffer.from(jsonText, 'utf8'));
  fs.renameSync(tmpPath, storePath);
  return { ok: true, storePath, count: payload.predicates.length, updatedAt: payload.updatedAt };
}

function upsertPolicyPredicate(predicate, options = {}) {
  const check = validatePredicate(predicate);
  if (!check.ok) {
    throw new Error(`Invalid policy predicate: ${check.errors.join('; ')}`);
  }
  const store = loadPolicyPredicateStore(options);
  const next = Object.assign({}, check.normalized, { updatedAt: new Date().toISOString() });
  const idx = store.predicates.findIndex((p) => p && p.id === next.id);
  let action = 'created';
  if (idx >= 0) {
    next.createdAt = store.predicates[idx].createdAt || next.updatedAt;
    store.predicates[idx] = next;
    action = 'updated';
  } else {
    next.createdAt = next.updatedAt;
    store.predicates.push(next);
  }
  const saved = savePolicyPredicateStore(store, options);
  return {
    ok: true,
    action,
    predicate: next,
    storePath: saved.storePath,
    count: saved.count
  };
}

function removePolicyPredicate(idOrFilter, options = {}) {
  const store = loadPolicyPredicateStore(options);
  if (!store.exists || store.predicates.length === 0) {
    return { ok: true, removedCount: 0, removedIds: [], storePath: store.storePath };
  }
  const filter = typeof idOrFilter === 'string'
    ? { id: idOrFilter }
    : (idOrFilter && typeof idOrFilter === 'object' ? idOrFilter : {});

  const removedIds = [];
  const kept = [];
  for (const p of store.predicates) {
    const matchId = filter.id && p.id === filter.id;
    const matchTag = filter.ruleTag && p.ruleTag === filter.ruleTag
      && (!filter.familyId || p.familyId === filter.familyId);
    if (matchId || matchTag) {
      removedIds.push(p.id);
    } else {
      kept.push(p);
    }
  }
  if (removedIds.length > 0) {
    store.predicates = kept;
    savePolicyPredicateStore(store, options);
  }
  return {
    ok: true,
    removedCount: removedIds.length,
    removedIds,
    storePath: store.storePath
  };
}

function extractFamilyFromRegistryEntry(entry) {
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object') {
    if (entry.status === 'unmanaged') return null;
    return entry.family || entry.familyId || null;
  }
  return null;
}

function resolveWorkspaceFamilyFromRegistry(workspaceRoot, options = {}) {
  if (!workspaceRoot) return null;
  const registryPath = path.join(resolveGovernanceRoot(options), 'registry.json');
  if (!fs.existsSync(registryPath)) return null;
  try {
    const raw = fs.readFileSync(registryPath, 'utf8').replace(/^\uFEFF/, '');
    const reg = JSON.parse(raw);
    const workspaces = reg && reg.workspaces;
    if (!workspaces || typeof workspaces !== 'object') return null;
    const target = normaliseWorkspacePath(workspaceRoot);
    const targetLower = target.toLowerCase();
    let ciMatch = null;
    for (const [key, entry] of Object.entries(workspaces)) {
      const normKey = normaliseWorkspacePath(key);
      if (normKey === target) {
        return extractFamilyFromRegistryEntry(entry);
      }
      // governance-engine.js stores registry.workspaces keys fully lowercased
      if (ciMatch === null && normKey.toLowerCase() === targetLower) {
        ciMatch = entry;
      }
    }
    if (ciMatch !== null) {
      return extractFamilyFromRegistryEntry(ciMatch);
    }
  } catch (_) {
    return null;
  }
  return null;
}

function loadActivePolicyPredicates(workspaceRoot = null, options = {}) {
  const store = loadPolicyPredicateStore(options);
  if (!store.exists || store.predicates.length === 0) return [];

  const normWs = workspaceRoot ? normaliseWorkspacePath(workspaceRoot) : '';
  const familyId = options.familyId || resolveWorkspaceFamilyFromRegistry(workspaceRoot, options);
  const typeSet = Array.isArray(options.types) && options.types.length > 0
    ? new Set(options.types)
    : null;

  return store.predicates.filter((p) => {
    if (!p || p.enabled === false) return false;
    if (typeSet && !typeSet.has(p.type)) return false;
    const scope = (p.scope || 'global').toLowerCase();
    if (scope === 'global') return true;
    if (scope === 'family') {
      if (!familyId) return false;
      if (p.familyId === familyId) return true;
      return Array.isArray(p.families) && p.families.includes(familyId);
    }
    if (scope === 'workspace') {
      if (!normWs) return false;
      return workspacePathsEqual(p.workspacePath || p.workspaceRoot, normWs);
    }
    return false;
  });
}

function formatCodePoint(code) {
  return 'U+' + code.toString(16).toUpperCase().padStart(4, '0');
}

function evaluateAsciiOnly(predicate, fileEntries, violations) {
  for (const entry of fileEntries) {
    if (!matchesPredicateFiles(entry.rel, predicate)) continue;
    if (!entry.exists) continue;
    let hits = 0;
    if (entry.hasBom && hits < MAX_HITS_PER_FILE) {
      hits++;
      violations.push({
        predicateId: predicate.id,
        type: predicate.type,
        severity: predicate.severity || 'error',
        file: entry.rel,
        line: 1,
        column: 1,
        codePoint: formatCodePoint(0xFEFF),
        message: `${entry.rel} L1:1 non-ASCII ${formatCodePoint(0xFEFF)}`
      });
    }
    const lines = entry.content.split('\n');
    for (let li = 0; li < lines.length && hits < MAX_HITS_PER_FILE; li++) {
      const line = lines[li];
      for (let ci = 0; ci < line.length && hits < MAX_HITS_PER_FILE; ci++) {
        const code = line.codePointAt(ci);
        if (code > 127) {
          hits++;
          violations.push({
            predicateId: predicate.id,
            type: predicate.type,
            severity: predicate.severity || 'error',
            file: entry.rel,
            line: li + 1,
            column: ci + 1,
            codePoint: formatCodePoint(code),
            message: `${entry.rel} L${li + 1}:${ci + 1} non-ASCII ${formatCodePoint(code)}`
          });
        }
        if (code > 0xFFFF) ci++;
      }
    }
  }
}

function evaluateRegexAbsent(predicate, fileEntries, violations) {
  const flags = (predicate.flags || '').replace(/g/g, '');
  let rx;
  try {
    rx = new RegExp(predicate.pattern, flags);
  } catch (err) {
    violations.push({
      predicateId: predicate.id,
      type: predicate.type,
      severity: 'error',
      message: `Invalid regex predicate '${predicate.id}': ${err.message}`
    });
    return;
  }
  for (const entry of fileEntries) {
    if (!matchesPredicateFiles(entry.rel, predicate)) continue;
    if (!entry.exists) continue;
    const lines = entry.content.split('\n');
    let hits = 0;
    for (let li = 0; li < lines.length && hits < MAX_HITS_PER_FILE; li++) {
      const m = rx.exec(lines[li]);
      if (m) {
        hits++;
        const col = m.index + 1;
        const snippet = String(m[0]).slice(0, 60);
        violations.push({
          predicateId: predicate.id,
          type: predicate.type,
          severity: predicate.severity || 'error',
          file: entry.rel,
          line: li + 1,
          column: col,
          match: snippet,
          message: `${entry.rel} L${li + 1}:${col} forbidden pattern matched: ${snippet}`
        });
      }
    }
  }
}

function evaluateMirrorParity(predicate, workspaceRoot, violations) {
  const pairs = Array.isArray(predicate.pairs) && predicate.pairs.length > 0
    ? predicate.pairs
    : (predicate.source && predicate.target ? [{ source: predicate.source, target: predicate.target }] : []);

  for (const pair of pairs) {
    const srcAbs = resolveFileAbsolute(pair.source, workspaceRoot);
    const dstAbs = resolveFileAbsolute(pair.target, workspaceRoot);
    if (!fs.existsSync(srcAbs)) {
      violations.push({
        predicateId: predicate.id,
        type: predicate.type,
        severity: predicate.severity || 'error',
        file: pair.source,
        message: `Mirror parity source missing: ${pair.source}`
      });
      continue;
    }
    if (!fs.existsSync(dstAbs)) {
      violations.push({
        predicateId: predicate.id,
        type: predicate.type,
        severity: predicate.severity || 'error',
        file: pair.target,
        message: `Mirror parity target missing: ${pair.target}`
      });
      continue;
    }
    const srcHash = sha256Lf(fs.readFileSync(srcAbs, 'utf8'));
    const dstHash = sha256Lf(fs.readFileSync(dstAbs, 'utf8'));
    if (srcHash !== dstHash) {
      violations.push({
        predicateId: predicate.id,
        type: predicate.type,
        severity: predicate.severity || 'error',
        file: pair.target,
        expectedSha256: srcHash,
        actualSha256: dstHash,
        message: `Mirror parity drift: ${pair.source} (${srcHash.slice(0, 12)}) != ${pair.target} (${dstHash.slice(0, 12)})`
      });
    }
  }
}

function evaluateCommandForbid(predicate, commands, violations) {
  if (commands.length === 0) return;
  let rx = null;
  if (predicate.literal !== true) {
    const flags = (predicate.flags !== undefined ? predicate.flags : 'i').replace(/g/g, '');
    try {
      rx = new RegExp(predicate.pattern, flags);
    } catch (err) {
      violations.push({
        predicateId: predicate.id,
        type: predicate.type,
        severity: 'error',
        message: `Invalid command_forbid regex '${predicate.id}': ${err.message}`
      });
      return;
    }
  }
  for (const cmd of commands) {
    if (predicate.literal === true) {
      if (cmd.includes(predicate.pattern)) {
        violations.push({
          predicateId: predicate.id,
          type: predicate.type,
          severity: predicate.severity || 'error',
          command: cmd,
          match: predicate.pattern,
          message: `Forbidden command literal '${predicate.pattern}' in: ${cmd}`
        });
      }
    } else if (rx) {
      const m = rx.exec(cmd);
      if (m) {
        violations.push({
          predicateId: predicate.id,
          type: predicate.type,
          severity: predicate.severity || 'error',
          command: cmd,
          match: m[0],
          message: `Forbidden command pattern '${m[0]}' in: ${cmd}`
        });
      }
    }
  }
}

function evaluateFileScope(predicate, fileEntries, violations) {
  const allowGlobs = Array.isArray(predicate.allowGlobs) ? predicate.allowGlobs : [];
  const forbidGlobs = Array.isArray(predicate.forbidGlobs) ? predicate.forbidGlobs : [];
  const allowPrefixes = Array.isArray(predicate.allowPrefixes) ? predicate.allowPrefixes.map((p) => p.replace(/\\/g, '/')) : [];
  const forbidPrefixes = Array.isArray(predicate.forbidPrefixes) ? predicate.forbidPrefixes.map((p) => p.replace(/\\/g, '/')) : [];

  for (const entry of fileEntries) {
    const rel = entry.rel;
    const relLower = rel.toLowerCase();
    const isWin = process.platform === 'win32';

    if (forbidGlobs.length > 0 && matchesAnyGlob(rel, forbidGlobs)) {
      violations.push({
        predicateId: predicate.id,
        type: predicate.type,
        severity: predicate.severity || 'error',
        file: rel,
        message: `File '${rel}' matches forbidden scope glob`
      });
      continue;
    }
    const hitForbidPrefix = forbidPrefixes.find((pre) => (isWin ? relLower.startsWith(pre.toLowerCase()) : rel.startsWith(pre)));
    if (hitForbidPrefix) {
      violations.push({
        predicateId: predicate.id,
        type: predicate.type,
        severity: predicate.severity || 'error',
        file: rel,
        message: `File '${rel}' matches forbidden prefix '${hitForbidPrefix}'`
      });
      continue;
    }
    const hasAllow = allowGlobs.length > 0 || allowPrefixes.length > 0;
    if (hasAllow) {
      const okGlob = allowGlobs.length > 0 && matchesAnyGlob(rel, allowGlobs);
      const okPrefix = allowPrefixes.some((pre) => (isWin ? relLower.startsWith(pre.toLowerCase()) : rel.startsWith(pre)));
      if (!okGlob && !okPrefix) {
        violations.push({
          predicateId: predicate.id,
          type: predicate.type,
          severity: predicate.severity || 'error',
          file: rel,
          message: `File '${rel}' is outside allowed scope`
        });
      }
    }
  }
}

function evaluatePolicyPredicates(params = {}) {
  const predicates = Array.isArray(params.predicates) ? params.predicates.filter((p) => p && p.enabled !== false) : [];
  const workspaceRoot = params.workspaceRoot ? path.resolve(String(params.workspaceRoot)) : process.cwd();
  const rawFiles = Array.isArray(params.files) ? params.files : [];
  const commands = Array.isArray(params.command)
    ? params.command.filter((c) => typeof c === 'string' && c.trim())
    : (typeof params.command === 'string' && params.command.trim() ? [params.command] : []);

  if (predicates.length === 0) {
    return {
      ok: true,
      checked: 0,
      violations: [],
      summary: 'PASS (0 predicates checked)'
    };
  }

  const fileCache = new Map();
  function getFileEntries(list) {
    const out = [];
    for (const f of list) {
      const rel = toPosixRelative(f, workspaceRoot);
      if (!rel) continue;
      if (!fileCache.has(rel)) {
        const abs = resolveFileAbsolute(f, workspaceRoot);
        let exists = false;
        let hasBom = false;
        let content = '';
        if (abs && fs.existsSync(abs)) {
          try {
            const st = fs.statSync(abs);
            if (st.isFile()) {
              exists = true;
              const rawText = fs.readFileSync(abs, 'utf8');
              hasBom = rawText.charCodeAt(0) === 0xFEFF;
              content = (hasBom ? rawText.slice(1) : rawText).replace(/\r\n/g, '\n');
            }
          } catch (_) {
            exists = false;
          }
        }
        fileCache.set(rel, { rel, abs, exists, hasBom, content });
      }
      out.push(fileCache.get(rel));
    }
    return out;
  }

  const baseFileEntries = getFileEntries(rawFiles);
  const violations = [];
  let checked = 0;

  for (const predicate of predicates) {
    checked++;
    if (predicate.type === PREDICATE_TYPES.ASCII_ONLY) {
      const entries = baseFileEntries.length > 0
        ? baseFileEntries
        : (Array.isArray(predicate.paths) ? getFileEntries(predicate.paths) : []);
      evaluateAsciiOnly(predicate, entries, violations);
    } else if (predicate.type === PREDICATE_TYPES.REGEX_ABSENT) {
      const entries = baseFileEntries.length > 0
        ? baseFileEntries
        : (Array.isArray(predicate.paths) ? getFileEntries(predicate.paths) : []);
      evaluateRegexAbsent(predicate, entries, violations);
    } else if (predicate.type === PREDICATE_TYPES.MIRROR_PARITY) {
      evaluateMirrorParity(predicate, workspaceRoot, violations);
    } else if (predicate.type === PREDICATE_TYPES.COMMAND_FORBID) {
      evaluateCommandForbid(predicate, commands, violations);
    } else if (predicate.type === PREDICATE_TYPES.FILE_SCOPE) {
      evaluateFileScope(predicate, baseFileEntries, violations);
    }
  }

  const ok = violations.length === 0;
  const summary = ok
    ? `PASS (${checked} predicate(s) checked, 0 violations)`
    : `FAIL (${checked} predicate(s) checked, ${violations.length} violation(s))`;

  return { ok, checked, violations, summary };
}

module.exports = {
  SCHEMA_VERSION,
  MAX_PATTERN_LENGTH,
  PREDICATE_TYPES,
  PREDICATE_TYPE_LIST,
  validatePredicate,
  resolveGovernanceRoot,
  resolvePolicyPredicatesPath,
  loadPolicyPredicateStore,
  savePolicyPredicateStore,
  upsertPolicyPredicate,
  removePolicyPredicate,
  resolveWorkspaceFamilyFromRegistry,
  loadActivePolicyPredicates,
  evaluatePolicyPredicates
};
