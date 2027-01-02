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

const PROSE_PREDICATE_PATTERNS = Object.freeze([
  Object.freeze({
    id: 'prose_ascii_only',
    predicateType: PREDICATE_TYPES.ASCII_ONLY,
    rx: /\b(?:pure\s+7-?bit\s+ascii|7-?bit\s+ascii|ascii[-_\s]+only|no\s+non-?ascii|forbid\s+non-?ascii|no\s+utf-?8\s+bom|forbid\s+em[-_\s]?dash|no\s+em[-_\s]?dash)\b|!\s*(?:NONASCII|NON_ASCII|BOM|EMDASH|EM_DASH)\b/i,
    reason: 'ASCII / BOM / em-dash hygiene directive can be enforced deterministically by ascii_only'
  }),
  Object.freeze({
    id: 'prose_mirror_parity',
    predicateType: PREDICATE_TYPES.MIRROR_PARITY,
    rx: /\b(?:byte[-_\s]for[-_\s]byte|mirror\s+parity|checksum\s+parity|exact\s+copy|keep\s+in\s+sync|sync(?:ed|hronised|hronized)?\s+(?:with|to|into)|match(?:es)?\s+(?:canonical|repo)\s+source)\b/i,
    reason: 'Source-to-mirror parity directive can be enforced deterministically by mirror_parity'
  }),
  Object.freeze({
    id: 'prose_file_scope',
    predicateType: PREDICATE_TYPES.FILE_SCOPE,
    rx: /\b(?:only\s+(?:edit|modify|write|touch)|must\s+not\s+(?:edit|modify|write|touch)|do\s+not\s+(?:edit|modify|write|touch)|restrict\s+(?:edits|writes|changes)\s+to|stay\s+within\s+(?:scope|workspace)|allowed\s+(?:paths?|files?|globs?)|forbidden\s+(?:paths?|files?|directories))\b/i,
    reason: 'File/path edit boundary directive can be enforced deterministically by file_scope'
  }),
  Object.freeze({
    id: 'prose_command_forbid',
    predicateType: PREDICATE_TYPES.COMMAND_FORBID,
    rx: /\b(?:never|do\s+not|don't|forbid|ban|must\s+not|prohibit)\b[^.\n]{0,60}\b(?:run|use|execute|invoke|call)\b[^.\n]{0,40}\b(?:git|cmd\s+\/c|rm\s+-rf|drop\s+table|truncate|powershell|curl|wget)\b|\bforbid(?:den)?\s+command\b|!\s*(?:GIT_COMMANDS|CMD_C_WRAPPING|SHELL_DESTRUCTION)\b/i,
    reason: 'Forbidden shell/VCS command directive can be enforced deterministically by command_forbid'
  }),
  Object.freeze({
    id: 'prose_regex_absent',
    predicateType: PREDICATE_TYPES.REGEX_ABSENT,
    rx: /\b(?:never|do\s+not|don't|forbid|ban|must\s+not|prohibit|avoid|no)\b[^.\n]{0,60}\b(?:jquery|jqgrid|tinymce|american\s+spelling|croatian_ci_as|inline\s+hacks|hardcoded\s+(?:secret|password|token|key)|console\.log|eval\(|innerhtml)\b|!\s*(?:JQUERY|JQGRID|CROATIAN_CI_AS|AMERICAN_SPELLING|INLINE_HACKS)\b/i,
    reason: 'Banned token/pattern directive can be enforced deterministically by regex_absent'
  })
]);

const PROSE_TOKEN_EXTRACTION_RX = /\b(git_commands|cmd_c_wrapping|shell_destruction|american_spelling|inline_hacks|hardcoded\s+(?:secret|password|token|key)|git|cmd\s+\/c|rm\s+-rf|drop\s+table|truncate|powershell|curl|wget|jquery|jqgrid|tinymce|american\s+spelling|croatian_ci_as|inline\s+hacks|console\.log|innerhtml|em[-_\s]?dash)\b|\b(eval\()/i;

function extractDirectiveKeyword(line) {
  const m = String(line || '').match(PROSE_TOKEN_EXTRACTION_RX);
  const raw = m ? (m[1] || m[2] || '') : '';
  return raw ? raw.toLowerCase().replace(/\s+/g, ' ') : '';
}

const ENFORCEABILITY_TIERS = Object.freeze({
  MACHINE_PREDICATE: 'MACHINE_PREDICATE',
  HUMAN_ADVISORY: 'HUMAN_ADVISORY'
});

const HUMAN_ADVISORY_RULE_TAGS = Object.freeze({
  TONE_COURTESY: 'TONE_COURTESY',
  JUDGEMENT_TRADEOFF: 'JUDGEMENT_TRADEOFF',
  STAKEHOLDER_COMM: 'STAKEHOLDER_COMM',
  ARCH_TASTE: 'ARCH_TASTE',
  LEGAL_REVIEW: 'LEGAL_REVIEW',
  BUSINESS_PRIORITY: 'BUSINESS_PRIORITY',
  GENERIC_ADVISORY: 'GENERIC_ADVISORY'
});

const HUMAN_ADVISORY_PATTERNS = Object.freeze([
  { tag: HUMAN_ADVISORY_RULE_TAGS.TONE_COURTESY, rx: /\b(?:polite|courtesy|friendly|concise|tone|british english|en-gb|clear prose|readable)\b/i, reason: 'Style/tone guidance requires human judgement' },
  { tag: HUMAN_ADVISORY_RULE_TAGS.JUDGEMENT_TRADEOFF, rx: /\b(?:trade-?off|best judgement|best judgment|pragmatic|proportional|when appropriate|use discretion|weigh options)\b/i, reason: 'Trade-off decision requires human judgement' },
  { tag: HUMAN_ADVISORY_RULE_TAGS.STAKEHOLDER_COMM, rx: /\b(?:stakeholder|executive summary|customer-facing|empathetic|diplomatic|outreach)\b/i, reason: 'Stakeholder communication requires human review' },
  { tag: HUMAN_ADVISORY_RULE_TAGS.LEGAL_REVIEW, rx: /\b(?:legal counsel|regulatory interpretation|gdpr advice|contractual liability|fda claim|iso certif)\b/i, reason: 'Legal/regulatory claim requires human sign-off' },
  { tag: HUMAN_ADVISORY_RULE_TAGS.BUSINESS_PRIORITY, rx: /\b(?:business priority|product value|roadmap priority|mvp scope|market fit)\b/i, reason: 'Business prioritisation requires human decision' },
  { tag: HUMAN_ADVISORY_RULE_TAGS.ARCH_TASTE, rx: /\b(?:clean modular|separation of concerns|idiomatic|elegant|maintainable|simple design)\b/i, reason: 'Qualitative architecture guidance is advisory' }
]);

function tagHumanAdvisoryRule(line) {
  if (typeof line !== 'string') {
    return { enforceability: ENFORCEABILITY_TIERS.HUMAN_ADVISORY, tag: HUMAN_ADVISORY_RULE_TAGS.GENERIC_ADVISORY, line: '', matchText: null, reason: 'EMPTY_OR_INVALID_RULE' };
  }
  const trimmed = line.trim();
  if (!trimmed) {
    return { enforceability: ENFORCEABILITY_TIERS.HUMAN_ADVISORY, tag: HUMAN_ADVISORY_RULE_TAGS.GENERIC_ADVISORY, line: '', matchText: null, reason: 'EMPTY_OR_INVALID_RULE' };
  }
  for (const entry of HUMAN_ADVISORY_PATTERNS) {
    const match = trimmed.match(entry.rx);
    if (match) {
      return { enforceability: ENFORCEABILITY_TIERS.HUMAN_ADVISORY, tag: entry.tag, line: trimmed, matchText: match[0], reason: entry.reason };
    }
  }
  return { enforceability: ENFORCEABILITY_TIERS.HUMAN_ADVISORY, tag: HUMAN_ADVISORY_RULE_TAGS.GENERIC_ADVISORY, line: trimmed, matchText: null, reason: 'Non-automatable advisory directive' };
}

function classifyProseDirective(line) {
  if (typeof line !== 'string') return null;
  const trimmed = line.trim();
  if (!trimmed || trimmed.length < 6) return null;

  for (const entry of PROSE_PREDICATE_PATTERNS) {
    const match = trimmed.match(entry.rx);
    if (!match) continue;
    const keyword = extractDirectiveKeyword(trimmed);
    const suggestedPredicate = { type: entry.predicateType };
    if (entry.predicateType === PREDICATE_TYPES.COMMAND_FORBID && keyword) {
      suggestedPredicate.pattern = `\\b${keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`;
    } else if (entry.predicateType === PREDICATE_TYPES.REGEX_ABSENT && keyword) {
      suggestedPredicate.pattern = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    } else if (entry.predicateType === PREDICATE_TYPES.ASCII_ONLY) {
      suggestedPredicate.fileGlobs = ['**/*.js', '**/*.md'];
    }
    return {
      enforceability: ENFORCEABILITY_TIERS.MACHINE_PREDICATE,
      predicateType: entry.predicateType,
      patternId: entry.id,
      reason: entry.reason,
      line: trimmed,
      matchText: match[0],
      keyword: keyword || null,
      suggestedPredicate
    };
  }
  const hasNormativeVerb = /\b(?:must|should|always|never|prefer|avoid|ensure|keep)\b/i.test(trimmed);
  if (hasNormativeVerb) {
    for (const entry of HUMAN_ADVISORY_PATTERNS) {
      const match = trimmed.match(entry.rx);
      if (!match) continue;
      return {
        enforceability: ENFORCEABILITY_TIERS.HUMAN_ADVISORY,
        tag: entry.tag,
        predicateType: null,
        patternId: entry.tag,
        reason: entry.reason,
        line: trimmed,
        matchText: match[0],
        keyword: null,
        suggestedPredicate: null
      };
    }
  }
  return null;
}

function findMatchingActivePredicates(candidate, activePredicates) {
  if (!Array.isArray(activePredicates) || activePredicates.length === 0) return [];
  const matches = [];
  const lowerLine = candidate.line.toLowerCase();
  const keyword = candidate.keyword ? candidate.keyword.toLowerCase() : '';

  for (const pred of activePredicates) {
    if (!pred || pred.enabled === false) continue;
    if (pred.type !== candidate.predicateType) continue;
    const predId = String(pred.id || pred.type);

    if (candidate.predicateType === PREDICATE_TYPES.ASCII_ONLY) {
      matches.push(predId);
      continue;
    }

    if (candidate.predicateType === PREDICATE_TYPES.COMMAND_FORBID ||
        candidate.predicateType === PREDICATE_TYPES.REGEX_ABSENT) {
      if (!keyword) {
        continue;
      }
      const pat = String(pred.pattern || '');
      const desc = String(pred.description || '').toLowerCase();
      let covered = desc.includes(keyword) || pat.toLowerCase().includes(keyword);
      if (!covered && pat) {
        try {
          const rx = new RegExp(pat, 'i');
          covered = rx.test(keyword);
        } catch (_) {
          covered = false;
        }
      }
      if (covered) matches.push(predId);
      continue;
    }

    if (candidate.predicateType === PREDICATE_TYPES.MIRROR_PARITY) {
      const srcBase = pred.source ? path.basename(String(pred.source)).toLowerCase() : '';
      const tgtBase = pred.target ? path.basename(String(pred.target)).toLowerCase() : '';
      const mentionsFile = /\.[a-z0-9]{1,8}\b/i.test(lowerLine);
      if (!mentionsFile || (srcBase && lowerLine.includes(srcBase)) || (tgtBase && lowerLine.includes(tgtBase))) {
        matches.push(predId);
      }
      continue;
    }

    if (candidate.predicateType === PREDICATE_TYPES.FILE_SCOPE) {
      const globs = []
        .concat(Array.isArray(pred.allowGlobs) ? pred.allowGlobs : [])
        .concat(Array.isArray(pred.denyGlobs) ? pred.denyGlobs : []);
      const mentionsPath = /[a-z0-9_.-]+\/[a-z0-9_.*-]*/i.test(lowerLine);
      if (!mentionsPath || globs.length === 0) {
        matches.push(predId);
        continue;
      }
      const globHit = globs.some((g) => {
        const clean = String(g || '').replace(/^\*\*\/|\/\*\*$/g, '').replace(/\*+/g, '').replace(/\/$/, '').toLowerCase();
        return clean && lowerLine.includes(clean);
      });
      if (globHit) matches.push(predId);
    }
  }
  return matches;
}

function auditProseToPredicateCandidates(params = {}) {
  const workspaceRoot = params.workspaceRoot ? path.resolve(String(params.workspaceRoot)) : '';
  const includeCovered = params.includeCovered !== false;
  let activePredicates = Array.isArray(params.activePredicates) ? params.activePredicates : null;
  if (!activePredicates && workspaceRoot) {
    try {
      activePredicates = loadActivePolicyPredicates(workspaceRoot, params.options || {});
    } catch (_) {
      activePredicates = [];
    }
  }
  if (!activePredicates) activePredicates = [];

  const sources = [];
  if (Array.isArray(params.lines)) {
    sources.push({ source: '<inline>', lines: params.lines.map((l) => String(l ?? '')) });
  }

  let fileList = Array.isArray(params.files) ? params.files : null;
  if (!fileList && !Array.isArray(params.lines) && workspaceRoot) {
    fileList = ['SKILL.md', 'GEMINI.md', 'AGENTS.md'];
  }
  if (Array.isArray(fileList)) {
    for (const rawFile of fileList) {
      if (!rawFile || typeof rawFile !== 'string') continue;
      const abs = resolveFileAbsolute(rawFile, workspaceRoot);
      if (!abs || !fs.existsSync(abs)) continue;
      let stat;
      try {
        stat = fs.statSync(abs);
      } catch (_) {
        continue;
      }
      if (!stat.isFile()) continue;
      const text = fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, '');
      const label = workspaceRoot ? toPosixRelative(abs, workspaceRoot) : abs;
      sources.push({ source: label, lines: text.split(/\r?\n/) });
    }
  }

  const allCandidates = [];
  const scannedSources = [];
  for (const src of sources) {
    scannedSources.push(src.source);
    for (let i = 0; i < src.lines.length; i++) {
      const classified = classifyProseDirective(src.lines[i]);
      if (!classified || classified.enforceability === ENFORCEABILITY_TIERS.HUMAN_ADVISORY) continue;
      const matchedPredicateIds = findMatchingActivePredicates(classified, activePredicates);
      allCandidates.push({
        source: src.source,
        lineNumber: i + 1,
        predicateType: classified.predicateType,
        patternId: classified.patternId,
        reason: classified.reason,
        line: classified.line,
        matchText: classified.matchText,
        keyword: classified.keyword,
        suggestedPredicate: classified.suggestedPredicate,
        alreadyCovered: matchedPredicateIds.length > 0,
        matchedPredicateIds
      });
    }
  }

  const uncoveredCandidates = allCandidates.filter((c) => !c.alreadyCovered);
  const coveredCount = allCandidates.length - uncoveredCandidates.length;
  const candidates = includeCovered ? allCandidates : uncoveredCandidates;
  const summary = `AUDIT (${scannedSources.length} source(s), ${allCandidates.length} candidate(s): ${coveredCount} covered, ${uncoveredCandidates.length} uncovered)`;

  return {
    ok: true,
    scannedSources,
    totalCandidates: allCandidates.length,
    coveredCount,
    uncoveredCount: uncoveredCandidates.length,
    candidates,
    uncoveredCandidates,
    summary
  };
}

const LANGUAGE_PLANES = Object.freeze({
  PLANE_AGENT_CONTROL: 'PLANE_AGENT_CONTROL',
  PLANE_HUMAN_DELIVERABLE: 'PLANE_HUMAN_DELIVERABLE',
  PLANE_VENDOR_READONLY: 'PLANE_VENDOR_READONLY'
});

const FIRST_PARTY_PLUGIN_IDS = Object.freeze([
  'dotnet-licensing'
]);

const VENDOR_READONLY_PLUGIN_IDS = Object.freeze([
  'gemini-api',
  'chrome-devtools-plugin',
  'modern-web-guidance-plugin',
  'gdrive',
  'google-antigravity-sdk'
]);

const FAMILY_PREMISE_INVARIANTS = Object.freeze({
  'enterprise-core': Object.freeze([
    Object.freeze({
      id: 'EC_FORBID_REGIONAL_COLLATION',
      pattern: /\b(?:Croatian_CI_AS|COLLATE\s+Croatian[A-Za-z0-9_]*)\b/i,
      message: 'enterprise-core forbids regional collation Croatian_CI_AS; use Latin1_General_CI_AS COLLATE DATABASE_DEFAULT'
    })
  ]),
  'commercial-web': Object.freeze([
    Object.freeze({
      id: 'CW_FORBID_LEGACY_JQUERY',
      pattern: new RegExp('\\b(?:j' + 'query(?:-ui|\\s+ui)?|jq' + 'grid)\\b', 'i'),
      message: 'commercial-web forbids legacy ' + 'j' + 'Query / ' + 'jq' + 'Grid libraries; use pure native vanilla JavaScript'
    })
  ]),
  'agentic-platform': Object.freeze([
    Object.freeze({
      id: 'AP_FORBID_EXTERNAL_NPM',
      pattern: /\bnpm\s+(?:install|i)\s+[a-z0-9@/_-]+|\bexternal\s+npm\s+(?:runtime\s+)?dep(?:endenc(?:y|ies))?\b/i,
      message: 'agentic-platform MCP servers forbid external npm runtime dependencies; use zero-dependency Node built-ins'
    })
  ])
});

const HUMAN_PLANE_ANIR_LEAK_RX = /(?:^|\s)\[(?:PHASE:(?:BEFORE|DURING|AFTER)|ANIR_PLAN|STEP_\d+|OP_\d+\.\d+|WAVE_PROGRAM|PREMISE_AUDIT|BLIND_SPOTS|HEADROOM_EXEMPT|MIRROR_EXEMPT|CONTRACT_\d+|HYGIENE_\d+|ASSERT_CASES_\d+|VERIFY_\d+|COMPLETE_\d+|GATE:|SQL:|VCS:|SEC:|ARCH:|BUILD:|TEST:|FORUM:|GIST:|MCP:|FS:|SHELL:|UI:|SQLITE:)\b/;
const HUMAN_PLANE_DOC_EXT_RX = /\.(?:md|markdown|html|htm|txt)$/i;
const HUMAN_PLANE_EXEMPT_PATH_RX = /(?:^|\/)(?:mcps\/[^/]+\/instructions\.md|(?:tests?|__tests__|fixtures?|scratch)\/|test_[^/]+\.(?:js|md)$)/i;
const CONTROL_AUDIT_EXT_RX = /\.(?:md|markdown|anir|txt)$/i;
const CONTROL_ANIR_LINE_RX = /^\s*(?:(?:[-*]|\d+\.)\s+)?`?\[!?[A-Z0-9_+-]+(?:[:\s|\]\/-])/;
const CONTROL_PIPELINE_LINE_RX = /^\s*(?:[-*]\s+)?[A-Z0-9][A-Z0-9_-]{1,14}:[^\s].*(?:->|\bP1:|\bD#\d|\|)/;
const PROSE_NARRATIVE_WORD_RX = /\b(?:the|is|are|will|should|must|when|that|this|with|from|for|you|can|have|before|after)\b/i;
const PREMISE_EXEMPT_LINE_RX = /^\s*\[(?:PREMISE_AUDIT|BLIND_SPOTS|WAVE_PROGRAM|HEADROOM_EXEMPT|MIRROR_EXEMPT|MANIFEST_PARITY_EXEMPT)\b/i;
const PREMISE_PREFIX_NEG_RX = /!\s*$|\b(?:no|not|never|forbid(?:s|den)?|ban(?:s|ned)?|remove(?:s|d)?|removal|replace(?:s|d)?|migrate(?:s|d)?|without|avoid(?:s|ed)?|reject(?:s|ed)?|block(?:s|ed)?|zero|disallow(?:s|ed)?|drop(?:s|ped)?|purge(?:s|d)?|eliminat(?:e|es|ed)|absent|prohibit(?:s|ed)?|free\s+of|detect|flag|audit|check\s+for|violat(?:e|es|ed|ing|ion|ions)?|deny|denies|denied|fail(?:s|ed|ing)?|error(?:s)?|negative)\b[^.\n]{0,64}$/i;
const PREMISE_SUFFIX_NEG_RX = /^[_ -]*(?:removal|elimination|purge|migration|check|guard|detector|standardiser|audit|ban)\b/i;

function matchesPluginId(normPath, pluginId) {
  const escaped = pluginId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|/)${escaped}(?:$|/|_|\\.)`, 'i').test(normPath);
}

function resolveFirstPartyPluginIds(options = {}) {
  const ids = new Set(FIRST_PARTY_PLUGIN_IDS.map((s) => s.toLowerCase()));
  if (Array.isArray(options.firstPartyPluginIds)) {
    for (const id of options.firstPartyPluginIds) {
      const clean = String(id || '').trim().toLowerCase();
      if (clean) ids.add(clean);
    }
  }
  const envRaw = String(process.env.AGY_FIRST_PARTY_PLUGINS || '').trim();
  if (envRaw) {
    for (const part of envRaw.split(',')) {
      const clean = part.trim().toLowerCase();
      if (clean) ids.add(clean);
    }
  }
  const fpCandidates = [];
  if (options.governanceRoot || process.env.TEST_GOV_ROOT || process.env.AGY_GOVERNANCE_ROOT) {
    fpCandidates.push(path.join(resolveGovernanceRoot(options), 'first_party_plugins.json'));
  } else {
    const home = options.userHome
      ? path.resolve(String(options.userHome))
      : (process.env.USERPROFILE || process.env.HOME || os.homedir() || '');
    fpCandidates.push(path.join(home, '.gemini', 'antigravity', 'governance', 'first_party_plugins.json'));
    fpCandidates.push(path.join(home, '.gemini', 'antigravity', 'governance-guard', 'first_party_plugins.json'));
  }
  for (const fpPath of fpCandidates) {
    try {
      if (!fs.existsSync(fpPath)) continue;
      const parsed = JSON.parse(fs.readFileSync(fpPath, 'utf8').replace(/^\uFEFF/, ''));
      const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.firstPartyPluginIds) ? parsed.firstPartyPluginIds : []);
      for (const id of list) {
        const clean = String(id || '').trim().toLowerCase();
        if (clean) ids.add(clean);
      }
    } catch (err) {
      void err;
    }
  }
  return Array.from(ids);
}

