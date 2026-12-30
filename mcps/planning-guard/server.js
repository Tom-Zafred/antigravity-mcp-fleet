#!/usr/bin/env node
/**
 * planning-guard: Reference Implementation of RFC-AGY-2026-TWO-STAGE-PLANNING
 * An MCP server enforcing two-stage planning, physical execution gates, and high-performance RAM caching.
 * Zero-dependency pure Node.js stdio JSON-RPC 2.0 server (Flat 185-File Modular Facade).
 *
 * @license MIT
 * @author Tom Zafred
 * @sponsor Biomed Systems Limited (UK)
 * @copyright 2026 Tom Zafred & Biomed Systems Limited
 * SPDX-License-Identifier: MIT
 */

const nodeModule = require('module');
if (typeof nodeModule.enableCompileCache === 'function') {
  try { nodeModule.enableCompileCache(); } catch (cacheErr) { void cacheErr; }
}

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const { RUNTIME_MODULE_FILES } = require('./pg_runtime_manifest');
const { TOOLS, SESSION_PROFILE_TOOLS, resolvePlanningProfile, getToolsForProfile } = require('./pg_server_tools');
const { PUBLIC_API_EXPORTS, buildServerExports } = require('./pg_server_exports');

const SERVER_VERSION = '7.0.1';
const SESSION_PROFILE_ALLOWED_TOOLS = new Set([
  'planning_get_status', 'planning_session', 'planning_cockpit',
  'session_get_health', 'session_export_state', 'session_resume_state',
  'session_inspect_lineage', 'session_reanchor_constraints',
  'session_open_cockpit', 'session_refresh_cockpit'
]);

let _pgState = null;
let _pgTelemetry = null;
let _pgDefects = null;
let _pgVerifier = null;
let _pgDb = null;
let _pgCompiler = null;
let _pgHandlers = null;
let _pgServerCli = null;

function getPgState() {
  if (!_pgState) {
    _pgState = require('./pg_state');
    if (typeof _pgState.registerSqliteLaneResolver === 'function') {
      _pgState.registerSqliteLaneResolver((convId, wsRoot) => {
        const db = getPgDb();
        return typeof db.resolveConversationLaneInSqlite === 'function'
          ? db.resolveConversationLaneInSqlite(convId, wsRoot)
          : null;
      });
    }
    if (typeof _pgState.registerSqliteLaneUpserter === 'function') {
      _pgState.registerSqliteLaneUpserter((wsRoot, laneInfo, opts) => {
        const db = getPgDb();
        return typeof db.upsertWorkspaceLaneInSqlite === 'function'
          ? db.upsertWorkspaceLaneInSqlite(wsRoot, laneInfo, opts)
          : null;
      });
    }
  }
  return _pgState;
}
function getPgTelemetry() { if (!_pgTelemetry) _pgTelemetry = require('./pg_telemetry'); return _pgTelemetry; }
function getPgDefects() { if (!_pgDefects) _pgDefects = require('./pg_defects'); return _pgDefects; }
function getPgVerifier() { if (!_pgVerifier) _pgVerifier = require('./pg_verifier'); return _pgVerifier; }
function getPgDb() { if (!_pgDb) _pgDb = require('./pg_db'); return _pgDb; }
function getPgCompiler() { if (!_pgCompiler) _pgCompiler = require('./pg_compiler'); return _pgCompiler; }
function getPgHandlers() { if (!_pgHandlers) _pgHandlers = require('./pg_handlers'); return _pgHandlers; }
function getPgServerCli() { if (!_pgServerCli) _pgServerCli = require('./pg_server_cli'); return _pgServerCli; }
function getPgSgResources() { return require('./pg_sg_resources'); }

function handleToolCall(name, args) {
  return getPgHandlers().handleToolCall(name, args);
}

const publicExports = buildServerExports({
  SERVER_VERSION, RUNTIME_MODULE_FILES, TOOLS, handleToolCall,
  getPgState, getPgTelemetry, getPgDefects, getPgVerifier, getPgDb, getPgCompiler, getPgHandlers
});
module.exports = publicExports;

