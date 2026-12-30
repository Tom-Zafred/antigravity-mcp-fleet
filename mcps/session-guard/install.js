#!/usr/bin/env node
/**
 * Hardened Turnkey Bootstrapper & Self-Installer for session-guard
 * Can be executed via:
 *   curl -fsSL https://gist.githubusercontent.com/Tom-Zafred/fd61ce85b081e43de5c3d36fb976e5c6/raw/install.js | node
 * Or locally:
 *   node install.js [-y]
 * 
 * Protocol: Pure Node.js (Zero external npm dependencies)
 * Standard: Lege Artis Interactive Confirmation Gate (British English en-GB)
 * Author: @Tom-Zafred
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const readline = require('node:readline');
const crypto = require('node:crypto');
const { execSync, spawnSync } = require('node:child_process');

const SERVER_NAME = 'session-guard';
const FRIENDLY_NAME = 'Session Guard';
const GIST_BASE = 'https://gist.githubusercontent.com/Tom-Zafred/fd61ce85b081e43de5c3d36fb976e5c6/raw';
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
  const port = Number(trimmed.slice(idx + 1));
  return { hostname, port };
}

function resolveDaemonRefreshTarget(homeDir) {
  const envAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const envToken = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (envAddr) {
    return { lsAddress: envAddr, csrfToken: envToken };
  }
  if (!homeDir) return null;
  const daemonDir = path.join(homeDir, '.gemini', 'antigravity', 'daemon');
  if (!fs.existsSync(daemonDir)) return null;
  try {
    const entries = fs.readdirSync(daemonDir)
      .filter(f => f.endsWith('.json'))
      .map(f => {
        const full = path.join(daemonDir, f);
        return { full, mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of entries) {
      try {
        const parsed = JSON.parse(fs.readFileSync(item.full, 'utf8'));
        if (parsed.pid) {
          try { process.kill(parsed.pid, 0); } catch (_) { continue; }
        }
        const lsAddress = parsed.lsAddress || (parsed.httpPort ? `127.0.0.1:${parsed.httpPort}` : '');
        const csrfToken = parsed.csrfToken || parsed.csrf_token || '';
        if (lsAddress) return { lsAddress: String(lsAddress), csrfToken: String(csrfToken) };
      } catch (_) {}
    }
  } catch (_) {}
  return null;
}

function refreshMcpServers(options = {}) {
  if (process.env.AGY_SKIP_MCP_REFRESH === '1' && !options.lsAddress) {
    return Promise.resolve({ skipped: true, reason: 'AGY_SKIP_MCP_REFRESH' });
  }
  const homeDir = options.home || process.env.USERPROFILE || process.env.HOME || '';
  const target = options.lsAddress
    ? { lsAddress: String(options.lsAddress), csrfToken: String(options.csrfToken || '') }
    : resolveDaemonRefreshTarget(homeDir);
  if (!target || !target.lsAddress) {
    return Promise.resolve({ skipped: true, reason: 'NO_LIVE_DAEMON' });
  }
  if (!isValidLoopbackAddress(target.lsAddress)) {
    return Promise.resolve({ skipped: true, reason: 'NON_LOOPBACK_REJECTED' });
  }
  const { hostname, port } = parseLoopbackHostPort(target.lsAddress);
  const payload = JSON.stringify({ serverName: options.serverName || SERVER_NAME });
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 1500;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    try {
      const req = http.request({
        hostname,
        port,
        path: '/exa.language_server_pb.LanguageServerService/RefreshMcpServers',
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'Content-Length': Buffer.byteLength(payload),
          'x-codeium-csrf-token': target.csrfToken || ''
        }
      }, (res) => {
        res.resume();
        res.on('end', () => finish({ refreshed: res.statusCode >= 200 && res.statusCode < 300, statusCode: res.statusCode }));
      });
      req.on('timeout', () => {
        req.destroy();
        finish({ skipped: true, reason: 'TIMEOUT' });
      });
      req.on('error', () => {
        finish({ skipped: true, reason: 'OFFLINE_FALLBACK' });
      });
      req.write(payload);
      req.end();
    } catch (_) {
      finish({ skipped: true, reason: 'OFFLINE_FALLBACK' });
    }
  });
}

function terminateUnixPidGracefully(pidNum) {
  try {
    process.kill(pidNum, 'SIGTERM');
  } catch (_) {
    return false;
  }
  const deadline = Date.now() + 300;
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < deadline) {
    try {
      process.kill(pidNum, 0);
      Atomics.wait(sleepBuf, 0, 0, 50);
    } catch (_) {
      return true;
    }
  }
  try {
    process.kill(pidNum, 'SIGKILL');
  } catch (_) {}
  return true;
}

function terminateTargetProcesses() {
  let count = 0;
  try {
    if (process.platform === 'win32') {
      let lines = [];
      try {
        const out = execSync(`wmic process where "name='node.exe' and ProcessId!=${process.pid}" get ProcessId,CommandLine /format:csv`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 4000, windowsHide: true });
        lines = out.split(/\r?\n/).filter(l => l.trim().length > 0);
      } catch (_) {
        try {
          const psCmd = `Get-CimInstance Win32_Process -Filter "Name='node.exe' AND ProcessId!=${process.pid}" | ForEach-Object { "$($_.CommandLine)|$($_.ProcessId)" }`;
          lines = execSync(`powershell -NoProfile -Command "${psCmd}"`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 4000, windowsHide: true }).split(/\r?\n/).filter(l => l.trim().length > 0);
        } catch (__) {}
      }
      for (const line of lines) {
        if (line.includes('session-guard') && line.includes('server.js') && !line.includes('install.js') && !line.includes('--version') && !line.includes('--status')) {
          const parts = line.includes('|') ? line.split('|') : line.split(',');
          const pid = parts[parts.length - 1].trim();
          if (pid && /^\d+$/.test(pid) && Number(pid) !== process.pid) {
            try { execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore', windowsHide: true }); count++; } catch (_) {}
          }
        }
      }
    } else {
      const out = execSync(`ps -ax -o pid=,command=`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      for (const line of out.split(/\r?\n/)) {
        const match = line.trim().match(/^(\d+)\s+(.*)$/);
        if (!match) continue;
        const pidNum = Number(match[1]);
        const cmdLine = match[2];
        if (pidNum !== process.pid && /\bnode\b/i.test(cmdLine) && cmdLine.includes('session-guard') && cmdLine.includes('server.js') && !cmdLine.includes('install.js') && !cmdLine.includes('--version') && !cmdLine.includes('--status')) {
          if (terminateUnixPidGracefully(pidNum)) count++;
        }
      }
    }
  } catch (_) {}
  return count;
}

// Check for uninstallation flag
const args = process.argv.slice(2);
if (args.includes('--uninstall') || args.includes('-u')) {
  const uninstallerPath = path.join(__dirname, 'uninstall.js');
  if (fs.existsSync(uninstallerPath)) {
    require(uninstallerPath);
    process.exit(0);
  }
}

function askConfirmation(question, defaultYes = false) {
  return new Promise((resolve) => {
    let input = process.stdin;
    let cleanup = () => {};

    if (!process.stdin.isTTY) {
      if (process.env.AGY_FORCE_CONIN !== '1') {
        return resolve(false);
      }
      try {
        const ttyPath = process.platform === 'win32' ? '\\\\.\\CONIN$' : '/dev/tty';
        const fd = fs.openSync(ttyPath, 'r');
        input = new fs.ReadStream(null, { fd });
        cleanup = () => { try { fs.closeSync(fd); } catch (_) {} };
      } catch (_) {
        return resolve(false);
      }
    }

    const rl = readline.createInterface({
      input,
      output: process.stdout
    });
    rl.question(question, (answer) => {
      rl.close();
      cleanup();
      const trimmed = (answer || '').trim().toLowerCase();
      if (!trimmed) {
        resolve(defaultYes);
      } else {
        resolve(trimmed === 'y' || trimmed === 'yes');
      }
    });
  });
}

function fetchRemote(url) {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return fetchRemote(res.headers.location).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        return reject(new Error(`HTTP ${res.statusCode} fetching ${url}`));
      }
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => resolve(body));
    }).on('error', reject);
  });
}

function sha256NormalizedText(text) {
  const normalized = String(text).replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function writeFileIfChanged(destPath, content) {
  const nextBuf = Buffer.from(String(content), 'utf8');
  if (fs.existsSync(destPath)) {
    try {
      const nextHash = crypto.createHash('sha256').update(nextBuf).digest('hex');
      const curHash = crypto.createHash('sha256').update(fs.readFileSync(destPath)).digest('hex');
      if (curHash === nextHash) return false;
    } catch (readErr) { void readErr; }
  }
  fs.writeFileSync(destPath, nextBuf);
  return true;
}

function verifyRemoteChecksum(fileName, content, checksumsMap) {
  const files = (checksumsMap && typeof checksumsMap === 'object' && checksumsMap.files && typeof checksumsMap.files === 'object')
    ? checksumsMap.files
    : checksumsMap;
  if (!files || typeof files !== 'object' || typeof files[fileName] !== 'string' || !/^[0-9a-f]{64}$/i.test(files[fileName])) {
    throw new Error(`CHECKSUM_MISMATCH: missing or invalid SHA-256 entry for ${fileName}`);
  }
  const expected = files[fileName].toLowerCase();
  const actual = sha256NormalizedText(content);
  if (actual !== expected) {
    throw new Error(`CHECKSUM_MISMATCH: SHA-256 mismatch for ${fileName} (expected ${expected}, got ${actual})`);
  }
  return true;
}

let remoteChecksumsPromise = null;

async function loadRemoteChecksums() {
  if (!remoteChecksumsPromise) {
    remoteChecksumsPromise = fetchRemote(`${GIST_BASE}/checksums.json?t=${Date.now()}`)
      .then((raw) => {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') {
          throw new Error('Invalid checksums.json payload');
        }
        return parsed;
      })
      .catch((err) => {
        remoteChecksumsPromise = null;
        throw new Error(`CHECKSUM_MISMATCH: failed to load checksums.json (${err.message})`);
      });
  }
  return remoteChecksumsPromise;
}

async function getFileContent(fileName, candidateLocalPaths) {
  for (const loc of candidateLocalPaths) {
    if (fs.existsSync(loc)) {
      return fs.readFileSync(loc, 'utf8');
    }
  }
  console.log(`  Downloading ${fileName} from GitHub Gist...`);
  const content = await fetchRemote(`${GIST_BASE}/${fileName}?t=${Date.now()}`);
  if (process.env.AGY_ALLOW_UNVERIFIED_REMOTE !== '1') {
    const checksumsMap = await loadRemoteChecksums();
    verifyRemoteChecksum(fileName, content, checksumsMap);
  }
  return content;
}

async function main() {
  console.log('================================================================');
  console.log(`       ANTIGRAVITY ${FRIENDLY_NAME.toUpperCase()} TURNKEY INSTALLER`);
  console.log('================================================================\n');
  console.log('================================================================');
  console.log('  [DEPRECATED / SUPERSEDED] RFC-002 session-guard v2.10.1');
  console.log('  session-guard is retained in-place as a legacy package and has');
  console.log('  been consolidated into RFC-003 planning-guard v7.0.0 (which');
  console.log('  provides native context telemetry, session handoff & archives).');
  console.log('  Recommended upgrade: planning-guard v7.0.0 / Universal Fleet');
  console.log('  Suite v3.0.0 (https://gist.github.com/Tom-Zafred/8b9baeb32cb2451c2c4d115a4e49ae8e).');
  console.log('================================================================\n');

  const args = process.argv.slice(2);
  const isForceYes = args.includes('-y') || args.includes('--yes') || args.includes('--accept-licence');

  const _corpMail = 'https://biobanking.co.uk/contact';
  if (!isForceYes) {
    console.log('================================================================');
    console.log('           \u2696\uFE0F LEGAL NOTICE & WARRANTY DISCLAIMER');
    console.log('================================================================');
    console.log('Author: Tom Zafred | Research Sponsor: Biomed Systems Limited (UK)');
    console.log('Licence: MIT Open-Source Licence (OSI-Standard)');
    console.log('');
    console.log('This software is provided "as is", without warranty of any kind,');
    console.log('express or implied. In no event shall the author or Biomed Systems');
    console.log('Limited be liable for any claim, damages, or operational liability');
    console.log('arising from the use or distribution of this software.');
    console.log('');
    console.log('Commercial Engineering & Enterprise Advisory (Biomed Systems Limited):');
    console.log(`Packages (ENQ-AUDIT | ENQ-MCP | ENQ-FLEET) -> ${_corpMail}`);
    console.log('Portfolio: https://gist.github.com/Tom-Zafred');
    console.log('');
    console.log('By proceeding, you acknowledge and agree to these licence terms.');
    console.log('================================================================\n');

    const confirmed = await askConfirmation(
      `This operation will:\n` +
      `  1. Provision ${FRIENDLY_NAME} directory in ~/.gemini/mcp-servers/${SERVER_NAME}.\n` +
      `  2. Deploy real-time context watchdog server binaries and uninstaller.\n` +
      `  3. Introspect 5 tool schemas in ~/.gemini/antigravity/mcp/${SERVER_NAME}.\n` +
      `  4. Register ${SERVER_NAME} in ~/.gemini/antigravity/mcp_config.json.\n` +
      `  5. Deploy the chat-migrate skill in ~/.gemini/config/skills/chat-migrate.\n\n` +
      `Do you accept the licence terms and wish to proceed with installation? [y/N]: `,
      false
    );
    if (!confirmed) {
      console.log('\n\u274C Installation cancelled by operator. Zero files modified.\n');
      return;
    }
  }

  const home = process.env.USERPROFILE || process.env.HOME || '';
  if (!home) {
    console.error('\u274C Error: Unable to resolve user home directory.');
    process.exit(1);
  }

  const mcpServerDir = path.join(home, '.gemini', 'mcp-servers', SERVER_NAME);
  const toolSchemaDir = path.join(home, '.gemini', 'antigravity', 'mcp', SERVER_NAME);
  const chatMigrateDir = path.join(home, '.gemini', 'config', 'chat-migrate');
  const channelsDir = path.join(chatMigrateDir, 'channels');
  const workspacesDir = path.join(chatMigrateDir, 'workspaces');
  const skillDir = path.join(home, '.gemini', 'config', 'skills', 'chat-migrate');
  const mcpConfigPaths = [
    path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
    path.join(home, '.gemini', 'config', 'mcp_config.json')
  ];

  // 1. Initialise Directories
  console.log(`[1/5] Initialising ${FRIENDLY_NAME} directories...`);
  fs.mkdirSync(mcpServerDir, { recursive: true });
  fs.mkdirSync(toolSchemaDir, { recursive: true });
  fs.mkdirSync(channelsDir, { recursive: true });
  fs.mkdirSync(workspacesDir, { recursive: true });
  fs.mkdirSync(skillDir, { recursive: true });

  // 2. Deploy Server & Companion Files
  console.log('[2/5] Deploying server.js and companion files...');
  if (args.includes('--recycle-daemon')) {
    const killedPre = terminateTargetProcesses();
    if (killedPre > 0) console.log(`  \u2713 Terminated ${killedPre} stale in-memory ${SERVER_NAME} daemon(s)`);
  }

  let written = 0;
  let skipped = 0;
  const recordWrite = (didWrite) => { if (didWrite) written++; else skipped++; };
  const localCandidates = [__dirname, process.cwd()];
  const requiredCompanions = ['context_telemetry.js', 'plans_db_contract.js', 'sg_plans_reader.js', 'cockpit.html'];
  for (const rc of requiredCompanions) {
    const rcText = await getFileContent(rc, localCandidates.map(d => path.join(d, rc)));
    recordWrite(writeFileIfChanged(path.join(mcpServerDir, rc), rcText));
  }

  const raw = await getFileContent('server.js', localCandidates.map(d => path.join(d, 'server.js')));
  recordWrite(writeFileIfChanged(path.join(mcpServerDir, 'server.js'), raw));

  const companionFiles = ['verify.js', 'install.js', 'uninstall.js', 'instructions.md', 'README.md', 'NOTICE', 'LICENSE'];
  for (const cf of companionFiles) {
    try {
      const cText = await getFileContent(cf, localCandidates.map(d => path.join(d, cf)));
      recordWrite(writeFileIfChanged(path.join(mcpServerDir, cf), cText));
      if (cf === 'instructions.md') {
        recordWrite(writeFileIfChanged(path.join(toolSchemaDir, 'instructions.md'), cText));
      }
    } catch (err) {
      if (err && /CHECKSUM_MISMATCH/.test(String(err.message))) throw err;
    }
  }

  const localPkg = localCandidates.map(d => path.join(d, 'package.json')).find(p => fs.existsSync(p));
  const pkgContent = localPkg
    ? fs.readFileSync(localPkg, 'utf8')
    : JSON.stringify({ name: SERVER_NAME, version: '2.10.1', description: 'Session Lifecycle & Context Watchdog MCP (Cockpit Plans & Archives WAL Bridge)', main: 'server.js', license: 'MIT' }, null, 2) + '\n';
  recordWrite(writeFileIfChanged(path.join(mcpServerDir, 'package.json'), pkgContent));
  console.log(`  [OK] Deployed runtime package (written=${written}, skipped=${skipped} unchanged)`);

  function extractServerToolsViaStdio(serverPath, timeoutMs = 4000) {
    const initReq = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } });
    const listReq = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const res = spawnSync(process.execPath, [serverPath], {
      input: `${initReq}\n${listReq}\n`,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, AGY_SKIP_MCP_REFRESH: '1' }
    });
    const stdout = String((res && res.stdout) || '');
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line[0] !== '{') continue;
      try {
        const msg = JSON.parse(line);
        if (msg && msg.id === 2 && msg.result && Array.isArray(msg.result.tools)) return msg.result.tools;
      } catch (_) {}
    }
    return [];
  }

  // 3. Generate Tool Schema Manifests
  console.log('[3/5] Generating lazy tool schema manifests...');
  try {
    const tools = extractServerToolsViaStdio(path.join(mcpServerDir, 'server.js'), 4000);
    if (Array.isArray(tools) && tools.length > 0) {
      for (const t of tools) {
        const schemaPath = path.join(toolSchemaDir, `${t.name}.json`);
        const schemaObj = {
          name: t.name,
          description: t.description,
          parameters: t.inputSchema
        };
        if (t._meta) schemaObj._meta = t._meta;
        fs.writeFileSync(schemaPath, JSON.stringify(schemaObj), 'utf8');
      }
      console.log(`  Generated ${tools.length} tool schemas in ~/.gemini/antigravity/mcp/${SERVER_NAME}/`);
    }
  } catch (err) {
    console.log('  Notice: Tool schemas will be dynamically introspected on first launch.');
  }

  // 4. Register in mcp_config.json
  console.log('[4/5] Registering in mcp_config.json...');
  const serverEntryPath = path.join(mcpServerDir, 'server.js');
  for (const cfgPath of mcpConfigPaths) {
    let mcpConfig = { mcpServers: {} };
    if (fs.existsSync(cfgPath)) {
      try {
        mcpConfig = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if (!mcpConfig.mcpServers) mcpConfig.mcpServers = {};
      } catch (_) {}
    }
    mcpConfig.mcpServers[SERVER_NAME] = {
      command: 'node',
      args: [serverEntryPath]
    };
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(mcpConfig, null, 2), 'utf8');
    console.log(`  Registered in ${cfgPath}`);
  }

  // 5. Deploy deterministic <=25-line ANIR /migrate & /resume chat-migrate skill (v2.10.1)
  console.log('[5/5] Deploying deterministic chat-migrate skill...');
  const skillFile = path.join(skillDir, 'SKILL.md');
  const bareSkillContent = buildChatMigrateSkillContent();
  writeFileIfChanged(skillFile, bareSkillContent);

  // 5b. Heal Plugin JSON UTF-8 BOMs, Workstation health_status .tmp & Mock Lineage Entries, then Refresh Live LS
  const bomHealRes = healPluginJsonBomFiles({ homeDir: home });
  if (bomHealRes.healed.length > 0) {
    console.log(`  \u2713 Healed UTF-8 BOM in ${bomHealRes.healed.length} plugin manifest(s): ${bomHealRes.healed.map(h => h.plugin).join(', ')}`);
  }
  const wsHealRes = healWorkstationArtifacts({ homeDir: home });
  if (wsHealRes.removedTmpFiles.length > 0 || wsHealRes.prunedLedgerLines > 0) {
    console.log(`  \u2713 Self-healed workstation state (${wsHealRes.removedTmpFiles.length} orphaned .tmp, ${wsHealRes.prunedLedgerLines} mock/corrupt ledger line(s))`);
  }
  const refreshRes = await refreshMcpServers({ home, serverName: SERVER_NAME });
  if (refreshRes && refreshRes.refreshed) {
    console.log(`  \u2713 Notified live Antigravity Language Server (RefreshMcpServers HTTP ${refreshRes.statusCode})`);
  } else {
    console.log(`  \u2139 RefreshMcpServers fallback: ${(refreshRes && refreshRes.reason) || 'OFFLINE_FALLBACK'}`);
  }

  console.log('\n================================================================');
  console.log(`       \uD83C\uDF89 ${FRIENDLY_NAME.toUpperCase()} INSTALLED & OPERATIONAL!`);
  console.log('================================================================');
  console.log('\nOperational Features:');
  console.log('  \u2022 Real-Time Watchdog: Single-pass PLANNER_RESPONSE.model + byte-0 cursor (<5ms delta).');
  console.log('  \u2022 Live Token Budgets (v2.10.1): N4H (22T/180k), N4X (14T/160k), HE4H (44T/230k), HE4X (36T/220k), SEP-1865 Cockpit Plans & Archives WAL Bridge, TTL-Pause Attribution, Rolling-Median ETR, EST:$, V_OUT, ACT:MIGRATE_CACHE_RESET, M:RET, Anti-Zombie Resume, Read-Only SQLite plans.db WAL State & Defect Reader, Wave Queue & Unclosed-Step Handoff, Unified NEXT_DROPDOWN, Turn-0 Wrong-Model Halt, AWAITING_XPLAN Neon Routing & STALE_MCP.');
  console.log('  \u2022 Turnkey Sprint Baton Pass: 1-call Eager /resume with embedded [PG_GATE], stage-aware routing & <=25-line ANIR SKILL.md.');
  console.log('  \u2022 Crash-Amplifier Defence: Zero WAL locks, dead-PPID MCP reaper, EPERM-retried atomic writes, BOM/ledger self-heal & 64 KB + F-fatal LS tail trap.');
  console.log('  \u2022 Conversation DAG Lineage: Multi-session parent-child tree reconstruction.');
  console.log('\nVerify Installation:');
  console.log('  node "' + serverEntryPath + '" --version');
  console.log('\nTeardown / Uninstallation:');
  console.log(`  node "${path.join(mcpServerDir, 'uninstall.js')}"`);
  console.log(`  Or: curl -fsSL ${GIST_BASE}/uninstall.js | node`);
  console.log('\nEnterprise Advisory & Custom MCP Engineering (Biomed Systems Limited \u00B7 UK):');
  console.log(`  Contact: ${_corpMail} | https://gist.github.com/Tom-Zafred\n`);
}

function buildChatMigrateSkillContent() {
  return [
    '---',
    'name: chat-migrate',
    'description: "[SKILL:CHAT_MIGRATE] Trigger: /migrate or /resume. Zero-bloat ANIR session handoff."',
    '---',
    '',
    '# Session Handoff (`/migrate` & `/resume` - `session-guard v2.10.1`)',
    '[CONTRACT:HOST_RULES_IN_USER_RULES|EAGER:session_get_health,session_export_state|LAZY_FALLBACK:session_resume_state|!LEGACY_DISK_POLLING|!READ_GEMINI_INSTRUCTIONS|!ASK_TO_PLAN|TURN0_WRONG_MODEL_HALT]',
    '',
    '## `/migrate` (On `ST:WARN` / `UP:MIGRATE` / `ACT:MIGRATE_CACHE_RESET`)',
    '1. `[PRE:DEFECT_FIRST]` Keep unpatched defects/tracebacks as Item #1 of `pending_tasks`; distil verified lessons via `workbench_encyclopedia_learn` (`!SILENT_BUG_LOSS`).',
    '2. `[CALL]` `mcp_session-guard_session_export_state(conversation_id, workspace_path, module_name, completed_milestones, pending_tasks, format: "anir")` -> `<6 KB` packet, `[MODEL_ROUTING]`, `[SPRINT_READY]`, `[WAVE_QUEUE]`, `[UNCLOSED_STEP_WARNING]`.',
    '3. `[OUT:en-GB]` Report `NEXT_DROPDOWN` (`Gemini 4 Neon (High)` for Stage 1 / `AWAITING_XPLAN` / `XPLAN_PASSED` / `[MODEL: NEON_HIGH]`; `Gemini Helium (High)` for `HELIUM_HIGH` or `Gemini Helium (Extra)` for `HELIUM_XHIGH`) and surface any `[UNCLOSED_STEP_WARNING]`. Instruct: Archive -> New Chat -> `/resume`.',
    '',
    '## `/resume` (Turn 1 Successor Chat - 1-Call Fast-Path)',
    '1. `[TURN0_MODEL_GUARD+CALL:1]` Enforce Turn-0 wrong-model halt BEFORE any file read: check `Model Selection` vs expected stage (`Gemini 4 Neon (High)` / `Gemini 4 Neon (XHigh)` for Stage 1 / `cplan` / `xplan`; `Gemini Helium (High)` (`HELIUM_HIGH`) or `Gemini Helium (Extra)` (`HELIUM_XHIGH`) for Stage 2 `sprint` unless `[MODEL: NEON_HIGH]`); on wrong model/effort emit `[BLOCKED] **TURN0_WRONG_MODEL_HALT**` and stop without reading repository files. Otherwise call `mcp_session-guard_session_get_health(conversation_id: "<Conversation-ID>", workspace_path: "<ActiveWorkspacePath>", resume: true, format: "anir")` -> `[SG2|...]` + `[ANIR:RESUME]` + `[PG_GATE]` + `[SPRINT_READY]` + `[WAVE_QUEUE]` + `[UNCLOSED_STEP_WARNING]` + `[BS07_DRIFT_WARNING]` (`<5 ms`).',
    '2. `[AUTO_STAGE1_OR_SKIP]` `!ASK_TO_PLAN`: when user runs `/resume cplan` (or Stage-1 planning is queued in `pending_tasks`), immediately execute queued Stage-1 `cplan` (write blueprint + lock via `planning_cplan` + **STOP** in `AWAITING_APPROVAL`) without asking permission. Strictly forbid calling `planning_get_status()` alongside `session_get_health(resume: true)`, reading `.gemini-instructions.md`, or scanning `brain/`/`channels/` unless `session_get_health` fails or emits `[RESUME_NOTICE: ...]`. Also forbid re-reading `plan.md` alongside `planning_approve_execution` when `[PRE_CACHE_INTACT]` is active.',
    '3. `[OUT:en-GB]` Concise rehydration summary: parent link, milestones, roadmap, SVN status, `[PG_GATE]`, `[WAVE_QUEUE]`, unclosed-step notice & model routing.'
  ].join('\n') + '\n';
}

function healWorkstationArtifacts(options = {}) {
  const baseHome = options.homeDir || options.home || process.env.USERPROFILE || process.env.HOME || '';
  const removedTmpFiles = [];
  let prunedLedgerLines = 0;
  if (!baseHome) return { removedTmpFiles, prunedLedgerLines };

  const tmpDirs = [
    path.join(baseHome, '.gemini', 'antigravity', 'session-guard'),
    path.join(baseHome, '.gemini', 'config', 'chat-migrate')
  ];
  for (const dir of tmpDirs) {
    if (!fs.existsSync(dir)) continue;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.tmp')) continue;
        if (!/\.(?:json|jsonl|log)\.[^.]+\.tmp$/i.test(entry.name) && !/\.tmp$/i.test(entry.name)) continue;
        const full = path.join(dir, entry.name);
        try {
          fs.unlinkSync(full);
          removedTmpFiles.push(full);
        } catch (_) {}
      }
    } catch (_) {}
  }

  const ledgerFile = path.join(baseHome, '.gemini', 'config', 'chat-migrate', 'lineage_ledger.jsonl');
  if (fs.existsSync(ledgerFile)) {
    try {
      const raw = fs.readFileSync(ledgerFile, 'utf8');
      const lines = raw.split(/\r?\n/);
      const kept = [];
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let rec;
        try {
          rec = JSON.parse(trimmed);
        } catch (_) {
          prunedLedgerLines++;
          continue;
        }
        if (!rec || typeof rec !== 'object' || !rec.event) {
          prunedLedgerLines++;
          continue;
        }
        const ws = String(rec.workspace_path || '');
        const cid = String(rec.conversation_id || '');
        const pid = String(rec.parent_conversation_id || '');
        const rid = String(rec.resuming_conversation_id || '');
        const isMockWs = /(?:^|[\\/])Mock(?:[\\/]|$)|__mock|sg_gate|sg_verify|AppData[\\/]Local[\\/]Temp/i.test(ws);
        const isMockId = /^(?:conv-|race-|gate\d+|__gate\d+|succ-|test-)/i.test(cid) ||
          /^(?:conv-|race-|gate\d+|__gate\d+|succ-|test-)/i.test(pid) ||
          /^(?:conv-|race-|gate\d+|__gate\d+|succ-|test-)/i.test(rid);
        if (isMockWs || isMockId) {
          prunedLedgerLines++;
          continue;
        }
        kept.push(JSON.stringify(rec));
      }
      if (prunedLedgerLines > 0) {
        const nextBody = kept.length > 0 ? kept.join('\n') + '\n' : '';
        const tmpLedger = `${ledgerFile}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmpLedger, nextBody, 'utf8');
        try {
          fs.renameSync(tmpLedger, ledgerFile);
        } finally {
          if (fs.existsSync(tmpLedger)) fs.unlinkSync(tmpLedger);
        }
      }
    } catch (_) {}
  }

  return { removedTmpFiles, prunedLedgerLines };
}

function healPluginJsonBomFiles(options = {}) {
  const baseHome = options.homeDir || options.home || process.env.USERPROFILE || process.env.HOME || '';
  const healed = [];
  const skippedCorrupt = [];
  if (!baseHome) return { healed, skippedCorrupt };
  const pluginsDir = path.join(baseHome, '.gemini', 'config', 'plugins');
  if (!fs.existsSync(pluginsDir)) return { healed, skippedCorrupt };
  try {
    const entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const pJson = path.join(pluginsDir, ent.name, 'plugin.json');
      if (!fs.existsSync(pJson)) continue;
      try {
        const raw = fs.readFileSync(pJson);
        if (raw.length >= 3 && raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF) {
          const stripped = raw.subarray(3).toString('utf8');
          try {
            JSON.parse(stripped);
          } catch (parseErr) {
            skippedCorrupt.push({ plugin: ent.name, path: pJson, error: parseErr.message });
            continue;
          }
          const tmp = `${pJson}.tmp-${process.pid}-${Date.now()}`;
          fs.writeFileSync(tmp, stripped, 'utf8');
          fs.renameSync(tmp, pJson);
          healed.push({ plugin: ent.name, path: pJson });
        }
      } catch (_) {}
    }
  } catch (_) {}
  return { healed, skippedCorrupt };
}

const isDirectExecution = require.main === module || (!require.main && (!module.filename || module.filename === '[stdin]')) || module.id === '[stdin]';
if (isDirectExecution) {
  main().catch(err => {
    console.error(`\n\u274C Installation Error: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  askConfirmation,
  isValidLoopbackAddress,
  refreshMcpServers,
  healPluginJsonBomFiles,
  healWorkstationArtifacts,
  buildChatMigrateSkillContent,
  sha256NormalizedText,
  writeFileIfChanged,
  verifyRemoteChecksum,
  terminateUnixPidGracefully,
  main
};