function classifyArtefactLanguagePlane(filePath, options = {}) {
  const norm = String(filePath || '').replace(/\\/g, '/').trim().toLowerCase();
  if (!norm) return LANGUAGE_PLANES.PLANE_HUMAN_DELIVERABLE;
  const base = norm.slice(norm.lastIndexOf('/') + 1);
  const isGeminiPluginRoot = /\/\.gemini\/(?:antigravity\/builtin|config\/plugins)\//.test(norm);
  const isSkillScope = base === 'skill.md' || /\/skills\//.test(norm) || /_skill\.md$/.test(base);
  if (isSkillScope) {
    const firstPartyIds = resolveFirstPartyPluginIds(options);
    if (firstPartyIds.some((id) => matchesPluginId(norm, id))) {
      return LANGUAGE_PLANES.PLANE_AGENT_CONTROL;
    }
    if (VENDOR_READONLY_PLUGIN_IDS.some((id) => matchesPluginId(norm, id))) {
      return LANGUAGE_PLANES.PLANE_VENDOR_READONLY;
    }
    if (isGeminiPluginRoot) {
      return LANGUAGE_PLANES.PLANE_VENDOR_READONLY;
    }
    return LANGUAGE_PLANES.PLANE_AGENT_CONTROL;
  }
  if (isGeminiPluginRoot) {
    const firstPartyIds = resolveFirstPartyPluginIds(options);
    if (!firstPartyIds.some((id) => matchesPluginId(norm, id))) {
      return LANGUAGE_PLANES.PLANE_VENDOR_READONLY;
    }
  }
  if (base === 'gemini.md' || base === 'agents.md' || base === 'claude.md' || /\.anir$/.test(base)) {
    return LANGUAGE_PLANES.PLANE_AGENT_CONTROL;
  }
  if (/\/\.agent\//.test(norm) || /\/\.gemini\/rules\//.test(norm) || /\/\.gemini\/config\/rules\//.test(norm)) {
    return LANGUAGE_PLANES.PLANE_AGENT_CONTROL;
  }
  if (/\/\.gemini\/(?:antigravity\/(?:brain\/[^/]+\/plan\.md|planning-guard\/)|config\/gemini\.md)/.test(norm)) {
    return LANGUAGE_PLANES.PLANE_AGENT_CONTROL;
  }
  return LANGUAGE_PLANES.PLANE_HUMAN_DELIVERABLE;
}

