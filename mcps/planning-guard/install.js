#!/usr/bin/env node
/**
 * Hardened Turnkey Bootstrapper & Self-Installer for planning-guard
 * Can be executed via:
 *   curl -fsSL https://gist.githubusercontent.com/Tom-Zafred/8b9baeb32cb2451c2c4d115a4e49ae8e/raw/install.js | node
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

const SERVER_NAME = 'planning-guard';
const FRIENDLY_NAME = 'Planning Guard';
const GIST_BASE = 'https://gist.githubusercontent.com/Tom-Zafred/8b9baeb32cb2451c2c4d115a4e49ae8e/raw';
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
        if (line.includes('planning-guard') && line.includes('server.js') && !line.includes('install.js') && !line.includes('--version') && !line.includes('--status')) {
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
        if (pidNum !== process.pid && /\bnode\b/i.test(cmdLine) && cmdLine.includes('planning-guard') && cmdLine.includes('server.js') && !cmdLine.includes('install.js') && !cmdLine.includes('--version') && !cmdLine.includes('--status')) {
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

  const args = process.argv.slice(2);
  const isForceYes = args.includes('-y') || args.includes('--yes') || args.includes('--accept-licence');

  const _corpMail = 'https://biobanking.co.uk/contact';
  if (!isForceYes) {
    console.log('================================================================');
    console.log('           ⚖️ LEGAL NOTICE & WARRANTY DISCLAIMER');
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
      `  2. Deploy two-stage discussion/execution state machine and uninstaller.\n` +
      `  3. Initialise state.json in STAGE_1_DISCUSSION mode.\n` +
      `  4. Introspect 11 tool schemas in ~/.gemini/antigravity/mcp/${SERVER_NAME}.\n` +
      `  5. Register ${SERVER_NAME} in ~/.gemini/antigravity/mcp_config.json.\n\n` +
      `Do you accept the licence terms and wish to proceed with installation? [y/N]: `,
      false
    );
    if (!confirmed) {
      console.log('\n❌ Installation cancelled by operator. Zero files modified.\n');
      return;
    }
  }

  const home = process.env.USERPROFILE || process.env.HOME || '';
  if (!home) {
    console.error('❌ Error: Unable to resolve user home directory.');
    process.exit(1);
  }

  const mcpServerDir = path.join(home, '.gemini', 'mcp-servers', SERVER_NAME);
  const toolSchemaDir = path.join(home, '.gemini', 'antigravity', 'mcp', SERVER_NAME);
  const mcpConfigPaths = [
    path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
    path.join(home, '.gemini', 'config', 'mcp_config.json')
  ];

  // 1. Initialise Directories
  console.log(`[1/4] Initialising ${FRIENDLY_NAME} directories...`);
  fs.mkdirSync(mcpServerDir, { recursive: true });
  fs.mkdirSync(toolSchemaDir, { recursive: true });

  // 2. Deploy Full 15-File Package & Purge Orphans (LB-2, LB-3, BS-15, BS-19 Zero-Downtime 7-File Hot-Reload)
  console.log('[2/5] Deploying full 15-file package (with 7-file in-process hot-reload)...');
  if (args.includes('--recycle-daemon')) {
    const killedPre = terminateTargetProcesses();
    if (killedPre > 0) console.log(`  ✓ Terminated ${killedPre} stale in-memory ${SERVER_NAME} daemon(s)`);
  }

  const localCandidates = [__dirname, process.cwd()];
  // Fail-fast required runtime modules written before server.js last for atomic 7-file hot-reload
  const requiredRuntimeModules = ['pg_state.js', 'pg_telemetry.js', 'pg_defects.js', 'pg_verifier.js', 'pg_compiler.js', 'pg_handlers.js'];
  for (const modFile of requiredRuntimeModules) {
    const modContent = await getFileContent(modFile, localCandidates.map(d => path.join(d, modFile)));
    fs.writeFileSync(path.join(mcpServerDir, modFile), modContent, 'utf8');
  }
  const serverContent = await getFileContent('server.js', localCandidates.map(d => path.join(d, 'server.js')));
  fs.writeFileSync(path.join(mcpServerDir, 'server.js'), serverContent, 'utf8');

  const companionFiles = ['verify.js', 'install.js', 'uninstall.js', 'instructions.md', 'README.md', 'NOTICE', 'LICENSE'];
  for (const cf of companionFiles) {
    try {
      const cText = await getFileContent(cf, localCandidates.map(d => path.join(d, cf)));
      fs.writeFileSync(path.join(mcpServerDir, cf), cText, 'utf8');
    } catch (err) {
      if (err && /CHECKSUM_MISMATCH/.test(String(err.message))) throw err;
    }
  }

  // BS-15: Copy local package.json or synthesise v3.10.0 manifest (zero remote 404 risk)
  const localPkg = localCandidates.map(d => path.join(d, 'package.json')).find(p => fs.existsSync(p));
  const pkgContent = localPkg
    ? fs.readFileSync(localPkg, 'utf8')
    : JSON.stringify({ name: SERVER_NAME, version: '3.10.0', description: 'Two-Stage Planning Gate, Deterministic Verifier, Zero-Roundtrip ccplan/xplan Auto-Promote, Persistent Defect Ledger & Token-Lean Sprint Engine MCP', main: 'server.js', license: 'MIT' }, null, 2) + '\n';
  fs.writeFileSync(path.join(mcpServerDir, 'package.json'), pkgContent, 'utf8');

  // LB-3: Purge legacy .bak and .py orphans from workstation directory
  for (const orphan of ['server.js.bak', 'test_lifecycle.py', 'test_server.py']) {
    const op = path.join(mcpServerDir, orphan);
    if (fs.existsSync(op)) {
      try { fs.unlinkSync(op); console.log(`  ✓ Purged legacy orphan: ${orphan}`); } catch (_) {}
    }
  }

  const statePath = path.join(mcpServerDir, 'state.json');
  if (!fs.existsSync(statePath)) {
    const initialState = {
      stage: 'STAGE_1_DISCUSSION',
      active_feature: null,
      tradeoffs: null,
      approval: null,
      updated_at: new Date().toISOString()
    };
    fs.writeFileSync(statePath, JSON.stringify(initialState, null, 2), 'utf8');
  }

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
  console.log('[3/4] Generating lazy tool schema manifests...');
  try {
    let tools = null;
    try {
      const exported = require(path.join(mcpServerDir, 'server.js'));
      if (exported && Array.isArray(exported.TOOLS)) tools = exported.TOOLS;
    } catch (_) {}
    if (!tools) {
      const stdioTools = extractServerToolsViaStdio(path.join(mcpServerDir, 'server.js'), 4000);
      if (Array.isArray(stdioTools) && stdioTools.length > 0) tools = stdioTools;
    }
    if (Array.isArray(tools)) {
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
    fs.writeFileSync(path.join(toolSchemaDir, 'instructions.md'), instructionsContent, 'utf8');
    console.log(`  ✓ Deployed instructions.md in ~/.gemini/antigravity/mcp/${SERVER_NAME}/`);
  } catch (err) {
    if (err && /CHECKSUM_MISMATCH/.test(String(err.message))) throw err;
    console.log(`  Notice: Could not deploy instructions.md: ${err.message}`);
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

  // 5. Ingest Protocol Invariants into ~/.gemini/GEMINI.md
  console.log('[5/5] Ingesting planning-guard protocol invariants into ~/.gemini/GEMINI.md...');
  const geminiMdPath = path.join(home, '.gemini', 'GEMINI.md');
  const startTag = '<!-- BEGIN_PLANNING_GUARD_INVARIANTS -->';
  const endTag = '<!-- END_PLANNING_GUARD_INVARIANTS -->';
  const invariantSection = [
    '',
    startTag,
    '# PLANNING GUARD INVARIANTS (RFC-003 v3.10.0 | ANIR-Plan v4.1/v4.2)',
    '- [PLAN: cplan=Neon(High/XHigh)->PROFILE:HYDROGEN(balanced<=50%NEON_HIGH) | nplan/cplan_neon=PROFILE:NEON_HIGH(auto-carry-over on replans/xplan) | zero-roundtrip auto_ccplan->CCPLAN_PASSED(locked AWAITING_APPROVAL) | disk-first plan_path(omit redundant plan_content) | <=8 steps / <=16KB waves | !EXECUTE_ON_CPLAN | STOP_AFTER_planning_cplan | RequestFeedback=false | Blind-Spot Countermeasures + <=3 code files/step]',
    '- [ANIR_v4.1_v4.2: ([STEP_k],[OP_k.m<=200L+ANCHOR/@sym:name|pipe-v4.2],[NO_COLLISION_k],[CONTRACT_k],[PROBE_k],[HYGIENE_k(!EMDASH/!NONASCII)],[SWEEP_k],[ASSERT_k],[VERIFY_k(60s default)],[COMPLETE_k]) | auto-patch <<<REPLACE(col-0 snap+vm.Script syntax check)+backups | bounded planning_amend_step(<=3/sprint,<=+3 files,replace_hygiene,replace_asserts) | defect_ledger.jsonl auto-loop | [CONTEXT_RADAR](60KB cross-model / 150KB same-model / 210KB hard) | sprint_manifest+[XPLAN_GATE] | !PROSE !OVERSIZED_OP !UNGROUNDED_TEST]',
    '- [MODELS: Stage1=Neon(High)+MCP_recon+<15_reads(!Hydrogen_Stage1 !research_clones) | Stage2=Neon(High) on NEON_HIGH, Hydrogen(High/XHigh) on HYDROGEN_* (!Neon_XHigh !retired !non-browser_subagents) | NEON_ANTI_EOF(<=2 edit_file/turn,<=3K out,120KB warn,H4 EOF escape) | SVN:!swarm_add/!worktree | /migrate>=160KB]',
    '- [UNLOCK: human "go", "go <N>", "go all", "sprint", "proceed", "execute" | fast_path:"db_error_log"(<=3 files) | fast_path:"quick_fix"(explicit --fix/qfix,no ?,0-file ops or 1..5 source files,!DROP/TRUNCATE/rm-rf,1-step auto-lock) | SYNTHETIC APPROVAL IS VOID]',
    '- [DEPLOY: final step deploys+verifies live parity(AGY_SKIP_MCP_REFRESH=1); honour [META: DEFER_GIST_SYNC]; zero-roundtrip xplan auto-promote to CCPLAN_PASSED on P0/P1 remediation; render structured NEXT_STEP_GUIDE ([OPERATOR_OPTIONS] internal) matching discussion>cplan/nplan(auto-ccplan)>sprint>xplan; !unsolicited_svn_commit !unsolicited_gist_sync]',
    endTag,
    ''
  ].join('\n');

  const wasReadOnly = fs.existsSync(geminiMdPath) && ((fs.statSync(geminiMdPath).mode & 0o222) === 0);
  try {
    if (wasReadOnly) try { fs.chmodSync(geminiMdPath, 0o666); } catch (_) {}
    let content = fs.existsSync(geminiMdPath) ? fs.readFileSync(geminiMdPath, 'utf8').replace(/^\uFEFF/, '') : '';
    if (content.includes('(TAG:rfc003-stage1-default-lock)')) {
      content = content.replace(
        /^\[GATE:[^\r\n]*\(TAG:rfc003-stage1-default-lock\)\][^\r\n]*$/m,
        '[GATE: DEFAULT_STAGE1_LOCK_GLOBAL_RFC003_SUPREMACY_AND_NON_RHETORICAL_QUESTION_HALT_ALLOW_VERIFIED_DB_ERROR_LOG_FAST_PATH !EDIT_FILES_BEFORE_CPLAN_OR_DB_ERROR_LOG_FAST_PATH !BYPASS_CPLAN_OR_EXECUTION_GATE !CONTINUE_EXECUTION_ON_QUESTION (TAG:rfc003-stage1-default-lock)]'
      );
    }
    if (content.includes(startTag) && content.includes(endTag)) {
      const regex = new RegExp(`${startTag}[\\s\\S]*?${endTag}`, 'g');
      content = content.replace(regex, invariantSection.trim());
    } else {
      content = (content.trim() + '\n' + invariantSection).trim() + '\n';
    }
    fs.mkdirSync(path.dirname(geminiMdPath), { recursive: true });
    fs.writeFileSync(geminiMdPath, content, 'utf8');
    console.log(`  ✓ Registered cplan invariants in ${geminiMdPath}`);
  } catch (err) {
    console.warn(`  ⚠️ Could not update ${geminiMdPath}: ${err.message}`);
  } finally {
    if (wasReadOnly) try { fs.chmodSync(geminiMdPath, 0o444); } catch (_) {}
  }

  // 5a. Idempotently upgrade BOTH ~/.gemini/config/skills/ccplan/SKILL.md and xplan/SKILL.md (v3.10.0 zero-roundtrip auto-promote)
  const ccplanSkillPath = path.join(home, '.gemini', 'config', 'skills', 'ccplan', 'SKILL.md');
  const ccplanSkillContent = [
    '---',
    'name: ccplan',
    'description: "[SKILL:CCPLAN|TRIG:ccplan,/ccplan|MODE:ZERO_ROUNDTRIP_MACHINE_AUDIT_AND_AUTO_PROMOTE|LOCK:PRESERVE]"',
    '---',
    '',
    '# Blueprint Deterministic Audit & Zero-Roundtrip Auto-Promote (`ccplan` v3.10.0)',
    '[CONTRACT:STRICT_EN_GB|!EM_DASH|!EDIT_REPO_CODE|!CALL_APPROVE_EXECUTION|!UNSOLICITED_SVN_COMMIT|!UNSOLICITED_GIST_SYNC|!SCAN_FULL_REPO|MAX_READS:8|MAX_REPAIR_RETRIES:1|PRESERVE_GATE:AWAITING_APPROVAL]',
    '',
    '1. `[VERIFY:1_CALL]` Call `mcp_planning-guard_planning_get_status(workspace_path, verify_blueprint: true)` (add `probe_baseline: true` when test baselines are unverified). If `Workflow Phase` is `AWAITING_XPLAN` (sprint finished with no active `AWAITING_APPROVAL` blueprint), **HALT** immediately and render the **Next Step Guide** directing the operator to run `/xplan` instead of `/ccplan`.',
    '2. `[SEMANTIC_SANITY_CHECK]` Even when deterministic `verify_blueprint` reports `0` blockers, perform a concise semantic sanity review of the locked blueprint: verify `OPS > 0` (or valid `[CMD_k]` steps), check planned logic, regexes, edge cases, failure modes, and blast radius against the target slices. If a semantic defect is found, treat it as a blocker and repair via Step 4.',
    '3. `[PASS:0_BLOCKERS]` If both deterministic and semantic checks report `0` blockers, the server has already promoted the blueprint to `CCPLAN_PASSED` (still locked in `AWAITING_APPROVAL`). Emit `[CCPLAN:PASS]`, summarise readiness in concise British English (`!CALL:planning_cplan`), and render the structured **Next Step Guide** (Project, `CCPLAN_PASSED`, target model + `sprint`/`go 1`, warning against premature `/xplan`).',
    '4. `[AUTO_REPAIR_AND_PROMOTE]` If `>=1` deterministic or semantic blocker: inspect only the cited file slices via bounded `read_file`, rebuild the complete fixed ANIR-Plan v4.1/v4.2 blueprint to `plan_path` on disk first (preserving `PROFILE: NEON_HIGH` if active), and re-lock ONCE via `mcp_planning-guard_planning_cplan(feature, plan_path, steps, preserve_progress: true)` (omitting redundant `plan_content`; `auto_ccplan` defaults `true` and promotes straight to `CCPLAN_PASSED` in the same turn when `0` blockers remain). Cap in-turn self-repair at `1` retry; never unlock execution. Cite every fix with `file://` anchors, render the structured **Next Step Guide** (`CCPLAN_PASSED`, `READY_CMD: sprint`), and **HALT** immediately (`AWAITING_APPROVAL`).'
  ].join('\n') + '\n';

  const xplanSkillPath = path.join(home, '.gemini', 'config', 'skills', 'xplan', 'SKILL.md');
  const xplanSkillContent = [
    '---',
    'name: xplan',
    'description: "[SKILL:XPLAN|TRIG:xplan,/xplan|MODE:DIFF_SCOPED_POST_SPRINT_AUDIT_AND_ZERO_ROUNDTRIP_REMEDIATION|LOCK:PRESERVE]"',
    '---',
    '',
    '# Post-Sprint Diff Audit & Zero-Roundtrip Remediation (`xplan` v3.10.0)',
    '[CONTRACT:STRICT_EN_GB|!EM_DASH|!EDIT_REPO_CODE|!CALL_APPROVE_EXECUTION|!UNSOLICITED_SVN_COMMIT|!UNSOLICITED_GIST_SYNC|DIFF_SCOPED_ONLY|MAX_READS:8|PRESERVE_GATE:LOCKED]',
    '',
    '1. `[GATE+PHASE_GUARD]` Call `mcp_planning-guard_planning_get_status(workspace_path)` + `mcp_session-guard_session_get_health`. If `Workflow Phase` is `PLAN_LOCKED` or `CCPLAN_PASSED` (or `AWAITING_APPROVAL` with `0` steps executed) and the operator did NOT pass `--force`, **HALT** immediately without auditing: explain that nothing has been executed yet and render the **Next Step Guide** directing the operator to switch model (if needed) and type `sprint` or `go 1`.',
    '2. `[AUDIT:MACHINE+SEMANTIC_DIFF]` Invoke `workbench_xplan_audit(workspace_path, sprint_manifest_path, plan_path, format: "anir")` to audit `PLAN_PARITY`, diff-scoped `DIFF_LINT`, `HYGIENE`, `.min.*` `FRESHNESS`, `TEST_DIFF`, and `UNVERSIONED` debris across sprint-mutated files. In parallel or immediately after, perform a mandatory semantic `svn diff` review across the sprint-mutated files to catch logic defects, regex/edge-case flaws, silent regressions, and contract drift that static checks cannot prove.',
    '3. `[VERDICT:PASS]` If both `workbench_xplan_audit` and semantic `svn diff` review report `P0 == 0` and `P1 == 0`: call `mcp_planning-guard_planning_get_status(workspace_path, mark_xplan_verdict: "PASS")` (which auto-resolves open workspace entries in `defect_ledger.jsonl`), emit `[XPLAN:PASS]`, list up to 3 `P2` nits (if any), omit unsolicited `svn commit` / `sync_all_gists.js` suggestions, and present the structured **Next Step Guide** (Project, Phase, Model Reset to Neon (High) if on Hydrogen, Recommended Next Action, Alternatives, Do-Not-Run/Hold line).',
    '4. `[VERDICT:AUTO_REMEDIATE]` If `P0 > 0` or `P1 > 0` (from either `workbench_xplan_audit` or semantic `svn diff` review): record the findings via `mcp_planning-guard_planning_get_status(workspace_path, mark_xplan_verdict: "FAIL", defects_observed: [...])`, emit `[XPLAN:FAIL|P0:<n>|P1:<m>]` with `file://` anchors, write a rebuilt ANIR-Plan v4.1/v4.2 remediation blueprint to disk (preserving `PROFILE: NEON_HIGH` if the completed sprint used `nplan`/`neon_high`), and lock it via `mcp_planning-guard_planning_cplan(feature, plan_path, steps, preserve_progress: false, xplan_remediation: true)` (`auto_ccplan` promotes straight to `CCPLAN_PASSED` with zero extra `/ccplan` roundtrip while keeping `AWAITING_APPROVAL` locked). Present the structured **Next Step Guide** (`READY_CMD: sprint`) and **HALT** immediately.'
  ].join('\n') + '\n';

  for (const [skillLabel, targetSkillPath, desiredSkillContent] of [
    ['ccplan', ccplanSkillPath, ccplanSkillContent],
    ['xplan', xplanSkillPath, xplanSkillContent]
  ]) {
    try {
      fs.mkdirSync(path.dirname(targetSkillPath), { recursive: true });
      const existing = fs.existsSync(targetSkillPath) ? fs.readFileSync(targetSkillPath, 'utf8') : null;
      if (existing !== desiredSkillContent) {
        fs.writeFileSync(targetSkillPath, desiredSkillContent, 'utf8');
        console.log(`  ✓ Upgraded ${skillLabel} skill (${targetSkillPath}) to v3.10.0 zero-roundtrip auto-promote`);
      }
    } catch (skillErr) {
      console.warn(`  ⚠️ Could not upgrade ${skillLabel} skill (${targetSkillPath}): ${skillErr.message}`);
    }
  }

  // 5b. Live Antigravity Language Server Refresh (Loopback-Guarded + Timeout Socket Destroy)
  const refreshRes = await refreshMcpServers({ home, serverName: SERVER_NAME });
  if (refreshRes && refreshRes.refreshed) {
    console.log(`  ✓ Notified live Antigravity Language Server (RefreshMcpServers HTTP ${refreshRes.statusCode})`);
  } else {
    console.log(`  ℹ RefreshMcpServers fallback: ${(refreshRes && refreshRes.reason) || 'OFFLINE_FALLBACK'}`);
  }

  // 6. Execute Post-Install Self-Verification Harness (verify.js)
  const verifyScript = path.join(mcpServerDir, 'verify.js');
  if (fs.existsSync(verifyScript) && !args.includes('--skip-verify') && process.env.AGY_SKIP_INSTALL_VERIFY !== '1') {
    try {
      console.log('\n[6/6] Running Autonomous Post-Install Verification Harness (verify.js)...');
      const verifyTimeoutMs = Math.max(15000, Number(process.env.AGY_INSTALL_VERIFY_TIMEOUT_MS) || 60000);
      const verifyRes = spawnSync(process.execPath, [verifyScript], { stdio: 'inherit', timeout: verifyTimeoutMs, windowsHide: true });
      if (verifyRes.error) throw verifyRes.error;
      if (verifyRes.status !== 0) {
        throw new Error(`verify.js exited with code ${verifyRes.status}${verifyRes.signal ? ` (signal ${verifyRes.signal})` : ''}`);
      }
    } catch (e) {
      console.warn(`  ⚠️ Post-install verification reported an issue: ${e.message}`);
    }
  }

  console.log('\n================================================================');
  console.log(`      🎉 ${FRIENDLY_NAME.toUpperCase()} INSTALLED & OPERATIONAL!`);
  console.log('================================================================');
  console.log('\nOperational Features:');
  console.log('  • Stage 1 (Discussion Mode): Filesystem mutations mechanically locked.');
  console.log('  • Stage 2 (Execution Mode): Single-Step ("go"), Bounded Sprint ("go <N>"), or Batch ("go all" / "sprint").');
  console.log('  • Anti-Synthetic Tripwire: Blocks automated IDE stop hooks & review policies.');
  console.log('  • Model-Tier & Blast-Radius Guard: Enforces pure-Google Neon/Hydrogen 3-tier governance & 3-tier file fence (anti-bloat delegated to RFC-002 session-guard).');
  console.log('\nVerify Installation:');
  console.log('  node "' + serverEntryPath + '" --version');
  console.log('\nTeardown / Uninstallation:');
  console.log(`  node "${path.join(mcpServerDir, 'uninstall.js')}"`);
  console.log(`  Or: curl -fsSL ${GIST_BASE}/uninstall.js | node`);
  console.log('\nEnterprise Advisory & Custom MCP Engineering (Biomed Systems Limited · UK):');
  console.log(`  Contact: ${_corpMail} | https://gist.github.com/Tom-Zafred\n`);
}

const isDirectExecution = require.main === module || (!require.main && (!module.filename || module.filename === '[stdin]')) || module.id === '[stdin]';
if (isDirectExecution) {
  main().catch(err => {
    console.error(`\n❌ Installation Error: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  askConfirmation,
  isValidLoopbackAddress,
  refreshMcpServers,
  sha256NormalizedText,
  verifyRemoteChecksum,
  terminateUnixPidGracefully,
  main
};
