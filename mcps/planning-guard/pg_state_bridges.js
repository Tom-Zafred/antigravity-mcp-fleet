/**
 * planning-guard v7.0.1 - L0 SQLite Bridge Registry & Normalisers (pg_state_bridges.js)
 * Architecture: Flat 185-File Acyclic DAG (L0: Node builtins + plans_db_contract)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const plansDbContract = require('./plans_db_contract');

const sqliteBridges = {
  stateHydrator: null,
  stateSaver: null,
  manifestBridge: null,
  snapshotBridge: null,
  laneResolver: null,
  laneUpserter: null,
  latestWorkspaceResolver: null
};

function getSqliteBridges() {
  return sqliteBridges;
}

function isSqliteOnlyMode() {
  if (process.env.PLANNING_GUARD_LEGACY_JSON_MIRROR === '1') return false;
  if (process.env.PLANNING_GUARD_SQLITE_ONLY === '1') return true;
  return Boolean(
    global.__PLANNING_GUARD_STDIO_ACTIVE__ === true &&
    !global.__PLANNING_GUARD_TEST_CLIENT__
  );
}

function registerSqliteStateLoader(fn) {
  sqliteBridges.stateHydrator = (typeof fn === 'function') ? fn : null;
}

function registerSqliteStateSaver(fn) {
  sqliteBridges.stateSaver = (typeof fn === 'function') ? fn : null;
}

function registerSqliteManifestBridge(bridge) {
  sqliteBridges.manifestBridge = (bridge && typeof bridge === 'object') ? bridge : null;
}

function registerSqliteSnapshotBridge(bridge) {
  sqliteBridges.snapshotBridge = (bridge && typeof bridge === 'object') ? bridge : null;
}

function registerSqliteLaneResolver(fn) {
  sqliteBridges.laneResolver = (typeof fn === 'function') ? fn : null;
}

function registerSqliteLaneUpserter(fn) {
  sqliteBridges.laneUpserter = (typeof fn === 'function') ? fn : null;
}

function registerSqliteLatestWorkspaceResolver(fn) {
  sqliteBridges.latestWorkspaceResolver = (typeof fn === 'function') ? fn : null;
}

function normalizeLaneId(raw) {
  return plansDbContract.normalizeLaneId(raw);
}

function computeLanePartitionKey(workspaceRoot, laneIdOrOpts) {
  return plansDbContract.computeLanePartitionKey(workspaceRoot, laneIdOrOpts);
}

function resolveLaneOptLocal(laneIdOrOpts) {
  if (!laneIdOrOpts) return 'default';
  if (typeof laneIdOrOpts === 'string') return normalizeLaneId(laneIdOrOpts);
  if (typeof laneIdOrOpts === 'object') {
    return normalizeLaneId(laneIdOrOpts.laneId || laneIdOrOpts.lane_id || laneIdOrOpts.lane || laneIdOrOpts.channel_name);
  }
  return 'default';
}

function computeWorkspaceHash(workspaceRoot) {
  return plansDbContract.computeWorkspaceHash(workspaceRoot);
}

function isSyntheticTestWorkspace(wsRoot) {
  if (!wsRoot || typeof wsRoot !== 'string') return true;
  const norm = path.resolve(wsRoot).replace(/\\/g, '/').toLowerCase();
  const tmpNorm = path.resolve(os.tmpdir()).replace(/\\/g, '/').toLowerCase();
  if (norm === tmpNorm || norm.startsWith(tmpNorm + '/')) return true;
  if (/(?:__mock|__[a-z0-9_]+_ws__(?:\/|$)|test|mock|stress|fixture|dummy|projectalpha)/i.test(norm)) return true;
  if (!fs.existsSync(wsRoot)) return true;
  return false;
}

function isIdeBinaryDirectory(dirPath) {
  if (!dirPath) return false;
  return /(?:AppData[\\\/]Local[\\\/]Programs|Program Files|Microsoft VS Code)/i.test(dirPath);
}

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

function toPureAsciiText(raw) {
  return String(raw === undefined || raw === null ? '' : raw)
    .replace(/[\u2013\u2014\u2015]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2026/g, '...')
    .replace(/[^\x09\x0A\x0D\x20-\x7E]/g, ' ');
}

module.exports = {
  getSqliteBridges,
  isSqliteOnlyMode,
  registerSqliteStateLoader,
  registerSqliteStateSaver,
  registerSqliteManifestBridge,
  registerSqliteSnapshotBridge,
  registerSqliteLaneResolver,
  registerSqliteLaneUpserter,
  registerSqliteLatestWorkspaceResolver,
  normalizeLaneId,
  computeLanePartitionKey,
  resolveLaneOptLocal,
  computeWorkspaceHash,
  isSyntheticTestWorkspace,
  isIdeBinaryDirectory,
  normaliseConfirmationCommand,
  normaliseStepNumber,
  normaliseStepsArray,
  normalizeMutatedFilesList,
  toPureAsciiText
};
