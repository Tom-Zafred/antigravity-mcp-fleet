/**
 * planning-guard v5.3.0 - L1 Persistent Defect Ledger & Boot-Hash Stale-MCP Sentinel (pg_defects.js)
 * Architecture: Flat 8-File Acyclic DAG (L1: imports ./pg_state + Node builtins only)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const pgState = require('./pg_state');

const DEFAULT_RUNTIME_MODULES = Object.freeze([
  'pg_state.js',
  'pg_telemetry.js',
  'pg_defects.js',
  'pg_verifier.js',
  'pg_db.js',
  'pg_compiler.js',
  'pg_handlers.js',
  'server.js'
]);

const bootSnapshotCache = new Map();
const stalenessResultCache = new Map();
const STALENESS_RESULT_TTL_MS = 1000;

function getDefectLedgerPath() {
  const override = process.env.PLANNING_GUARD_DEFECT_LEDGER;
  if (override && String(override).trim()) {
    return path.resolve(String(override).trim());
  }
  return pgState.DEFECT_LEDGER_FILE || '';
}

function computeWorkspaceHash(workspaceRoot) {
  if (!workspaceRoot) return 'global';
  return crypto
    .createHash('sha256')
    .update(path.resolve(String(workspaceRoot)).toLowerCase())
    .digest('hex')
    .slice(0, 12);
}

function ensureLedgerParent(ledgerPath) {
  if (!ledgerPath) return false;
  const dir = path.dirname(ledgerPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return true;
}

function readAllDefectRecords(ledgerPath = getDefectLedgerPath()) {
  const byId = new Map();
  if (!ledgerPath || !fs.existsSync(ledgerPath)) {
    return byId;
  }
  let raw = '';
  try {
    raw = fs.readFileSync(ledgerPath, 'utf8');
  } catch (_) {
    return byId;
  }
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed);
      if (!rec || !rec.id) continue;
      if (rec.status === 'RESOLVED') {
        const existing = byId.get(rec.id) || { id: rec.id };
        byId.set(rec.id, {
          ...existing,
          status: 'RESOLVED',
          resolved_at: rec.resolved_at || new Date().toISOString(),
          resolution: rec.resolution || 'RESOLVED'
        });
      } else {
        byId.set(rec.id, {
          ...rec,
          status: rec.status || 'OPEN'
        });
      }
    } catch (_) {
      // Skip malformed JSONL lines gracefully
    }
  }
  return byId;
}

function extractDefectSeverity(text, explicitSeverity = null, fallbackSeverity = 'P1') {
  const normExplicit = String(explicitSeverity || '').trim().toUpperCase();
  if (/^P[012]$/.test(normExplicit)) return normExplicit;
  if (/^(?:CRITICAL|BLOCKER|HIGHEST|SEV0)$/.test(normExplicit)) return 'P0';
  if (/^(?:MAJOR|HIGH|SEV1)$/.test(normExplicit)) return 'P1';
  if (/^(?:MINOR|NIT|LOW|COSMETIC|SEV2)$/.test(normExplicit)) return 'P2';
  const rawText = String(text || '');
  const tagMatch = rawText.match(/(?:^|[\s\[(|:])(P[012])(?:\b|[\]):|])/i);
  if (tagMatch) return tagMatch[1].toUpperCase();
  if (/(?:^|[\s\[(|:])(?:CRITICAL|BLOCKER)(?:\b|[\]):|])/i.test(rawText)) return 'P0';
  if (/(?:^|[\s\[(|:])(?:NIT|MINOR|LOW)(?:\b|[\]):|])/i.test(rawText)) return 'P2';
  const fb = String(fallbackSeverity || 'P1').trim().toUpperCase();
  return /^P[012]$/.test(fb) ? fb : 'P1';
}

function normaliseDefectInput(item, opts = {}) {
  const wsHash = opts.workspaceHash || computeWorkspaceHash(opts.workspaceRoot);
  const nowIso = new Date().toISOString();
  const optWave = opts.wave_num !== undefined ? opts.wave_num : opts.waveNum;
  const optPass = opts.remediation_pass !== undefined ? opts.remediation_pass : opts.remediationPass;
  if (typeof item === 'string') {
    const summary = item.trim();
    if (!summary) return null;
    const id = 'DEF-' + crypto.createHash('sha256').update(`${wsHash}|${summary}`).digest('hex').slice(0, 8);
    const waveNum = Number.isFinite(Number(optWave)) ? Math.max(1, parseInt(optWave, 10)) : null;
    const remPass = Number.isFinite(Number(optPass)) ? Math.max(0, parseInt(optPass, 10)) : null;
    return {
      id,
      status: 'OPEN',
      severity: extractDefectSeverity(summary, null, opts.severity || 'P1'),
      step: opts.step != null ? Number(opts.step) : null,
      file: opts.file || null,
      wave_num: waveNum,
      remediation_pass: remPass,
      summary,
      source: opts.source || 'planning-guard',
      workspace_hash: wsHash,
      workspace_root: opts.workspaceRoot ? path.resolve(String(opts.workspaceRoot)) : null,
      created_at: nowIso
    };
  }
  if (item && typeof item === 'object') {
    const summary = String(item.summary || item.description || item.message || '').trim();
    if (!summary) return null;
    const itemWsRoot = item.workspace_root || item.workspaceRoot || opts.workspaceRoot || null;
    const itemWsHash = item.workspace_hash || (itemWsRoot ? computeWorkspaceHash(itemWsRoot) : wsHash);
    const id = item.id
      ? String(item.id).trim()
      : 'DEF-' + crypto.createHash('sha256').update(`${itemWsHash}|${summary}`).digest('hex').slice(0, 8);
    const rawWave = item.wave_num !== undefined ? item.wave_num : (item.waveNum !== undefined ? item.waveNum : optWave);
    const rawPass = item.remediation_pass !== undefined ? item.remediation_pass : (item.remediationPass !== undefined ? item.remediationPass : optPass);
    const waveNum = Number.isFinite(Number(rawWave)) && rawWave !== null ? Math.max(1, parseInt(rawWave, 10)) : null;
    const remPass = Number.isFinite(Number(rawPass)) && rawPass !== null ? Math.max(0, parseInt(rawPass, 10)) : null;
    return {
      id,
      status: 'OPEN',
      severity: extractDefectSeverity(summary, item.severity, opts.severity || 'P1'),
      step: item.step != null ? Number(item.step) : (opts.step != null ? Number(opts.step) : null),
      file: item.file || opts.file || null,
      wave_num: waveNum,
      remediation_pass: remPass,
      summary,
      source: item.source || opts.source || 'planning-guard',
      workspace_hash: itemWsHash,
      workspace_root: itemWsRoot ? path.resolve(String(itemWsRoot)) : null,
      created_at: item.created_at || nowIso
    };
  }
  return null;
}

let sqliteDefectBridge = null;

function registerSqliteDefectBridge(bridge) {
  sqliteDefectBridge = (bridge && typeof bridge === 'object') ? bridge : null;
}

function hasExplicitLedgerOverride(opts = {}) {
  if (opts && opts.ledgerPath && String(opts.ledgerPath).trim()) return true;
  const envOverride = process.env.PLANNING_GUARD_DEFECT_LEDGER;
  return Boolean(envOverride && String(envOverride).trim());
}

function shouldUseSqliteDefectStore(opts = {}) {
  if (hasExplicitLedgerOverride(opts)) return false;
  if (!sqliteDefectBridge) return false;
  return typeof pgState.isSqliteOnlyMode === 'function' && pgState.isSqliteOnlyMode();
}

function recordDefects(defects, opts = {}) {
  const list = Array.isArray(defects) ? defects : (defects ? [defects] : []);
  if (shouldUseSqliteDefectStore(opts) && typeof sqliteDefectBridge.recordDefects === 'function') {
    if (list.length === 0) {
      return { recorded: 0, entries: [], totalOpen: listOpenDefects(opts).length };
    }
    const existingOpen = listOpenDefects(opts);
    const openKeys = new Set();
    for (const rec of existingOpen) {
      if (rec && rec.status === 'OPEN') {
        openKeys.add(`${rec.workspace_hash || 'global'}|${String(rec.summary || '').toLowerCase()}`);
      }
    }
    const toPersist = [];
    for (const rawItem of list) {
      const entry = normaliseDefectInput(rawItem, opts);
      if (!entry) continue;
      const key = `${entry.workspace_hash}|${entry.summary.toLowerCase()}`;
      if (openKeys.has(key)) continue;
      openKeys.add(key);
      toPersist.push(entry);
    }
    if (toPersist.length > 0) {
      const grouped = new Map();
      for (const entry of toPersist) {
        const wsKey = entry.workspace_root || opts.workspaceRoot || 'global';
        if (!grouped.has(wsKey)) grouped.set(wsKey, []);
        grouped.get(wsKey).push(entry);
      }
      for (const [wsRoot, groupEntries] of grouped.entries()) {
        sqliteDefectBridge.recordDefects(wsRoot, groupEntries, opts);
      }
    }
    const openAfter = listOpenDefects(opts);
    return {
      recorded: toPersist.length,
      entries: toPersist,
      totalOpen: openAfter.length
    };
  }
  const ledgerPath = opts.ledgerPath || getDefectLedgerPath();
  if (!ledgerPath || list.length === 0) {
    return { recorded: 0, entries: [], totalOpen: listOpenDefects(opts).length };
  }
  ensureLedgerParent(ledgerPath);
  const existing = readAllDefectRecords(ledgerPath);
  const openKeys = new Set();
  for (const rec of existing.values()) {
    if (rec.status === 'OPEN') {
      openKeys.add(`${rec.workspace_hash || 'global'}|${String(rec.summary || '').toLowerCase()}`);
    }
  }
  const toAppend = [];
  for (const rawItem of list) {
    const entry = normaliseDefectInput(rawItem, opts);
    if (!entry) continue;
    const key = `${entry.workspace_hash}|${entry.summary.toLowerCase()}`;
    if (openKeys.has(key)) continue;
    openKeys.add(key);
    toAppend.push(entry);
  }
  if (toAppend.length > 0) {
    const payload = toAppend.map(e => JSON.stringify(e)).join('\n') + '\n';
    fs.appendFileSync(ledgerPath, payload, 'utf8');
  }
  const openAfter = listOpenDefects({ ...opts, ledgerPath });
  return {
    recorded: toAppend.length,
    entries: toAppend,
    totalOpen: openAfter.length
  };
}

function listOpenDefects(opts = {}) {
  if (shouldUseSqliteDefectStore(opts) && typeof sqliteDefectBridge.listOpenDefects === 'function') {
    return sqliteDefectBridge.listOpenDefects(opts);
  }
  const ledgerPath = opts.ledgerPath || getDefectLedgerPath();
  const records = readAllDefectRecords(ledgerPath);
  const filterWsHash = opts.workspaceHash || (opts.workspaceRoot ? computeWorkspaceHash(opts.workspaceRoot) : null);
  const results = [];
  for (const rec of records.values()) {
    if (rec.status !== 'OPEN') continue;
    if (filterWsHash && rec.workspace_hash && rec.workspace_hash !== filterWsHash) continue;
    results.push(rec);
  }
  return results;
}

function resolveDefect(defectId, opts = {}) {
  const cleanId = String(defectId || '').trim();
  if (shouldUseSqliteDefectStore(opts) && typeof sqliteDefectBridge.resolveDefect === 'function') {
    if (!cleanId) return { resolved: false, id: cleanId, reason: 'MISSING_ID' };
    const sqlRes = sqliteDefectBridge.resolveDefect(cleanId, opts);
    return {
      resolved: Boolean(sqlRes && sqlRes.resolved),
      id: cleanId,
      alreadyResolved: Boolean(sqlRes && sqlRes.alreadyResolved),
      ...(sqlRes && sqlRes.reason ? { reason: sqlRes.reason } : {})
    };
  }
  const ledgerPath = opts.ledgerPath || getDefectLedgerPath();
  if (!ledgerPath || !cleanId) {
    return { resolved: false, id: cleanId, reason: 'MISSING_ID_OR_LEDGER' };
  }
  const records = readAllDefectRecords(ledgerPath);
  const existing = records.get(cleanId);
  if (!existing) {
    return { resolved: false, id: cleanId, reason: 'NOT_FOUND' };
  }
  if (existing.status === 'RESOLVED') {
    return { resolved: true, id: cleanId, alreadyResolved: true };
  }
  ensureLedgerParent(ledgerPath);
  const tombstone = {
    id: cleanId,
    status: 'RESOLVED',
    workspace_hash: existing.workspace_hash || computeWorkspaceHash(opts.workspaceRoot),
    resolution: String(opts.resolution || 'MANUAL_RESOLVE'),
    resolved_at: new Date().toISOString()
  };
  fs.appendFileSync(ledgerPath, JSON.stringify(tombstone) + '\n', 'utf8');
  return { resolved: true, id: cleanId, alreadyResolved: false };
}

function resolveDefectsByWorkspace(workspaceRoot, resolution = 'XPLAN_PASS', opts = {}) {
  if (shouldUseSqliteDefectStore(opts) && typeof sqliteDefectBridge.resolveDefectsByWorkspace === 'function') {
    if (!workspaceRoot) return { resolvedCount: 0, ids: [] };
    return sqliteDefectBridge.resolveDefectsByWorkspace(workspaceRoot, resolution, opts);
  }
  const ledgerPath = opts.ledgerPath || getDefectLedgerPath();
  if (!ledgerPath || !workspaceRoot) {
    return { resolvedCount: 0, ids: [] };
  }
  const open = listOpenDefects({ workspaceRoot, ledgerPath });
  if (open.length === 0) {
    return { resolvedCount: 0, ids: [] };
  }
  ensureLedgerParent(ledgerPath);
  const nowIso = new Date().toISOString();
  const ids = [];
  const lines = [];
  for (const rec of open) {
    ids.push(rec.id);
    lines.push(JSON.stringify({
      id: rec.id,
      status: 'RESOLVED',
      workspace_hash: rec.workspace_hash,
      resolution: String(resolution || 'XPLAN_PASS'),
      resolved_at: nowIso
    }));
  }
  fs.appendFileSync(ledgerPath, lines.join('\n') + '\n', 'utf8');
  return { resolvedCount: ids.length, ids };
}

function formatDefectLedgerAnir(defects = []) {
  if (!Array.isArray(defects) || defects.length === 0) return '';
  const counts = { P0: 0, P1: 0, P2: 0 };
  for (const d of defects) {
    const sev = String((d && d.severity) || 'P1').toUpperCase();
    if (Object.prototype.hasOwnProperty.call(counts, sev)) counts[sev]++;
    else counts.P1++;
  }
  const preview = defects
    .slice(0, 5)
    .map(d => `${d.id}(${d.severity || 'P1'}):${String(d.summary || '').slice(0, 90)}`)
    .join(' ; ');
  const more = defects.length > 5 ? ` (+${defects.length - 5} more)` : '';
  return `[DEFECT_LEDGER: ${defects.length} OPEN | P0:${counts.P0} P1:${counts.P1} P2:${counts.P2} | ${preview}${more}]`;
}

function sha256File(absPath) {
  return crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
}

function getBootSnapshot(baseDir, moduleFiles) {
  const key = `${path.resolve(baseDir)}|${moduleFiles.join(',')}`;
  let snap = bootSnapshotCache.get(key);
  if (!snap) {
    snap = new Map();
    for (const rel of moduleFiles) {
      const abs = path.join(baseDir, rel);
      try {
        const st = fs.statSync(abs);
        snap.set(rel, {
          abs,
          mtimeMs: st.mtimeMs,
          sha256: sha256File(abs)
        });
      } catch (_) {
        snap.set(rel, { abs, mtimeMs: -1, sha256: null });
      }
    }
    bootSnapshotCache.set(key, snap);
  }
  return snap;
}

function checkMcpProcessStaleness(moduleFiles = DEFAULT_RUNTIME_MODULES, baseDir = __dirname) {
  const files = Array.isArray(moduleFiles) && moduleFiles.length > 0 ? moduleFiles : DEFAULT_RUNTIME_MODULES;
  const cacheKey = `${path.resolve(baseDir)}|${files.join(',')}`;
  const now = Date.now();
  const cached = stalenessResultCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return {
      stale: cached.result.stale,
      driftedFiles: cached.result.driftedFiles.slice(),
      checkedCount: cached.result.checkedCount
    };
  }
  const snap = getBootSnapshot(baseDir, files);
  const driftedFiles = [];
  for (const rel of files) {
    const rec = snap.get(rel);
    if (!rec) continue;
    try {
      const st = fs.statSync(rec.abs);
      // Fast-path: identical mtimeMs avoids reading/hashing disk (<0.05ms)
      if (st.mtimeMs === rec.mtimeMs && rec.sha256 !== null) {
        continue;
      }
      const liveSha = sha256File(rec.abs);
      if (liveSha !== rec.sha256) {
        driftedFiles.push(rel);
      } else {
        // File touched without content delta; refresh cached mtimeMs
        rec.mtimeMs = st.mtimeMs;
      }
    } catch (_) {
      if (rec.sha256 !== null) {
        driftedFiles.push(rel);
      }
    }
  }
  const result = {
    stale: driftedFiles.length > 0,
    driftedFiles,
    checkedCount: files.length
  };
  stalenessResultCache.set(cacheKey, {
    expiresAt: now + STALENESS_RESULT_TTL_MS,
    result: {
      stale: result.stale,
      driftedFiles: result.driftedFiles.slice(),
      checkedCount: result.checkedCount
    }
  });
  return result;
}

function resetStalenessCache(opts = {}) {
  stalenessResultCache.clear();
  if (opts && opts.resetBootSnapshot === true) {
    bootSnapshotCache.clear();
  }
}

// Capture boot baseline eagerly for live runtime directory
getBootSnapshot(__dirname, DEFAULT_RUNTIME_MODULES);

module.exports = {
  DEFAULT_RUNTIME_MODULES,
  getDefectLedgerPath,
  computeWorkspaceHash,
  registerSqliteDefectBridge,
  recordDefects,
  listOpenDefects,
  resolveDefect,
  resolveDefectsByWorkspace,
  formatDefectLedgerAnir,
  checkMcpProcessStaleness,
  resetStalenessCache
};