function computeToolsHash(toolsList) {
  return crypto.createHash('sha256').update(JSON.stringify(Array.isArray(toolsList) ? toolsList : [])).digest('hex');
}

if (!global.__PLANNING_GUARD_BOOT_TOOLS_HASH__) {
  global.__PLANNING_GUARD_BOOT_TOOLS_HASH__ = computeToolsHash(TOOLS);
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

const RUNTIME_MODULE_SET = new Set(RUNTIME_MODULE_FILES);
const HOT_RELOAD_SENTINELS = Object.freeze(['server.js', 'pg_handlers.js']);
const SESSION_HOT_RELOAD_SENTINELS = Object.freeze([
  'server.js', 'pg_handlers.js', 'pg_handler_session.js',
  'pg_sg_health.js', 'pg_sg_resume.js', 'pg_sg_handoff.js',
  'pg_sg_config.js', 'pg_server_tools.js'
]);
const L3_HANDLER_RE = /^(?:pg_handlers|pg_handler_|pg_cplan_|pg_step_)/;

function getSeedRuntimeMtimeMs(activeProfile) {
  if (activeProfile === 'session') {
    let maxMtime = 0;
    for (const relFile of SESSION_HOT_RELOAD_SENTINELS) {
      const mtime = statFileMtimeMs(relFile);
      if (mtime > maxMtime) maxMtime = mtime;
    }
    return maxMtime;
  }
  return getMaxRuntimeMtimeMs();
}

function statFileMtimeMs(relFile) {
  try {
    const st = fs.statSync(path.join(__dirname, relFile));
    return st && typeof st.mtimeMs === 'number' ? st.mtimeMs : 0;
  } catch (statErr) {
    void statErr;
    return 0;
  }
}

function getMaxRuntimeMtimeMs() {
  let maxMtime = 0;
  for (const relFile of RUNTIME_MODULE_FILES) {
    const mtime = statFileMtimeMs(relFile);
    if (mtime > maxMtime) maxMtime = mtime;
  }
  return maxMtime;
}

function evictCachedFiles(relFiles) {
  for (const relFile of relFiles) {
    try { delete require.cache[require.resolve(path.join(__dirname, relFile))]; } catch (evictErr) { void evictErr; }
  }
}

function attachRuntimeWatcher(state, dirtyFiles) {
  try {
    const watcher = fs.watch(__dirname, { persistent: false }, (_eventType, filename) => {
      if (!filename) {
        state.forceFullReload = true;
        return;
      }
      const name = String(filename);
      if (RUNTIME_MODULE_SET.has(name)) dirtyFiles.add(name);
    });
    watcher.on('error', () => {
      state.watchHealthy = false;
      state.forceFullReload = true;
    });
    state.watchHealthy = true;
  } catch (watchErr) {
    void watchErr;
    state.watchHealthy = false;
  }
}

function collectHotReloadChanges(state, dirtyFiles) {
  let maxMtime = state.lastLoadedMtimeMs;
  const changed = [];
  if (!state.watchHealthy || state.forceFullReload) {
    if (state.watchHealthy) {
      state.forceFullReload = false;
      dirtyFiles.clear();
    }
    const scanned = getMaxRuntimeMtimeMs();
    if (scanned > state.lastLoadedMtimeMs) return { maxMtime: scanned, changed: RUNTIME_MODULE_FILES, full: true };
    return { maxMtime: state.lastLoadedMtimeMs, changed: [], full: false };
  }
  for (const relFile of HOT_RELOAD_SENTINELS) {
    const mtime = statFileMtimeMs(relFile);
    if (mtime > state.lastLoadedMtimeMs) {
      changed.push(relFile);
      if (mtime > maxMtime) maxMtime = mtime;
    }
  }
  if (dirtyFiles.size > 0) {
    for (const relFile of dirtyFiles) {
      if (HOT_RELOAD_SENTINELS.includes(relFile)) continue;
      const mtime = statFileMtimeMs(relFile);
      if (mtime > state.lastLoadedMtimeMs) {
        changed.push(relFile);
        if (mtime > maxMtime) maxMtime = mtime;
      }
    }
    dirtyFiles.clear();
  }
  if (changed.length === 0) return { maxMtime, changed, full: false };
  const isFull = changed.length > 12 || changed.some((f) => !L3_HANDLER_RE.test(f));
  return { maxMtime, changed, full: isFull };
}

function applyHotReloadEviction(changed, full) {
  if (full) {
    evictCachedFiles(RUNTIME_MODULE_FILES);
    return;
  }
  const toEvict = new Set(changed);
  toEvict.add('server.js');
  if (changed.some((f) => L3_HANDLER_RE.test(f))) {
    for (const rf of RUNTIME_MODULE_FILES) {
      if (L3_HANDLER_RE.test(rf)) toEvict.add(rf);
    }
  }
  evictCachedFiles(toEvict);
}

function resolveHotProfileTools(activeProfile, reloaded) {
  if (activeProfile === 'session') {
    try {
      const fresh = require('./pg_server_tools');
      if (fresh && Array.isArray(fresh.SESSION_PROFILE_TOOLS)) return fresh.SESSION_PROFILE_TOOLS;
    } catch (toolsErr) { void toolsErr; }
    return (reloaded && reloaded.SESSION_PROFILE_TOOLS) || getToolsForProfile('session');
  }
  return (reloaded && reloaded.TOOLS) || TOOLS;
}

function syncHotReloadSchemaState(state, reloaded, full, activeProfile = 'full') {
  if (full) {
    try {
      const reloadedDb = require('./pg_db');
      if (reloadedDb && typeof reloadedDb.ensurePlansDbMigrated === 'function') reloadedDb.ensurePlansDbMigrated();
    } catch (migErr) { void migErr; }
  }
  const nextToolsHash = computeToolsHash(resolveHotProfileTools(activeProfile, reloaded));
  if (nextToolsHash !== state.lastLoadedToolsHash) {
    state.lastLoadedToolsHash = nextToolsHash;
    if (nextToolsHash !== state.clientKnownToolsHash) {
      global.__PLANNING_GUARD_SCHEMA_DRIFT__ = true;
      try { send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }); } catch (notifyErr) { void notifyErr; }
    } else {
      global.__PLANNING_GUARD_SCHEMA_DRIFT__ = false;
    }
  }
}