function stripNonAuditedMarkdownLines(content) {
  const lines = String(content || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const out = [];
  let inFrontmatter = false;
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (i === 0 && trimmed === '---') {
      inFrontmatter = true;
      out.push('');
      continue;
    }
    if (inFrontmatter) {
      if (trimmed === '---') inFrontmatter = false;
      out.push('');
      continue;
    }
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = null;
      out.push('');
      continue;
    }
    out.push(fence ? '' : lines[i]);
  }
  return out;
}

function isControlProseCandidate(line) {
  const t = String(line || '').trim();
  if (!t || /^#{1,6}\s/.test(t) || /^<!--/.test(t) || /-->$/.test(t)) return false;
  if (/^-{3,}$/.test(t) || /^\|/.test(t) || /^>/.test(t)) return false;
  if (CONTROL_ANIR_LINE_RX.test(t) || CONTROL_PIPELINE_LINE_RX.test(t) || /^[-*]\s+`/.test(t)) return false;
  if (/^https?:\/\/\S+$/i.test(t)) return false;
  if (/^[A-Za-z0-9_.-]+:\s*\S+/.test(t) && t.split(/\s+/).length <= 8) return false;
  return true;
}

function collectControlPlaneProseViolations(lines, filePath) {
  const violations = [];
  let runStart = -1;
  let runWords = 0;
  let runCount = 0;
  const flushRun = () => {
    if (runCount >= 2 && runWords >= 12) {
      violations.push({
        code: 'PROSE_IN_CONTROL_PLANE',
        severity: 'P1',
        line: runStart,
        file: filePath,
        message: `Raw prose paragraph (${runCount} lines, ${runWords} words) detected in PLANE_AGENT_CONTROL`
      });
    }
    runStart = -1;
    runWords = 0;
    runCount = 0;
  };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!isControlProseCandidate(raw)) {
      flushRun();
      continue;
    }
    const words = raw.split(/\s+/).filter(Boolean).length;
    const hasAnirOp = raw.includes(':=') || CONTROL_ANIR_LINE_RX.test(raw);
    if (!hasAnirOp && (raw.length >= 120 || (words >= 14 && PROSE_NARRATIVE_WORD_RX.test(raw)))) {
      flushRun();
      violations.push({
        code: 'PROSE_IN_CONTROL_PLANE',
        severity: 'P1',
        line: i + 1,
        file: filePath,
        message: `Raw prose line (${words} words) detected in PLANE_AGENT_CONTROL; compile to ANIR tuple`
      });
      continue;
    }
    if (runStart < 0) runStart = i + 1;
    runCount++;
    runWords += words;
  }
  flushRun();
  return violations;
}

function auditPlaneLanguageCompliance(filePath, content, options = {}) {
  const plane = classifyArtefactLanguagePlane(filePath, options);
  const norm = String(filePath || '').replace(/\\/g, '/').trim().toLowerCase();
  const violations = [];
  if (plane === LANGUAGE_PLANES.PLANE_VENDOR_READONLY) {
    if (options && options.isWrite === true) {
      violations.push({
        code: 'BLOCKED_BY_VENDOR_READONLY_PLANE',
        severity: 'P1',
        line: 0,
        file: filePath,
        message: `Write blocked: ${filePath} belongs to PLANE_VENDOR_READONLY`
      });
    }
    return {
      ok: violations.length === 0,
      plane,
      filePath,
      violations,
      summary: violations.length === 0 ? 'PASS (vendor read-only)' : `FAIL (${violations[0].code})`
    };
  }
  if (plane === LANGUAGE_PLANES.PLANE_AGENT_CONTROL) {
    if (CONTROL_AUDIT_EXT_RX.test(norm)) {
      const lines = stripNonAuditedMarkdownLines(content);
      violations.push(...collectControlPlaneProseViolations(lines, filePath));
    }
  } else if (HUMAN_PLANE_DOC_EXT_RX.test(norm) && !HUMAN_PLANE_EXEMPT_PATH_RX.test(norm)) {
    const lines = stripNonAuditedMarkdownLines(content);
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(HUMAN_PLANE_ANIR_LEAK_RX);
      if (m) {
        violations.push({
          code: 'ANIR_LEAK_IN_HUMAN_PLANE',
          severity: 'P1',
          line: i + 1,
          file: filePath,
          message: `ANIR control tag ${m[0].trim()} leaked into PLANE_HUMAN_DELIVERABLE`
        });
      }
    }
  }
  return {
    ok: violations.length === 0,
    plane,
    filePath,
    violations,
    summary: violations.length === 0
      ? `PASS (${plane}, 0 violations)`
      : `FAIL (${plane}, ${violations.length} violation(s))`
  };
}

function evaluateRuleVerifierBinding(ruleInput, options = {}) {
  const isObj = ruleInput && typeof ruleInput === 'object';
  const text = String(isObj ? (ruleInput.rule || ruleInput.text || ruleInput.ruleText || '') : (ruleInput || '')).trim();
  const predicate = isObj ? ruleInput.predicate : options.predicate;
  const predicates = isObj && Array.isArray(ruleInput.predicates) ? ruleInput.predicates : options.predicates;
  const verifier = isObj ? ruleInput.verifier : options.verifier;
  const allowOverride = Boolean(
    (isObj && (ruleInput.allowAdvisoryOverride || ruleInput.allow_advisory_override)) ||
    options.allowAdvisoryOverride === true ||
    options.allow_advisory_override === true
  );
  const hasExplicitPredicate = Boolean(
    (predicate && typeof predicate === 'object' && predicate.type) ||
    (Array.isArray(predicates) && predicates.length > 0) ||
    (verifier && ((typeof verifier === 'string' && verifier.trim()) || (typeof verifier === 'object' && verifier.type)))
  );
  if (hasExplicitPredicate) {
    return {
      ok: true,
      bound: true,
      overridden: false,
      enforceability: ENFORCEABILITY_TIERS.MACHINE_PREDICATE,
      code: 'BOUND_TO_VERIFIER',
      reason: 'Rule is backed by an explicit machine verifier predicate'
    };
  }
  const classified = classifyProseDirective(text);
  if (classified && classified.enforceability === ENFORCEABILITY_TIERS.MACHINE_PREDICATE) {
    return {
      ok: true,
      bound: false,
      overridden: false,
      enforceability: ENFORCEABILITY_TIERS.MACHINE_PREDICATE,
      code: 'MACHINE_ENFORCEABLE',
      predicateType: classified.predicateType,
      suggestedPredicate: classified.suggestedPredicate,
      reason: classified.reason
    };
  }
  const advisory = tagHumanAdvisoryRule(text);
  if (allowOverride) {
    return {
      ok: true,
      bound: false,
      overridden: true,
      enforceability: ENFORCEABILITY_TIERS.HUMAN_ADVISORY,
      code: 'ADVISORY_OVERRIDE_ACCEPTED',
      advisoryTag: advisory.tag,
      reason: advisory.reason
    };
  }
  return {
    ok: false,
    bound: false,
    overridden: false,
    enforceability: ENFORCEABILITY_TIERS.HUMAN_ADVISORY,
    code: 'UNENFORCED_ADVISORY_BLOCKED',
    advisoryTag: advisory.tag,
    reason: 'Unbacked qualitative advisory rule blocked by RFC-004 verifier binding gate; attach a machine predicate or pass allow_advisory_override=true'
  };
}

function evaluateFamilyPremiseCompliance(familyId, content) {
  const key = String(familyId || '').trim().toLowerCase();
  const invariants = FAMILY_PREMISE_INVARIANTS[key] || [];
  if (invariants.length === 0 || !content) {
    return { ok: true, familyId: key, checked: invariants.length, violations: [], warnings: [] };
  }
  const lines = stripNonAuditedMarkdownLines(content);
  const violations = [];
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (!rawLine || /^\s*<!--/.test(rawLine) || PREMISE_EXEMPT_LINE_RX.test(rawLine)) continue;
    const isAssertLine = /^\s*\[ASSERT_CASES_\d+\s*:/i.test(rawLine);
    const line = isAssertLine ? rawLine.replace(/\|\s*negative\s*:[^\]]*/i, '') : rawLine;
    for (const inv of invariants) {
      const flags = inv.pattern.flags.includes('g') ? inv.pattern.flags : `${inv.pattern.flags}g`;
      const rx = new RegExp(inv.pattern.source, flags);
      let m = null;
      while ((m = rx.exec(line)) !== null) {
        if (!m[0]) { rx.lastIndex += 1; continue; }
        const start = m.index || 0;
        const prefix = line.slice(Math.max(0, start - 64), start);
        const suffix = line.slice(start + m[0].length, start + m[0].length + 24);
        if (PREMISE_PREFIX_NEG_RX.test(prefix) || PREMISE_SUFFIX_NEG_RX.test(suffix)) continue;
        violations.push({
          code: inv.id,
          severity: 'P1',
          familyId: key,
          line: i + 1,
          match: m[0],
          message: inv.message
        });
        break;
      }
    }
  }
  return {
    ok: violations.length === 0,
    familyId: key,
    checked: invariants.length,
    violations,
    warnings: []
  };
}

module.exports = {
  SCHEMA_VERSION,
  MAX_PATTERN_LENGTH,
  PREDICATE_TYPES,
  PREDICATE_TYPE_LIST,
  PROSE_PREDICATE_PATTERNS,
  ENFORCEABILITY_TIERS,
  HUMAN_ADVISORY_RULE_TAGS,
  LANGUAGE_PLANES,
  FIRST_PARTY_PLUGIN_IDS,
  VENDOR_READONLY_PLUGIN_IDS,
  FAMILY_PREMISE_INVARIANTS,
  tagHumanAdvisoryRule,
  validatePredicate,
  resolveGovernanceRoot,
  resolvePolicyPredicatesPath,
  loadPolicyPredicateStore,
  savePolicyPredicateStore,
  upsertPolicyPredicate,
  removePolicyPredicate,
  resolveWorkspaceFamilyFromRegistry,
  loadActivePolicyPredicates,
  evaluatePolicyPredicates,
  classifyProseDirective,
  auditProseToPredicateCandidates,
  classifyArtefactLanguagePlane,
  resolveFirstPartyPluginIds,
  auditPlaneLanguageCompliance,
  evaluateRuleVerifierBinding,
  evaluateFamilyPremiseCompliance
};
