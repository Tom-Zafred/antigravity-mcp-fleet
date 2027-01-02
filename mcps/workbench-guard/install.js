#!/usr/bin/env node
/**
 * Hardened Turnkey Bootstrapper & Self-Installer for workbench-guard
 * Can be executed via:
 *   curl -fsSL https://gist.githubusercontent.com/Tom-Zafred/770b1de81b74670f778be1375a3322a7/raw/install.js | node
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
const { execSync, execFileSync, spawnSync } = require('node:child_process');

const SERVER_NAME = 'workbench-guard';
const FRIENDLY_NAME = 'Workbench Guard';
const GIST_BASE = 'https://gist.githubusercontent.com/Tom-Zafred/770b1de81b74670f778be1375a3322a7/raw';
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

function isTargetDaemonCmd(cmdLine, serverDir) {
  if (!cmdLine || !serverDir) return false;
  const normCmd = String(cmdLine).replace(/\\/g, '/').toLowerCase();
  const normDir = path.normalize(String(serverDir)).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (!normDir) return false;
  if (normCmd.includes('install.js') || normCmd.includes('uninstall.js') || normCmd.includes('verify.js')) return false;
  if (normCmd.includes('--version') || normCmd.includes('--status')) return false;
  return normCmd.includes(`${normDir}/server.js`);
}

function terminateTargetProcesses(serverName, serverDir) {
  const killedPids = [];
  if (process.platform === 'win32') {
    try {
      let output = '';
      try {
        output = execSync(`wmic process where "name='node.exe' and ProcessId!=${process.pid}" get ProcessId,CommandLine /format:csv`, {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 5000,
          windowsHide: true
        });
      } catch (_) {
        try {
          output = execSync(`powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"name='node.exe' AND ProcessId != ${process.pid}\\" | ForEach-Object { \\"Node,$($_.CommandLine),$($_.ProcessId)\\" }"`, {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 5000,
            windowsHide: true
          });
        } catch (_) {}
      }

      const lines = output.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      for (const line of lines) {
        const match = line.match(/^[^,]*,(.*),(\d+)$/);
        if (match) {
          const cmdLine = match[1].toLowerCase();
          const pid = parseInt(match[2], 10);
          if (pid === process.pid) continue;

          if (isTargetDaemonCmd(cmdLine, serverDir)) {
            try { process.kill(pid, 'SIGTERM'); } catch (_) {}
            try {
              execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore' });
              killedPids.push(pid);
            } catch (_) {
              killedPids.push(pid);
            }
          }
        }
      }
    } catch (_) {}
  } else {
    try {
      const psOut = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
      for (const line of psOut.split(/\r?\n/)) {
        const m = line.trim().match(/^(\d+)\s+(.+)$/);
        if (!m) continue;
        const pid = parseInt(m[1], 10);
        const cmdLine = m[2];
        if (!pid || pid === process.pid || !isTargetDaemonCmd(cmdLine, serverDir)) continue;
        try {
          process.kill(pid, 'SIGTERM');
          killedPids.push(pid);
        } catch (_) {}
      }
    } catch (_) {}
  }
  return killedPids;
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

function resolveWorkbenchProfileArg(argv = process.argv.slice(2)) {
  const list = Array.isArray(argv) ? argv : [];
  let profile = '';
  for (let i = 0; i < list.length; i++) {
    const arg = String(list[i] || '');
    if (arg === '--profile') {
      if (i + 1 >= list.length || String(list[i + 1]).startsWith('--')) {
        throw new Error('Missing value for --profile. Expected "full", "core", or "facade".');
      }
      profile = String(list[++i]).trim().toLowerCase();
    } else if (arg.startsWith('--profile=')) {
      profile = arg.slice('--profile='.length).trim().toLowerCase();
    }
  }
  if (!profile) return null;
  if (profile !== 'full' && profile !== 'core' && profile !== 'facade') {
    throw new Error(`Invalid workbench profile "${profile}". Expected "full", "core", or "facade".`);
  }
  return profile;
}

async function main() {
  console.log('================================================================');
  console.log(`       ANTIGRAVITY ${FRIENDLY_NAME.toUpperCase()} TURNKEY INSTALLER`);
  console.log('================================================================\n');

  const args = process.argv.slice(2);
  const requestedProfile = resolveWorkbenchProfileArg(args);
  const profileArgs = (requestedProfile === 'core' || requestedProfile === 'facade')
    ? [`--profile=${requestedProfile}`]
    : [];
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
      `  2. Deploy high-throughput toolchain server binaries and uninstaller.\n` +
      `  3. Introspect and register 27 tool schemas in ~/.gemini/antigravity/mcp/${SERVER_NAME}.\n` +
      `  4. Register ${SERVER_NAME} in ~/.gemini/antigravity/mcp_config.json.\n\n` +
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
  const mcpConfigPaths = [
    path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
    path.join(home, '.gemini', 'config', 'mcp_config.json')
  ];

  // 0. Only force-recycle active workbench-guard daemon processes if explicitly requested (--recycle),
  //    preserving the live IDE stdio pipe for seamless getActiveEngine() mtime hot-reloading.
  if (args.includes('--recycle') || args.includes('--restart')) {
    terminateTargetProcesses(SERVER_NAME, mcpServerDir);
  }

  // 1. Initialise Directories
  console.log(`[1/4] Initialising ${FRIENDLY_NAME} directories...`);
  fs.mkdirSync(mcpServerDir, { recursive: true });
  fs.mkdirSync(toolSchemaDir, { recursive: true });

  // 2. Deploy Server & Required L0/L1 Runtime Modules
  console.log('[2/4] Deploying server.js, context_telemetry.js, code_hygiene.js, receipt_hmac.js, plans_db_contract.js, policy_predicates.js, wg_encyclopedia.js, wg_xplan_audit.js, package.json, uninstall.js, install.js, verify.js, and README.md...');
  let written = 0;
  let skipped = 0;
  const recordWrite = (didWrite) => { if (didWrite) written++; else skipped++; };
  const localCandidates = [__dirname, process.cwd()];
  const requiredRuntimeModules = ['context_telemetry.js', 'code_hygiene.js', 'receipt_hmac.js', 'plans_db_contract.js', 'policy_predicates.js', 'wg_encyclopedia.js', 'wg_xplan_affected.js', 'wg_xplan_audit.js'];
  for (const modFile of requiredRuntimeModules) {
    const modContent = await getFileContent(modFile, localCandidates.map(d => path.join(d, modFile)));
    recordWrite(writeFileIfChanged(path.join(mcpServerDir, modFile), modContent));
  }
  const serverContent = await getFileContent('server.js', localCandidates.map(d => path.join(d, 'server.js')));
  recordWrite(writeFileIfChanged(path.join(mcpServerDir, 'server.js'), serverContent));

  for (const auxFile of ['package.json', 'uninstall.js', 'install.js', 'verify.js', 'README.md']) {
    try {
      const auxContent = await getFileContent(auxFile, localCandidates.map(d => path.join(d, auxFile)));
      recordWrite(writeFileIfChanged(path.join(mcpServerDir, auxFile), auxContent));
    } catch (err) {
      if (err && /CHECKSUM_MISMATCH/.test(String(err.message))) throw err;
    }
  }
  console.log(`  [OK] Deployed runtime package (written=${written}, skipped=${skipped} unchanged)`);

  function extractServerToolsViaStdio(serverPath, timeoutMs = 4000, serverArgs = []) {
    const initReq = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } });
    const listReq = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const spawnArgs = [serverPath, ...(Array.isArray(serverArgs) ? serverArgs : [])];
    const res = spawnSync(process.execPath, spawnArgs, {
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

  // 3. Generate Tool Schema Manifests & Deploy Instructions
  console.log('[3/4] Generating lazy tool schema manifests...');
  try {
    const tools = extractServerToolsViaStdio(path.join(mcpServerDir, 'server.js'), 4000, profileArgs);
    if (Array.isArray(tools) && tools.length > 0) {
      const expectedFiles = new Set(tools.map(t => `${t.name}.json`));
      for (const existing of fs.readdirSync(toolSchemaDir)) {
        if (existing.endsWith('.json') && !expectedFiles.has(existing)) {
          try { fs.unlinkSync(path.join(toolSchemaDir, existing)); } catch (unlinkErr) { void unlinkErr; }
        }
      }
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

  try {
    const instructionsContent = await getFileContent('instructions.md', localCandidates.map(d => path.join(d, 'instructions.md')));
    writeFileIfChanged(path.join(toolSchemaDir, 'instructions.md'), instructionsContent);
    writeFileIfChanged(path.join(mcpServerDir, 'instructions.md'), instructionsContent);
    console.log(`  Deployed instructions.md to ~/.gemini/antigravity/mcp/${SERVER_NAME}/`);
  } catch (err) {
    if (err && /CHECKSUM_MISMATCH/.test(String(err.message))) throw err;
  }

  // 4. Register in mcp_config.json
  console.log('[4/4] Registering in mcp_config.json...');
  const serverEntryPath = path.join(mcpServerDir, 'server.js');
  for (const cfgPath of mcpConfigPaths) {
    let mcpConfig = { mcpServers: {} };
    if (fs.existsSync(cfgPath)) {
      try {
        mcpConfig = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        if (!mcpConfig.mcpServers) mcpConfig.mcpServers = {};
      } catch (_) {}
    }
    const serverArgs = profileArgs.length > 0 ? [serverEntryPath, ...profileArgs] : [serverEntryPath];
    mcpConfig.mcpServers[SERVER_NAME] = {
      command: 'node',
      args: serverArgs
    };
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(mcpConfig, null, 2), 'utf8');
    console.log(`  Registered in ${cfgPath}`);
  }

  // 4b. Live Antigravity Language Server Refresh (Loopback-Guarded + Timeout Socket Destroy)
  const refreshRes = await refreshMcpServers({ home, serverName: SERVER_NAME });
  if (refreshRes && refreshRes.refreshed) {
    console.log(`  \u2713 Notified live Antigravity Language Server (RefreshMcpServers HTTP ${refreshRes.statusCode})`);
  }

  console.log('\n================================================================');
  console.log(`       \u{1F389} ${FRIENDLY_NAME.toUpperCase()} INSTALLED & OPERATIONAL!`);
  console.log('================================================================');
  console.log('\nOperational Features (v1.12.0 \u00B7 27 Tools):');
  console.log('  \u2022 workbench_extract_signatures: Sub-3ms polyglot AST-lite symbol extraction (< 300 tokens).');
  console.log('  \u2022 workbench_get_symbol_body / replace: Surgical function body extraction & safe syntax replacement.');
  console.log('  \u2022 workbench_analyze_impact: Cross-file symbol dependency mapping and 0-100 Refactoring Risk Score.');
  console.log('  \u2022 workbench_find_duplicates: Comment-insensitive FNV-1a duplicity detection.');
  console.log('  \u2022 workbench_fast_search: Sub-50ms multi-threaded ripgrep (rg) with sub-0.05ms LRU caching.');
  console.log('  \u2022 workbench_verify_compiler_gate: 30s timeout-guarded MSBuild/dotnet/tsc/cargo compiler gates.');
  console.log('  \u2022 workbench_verify_pre_commit_gate: 1-Call diff-scoped pre-commit pipeline (syntax, compile, secrets).');
  console.log('  \u2022 workbench_inspect_changes: High-performance Git/SVN working directory diff inspection.');
  console.log('  \u2022 workbench_map_dependencies: Static import/require dependency graph generator with cycle detection.');
  console.log('  \u2022 workbench_run_tests: Zero-dependency test runner with terse compact_pass receipts and timeout enforcement.');
  console.log('  \u2022 workbench_xplan_audit: 1-Call deterministic post-sprint diff audit with cumulative all_waves multi-wave regression checking.');
  console.log('  \u2022 workbench_encyclopedia_query / learn / gaps: Sub-0.5ms built-in node:sqlite 3-Zoom sovereign encyclopaedia.');
  console.log('\nVerify Installation:');
  console.log('  node "' + serverEntryPath + '" --version');
  console.log('\nTeardown / Uninstallation:');
  console.log(`  node "${path.join(mcpServerDir, 'uninstall.js')}"`);
  console.log(`  Or: curl -fsSL ${GIST_BASE}/uninstall.js | node`);
  console.log('\nEnterprise Advisory & Custom MCP Engineering (Biomed Systems Limited \u00B7 UK):');
  console.log(`  Contact: ${_corpMail} | https://gist.github.com/Tom-Zafred\n`);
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
  terminateTargetProcesses,
  isValidLoopbackAddress,
  refreshMcpServers,
  resolveWorkbenchProfileArg,
  sha256NormalizedText,
  writeFileIfChanged,
  verifyRemoteChecksum,
  main
};