function createHotReloadLoader(activeProfile = 'full') {
  const initialTools = getToolsForProfile(activeProfile);
  const dirtyFiles = new Set();
  const state = {
    activeModule: { TOOLS, SESSION_PROFILE_TOOLS, handleToolCall, SERVER_VERSION },
    lastLoadedMtimeMs: getSeedRuntimeMtimeMs(activeProfile),
    clientKnownToolsHash: computeToolsHash(initialTools),
    lastLoadedToolsHash: computeToolsHash(initialTools),
    forceFullReload: false,
    watchHealthy: false
  };
  global.__PLANNING_GUARD_SCHEMA_DRIFT__ = false;
  attachRuntimeWatcher(state, dirtyFiles);

  const getHotModule = () => {
    try {
      const { maxMtime, changed, full } = collectHotReloadChanges(state, dirtyFiles);
      if (changed.length > 0 && maxMtime > state.lastLoadedMtimeMs) {
        applyHotReloadEviction(changed, full);
        const reloaded = require(__filename);
        if (reloaded && typeof reloaded.handleToolCall === 'function') {
          state.activeModule = reloaded;
          state.lastLoadedMtimeMs = maxMtime;
          syncHotReloadSchemaState(state, reloaded, full, activeProfile);
        }
      }
    } catch (reloadErr) { void reloadErr; }
    return state.activeModule;
  };

  const markToolsListed = (currentTools) => {
    const hash = computeToolsHash(currentTools);
    state.clientKnownToolsHash = hash;
    state.lastLoadedToolsHash = hash;
    global.__PLANNING_GUARD_BOOT_TOOLS_HASH__ = hash;
    global.__PLANNING_GUARD_SCHEMA_DRIFT__ = false;
  };

  return { getHotModule, markToolsListed, activeProfile };
}

let _plansDbMigrated = false;

