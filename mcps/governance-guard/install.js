#!/usr/bin/env node
/**
 * Turnkey Bootstrapper & Self-Installer for governance-guard
 * Can be executed via:
 *   curl -fsSL https://gist.githubusercontent.com/Tom-Zafred/7be8e3efcf9b76d27945eaa3dc44ae49/raw/install.js | node
 * Or:
 *   node install.js
 * 
 * Protocol: Pure Node.js (Zero external npm dependencies)
 * Author: @Tom-Zafred
 * Standard: British English (en-GB)
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const readline = require('node:readline');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const SERVER_NAME = 'governance-guard';
const GIST_BASE = 'https://gist.githubusercontent.com/Tom-Zafred/7be8e3efcf9b76d27945eaa3dc44ae49/raw';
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

function isInteractiveTerminal() {
  if (process.stdin.isTTY) return true;
  if (process.env.AGY_FORCE_CONIN !== '1') return false;
  if (process.platform === 'win32') {
    try {
      const fd = fs.openSync('\\\\.\\CONIN$', 'r');
      fs.closeSync(fd);
      return true;
    } catch (_) {
      return false;
    }
  } else {
    try {
      const fd = fs.openSync('/dev/tty', 'r');
      fs.closeSync(fd);
      return true;
    } catch (_) {
      return false;
    }
  }
}

function askConfirmation(question, defaultYes = false) {
  return new Promise(async (resolve) => {
    const interactive = isInteractiveTerminal();
    while (true) {
      if (!interactive) {
        return resolve(false);
      }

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

      const answer = await new Promise((res) => {
        const rl = readline.createInterface({ input, output: process.stdout });
        rl.question(question, (a) => {
          rl.close();
          cleanup();
          res((a || '').trim().toLowerCase());
        });
      });

      if (answer === 'y' || answer === 'yes') {
        return resolve(true);
      }
      if (answer === 'n' || answer === 'no' || answer === 'q' || answer === 'abort' || answer === 'cancel') {
        return resolve(false);
      }

      console.log("\u26A0\uFE0F Please explicitly type 'y' (or 'yes') to proceed, or 'n' (or 'no') to abort.\n");
    }
  });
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

function resolveGovernanceProfileArg(argv = process.argv.slice(2)) {
  const list = Array.isArray(argv) ? argv : [];
  let profile = '';
  for (let i = 0; i < list.length; i++) {
    const arg = String(list[i] || '');
    if (arg === '--profile') {
      if (i + 1 >= list.length || String(list[i + 1]).startsWith('--')) {
        throw new Error('Missing value for --profile. Expected "full" or "facade".');
      }
      profile = String(list[++i]).trim().toLowerCase();
    } else if (arg.startsWith('--profile=')) {
      profile = arg.slice('--profile='.length).trim().toLowerCase();
    }
  }
  if (!profile) return null;
  if (profile !== 'full' && profile !== 'facade') {
    throw new Error(`Invalid governance profile "${profile}". Expected "full" or "facade".`);
  }
  return profile;
}

async function main() {
  console.log('================================================================');
  console.log('          ANTIGRAVITY GOVERNANCE GUARD (RFC-004)               ');
  console.log('               Turnkey Configuration Wizard                     ');
  console.log('================================================================');
  console.log('Author: Tom Zafred | Research Sponsor: Biomed Systems Limited (UK)');
  console.log('Compliance Standard: British English (en-GB)');
  console.log('================================================================\n');

  const args = process.argv.slice(2);
  const requestedProfile = resolveGovernanceProfileArg(args);
  const profileArgs = requestedProfile === 'facade' ? ['--profile=facade'] : [];
  const isForceYes = args.includes('-y') || args.includes('--yes') || args.includes('--accept-licence') || args.includes('--quiet');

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
    console.log('================================================================');
    console.log('                    \u{1F6E1}\uFE0F REVERSIBILITY GUARANTEE                  ');
    console.log('================================================================');
    console.log('Governance Guard is non-destructive and fully reversible:');
    console.log('  \u2022 All existing configurations are safely backed up before any changes.');
    console.log('  \u2022 You can restore your original files at any time via: /gov 0');
    console.log('================================================================\n');

    const confirmed = await askConfirmation(
      'This operation will:\n' +
      '  1. Initialise Governance Vault directories in ~/.gemini/antigravity/governance.\n' +
      '  2. Deploy core governance engine, server & CLI files in ~/.gemini/mcp-servers/governance-guard.\n' +
      '  3. Introspect lazy tool schema manifests in ~/.gemini/antigravity/mcp/governance-guard.\n' +
      '  4. Register governance-guard in ~/.gemini/antigravity/mcp_config.json.\n' +
      '  5. Configure shell functions (/gov and /gov?) in your shell profiles.\n\n' +
      'Do you accept the licence terms and wish to proceed with installation? [y/N]: ',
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

  const govRoot = path.join(home, '.gemini', 'antigravity', 'governance');
  const mcpServerDir = path.join(home, '.gemini', 'mcp-servers', 'governance-guard');
  const toolSchemaDir = path.join(home, '.gemini', 'antigravity', 'mcp', 'governance-guard');
  const ideToolSchemaDir = path.join(home, '.gemini', 'antigravity-ide', 'mcp', 'governance-guard');
  const toolSchemaDirs = [toolSchemaDir, ideToolSchemaDir];
  const mcpConfigPaths = [
    path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
    path.join(home, '.gemini', 'config', 'mcp_config.json')
  ];
  const skillDir = path.join(home, '.gemini', 'config', 'skills', 'gov');
  const localBinDir = path.join(home, '.local', 'bin');

  // 1. Initialise Directories
  console.log('[1/6] Initialising Governance Vault directories...');
  fs.mkdirSync(path.join(govRoot, 'families', 'enterprise-core'), { recursive: true });
  fs.mkdirSync(path.join(govRoot, 'families', 'commercial-web'), { recursive: true });
  fs.mkdirSync(path.join(govRoot, 'families', 'agentic-platform'), { recursive: true });
  fs.mkdirSync(path.join(govRoot, 'snapshots'), { recursive: true });
  fs.mkdirSync(mcpServerDir, { recursive: true });
  for (const sDir of toolSchemaDirs) fs.mkdirSync(sDir, { recursive: true });
  fs.mkdirSync(skillDir, { recursive: true });
  fs.mkdirSync(localBinDir, { recursive: true });

  // 2. Deploy Engine & Server Files
  console.log('[2/6] Deploying core engine, server & CLI files...');
  const localCandidates = [__dirname, process.cwd()];
  const rethrowChecksumMismatch = (err) => {
    if (err && /CHECKSUM_MISMATCH/.test(String(err.message))) throw err;
    return '';
  };

  const [policyPredicatesContent, engineContent, serverContent, cliContent, uninstallContent, instructionsContent, verifyContent, pkgContent, installContent, readmeContent] = await Promise.all([
    getFileContent('policy_predicates.js', localCandidates.map(d => path.join(d, 'policy_predicates.js'))),
    getFileContent('governance-engine.js', localCandidates.map(d => path.join(d, 'governance-engine.js'))),
    getFileContent('governance-guard.js', [
      ...localCandidates.map(d => path.join(d, 'governance-guard.js')),
      ...localCandidates.map(d => path.join(d, 'server.js'))
    ]),
    getFileContent('governance-cli.js', [
      ...localCandidates.map(d => path.join(d, 'governance-cli.js')),
      ...localCandidates.map(d => path.join(d, 'cli.js'))
    ]),
    getFileContent('uninstall.js', [
      ...localCandidates.map(d => path.join(d, 'uninstall.js'))
    ]).catch(rethrowChecksumMismatch),
    getFileContent('instructions.md', [
      ...localCandidates.map(d => path.join(d, 'instructions.md'))
    ]).catch(rethrowChecksumMismatch),
    getFileContent('verify.js', [
      ...localCandidates.map(d => path.join(d, 'verify.js'))
    ]).catch(rethrowChecksumMismatch),
    getFileContent('package.json', [
      ...localCandidates.map(d => path.join(d, 'package.json'))
    ]).catch(rethrowChecksumMismatch),
    getFileContent('install.js', [
      ...localCandidates.map(d => path.join(d, 'install.js'))
    ]).catch(rethrowChecksumMismatch),
    getFileContent('README.md', [
      ...localCandidates.map(d => path.join(d, 'README.md'))
    ]).catch(rethrowChecksumMismatch)
  ]);

  // Deploy L0 policy_predicates.js and engine strictly before server.js for atomic hot-reload
  fs.writeFileSync(path.join(mcpServerDir, 'policy_predicates.js'), policyPredicatesContent, 'utf8');
  fs.writeFileSync(path.join(mcpServerDir, 'governance-engine.js'), engineContent, 'utf8');
  fs.writeFileSync(path.join(mcpServerDir, 'server.js'), serverContent, 'utf8');
  fs.writeFileSync(path.join(mcpServerDir, 'cli.js'), cliContent, 'utf8');
  if (uninstallContent) {
    fs.writeFileSync(path.join(mcpServerDir, 'uninstall.js'), uninstallContent, 'utf8');
  }
  if (verifyContent) {
    fs.writeFileSync(path.join(mcpServerDir, 'verify.js'), verifyContent, 'utf8');
  }
  if (pkgContent) {
    fs.writeFileSync(path.join(mcpServerDir, 'package.json'), pkgContent, 'utf8');
  }
  if (installContent) {
    fs.writeFileSync(path.join(mcpServerDir, 'install.js'), installContent, 'utf8');
  }
  if (readmeContent) {
    fs.writeFileSync(path.join(mcpServerDir, 'README.md'), readmeContent, 'utf8');
  }
  for (const loc of localCandidates.map(d => path.join(d, 'test', 'engine-test.js'))) {
    if (fs.existsSync(loc)) {
      fs.mkdirSync(path.join(mcpServerDir, 'test'), { recursive: true });
      fs.writeFileSync(path.join(mcpServerDir, 'test', 'engine-test.js'), fs.readFileSync(loc, 'utf8'), 'utf8');
      break;
    }
  }
  if (instructionsContent) {
    for (const sDir of toolSchemaDirs) {
      fs.writeFileSync(path.join(sDir, 'instructions.md'), instructionsContent, 'utf8');
    }
    fs.writeFileSync(path.join(mcpServerDir, 'instructions.md'), instructionsContent, 'utf8');
    console.log('  Deployed instructions.md to Antigravity & Antigravity-IDE schema directories.');
  }

  // 3. Deploy Initial Registry if absent
  const regPath = path.join(govRoot, 'registry.json');
  if (!fs.existsSync(regPath)) {
    console.log('[3/6] Creating initial registry.json...');
    const initialReg = {
      version: '1.0.0',
      lastUpdated: new Date().toISOString(),
      defaultMode: 'machine',
      families: {
        'enterprise-core': {
          name: 'High-Compliance Enterprise Platform',
          description: 'High-compliance enterprise services and transactional repositories (machine ANIR mode)',
          mode: 'machine',
          rulesFile: 'families/enterprise-core/rules.anir',
          workspaces: []
        },
        'commercial-web': {
          name: 'Commercial Web Properties',
          description: 'Public commercial websites and documentation portals (machine ANIR mode)',
          mode: 'machine',
          rulesFile: 'families/commercial-web/rules.anir',
          workspaces: []
        },
        'agentic-platform': {
          name: 'Agentic Engineering Platform',
          description: 'Antigravity workbench, custom MCP servers & platform tools',
          mode: 'machine',
          rulesFile: 'families/agentic-platform/rules.anir',
          workspaces: []
        }
      },
      workspaces: {}
    };
    fs.writeFileSync(regPath, JSON.stringify(initialReg, null, 2), 'utf8');
  } else {
    console.log('[3/6] Existing registry.json found; preserving.');
  }

  // Ensure baseline family rule files exist on disk
  const coreRulesPath = path.join(govRoot, 'families', 'enterprise-core', 'rules.anir');
  if (!fs.existsSync(coreRulesPath)) {
    fs.mkdirSync(path.dirname(coreRulesPath), { recursive: true });
    fs.writeFileSync(coreRulesPath, `# FAMILY: ENTERPRISE-CORE (High-Compliance Enterprise Platform)\n# Mode: Machine-Optimised (ANIR)\n\n[PHASE:BEFORE]\n[AUTH: ATTRIBUTABLE_OPERATOR]\n\n[PHASE:DURING]\n[ARCH: SEPARATION_OF_CONCERNS]\n[UI: VANILLA_JAVASCRIPT !JQUERY]\n[DB: SET_BASED !N1_LOOP]\n[PERF: SUB_MILLISECOND_OPTIMISATION]\n\n[PHASE:AFTER]\n[GATE: VERIFY_ASSERTION]\n[BUILD: SELECTIVE_COMPILATION !RECOMPILE_ALL]\n`, 'utf8');
  }

  const webRulesPath = path.join(govRoot, 'families', 'commercial-web', 'rules.anir');
  if (!fs.existsSync(webRulesPath)) {
    fs.mkdirSync(path.dirname(webRulesPath), { recursive: true });
    fs.writeFileSync(webRulesPath, `# FAMILY: COMMERCIAL-WEB (Commercial Web Properties)\n# Mode: Machine-Optimised (ANIR)\n\n[PHASE:BEFORE]\n[AUTH: ATTRIBUTABLE_OPERATOR]\n\n[PHASE:DURING]\n[ARCH: SEPARATION_OF_CONCERNS]\n[SEO: LIGHTHOUSE_100_METRICS_VALID_JSON_LD_AND_SITEMAP]\n[UI: NATIVE_VANILLA_JS !JQUERY]\n\n[PHASE:AFTER]\n[GATE: VERIFY_ASSERTION]\n`, 'utf8');
  }

  const platformRulesPath = path.join(govRoot, 'families', 'agentic-platform', 'rules.anir');
  if (!fs.existsSync(platformRulesPath)) {
    fs.mkdirSync(path.dirname(platformRulesPath), { recursive: true });
    fs.writeFileSync(platformRulesPath, `# FAMILY: AGENTIC-PLATFORM (Agentic Engineering Platform)\n# Mode: Machine-Optimised (ANIR)\n\n[PHASE:BEFORE]\n[AUTH: ATTRIBUTABLE_OPERATOR]\n\n[PHASE:DURING]\n[ARCH: SEPARATION_OF_CONCERNS]\n[MCP: ZERO_DEPENDENCY_STDIO]\n\n[PHASE:AFTER]\n[GATE: VERIFY_ASSERTION]\n\n[GENERAL: DEVELOPER_FORUM_BREVITY___OBJECTION_PRE_]\n[GENERAL: DUAL_TIER_FORUM_DISCOURSE_PROTOCOL__TO_S]\n`, 'utf8');
  }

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

  // 4. Generate Tool Schema Manifests (Dual-IDE Sync)
  console.log('[4/6] Generating lazy tool schema manifests...');
  try {
    const tools = extractServerToolsViaStdio(path.join(mcpServerDir, 'server.js'), 4000, profileArgs);
    if (Array.isArray(tools) && tools.length > 0) {
      const expectedFiles = new Set(tools.map(t => `${t.name}.json`));
      for (const sDir of toolSchemaDirs) {
        for (const existing of fs.readdirSync(sDir)) {
          if (existing.endsWith('.json') && !expectedFiles.has(existing)) {
            try { fs.unlinkSync(path.join(sDir, existing)); } catch (_) {}
          }
        }
        for (const t of tools) {
          const schemaPath = path.join(sDir, `${t.name}.json`);
          const schemaObj = {
            name: t.name,
            description: t.description,
            parameters: t.inputSchema
          };
          if (t._meta) schemaObj._meta = t._meta;
          fs.writeFileSync(schemaPath, JSON.stringify(schemaObj), 'utf8');
        }
      }
      console.log(`  Generated ${tools.length} tool schemas across ${toolSchemaDirs.length} IDE schema directories.`);
    }
  } catch (err) {
    console.log('  Notice: Tool schemas will be introspected on first launch.');
  }

  // 5. Register in mcp_config.json & Deploy CLI on PATH
  console.log('[5/6] Registering in mcp_config.json & placing wrappers on PATH...');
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
    mcpConfig.mcpServers['governance-guard'] = {
      command: 'node',
      args: serverArgs,
      disabled: false,
      autoApprove: []
    };
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(mcpConfig, null, 2), 'utf8');
    console.log(`  Registered in ${cfgPath}`);
  }

  const cliSourcePath = path.join(mcpServerDir, 'cli.js');

  // Purge any legacy bare 'gov' executables so bare 'gov' triggers nothing
  for (const legacy of ['gov.cmd', 'governance.cmd', 'gov', 'governance']) {
    const p = path.join(localBinDir, legacy);
    if (fs.existsSync(p)) {
      try { fs.unlinkSync(p); } catch (_) {}
    }
  }

  // Configure strict /gov command interface (never bare gov)
  if (process.platform === 'win32') {
    const psProfiles = [
      path.join(home, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'),
      path.join(home, 'Documents', 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1')
    ];
    const funcCode = `\nfunction /gov {\n` +
      `    $cli = "${cliSourcePath}"\n` +
      `    try {\n` +
      `        $pipe = [System.IO.Pipes.NamedPipeClientStream]::new(".", "antigravity-gov", [System.IO.Pipes.PipeDirection]::InOut)\n` +
      `        $pipe.Connect(50)\n` +
      `        $w = [System.IO.StreamWriter]::new($pipe, [System.Text.UTF8Encoding]::new($false))\n` +
      `        $r = [System.IO.StreamReader]::new($pipe, [System.Text.UTF8Encoding]::new($false))\n` +
      `        $payload = @{ args = @($args); cwd = (Get-Location).Path } | ConvertTo-Json -Compress\n` +
      `        $w.WriteLine($payload)\n` +
      `        $w.Flush()\n` +
      `        $respRaw = $r.ReadLine()\n` +
      `        $pipe.Dispose()\n` +
      `        if ($respRaw) {\n` +
      `            $resp = $respRaw | ConvertFrom-Json\n` +
      `            if ($resp.fallback -eq $true) {\n` +
      `                & node "$cli" @args\n` +
      `                return\n` +
      `            }\n` +
      `            if ($resp.stdout) { [Console]::Out.Write($resp.stdout) }\n` +
      `            if ($resp.stderr) { [Console]::Error.Write($resp.stderr) }\n` +
      `            $global:LASTEXITCODE = [int]$resp.exitCode\n` +
      `            return\n` +
      `        }\n` +
      `    } catch {}\n` +
      `    & node "$cli" @args\n` +
      `}\nfunction /gov? {\n    /gov ?\n}\n`;
    for (const pFile of psProfiles) {
      try {
        fs.mkdirSync(path.dirname(pFile), { recursive: true });
        let prof = fs.existsSync(pFile) ? fs.readFileSync(pFile, 'utf8') : '';
        prof = prof.replace(/\r\n/g, '\n');
        prof = prof.replace(/^[ \t]*# Non-blocking \.NET JIT Pre-Warming[^\n]*\n[ \t]*try\s*\{[^\n]*BeginInvoke\(\)[^\n]*\}\s*catch\s*\{\}[ \t]*\n?/gm, '');
        prof = prof.replace(/^[ \t]*function\s+\/gov\?\s*\{[\s\S]*?\n\}[ \t]*\n?/gm, '');
        prof = prof.replace(/^[ \t]*function\s+\/gov\s*\{[\s\S]*?\n\}[ \t]*\n?/gm, '');
        prof = prof.replace(/^[ \t]*function\s+gov\?\s*\{[^}]*\}[ \t]*\n?/gm, '');
        prof = prof.replace(/\n{3,}/g, '\n\n').trim();
        prof = (prof ? prof + '\n' : '') + funcCode.trimStart();
        fs.writeFileSync(pFile, prof, 'utf8');
      } catch (_) {}
    }
    // Configure PowerShell Execution Policy on Windows if constrained (fast registry probe)
    if (process.platform === 'win32') {
      try {
        const { execSync } = require('node:child_process');
        let needsPolicy = true;
        try {
          const regOut = execSync('reg query "HKCU\\Software\\Microsoft\\PowerShell\\1\\ShellIds\\Microsoft.PowerShell" /v ExecutionPolicy', {
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'ignore']
          });
          if (regOut.includes('RemoteSigned') || regOut.includes('Unrestricted') || regOut.includes('Bypass')) {
            needsPolicy = false;
          }
        } catch (_) {}

        if (needsPolicy) {
          const currentPolicy = execSync('powershell -NoProfile -Command "Get-ExecutionPolicy -Scope CurrentUser"', { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] }).trim();
          if (currentPolicy === 'Restricted' || currentPolicy === 'Undefined') {
            execSync('powershell -NoProfile -Command "Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned -Force"', { stdio: 'ignore' });
            console.log('  \u2713 Configured PowerShell CurrentUser execution policy to RemoteSigned.');
          }
        }
      } catch (_) {}
    }
  } else {
    const rcFiles = [path.join(home, '.bashrc'), path.join(home, '.zshrc')];
    const aliasCode = `\nalias /gov='node "${cliSourcePath}"'\nalias /gov?='node "${cliSourcePath}" ?'\n`;
    for (const rc of rcFiles) {
      try {
        if (fs.existsSync(rc)) {
          let content = fs.readFileSync(rc, 'utf8');
          if (!content.includes("alias /gov=")) {
            content += aliasCode;
            fs.writeFileSync(rc, content, 'utf8');
          }
        }
      } catch (_) {}
    }
  }

  // Deploy Antigravity Skill
  const skillContent = `---
name: gov
description: >-
  Triggered directly by typing "/gov" or "/gov?" or when asked to manage enterprise project rules, repository families, pre-commit rule validation, multi-repo synchronisation, or 1-click rollback via governance-guard MCP.
---

# Enterprise Rule Governance Studio (\`/gov\`)
**Author**: \`@Tom-Zafred\` | **Maintained by**: Biomed Systems Ltd (UK)  
**Standard**: British English (\`en-GB\`)

Trigger the interactive governance studio at any time:
\`\`\`text
/gov
\`\`\`
Or with numeric shortcuts and aliases:
\`\`\`text
/gov wizard                     # Wizard: 3-step guided configuration wizard (/gov setup)
/gov 1                          # Status: Inspect workspace & vault integrity (/gov 1 --gate)
/gov 2 [family]                 # Explain: Decompile rules into British English
/gov 3 <path> <family>          # Enrol: Link existing directory to a family (auto-wires Git sentinel)
/gov 4 <path> <family>          # Create Workspace: Initialise new project under a family (/gov cworkspace)
/gov 5 [workspace]              # Rollback: 1-Click nuclear restore
/gov 6 <name> [mode]            # Create Family: Scaffold new governance family (/gov cfamily)
/gov 7 <family> "<rule>"        # Propose Rule: Run pre-commit dual-pass validation gate
/gov 8 [family] <rule|--file>   # Commit Rule: Zero-friction broadcast (Tier 1: Family, Tier 2: --global, Tier 3: --local)
/gov 9 [--yes]                  # Onboard: Auto-discover workspaces & scaffold family tree
/gov 10 [--preview]             # Clean Start: Compile all configs to ANIR (100% reversible)
/gov 11 [family] [index|query]  # Revoke Rule: Delete rule from AST and recompile machine code
/gov 12 [family] [index] "<rule>" # Edit Rule: In-place AST node replacement & recompilation
/gov 13 <family>                # Switch Family: Reassign workspace to another family (/gov switch)
/gov 14                         # Delete Family: Safe interactive deletion of empty families (/gov delfam)
/gov 15 <new-name>              # Rename Family: Rename display title without breaking links (/gov famrename)
/gov 16                         # Heal: Re-establish severed physical hardlink (/gov heal)
/gov 0 [--yes]                  # Uninstall: Complete system teardown & multi-repo rollback
/gov?                           # Interactive Operator Manual & Help
\`\`\`

### Zero-Friction Clean Start & Rule Governance Examples:
\`\`\`text
/gov wizard                          # 3-step guided onboarding & configuration wizard
/gov 10                              # Interactive Clean Start with token ROI scorecard
/gov 10 --preview                    # Non-destructive simulation (calculates ROI, 0 files modified)
/gov 10 --include-aux                # Clean start including auxiliary instructions
/gov 8 Strictly use Pure Vanilla JavaScript
/gov 8 --ttl=14d --tag=sprint-42 Strictly enforce HTTPS on internal endpoints
/gov 8 --diff Strictly enforce HTTPS on internal endpoints
/gov 8 --file docs/Plan_Feature_Teardown.md
/gov 11 enterprise-core 2            # Revoke rule #2 from enterprise-core
/gov 12 enterprise-core 2 "Strictly use Vanilla DOM" # Edit rule #2 in-place
/gov 16                              # Re-establish severed physical hardlink
\`\`\`
`;
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), skillContent, 'utf8');

  // Recycle background daemon if requested
  if (args.includes('--recycle-daemon')) {
    console.log('Recycling background governance-guard daemon...');
    try {
      const pidFile = path.join(govRoot, 'server.pid');
      if (fs.existsSync(pidFile)) {
        const oldPid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
        if (oldPid && oldPid !== process.pid) {
          try { process.kill(oldPid, 'SIGTERM'); } catch (_) {}
          try {
            if (process.platform === 'win32') {
              require('node:child_process').execSync(`taskkill /F /PID ${oldPid}`, { stdio: 'ignore' });
            }
          } catch (_) {}
        }
      }
    } catch (_) {}
  }

  // 5b. Live Antigravity Language Server Refresh (Loopback-Guarded + Timeout Socket Destroy)
  const refreshRes = await refreshMcpServers({ home, serverName: SERVER_NAME });
  if (refreshRes && refreshRes.refreshed) {
    console.log(`  \u2713 Notified live Antigravity Language Server (RefreshMcpServers HTTP ${refreshRes.statusCode})`);
  }

  // 6. Guided Onboarding & Configuration Wizard
  if (!args.includes('--quiet')) {
    console.log('\n[6/6] Launching Configuration Wizard & Environment Verification...');
    try {
      const engine = require(path.join(mcpServerDir, 'governance-engine.js'));
      await engine.runOnboardingWizard({ isForceYes });
    } catch (err) {
      console.log(`\nNotice: Onboarding wizard can be run at any time via: /gov wizard (or /gov 9)\n`);
    }
  } else {
    console.log('\n[6/6] Quiet installation complete. Governance Guard v1.8.0 ready.');
  }
  console.log('Enterprise Advisory & Custom MCP Engineering (Biomed Systems Limited \u00B7 UK):');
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
  resolveGovernanceProfileArg,
  sha256NormalizedText,
  verifyRemoteChecksum,
  main
};
