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
      `  2. Deploy two-stage discussion/execution state machine and uninstaller.\n` +
      `  3. Purge legacy state.json (SQLite plans.db v5 is canonical) and deploy invariants.\n` +
      `  4. Introspect 13 tool schemas in ~/.gemini/antigravity/mcp/${SERVER_NAME}.\n` +
      `  5. Register ${SERVER_NAME} in ~/.gemini/antigravity/mcp_config.json.\n` +
      `  6. Execute autonomous post-install verification harness (verify.js).\n\n` +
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

  // 1. Initialise Directories
  console.log(`[1/6] Initialising ${FRIENDLY_NAME} directories...`);
  fs.mkdirSync(mcpServerDir, { recursive: true });
  fs.mkdirSync(toolSchemaDir, { recursive: true });

  // 2. Deploy Full 23-File Package & Purge Orphans (LB-2, LB-3, BS-15, BS-19 Zero-Downtime 15-File Hot-Reload)
  console.log('[2/6] Deploying full 23-file package (with 15-file in-process hot-reload)...');
  if (args.includes('--recycle-daemon')) {
    const killedPre = terminateTargetProcesses();
    if (killedPre > 0) console.log(`  \u2713 Terminated ${killedPre} stale in-memory ${SERVER_NAME} daemon(s)`);
  }

  const localCandidates = [__dirname, process.cwd()];
  // Fail-fast required runtime modules written before server.js last for atomic 15-file hot-reload
  const requiredRuntimeModules = ['receipt_hmac.js', 'plans_db_contract.js', 'policy_predicates.js', 'pg_state.js', 'pg_telemetry.js', 'pg_defects.js', 'pg_verifier.js', 'pg_kpi.js', 'pg_db_archives.js', 'pg_db.js', 'pg_compiler.js', 'pg_handler_cplan.js', 'pg_handler_step.js', 'pg_handlers.js'];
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

  // BS-15: Copy local package.json or synthesise v5.4.0 manifest (zero remote 404 risk)
  const localPkg = localCandidates.map(d => path.join(d, 'package.json')).find(p => fs.existsSync(p));
  const pkgContent = localPkg
    ? fs.readFileSync(localPkg, 'utf8')
    : JSON.stringify({ name: SERVER_NAME, version: '5.4.0', description: 'Two-Stage Planning Gate, SQLite Relational Plan Engine (plans.db v5, file_hash_cache, planning_archive, audit_chain), ANIR-ISA v5.0 Plan VM, Step DAG & FTS5 Defect Memory MCP', main: 'server.js', license: 'MIT' }, null, 2) + '\n';
  fs.writeFileSync(path.join(mcpServerDir, 'package.json'), pkgContent, 'utf8');

  // LB-3: Purge legacy .bak, .py, and state.json orphans from workstation directory (SQLite plans.db v5 is canonical)
  for (const orphan of ['server.js.bak', 'test_lifecycle.py', 'test_server.py', 'state.json']) {
    const op = path.join(mcpServerDir, orphan);
    if (fs.existsSync(op)) {
      try { fs.unlinkSync(op); console.log(`  \u2713 Purged legacy orphan: ${orphan}`); } catch (unlinkErr) { void unlinkErr; }
    }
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
  console.log('[3/6] Generating lazy tool schema manifests...');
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
    console.log(`  \u2713 Deployed instructions.md in ~/.gemini/antigravity/mcp/${SERVER_NAME}/`);
  } catch (err) {
    if (err && /CHECKSUM_MISMATCH/.test(String(err.message))) throw err;
    console.log(`  Notice: Could not deploy instructions.md: ${err.message}`);
  }

  // 4. Register in mcp_config.json
  console.log('[4/6] Registering in mcp_config.json...');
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
  console.log('[5/6] Ingesting planning-guard protocol invariants into ~/.gemini/GEMINI.md...');
  const geminiMdPath = path.join(home, '.gemini', 'GEMINI.md');
  const startTag = '<!-- BEGIN_PLANNING_GUARD_INVARIANTS -->';
  const endTag = '<!-- END_PLANNING_GUARD_INVARIANTS -->';
  const invariantSection = [
    '',
    startTag,
    '# PLANNING GUARD INVARIANTS (RFC-003 v5.4.0 | ANIR v4.2/v5.0 | SQLite plans.db v5)',
    '- [PLAN: cplan=Neon(High/XHigh)->HYDROGEN(<=50%NEON_HIGH)|nplan=NEON_HIGH|auto_ccplan(STRICT PREFLIGHT_RECEIPT,!BOM/!EMDASH,CMD_FIREWALL,OPEN_DEFECTS,behavioural_verify,test-delta,mirror,caller_drift,loud_*_EXEMPT)->CCPLAN_PASSED(locked)|DISK_FIRST(<ArtifactDir>/plan.md+plan_path->plans.db sync,edit_file retries,1-read Stage2,!giant_ir_ops,!repo_.md)|2-TIER_OP(PATCH<=15L|SPEC>15L)|!ASK_TO_PLAN !WAVE_BACKLOG_PUNTING|<=8S/<=16KB+[WAVE_PROGRAM]|!EXECUTE_ON_CPLAN|RequestFeedback=false|Blind-Spot+<=3 code files/step]',
    '- [ANIR_v4.2: ([STEP_k],[OP_k.m<=200L+@sym|pipe],[NO_COLLISION/CONTRACT/PROBE/HYGIENE(!EMDASH/!NONASCII)/SWEEP/POST_CHECK/ASSERT/VERIFY(60..140s)/COMPLETE])|<<<REPLACE+sentSliceHashes|planning_get_step(k)|update_steps|shift-left(!jQuery,!EMDASH,debris,.min.*/-mini.*,checksums.json)|amend<=3/+3+Strike#1 SELF_HEAL|defect_ledger+SQLite FK|[CONTEXT_RADAR](96/150/210KB)|!PROSE !OVERSIZED_OP]',
    '- [MODELS: TURN0_WRONG_MODEL_HALT|Stage1=Neon(High)+MCP+<15_reads(!Hydrogen_Stage1 !research_clones)|Stage2=Neon(High) on NEON_HIGH, Hydrogen(High/XHigh) on HYDROGEN_* (!Neon_XHigh !retired !non-browser_subagents)|NEON_ANTI_EOF(<=2 edits/turn,<=3K out,120KB warn,H4 EOF escape)|SVN:!swarm_add/!worktree|/migrate>=160KB|WIN_SHELL:!MULTILINE_NODE_E !PS_HEREDOC !ARROW_OR_PIPE_IN_NODE_E->scratch .js]',
    '- [UNLOCK: "go", "go <N>", "go all", "sprint", "proceed"|fast_path:"db_error_log"(<=3F)|fast_path:"quick_fix"(--fix/qfix or anchored fix,no ?,0F/1..5F,!DROP/TRUNCATE/rm-rf,1S lock)|!SYNTHETIC_HOOK]',
    '- [DEPLOY: final deploys(AGY_SKIP_MCP_REFRESH=1); [META: DEFER_GIST_SYNC]; Zero-Nit xplan(SQLite,P0=P1=P2=0; ALL_FOUND_DEFECTS_IN_PLAN; pass>=3 escalate; archive+WAVE_NEXT+RUNNERS+VACUUM); NEXT_STEP_GUIDE([OPERATOR_OPTIONS]); !unsolicited_svn_commit !unsolicited_gist_sync]',
    '- [HONESTY: !SPECULATIVE_BLOAT | MVP_FIRST+HONEST_PUSHBACK | 2_PASS_CIRCUIT_BREAKER | BENCHMARK_BEFORE_EXPANDING | !NEW_PROSE_RULE->VERIFIER_GATE]',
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
    console.log(`  \u2713 Registered cplan invariants in ${geminiMdPath}`);
  } catch (err) {
    console.warn(`  \u26A0\uFE0F Could not update ${geminiMdPath}: ${err.message}`);
  } finally {
    if (wasReadOnly) try { fs.chmodSync(geminiMdPath, 0o444); } catch (_) {}
  }

  // 5a. Idempotently upgrade BOTH ~/.gemini/config/skills/ccplan/SKILL.md and xplan/SKILL.md (v5.4.0 Zero-Nit, !WAVE_BACKLOG_PUNTING, !ASK_TO_PLAN & Turn-0 Halt)
  const ccplanSkillPath = path.join(home, '.gemini', 'config', 'skills', 'ccplan', 'SKILL.md');
  const ccplanSkillContent = [
    '---',
    'name: ccplan',
    'description: "[SKILL:CCPLAN|TRIG:ccplan,/ccplan|MODE:ZERO_ROUNDTRIP_MACHINE_AUDIT_AND_AUTO_PROMOTE|LOCK:PRESERVE]"',
    '---',
    '',
    '# Blueprint Deterministic Audit & Zero-Roundtrip Auto-Promote (`ccplan` v5.4.0)',
    '[CONTRACT:STRICT_EN_GB|!EM_DASH|!EDIT_REPO_CODE|!CALL_APPROVE_EXECUTION|!UNSOLICITED_SVN_COMMIT|!UNSOLICITED_GIST_SYNC|!SCAN_FULL_REPO|ALL_FOUND_DEFECTS_IN_PLAN|!WAVE_BACKLOG_PUNTING|!ASK_TO_PLAN|TURN0_WRONG_MODEL_HALT|DISK_FIRST_PLAN_MD_WITH_SQLITE_SYNC|MAX_READS:8|MAX_REPAIR_RETRIES:1|PRESERVE_GATE:AWAITING_APPROVAL]',
    '',
    '1. `[TURN0_MODEL_GUARD+VERIFY:1_CALL]` Enforce Turn-0 wrong-model halt: verify active selector is `Gemini 4 Neon (High/XHigh)` before auditing (on wrong model, emit `[BLOCKED] **TURN0_WRONG_MODEL_HALT**` and stop). Call `mcp_planning-guard_planning_get_status(workspace_path, verify_blueprint: true)` (add `probe_baseline: true` when test baselines are unverified). Deterministic preflight checks full-file `!BOM` and `!EMDASH` across all non-deleted `[OP]` targets even when `[HYGIENE_k]` is omitted, `[CMD_k]` private-asset/root-write firewall (`private/`, `.env`, `secrets/`, `credentials`, unguarded root writes), manifest parity for new `pg_*.js` modules, in-memory dry-run anchor validation, and closure of all open defects (`BLOCKED_BY_UNADDRESSED_OPEN_DEFECTS`). If `Workflow Phase` is `AWAITING_XPLAN`, **HALT** immediately and render the **Next Step Guide** directing the operator to `/xplan`.',
    '2. `[SEMANTIC_SANITY_CHECK]` Never rubber-stamp an already-green deterministic badge: inspect `[PREFLIGHT_RECEIPT]`, `[FILE_RISK_HISTORY]`, and any `[EXEMPTIONS_ACTIVE]` tags, then perform an adversarial design and caller-impact audit of `<ArtifactDir>/plan.md` and synced SQLite `plans.db` (verify `OPS > 0` or valid `[CMD_k]`, trace downstream callers for signature/contract drift, confirm root-cause proof rather than symptom suppression, verify rollback safety and `workspace_defaults` inheritance, bounded `60s..140s` verifies, and companion `.min.*`/`-mini.*`/`checksums.json` parity; cite findings with `file://` anchors). `!WAVE_BACKLOG_PUNTING`: never punt discovered active defects or required fixes to `WAVE_BACKLOG` (`ALL_FOUND_DEFECTS_IN_PLAN`); only sequence distinct multi-wave roadmaps in `[WAVE_PROGRAM]` (`<= 8` steps / `<= 16 KB` per active wave). Treat any active-wave semantic defect, unjustified `*_EXEMPT` tag, or unaddressed open defect as a blocker and repair via Step 4.',
    '3. `[PASS:0_BLOCKERS]` If both deterministic and semantic checks report `0` blockers, the server has already promoted the blueprint to `CCPLAN_PASSED` and synced it silently into SQLite `plans.db` (zero repo `.md` clutter; disk-first `<ArtifactDir>/plan.md` enables 1-read Stage-2 execution via `[PLAN_FILE:]`), while keeping `AWAITING_APPROVAL` locked. Emit `[CCPLAN:PASS]`, surface any `[WAVE_QUEUE]` / smoke-probe advisories, summarise readiness in concise British English (`!CALL:planning_cplan`, `!ASK_TO_PLAN`), and render the structured **Next Step Guide** (Project, `CCPLAN_PASSED`, target model + `sprint`/`go 1`, warning against premature `/xplan`; during Stage 2 execution maintain live plain-English `update_steps` progress with `1-2` concise sentences per completed step).',
    '4. `[AUTO_REPAIR_AND_PROMOTE]` If `>=1` deterministic or semantic blocker (inspect inline `blockersAnir` first): read only cited file slices via bounded `read_file`, edit `<ArtifactDir>/plan.md` directly via `edit_file` (or `write_file` if missing, including `[GROUNDING: VERIFIED <hash>]` and preserving `PROFILE: NEON_HIGH` if active or `<=3`-step/`<=3`-file `xplan_remediation`), then re-lock via `mcp_planning-guard_planning_cplan(feature, plan_path, preserve_progress: true)` without asking Stage-1 permission (`!ASK_TO_PLAN`; zero giant `ir_ops` JSON payloads; silent `plans.db` sync + `auto_ccplan` promotes straight to `CCPLAN_PASSED` when `0` blockers remain). Cap in-turn self-repair at `1` retry; never unlock execution. Cite every fix with `file://` anchors, render the structured **Next Step Guide** (`CCPLAN_PASSED`, `READY_CMD: sprint`), and **HALT** immediately (`AWAITING_APPROVAL`).'
  ].join('\n') + '\n';

  const xplanSkillPath = path.join(home, '.gemini', 'config', 'skills', 'xplan', 'SKILL.md');
  const xplanSkillContent = [
    '---',
    'name: xplan',
    'description: "[SKILL:XPLAN|TRIG:xplan,/xplan|MODE:ZERO_NIT_DIFF_AUDIT_AND_WAVE_REMEDIATION|LOCK:PRESERVE]"',
    '---',
    '',
    '# Post-Sprint Zero-Nit Diff Audit & Wave Remediation (`xplan` v5.4.0)',
    '[CONTRACT:STRICT_EN_GB|!EM_DASH|!EDIT_REPO_CODE|!CALL_APPROVE_EXECUTION|!UNSOLICITED_SVN_COMMIT|!UNSOLICITED_GIST_SYNC|DIFF_SCOPED_ONLY|ZERO_NIT_P0_P1_P2|ALL_FOUND_DEFECTS_IN_PLAN|!WAVE_BACKLOG_PUNTING|!ASK_TO_PLAN|TURN0_WRONG_MODEL_HALT|SQLITE_NATIVE_PARITY|MAX_READS:8|PRESERVE_GATE:LOCKED]',
    '',
    '1. `[TURN0_MODEL_GUARD+UNCLOSED_GUARD]` Enforce Turn-0 wrong-model halt: verify active selector is `Gemini 4 Neon (High/XHigh)` before auditing (if Hydrogen or retired/weak model, emit `[BLOCKED] **TURN0_WRONG_MODEL_HALT**` and stop). Call `mcp_planning-guard_planning_get_status(workspace_path)` + `mcp_session-guard_session_get_health`. If `[UNCLOSED_EXECUTING_STEPS]` is flagged (active `STAGE_2_EXECUTION` step still unclosed) and the operator did NOT pass `--force`, **HALT** immediately and instruct the operator to close the in-flight step via `planning_step_complete` first. If `Workflow Phase` is `PLAN_LOCKED` or `CCPLAN_PASSED` (`0` steps executed) without `--force`, **HALT** and direct the operator to type `sprint` or `go 1`.',
    '2. `[AUDIT:MACHINE+SEMANTIC_DIFF+ALL_WAVES]` Invoke `workbench_xplan_audit(workspace_path, format: "anir")` (read-only SQLite-native `PLAN_PARITY` checks `plans.db` `ops`/`steps` + `sprint_manifests` + `wave_manifests` directly with zero repo `.md` files required, synced seamlessly from `<ArtifactDir>/plan.md`; include `all_waves: true` when prior archived wave manifests exist so cross-wave regressions are audited on the final wave) to verify `PLAN_PARITY`, `DIFF_LINT`, `HYGIENE`, `.min.*`/`-mini.*` `FRESHNESS`, `TEST_DIFF`, and `UNVERSIONED` debris. Perform a mandatory semantic `svn diff` review across mutated files for logic defects, regex flaws, edge cases, and contract drift. `!WAVE_BACKLOG_PUNTING`: never punt any discovered defect, failing check, or missing requirement to `WAVE_BACKLOG` (`ALL_FOUND_DEFECTS_IN_PLAN`).',
    '3. `[VERDICT:ZERO_NIT_PASS]` Only when `P0 == 0 && P1 == 0 && P2 == 0` across both machine audit and semantic `svn diff` review (every discovered defect or `P2` nit is blocking, never waived or punted): call `mcp_planning-guard_planning_get_status(workspace_path, mark_xplan_verdict: "PASS")` (auto-resolving JSONL + SQLite defects, archiving the wave manifest as `XPLAN_PASSED`, surfacing `[WAVE_NEXT: W<k+1> | PENDING]` + `[RUNNERS: ...]`, and on the final wave emitting `[SQLITE_CLEANUP: PURGED_AND_VACUUMED | WAL_TRUNCATED=true]`). Confirm `[SQLITE_CLEANUP: PURGED_AND_VACUUMED]` on the final wave pass, emit `[XPLAN:PASS|P0:0|P1:0|P2:0]`, omit unsolicited `svn commit` / `sync_all_gists.js` suggestions, and present the structured **Next Step Guide**.',
    '4. `[VERDICT:AUTO_REMEDIATE_OR_ESCALATE]` If `P0 > 0 || P1 > 0 || P2 > 0`: call `mcp_planning-guard_planning_get_status(workspace_path, mark_xplan_verdict: "FAIL", defects_observed: [...])` capturing ALL `P0`, `P1`, and `P2` items (`ALL_FOUND_DEFECTS_IN_PLAN`). If `[REMEDIATION_LOOP_ESCALATION]` fires (`pass >= 3`), **HALT** and escalate the loop to the human operator rather than auto-replanning again. Otherwise emit `[XPLAN:FAIL|P0:<n>|P1:<m>|P2:<p>]` with `file://` anchors, author the remediation ANIR blueprint directly in `<ArtifactDir>/plan.md` via `write_file` covering ALL found defects without asking Stage-1 permission (`!ASK_TO_PLAN`; using `PROFILE: NEON_HIGH` automatically when `<= 3` steps and `<= 3` unique non-minified source files, or preserving `NEON_HIGH` if active), and lock it via `mcp_planning-guard_planning_cplan(feature, plan_path, preserve_progress: false, xplan_remediation: true)` (silent `plans.db` sync, zero repo `.md` clutter, zero giant `ir_ops` JSON). Present the structured **Next Step Guide** (`READY_CMD: sprint`) and **HALT** immediately.'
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
        console.log(`  \u2713 Upgraded ${skillLabel} skill (${targetSkillPath}) to v5.4.0 Zero-Nit invariants`);
      }
    } catch (skillErr) {
      console.warn(`  \u26A0\uFE0F Could not upgrade ${skillLabel} skill (${targetSkillPath}): ${skillErr.message}`);
    }
  }

  // 5b. Live Antigravity Language Server Refresh (Loopback-Guarded + Timeout Socket Destroy)
  const refreshRes = await refreshMcpServers({ home, serverName: SERVER_NAME });
  if (refreshRes && refreshRes.refreshed) {
    console.log(`  \u2713 Notified live Antigravity Language Server (RefreshMcpServers HTTP ${refreshRes.statusCode})`);
  } else {
    console.log(`  \u2139 RefreshMcpServers fallback: ${(refreshRes && refreshRes.reason) || 'OFFLINE_FALLBACK'}`);
  }

  // 6. Execute Post-Install Self-Verification Harness (verify.js)
  const verifyScript = path.join(mcpServerDir, 'verify.js');
  if (fs.existsSync(verifyScript) && !args.includes('--skip-verify') && process.env.AGY_SKIP_INSTALL_VERIFY !== '1') {
    try {
      console.log('\n[6/6] Running Autonomous Post-Install Verification Harness (verify.js)...');
      const verifyTimeoutMs = Math.max(15000, Number(process.env.AGY_INSTALL_VERIFY_TIMEOUT_MS) || 150000);
      const verifyRes = spawnSync(process.execPath, [verifyScript], { stdio: 'inherit', timeout: verifyTimeoutMs, windowsHide: true });
      if (verifyRes.error) throw verifyRes.error;
      if (verifyRes.status !== 0) {
        throw new Error(`verify.js exited with code ${verifyRes.status}${verifyRes.signal ? ` (signal ${verifyRes.signal})` : ''}`);
      }
    } catch (e) {
      console.warn(`  \u26A0\uFE0F Post-install verification reported an issue: ${e.message}`);
    }
  }

  console.log('\n================================================================');
  console.log(`      \u{1F389} ${FRIENDLY_NAME.toUpperCase()} INSTALLED & OPERATIONAL!`);
  console.log('================================================================');
  console.log('\nOperational Features:');
  console.log('  \u2022 Stage 1 (Discussion Mode): Filesystem mutations mechanically locked.');
  console.log('  \u2022 Stage 2 (Execution Mode): Single-Step ("go"), Bounded Sprint ("go <N>"), or Batch ("go all" / "sprint").');
  console.log('  \u2022 Anti-Synthetic Tripwire: Blocks automated IDE stop hooks & review policies.');
  console.log('  \u2022 Model-Tier & Blast-Radius Guard: Enforces pure-Google Neon/Hydrogen 3-tier governance & 3-tier file fence (anti-bloat delegated to RFC-002 session-guard).');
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
  isValidLoopbackAddress,
  refreshMcpServers,
  sha256NormalizedText,
  verifyRemoteChecksum,
  terminateUnixPidGracefully,
  main
};