function ensurePlansDbMigratedOnce() {
  if (_plansDbMigrated) return;
  _plansDbMigrated = true;
  try {
    const pgDb = getPgDb();
    if (pgDb && typeof pgDb.ensurePlansDbMigrated === 'function') pgDb.ensurePlansDbMigrated();
  } catch (migErr) { void migErr; }
}

function dispatchJsonRpcRequest(request, loader) {
  const { id, method, params } = request;
  if (id === undefined || id === null) {
    if (method === 'notifications/initialized') {
      console.error('[PlanningGuard] Client initialized successfully.');
    }
    return;
  }
  const mod = loader.getHotModule();
  if (method === 'initialize') {
    const clientName = String(params?.clientInfo?.name || '').trim();
    global.__PLANNING_GUARD_TEST_CLIENT__ = !clientName || /(?:test|mock|stress|benchmark|harness)/i.test(clientName);
    send({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: { listChanged: true }, resources: { listChanged: true } },
        serverInfo: { name: 'planning-guard', version: mod.SERVER_VERSION || SERVER_VERSION }
      }
    });
    return;
  }
  if (method === 'tools/list') {
    const profileTools = resolveHotProfileTools(loader.activeProfile, mod);
    loader.markToolsListed(profileTools);
    send({ jsonrpc: '2.0', id, result: { tools: profileTools } });
    return;
  }
  if (method === 'tools/call') {
    if (loader.activeProfile === 'session' && !SESSION_PROFILE_ALLOWED_TOOLS.has(params?.name)) {
      send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: `[BLOCKED] **BLOCKED_BY_SESSION_PROFILE**: Tool \`${params?.name || ''}\` is disabled under \`--profile=session\`.` }] } });
      return;
    }
    ensurePlansDbMigratedOnce();
    try {
      const toolResult = (mod.handleToolCall || handleToolCall)(params?.name, params?.arguments || {});
      send({ jsonrpc: '2.0', id, result: toolResult });
    } catch (err) {
      send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: `Internal tool error: ${err.message}` }] } });
    }
    return;
  }
  if (method === 'resources/list') {
    send({ jsonrpc: '2.0', id, result: getPgSgResources().handleResourcesList() });
    return;
  }
  if (method === 'resources/read') {
    const res = getPgSgResources().handleResourcesRead(params || {});
    if (res && res.error) send({ jsonrpc: '2.0', id, error: res.error });
    else send({ jsonrpc: '2.0', id, result: res });
    return;
  }
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
}

function startStdioServer(activeProfile = 'full') {
  global.__PLANNING_GUARD_STDIO_ACTIVE__ = true;
  global.__PLANNING_GUARD_PROFILE__ = activeProfile;
  const loader = createHotReloadLoader(activeProfile);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  let closing = false;
  rl.on('close', () => {
    if (closing) return;
    closing = true;
    const done = () => process.exit(0);
    if (process.stdout.writableLength > 0 && !process.stdout.destroyed) {
      const t = setTimeout(done, 2000);
      if (typeof t.unref === 'function') t.unref();
      process.stdout.once('error', done);
      process.stdout.write('', done);
      return;
    }
    done();
  });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let request;
    try { request = JSON.parse(trimmed); } catch (parseErr) {
      void parseErr;
      console.error('[PlanningGuard] Invalid JSON received:', trimmed);
      return;
    }
    dispatchJsonRpcRequest(request, loader);
  });
  console.error(`[PlanningGuard] MCP Server v${SERVER_VERSION} running on stdio.`);
}

if (require.main === module) {
  const cliArgs = process.argv.slice(2);
  const activeProfile = resolvePlanningProfile(cliArgs, process.env);
  const cliFlags = new Set(['--version', '-v', '--help', '-h', '--self-test', '--status', '--reset']);
  if (cliArgs.some((arg) => cliFlags.has(arg))) {
    const { runServerCli } = getPgServerCli();
    const exitCode = runServerCli(cliArgs, {
      baseDir: __dirname, moduleExports: publicExports, PUBLIC_API_EXPORTS,
      SERVER_VERSION, RUNTIME_MODULE_FILES, TOOLS, SESSION_PROFILE_TOOLS, handleToolCall
    });
    if (exitCode !== null) process.exit(exitCode);
  }
  startStdioServer(activeProfile);
}
