/**
 * planning-guard v3.10.0 - L1 Persistent Defect Ledger & Boot-Hash Stale-MCP Sentinel (pg_defects.js)
 * Architecture: Flat 7-File Acyclic DAG (L1: imports ./pg_state + Node builtins only)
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
  'pg_compiler.js',
  'pg_handlers.js',
  'server.js'
]);

const bootSnapshotCache = new Map();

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

function normaliseDefectInput(item, opts = {}) {
  const wsHash = opts.workspaceHash || computeWorkspaceHash(opts.workspaceRoot);
  const nowIso = new Date().toISOString();
  if (typeof item === 'string') {
    const summary = item.trim();
    if (!summary) return null;
    const id = 'DEF-' + crypto.createHash('sha256').update(`${wsHash}|${summary}`).digest('hex').slice(0, 8);
    return {
      id,
      status: 'OPEN',
      severity: opts.severity || 'P1',
      step: opts.step != null ? Number(opts.step) : null,
      file: opts.file || null,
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
    return {
      id,
      status: 'OPEN',
      severity: String(item.severity || opts.severity || 'P1').toUpperCase(),
      step: item.step != null ? Number(item.step) : (opts.step != null ? Number(opts.step) : null),
      file: item.file || opts.file || null,
      summary,
      source: item.source || opts.source || 'planning-guard',
      workspace_hash: itemWsHash,
      workspace_root: itemWsRoot ? path.resolve(String(itemWsRoot)) : null,
      created_at: item.created_at || nowIso
    };
  }
  return null;
}

function recordDefects(defects, opts = {}) {
  const ledgerPath = opts.ledgerPath || getDefectLedgerPath();
  const list = Array.isArray(defects) ? defects : (defects ? [defects] : []);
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
  const ledgerPath = opts.ledgerPath || getDefectLedgerPath();
  const cleanId = String(defectId || '').trim();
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
  const preview = defects
    .slice(0, 5)
    .map(d => `${d.id}(${d.severity || 'P1'}):${String(d.summary || '').slice(0, 90)}`)
    .join(' ; ');
  const more = defects.length > 5 ? ` (+${defects.length - 5} more)` : '';
  return `[DEFECT_LEDGER: ${defects.length} OPEN | ${preview}${more}]`;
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
  return {
    stale: driftedFiles.length > 0,
    driftedFiles,
    checkedCount: files.length
  };
}

function resetStalenessCache() {
  bootSnapshotCache.clear();
}

// Capture boot baseline eagerly for live runtime directory
getBootSnapshot(__dirname, DEFAULT_RUNTIME_MODULES);

module.exports = {
  DEFAULT_RUNTIME_MODULES,
  getDefectLedgerPath,
  computeWorkspaceHash,
  recordDefects,
  listOpenDefects,
  resolveDefect,
  resolveDefectsByWorkspace,
  formatDefectLedgerAnir,
  checkMcpProcessStaleness,
  resetStalenessCache
};
