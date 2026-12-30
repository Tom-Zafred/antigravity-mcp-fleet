'use strict';

/**
 * planning-guard v7.0.1 - L0 Installer Runtime Helpers (pg_install_runtime.js)
 * Architecture: Flat Acyclic DAG (L0: Node builtins + ./pg_install_v7_migrate)
 * Author: Tom Zafred (Biomed Systems Limited)
 * Pure 7-bit ASCII, LF line endings, no BOM, zero empty catches.
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execSync, spawnSync } = require('node:child_process');
const {
  buildV7GeminiInvariants,
  deployV7GeminiInvariants,
  deployV7Skills,
  migrateLegacySessionGuardToV7
} = require('./pg_install_v7_migrate');

const LOOPBACK_ADDR_RX = /^(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/i;

function isValidLoopbackAddress(lsAddress) {
  const m = String(lsAddress || '').trim().match(LOOPBACK_ADDR_RX);
  if (!m) return false;
  const port = Number(m[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function parseLoopbackHostPort(lsAddress) {
  const trimmed = String(lsAddress || '').trim();
  const idx = trimmed.lastIndexOf(':');
  const rawHost = trimmed.slice(0, idx);
  const hostname = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  return { hostname, port: Number(trimmed.slice(idx + 1)) };
}

function resolveDaemonRefreshTarget(homeDir) {
  const envAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const envToken = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (envAddr) return { lsAddress: envAddr, csrfToken: envToken };
  if (!homeDir) return null;
  const daemonDir = path.join(homeDir, '.gemini', 'antigravity', 'daemon');
  if (!fs.existsSync(daemonDir)) return null;
  try {
    const entries = fs.readdirSync(daemonDir).filter((f) => f.endsWith('.json'))
      .map((f) => { const full = path.join(daemonDir, f); return { full, mtimeMs: fs.statSync(full).mtimeMs }; })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of entries) {
      try {
        const parsed = JSON.parse(fs.readFileSync(item.full, 'utf8'));
        if (parsed.pid) {
          try { process.kill(parsed.pid, 0); } catch (killErr) { void killErr; continue; }
        }
        const lsAddress = parsed.lsAddress || (parsed.httpPort ? `127.0.0.1:${parsed.httpPort}` : '');
        const csrfToken = parsed.csrfToken || parsed.csrf_token || '';
        if (lsAddress) return { lsAddress: String(lsAddress), csrfToken: String(csrfToken) };
      } catch (readErr) { void readErr; }
    }
  } catch (dirErr) { void dirErr; }
  return null;
}

function refreshMcpServers(options = {}) {
  const serverName = options.serverName || 'planning-guard';
  if (process.env.AGY_SKIP_MCP_REFRESH === '1' && !options.lsAddress) {
    return Promise.resolve({ skipped: true, reason: 'AGY_SKIP_MCP_REFRESH' });
  }
  const homeDir = options.home || process.env.USERPROFILE || process.env.HOME || '';
  const target = options.lsAddress
    ? { lsAddress: String(options.lsAddress), csrfToken: String(options.csrfToken || '') }
    : resolveDaemonRefreshTarget(homeDir);
  if (!target || !target.lsAddress) return Promise.resolve({ skipped: true, reason: 'NO_LIVE_DAEMON' });
  if (!isValidLoopbackAddress(target.lsAddress)) return Promise.resolve({ skipped: true, reason: 'NON_LOOPBACK_REJECTED' });
  const { hostname, port } = parseLoopbackHostPort(target.lsAddress);
  const payload = JSON.stringify({ serverName });
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 1500;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => { if (!settled) { settled = true; resolve(res); } };
    try {
      const req = http.request({
        hostname, port, method: 'POST', timeout: timeoutMs,
        path: '/exa.language_server_pb.LanguageServerService/RefreshMcpServers',
        headers: {
          'Content-Type': 'application/json', 'Connect-Protocol-Version': '1',
          'Content-Length': Buffer.byteLength(payload), 'x-codeium-csrf-token': target.csrfToken || ''
        }
      }, (res) => {
        res.resume();
        res.on('end', () => finish({ refreshed: res.statusCode >= 200 && res.statusCode < 300, statusCode: res.statusCode }));
      });
      req.on('timeout', () => { req.destroy(); finish({ skipped: true, reason: 'TIMEOUT' }); });
      req.on('error', () => finish({ skipped: true, reason: 'OFFLINE_FALLBACK' }));
      req.write(payload);
      req.end();
    } catch (reqErr) {
      void reqErr;
      finish({ skipped: true, reason: 'OFFLINE_FALLBACK' });
    }
  });
}

function terminateUnixPidGracefully(pidNum) {
  try { process.kill(pidNum, 'SIGTERM'); } catch (termErr) { void termErr; return false; }
  const deadline = Date.now() + 300;
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < deadline) {
    try { process.kill(pidNum, 0); Atomics.wait(sleepBuf, 0, 0, 50); } catch (pollErr) { void pollErr; return true; }
  }
  try { process.kill(pidNum, 'SIGKILL'); } catch (killErr) { void killErr; }
  return true;
}

function listWindowsProcessLines() {
  try {
    const out = execSync(`wmic process where "name='node.exe' and ProcessId!=${process.pid}" get ProcessId,CommandLine /format:csv`, {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 4000, windowsHide: true
    });
    return out.split(/\r?\n/).filter((l) => l.trim().length > 0);
  } catch (wmicErr) {
    void wmicErr;
  }
  try {
    const psCmd = `Get-CimInstance Win32_Process -Filter "Name='node.exe' AND ProcessId!=${process.pid}" | ForEach-Object { "$($_.CommandLine)|$($_.ProcessId)" }`;
    return execSync(`powershell -NoProfile -Command "${psCmd}"`, {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 4000, windowsHide: true
    }).split(/\r?\n/).filter((l) => l.trim().length > 0);
  } catch (psErr) {
    void psErr;
    return [];
  }
}

function isStaleServerCmd(cmdLine) {
  const lower = String(cmdLine || '').toLowerCase();
  return lower.includes('planning-guard') && lower.includes('server.js') &&
    !lower.includes('install.js') && !lower.includes('--version') && !lower.includes('--status');
}

function terminateTargetProcesses() {
  let count = 0;
  try {
    if (process.platform === 'win32') {
      for (const line of listWindowsProcessLines()) {
        if (!isStaleServerCmd(line)) continue;
        const parts = line.includes('|') ? line.split('|') : line.split(',');
        const pid = parts[parts.length - 1].trim();
        if (pid && /^\d+$/.test(pid) && Number(pid) !== process.pid) {
          try { execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore', windowsHide: true }); count++; } catch (killErr) { void killErr; }
        }
      }
    } else {
      const out = execSync('ps -ax -o pid=,command=', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      for (const line of out.split(/\r?\n/)) {
        const match = line.trim().match(/^(\d+)\s+(.*)$/);
        if (!match) continue;
        const pidNum = Number(match[1]);
        if (pidNum !== process.pid && /\bnode\b/i.test(match[2]) && isStaleServerCmd(match[2])) {
          if (terminateUnixPidGracefully(pidNum)) count++;
        }
      }
    }
  } catch (scanErr) { void scanErr; }
  return count;
}

function extractServerToolsViaStdio(serverPath, timeoutMs = 4000, extraArgs = []) {
  const initReq = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } });
  const listReq = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const spawnArgs = [serverPath, ...(Array.isArray(extraArgs) ? extraArgs : [])];
  const res = spawnSync(process.execPath, spawnArgs, {
    input: `${initReq}\n${listReq}\n`, encoding: 'utf8', timeout: timeoutMs,
    maxBuffer: 10 * 1024 * 1024, windowsHide: true, env: { ...process.env, AGY_SKIP_MCP_REFRESH: '1' }
  });
  for (const rawLine of String((res && res.stdout) || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line[0] !== '{') continue;
    try {
      const msg = JSON.parse(line);
      if (msg && msg.id === 2 && msg.result && Array.isArray(msg.result.tools)) return msg.result.tools;
    } catch (parseErr) { void parseErr; }
  }
  return [];
}

function generateToolSchemaManifests(mcpServerDir, toolSchemaDir, serverName, opts = {}) {
  const isSession = Boolean(opts && opts.profile === 'session');
  try {
    let tools = null;
    if (isSession) {
      try {
        const toolsMod = require(path.join(mcpServerDir, 'pg_server_tools.js'));
        if (toolsMod && Array.isArray(toolsMod.SESSION_PROFILE_TOOLS)) tools = toolsMod.SESSION_PROFILE_TOOLS;
      } catch (reqErr) { void reqErr; }
    } else {
      try {
        const exported = require(path.join(mcpServerDir, 'server.js'));
        if (exported && Array.isArray(exported.TOOLS)) tools = exported.TOOLS;
      } catch (reqErr) { void reqErr; }
    }
    if (!tools) {
      const stdioTools = extractServerToolsViaStdio(
        path.join(mcpServerDir, 'server.js'),
        4000,
        isSession ? ['--profile=session'] : []
      );
      if (Array.isArray(stdioTools) && stdioTools.length > 0) tools = stdioTools;
    }
    if (Array.isArray(tools)) {
      fs.mkdirSync(toolSchemaDir, { recursive: true });
      for (const t of tools) {
        const schemaObj = { name: t.name, description: t.description, parameters: t.inputSchema };
        if (t._meta) schemaObj._meta = t._meta;
        fs.writeFileSync(path.join(toolSchemaDir, `${t.name}.json`), JSON.stringify(schemaObj), 'utf8');
      }
      const activeSchemaFiles = new Set(tools.map((t) => `${String(t.name).toLowerCase()}.json`));
      try {
        const managedRx = /^(?:planning|session)_[a-z0-9_]+\.json$/i;
        for (const fname of fs.readdirSync(toolSchemaDir)) {
          if (managedRx.test(fname) && !activeSchemaFiles.has(fname.toLowerCase())) {
            try { fs.rmSync(path.join(toolSchemaDir, fname), { force: true }); } catch (rmErr) { void rmErr; }
          }
        }
      } catch (dirErr) { void dirErr; }
      console.log(`  Generated ${tools.length} tool schemas in ~/.gemini/antigravity/mcp/${serverName}/`);
      return tools.length;
    }
  } catch (err) {
    void err;
    console.log('  Notice: Tool schemas will be dynamically introspected on first launch.');
  }
  return 0;
}

function registerMcpConfigs(mcpConfigPaths, serverName, serverEntryPath, opts = {}) {
  const serverArgs = (opts && opts.profile === 'session')
    ? [serverEntryPath, '--profile=session']
    : [serverEntryPath];
  for (const cfgPath of mcpConfigPaths) {
    let mcpConfig = { mcpServers: {} };
    if (fs.existsSync(cfgPath)) {
      try {
        mcpConfig = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if (!mcpConfig.mcpServers) mcpConfig.mcpServers = {};
      } catch (cfgErr) { void cfgErr; }
    }
    mcpConfig.mcpServers[serverName] = { command: 'node', args: serverArgs };
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(mcpConfig, null, 2), 'utf8');
    console.log(`  Registered in ${cfgPath}`);
  }
}

function installStage1HostHook(mcpServerDir, home) {
  const deployedHookSrc = path.join(mcpServerDir, 'planning_guard_stage1_hook.js');
  if (!fs.existsSync(deployedHookSrc)) return;
  try {
    const hookMod = require(deployedHookSrc);
    if (hookMod && typeof hookMod.installStage1Hook === 'function') {
      const hookRes = hookMod.installStage1Hook(path.join(home, '.gemini', 'config'), { userHome: home, sourcePath: deployedHookSrc });
      console.log(`  [OK] Installed Stage-1 host PreToolUse hook (${hookRes.hookPath})`);
    }
  } catch (hookErr) {
    console.warn(`  [WARN] Could not install Stage-1 host hook: ${hookErr.message}`);
  }
}

function removeLegacyFlatFiles(home) {
  try {
    const pgHomeDir = (process.env.PLANNING_GUARD_HOME_DIR && process.env.PLANNING_GUARD_HOME_DIR.trim())
      ? path.resolve(process.env.PLANNING_GUARD_HOME_DIR.trim())
      : path.join(home, '.gemini', 'antigravity', 'planning-guard');
    if (!fs.existsSync(path.join(pgHomeDir, 'plans.db'))) return;
    for (const staleName of ['active_status.json', 'defect_ledger.jsonl']) {
      const stalePath = path.join(pgHomeDir, staleName);
      if (fs.existsSync(stalePath)) {
        fs.rmSync(stalePath, { force: true });
        console.log(`  Removed legacy flat-file duplicate: ${stalePath}`);
      }
    }
  } catch (cleanupErr) {
    console.warn(`  Warning: could not remove legacy flat-file duplicate: ${cleanupErr.message}`);
  }
}

function printInstallSummary({ friendlyName, serverEntryPath, mcpServerDir, gistBase, corpMail }) {
  console.log('\n================================================================');
  console.log(`      ${friendlyName.toUpperCase()} INSTALLED & OPERATIONAL!`);
  console.log('================================================================');
  console.log('\nOperational Features:');
  console.log('  - Stage 1 (Discussion Mode): Filesystem mutations mechanically locked.');
  console.log('  - Stage 2 (Execution Mode): Single-Step ("go"), Bounded Sprint ("go <N>"), or Batch ("go all" / "sprint").');
  console.log('  - Anti-Synthetic Tripwire: Blocks automated IDE stop hooks & review policies.');
  console.log('  - Model-Tier & Blast-Radius Guard: Enforces pure-Google Neon/Helium 3-tier governance (Hydrogen retired), 3-tier file fence & unified in-process RFC-002/003 session health & handoffs.');
  console.log('\nVerify Installation:');
  console.log(`  node "${serverEntryPath}" --version`);
  console.log('\nTeardown / Uninstallation:');
  console.log(`  node "${path.join(mcpServerDir, 'uninstall.js')}"`);
  console.log(`  Or: curl -fsSL ${gistBase}/uninstall.js | node`);
  console.log('\nEnterprise Advisory & Custom MCP Engineering (Biomed Systems Limited - UK):');
  console.log(`  Contact: ${corpMail} | https://gist.github.com/Tom-Zafred\n`);
}

function deployGeminiInvariants(home) {
  return deployV7GeminiInvariants(home);
}

function deploySkills(home) {
  return deployV7Skills(home);
}

module.exports = {
  LOOPBACK_ADDR_RX, isValidLoopbackAddress, parseLoopbackHostPort,
  resolveDaemonRefreshTarget, refreshMcpServers, terminateUnixPidGracefully,
  isStaleServerCmd, terminateTargetProcesses, extractServerToolsViaStdio,
  generateToolSchemaManifests, registerMcpConfigs,
  installStage1HostHook, removeLegacyFlatFiles, printInstallSummary,
  buildV7GeminiInvariants, deployGeminiInvariants, deploySkills,
  migrateLegacySessionGuardToV7
};
