#!/usr/bin/env node
/**
 * Public Fleet Verification Suite (CI & Local Honesty Gate)
 *
 * Standalone, zero-dependency verification suite shipped in the canonical
 * public repository (https://github.com/Tom-Zafred/antigravity-mcp-fleet).
 * Verifies live stdio MCP tool counts, core profile filtering, static hygiene,
 * documentation honesty, threat model coverage, fixture CSPRNG secret hygiene,
 * 4/4 standalone checksums.json LF-normalised SHA-256 parity & tamper rejection,
 * exact planning-guard export parity, and 3-OS CI workflow matrix coverage.
 *
 * Standard: British English (en-GB) | Pure 7-Bit ASCII | Zero External Dependencies
 * Author: Tom Zafred | Sponsor: Biomed Systems Limited (UK)
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

const ROOT_DIR = path.resolve(__dirname, '..');

const PUBLIC_DOCS_10 = [
  'rfcs/Antigravity_RFC_Autonomous_Developer_Workbench.md',
  'rfcs/Antigravity_RFC_Session_Lifecycle_and_Context_Watchdog.md',
  'rfcs/Antigravity_RFC_Two_Stage_Planning_and_Alignment.md',
  'rfcs/Antigravity_RFC_Enterprise_Rule_Governance_Engine.md',
  'rfcs/Antigravity_Universal_Fleet_Suite.md',
  'mcps/workbench-guard/README.md',
  'mcps/session-guard/README.md',
  'mcps/planning-guard/README.md',
  'mcps/governance-guard/README.md',
  'bundle/README.md'
];

const SERVER_SPECS = [
  {
    name: 'workbench-guard',
    serverRel: 'mcps/workbench-guard/server.js',
    expectedTools: 27,
    coreExpectedTools: 15,
    facadeExpectedTools: 5,
    docRels: ['mcps/workbench-guard/README.md', 'rfcs/Antigravity_RFC_Autonomous_Developer_Workbench.md']
  },
  {
    name: 'session-guard',
    serverRel: 'mcps/session-guard/server.js',
    expectedTools: 7,
    docRels: ['mcps/session-guard/README.md', 'rfcs/Antigravity_RFC_Session_Lifecycle_and_Context_Watchdog.md']
  },
  {
    name: 'planning-guard',
    serverRel: 'mcps/planning-guard/server.js',
    expectedTools: 13,
    docRels: ['mcps/planning-guard/README.md', 'rfcs/Antigravity_RFC_Two_Stage_Planning_and_Alignment.md']
  },
  {
    name: 'governance-guard',
    serverRel: 'mcps/governance-guard/server.js',
    expectedTools: 22,
    facadeExpectedTools: 3,
    docRels: ['mcps/governance-guard/README.md', 'rfcs/Antigravity_RFC_Enterprise_Rule_Governance_Engine.md']
  }
];

const STANDALONE_PACKAGES = [
  {
    name: 'workbench-guard',
    gistId: '770b1de81b74670f778be1375a3322a7',
    localDir: path.join(ROOT_DIR, 'mcps', 'workbench-guard'),
    fileMap: {
      'Antigravity_RFC_Autonomous_Developer_Workbench.md': path.join(ROOT_DIR, 'rfcs', 'Antigravity_RFC_Autonomous_Developer_Workbench.md'),
      'install.js': 'install.js',
      'uninstall.js': 'uninstall.js',
      'server.js': 'server.js',
      'context_telemetry.js': 'context_telemetry.js',
      'receipt_hmac.js': 'receipt_hmac.js',
      'plans_db_contract.js': 'plans_db_contract.js',
      'policy_predicates.js': 'policy_predicates.js',
      'wg_encyclopedia.js': 'wg_encyclopedia.js',
      'wg_xplan_audit.js': 'wg_xplan_audit.js',
      'package.json': 'package.json',
      'instructions.md': 'instructions.md',
      'verify.js': 'verify.js',
      'README.md': 'README.md',
      'NOTICE': 'NOTICE',
      'LICENSE': 'LICENSE',
      'checksums.json': 'checksums.json'
    }
  },
  {
    name: 'session-guard',
    gistId: 'fd61ce85b081e43de5c3d36fb976e5c6',
    localDir: path.join(ROOT_DIR, 'mcps', 'session-guard'),
    fileMap: {
      'Antigravity_RFC_Session_Lifecycle_and_Context_Watchdog.md': path.join(ROOT_DIR, 'rfcs', 'Antigravity_RFC_Session_Lifecycle_and_Context_Watchdog.md'),
      'install.js': 'install.js',
      'uninstall.js': 'uninstall.js',
      'server.js': 'server.js',
      'context_telemetry.js': 'context_telemetry.js',
      'plans_db_contract.js': 'plans_db_contract.js',
      'sg_plans_reader.js': 'sg_plans_reader.js',
      'cockpit.html': 'cockpit.html',
      'verify.js': 'verify.js',
      'package.json': 'package.json',
      'instructions.md': 'instructions.md',
      'README.md': 'README.md',
      'NOTICE': 'NOTICE',
      'LICENSE': 'LICENSE',
      'checksums.json': 'checksums.json'
    }
  },
  {
    name: 'planning-guard',
    gistId: '8b9baeb32cb2451c2c4d115a4e49ae8e',
    localDir: path.join(ROOT_DIR, 'mcps', 'planning-guard'),
    fileMap: {
      'Antigravity_RFC_Two_Stage_Planning_and_Alignment.md': path.join(ROOT_DIR, 'rfcs', 'Antigravity_RFC_Two_Stage_Planning_and_Alignment.md'),
      'install.js': 'install.js',
      'uninstall.js': 'uninstall.js',
      'receipt_hmac.js': 'receipt_hmac.js',
      'plans_db_contract.js': 'plans_db_contract.js',
      'policy_predicates.js': 'policy_predicates.js',
      'pg_db_archives.js': 'pg_db_archives.js',
      'pg_db.js': 'pg_db.js',
      'pg_state.js': 'pg_state.js',
      'pg_telemetry.js': 'pg_telemetry.js',
      'pg_defects.js': 'pg_defects.js',
      'pg_verifier.js': 'pg_verifier.js',
      'pg_kpi.js': 'pg_kpi.js',
      'pg_compiler.js': 'pg_compiler.js',
      'pg_handler_cplan.js': 'pg_handler_cplan.js',
      'pg_handler_step.js': 'pg_handler_step.js',
      'pg_handlers.js': 'pg_handlers.js',
      'server.js': 'server.js',
      'verify.js': 'verify.js',
      'instructions.md': 'instructions.md',
      'package.json': 'package.json',
      'README.md': 'README.md',
      'NOTICE': 'NOTICE',
      'LICENSE': 'LICENSE',
      'checksums.json': 'checksums.json'
    }
  },
  {
    name: 'governance-guard',
    gistId: '7be8e3efcf9b76d27945eaa3dc44ae49',
    localDir: path.join(ROOT_DIR, 'mcps', 'governance-guard'),
    fileMap: {
      'Antigravity_RFC_Enterprise_Rule_Governance_Engine.md': path.join(ROOT_DIR, 'rfcs', 'Antigravity_RFC_Enterprise_Rule_Governance_Engine.md'),
      'install.js': 'install.js',
      'uninstall.js': 'uninstall.js',
      'policy_predicates.js': 'policy_predicates.js',
      'governance-guard.js': 'server.js',
      'governance-engine.js': 'governance-engine.js',
      'governance-cli.js': 'cli.js',
      'verify_all.js': path.join(ROOT_DIR, 'scripts', 'verify_all.js'),
      'verify.js': 'verify.js',
      'package.json': 'package.json',
      'instructions.md': 'instructions.md',
      'README.md': 'README.md',
      'NOTICE': 'NOTICE',
      'LICENSE': 'LICENSE',
      'checksums.json': 'checksums.json'
    }
  }
];

function sha256NormalizedText(text) {
  const normalized = String(text).replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function resolvePackageFile(pkg, localRelOrAbs) {
  return path.isAbsolute(localRelOrAbs) ? localRelOrAbs : path.join(pkg.localDir, localRelOrAbs);
}

function walkJsFiles(dirPath, acc = []) {
  if (!fs.existsSync(dirPath)) return acc;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.svn' || entry.name === '.git') continue;
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      walkJsFiles(full, acc);
    } else if (entry.isFile() && /\.(?:js|mjs|cjs)$/i.test(entry.name)) {
      acc.push(full);
    }
  }
  return acc;
}

function queryToolsViaStdio(serverPath, extraArgs = []) {
  const initReq = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {} }
  });
  const listReq = JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
    params: {}
  });
  const res = spawnSync(process.execPath, [serverPath, ...extraArgs], {
    input: `${initReq}\n${listReq}\n`,
    encoding: 'utf8',
    timeout: 10000,
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, AGY_SKIP_MCP_REFRESH: '1' }
  });
  assert.strictEqual(res.status, 0, `Server exited non-zero (${res.status}): ${serverPath} ${extraArgs.join(' ')}\n${res.stderr || ''}`);
  const lines = String(res.stdout || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed[0] !== '{') continue;
    const msg = JSON.parse(trimmed);
    if (msg && msg.id === 2 && msg.result && Array.isArray(msg.result.tools)) {
      return msg.result.tools;
    }
  }
  throw new Error(`Missing JSON-RPC tools/list response from ${serverPath}`);
}

function docMentionsToolCount(docText, count) {
  const rx = new RegExp(`(?:\`?\\b${count}\\b\`?[\\s-]+(?:tools?|deterministic[,\\s\\w-]+MCP tools|registered tools)|${count}-Tool)`, 'i');
  return rx.test(docText);
}

function getOptionalRootReadmePaths() {
  const present = [];
  const stagedRel = 'public_repo/README.md';
  if (fs.existsSync(path.join(ROOT_DIR, stagedRel))) {
    present.push(stagedRel);
  }
  const rootRel = 'README.md';
  const rootFull = path.join(ROOT_DIR, rootRel);
  if (fs.existsSync(rootFull)) {
    const text = fs.readFileSync(rootFull, 'utf8');
    if (text.includes('Tom-Zafred/antigravity-mcp-fleet')) {
      present.push(rootRel);
    }
  }
  return present;
}

function assertGeminiSchemaCompliance(node, ctxPath) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    node.forEach((el, idx) => assertGeminiSchemaCompliance(el, `${ctxPath}[${idx}]`));
    return;
  }
  if (node.type === 'array') {
    assert.ok(
      node.items && typeof node.items === 'object' && !Array.isArray(node.items),
      `Gemini-API schema violation at ${ctxPath}: type:'array' must define an explicit object items schema`
    );
    assertGeminiSchemaCompliance(node.items, `${ctxPath}.items`);
  }
  if (node.properties && typeof node.properties === 'object') {
    for (const [propName, propSchema] of Object.entries(node.properties)) {
      assertGeminiSchemaCompliance(propSchema, `${ctxPath}.properties.${propName}`);
    }
  }
  if (node.additionalProperties && typeof node.additionalProperties === 'object') {
    assertGeminiSchemaCompliance(node.additionalProperties, `${ctxPath}.additionalProperties`);
  }
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    if (Array.isArray(node[key])) {
      assertGeminiSchemaCompliance(node[key], `${ctxPath}.${key}`);
    }
  }
}

function gate1LiveToolCountsVsDocs() {
  let totalTools = 0;
  let coreCount = 0;
  const facadeCounts = [];
  let schemaToolsChecked = 0;
  for (const spec of SERVER_SPECS) {
    const serverFull = path.join(ROOT_DIR, spec.serverRel);
    const tools = queryToolsViaStdio(serverFull);
    assert.strictEqual(
      tools.length,
      spec.expectedTools,
      `${spec.name} live stdio tools/list returned ${tools.length}, expected ${spec.expectedTools}`
    );
    for (const tool of tools) {
      assertGeminiSchemaCompliance(tool.inputSchema, `${spec.name}.${tool.name}.inputSchema`);
      schemaToolsChecked++;
    }
    totalTools += tools.length;

    if (typeof spec.coreExpectedTools === 'number') {
      const coreTools = queryToolsViaStdio(serverFull, ['--profile=core']);
      assert.strictEqual(
        coreTools.length,
        spec.coreExpectedTools,
        `${spec.name} --profile=core returned ${coreTools.length}, expected ${spec.coreExpectedTools}`
      );
      for (const tool of coreTools) {
        assertGeminiSchemaCompliance(tool.inputSchema, `${spec.name}(core).${tool.name}.inputSchema`);
      }
      coreCount = coreTools.length;
    }

    if (typeof spec.facadeExpectedTools === 'number') {
      const facadeTools = queryToolsViaStdio(serverFull, ['--profile=facade']);
      assert.strictEqual(
        facadeTools.length,
        spec.facadeExpectedTools,
        `${spec.name} --profile=facade returned ${facadeTools.length}, expected ${spec.facadeExpectedTools}`
      );
      for (const tool of facadeTools) {
        assertGeminiSchemaCompliance(tool.inputSchema, `${spec.name}(facade).${tool.name}.inputSchema`);
      }
      facadeCounts.push(`${spec.name}=${facadeTools.length}`);
    }

    for (const docRel of spec.docRels) {
      const text = fs.readFileSync(path.join(ROOT_DIR, docRel), 'utf8');
      assert.ok(
        docMentionsToolCount(text, spec.expectedTools),
        `${docRel} must accurately document ${spec.expectedTools} tools for ${spec.name}`
      );
    }
  }
  assert.strictEqual(totalTools, 69, `Expected 69 total fleet tools (27+7+13+22), got ${totalTools}`);
  for (const fleetRel of ['bundle/README.md', 'rfcs/Antigravity_Universal_Fleet_Suite.md']) {
    const fleetText = fs.readFileSync(path.join(ROOT_DIR, fleetRel), 'utf8');
    assert.ok(
      fleetText.includes('`69`') || /\b69\s+(?:registered|total)\s+tools\b/i.test(fleetText),
      `${fleetRel} must accurately state 69 total tools`
    );
    for (const spec of SERVER_SPECS) {
      assert.ok(
        docMentionsToolCount(fleetText, spec.expectedTools) || fleetText.includes(`\`${spec.expectedTools}\``),
        `${fleetRel} missing accurate count ${spec.expectedTools} for ${spec.name}`
      );
    }
  }
  return `69 live stdio tools (27/7/13/22), workbench-guard --profile=core (${coreCount} tools), --profile=facade (${facadeCounts.join(', ')}), and ${schemaToolsChecked}/69 Gemini-API array-items schemas verified`;
}

function gate2ZeroEvalCalls() {
  const roots = [path.join(ROOT_DIR, 'mcps'), path.join(ROOT_DIR, 'bundle')];
  const hits = [];
  for (const r of roots) {
    for (const filePath of walkJsFiles(r)) {
      const src = fs.readFileSync(filePath, 'utf8');
      if (/\beval\s*\(/.test(src)) {
        hits.push(path.relative(ROOT_DIR, filePath));
      }
    }
  }
  assert.strictEqual(hits.length, 0, `Found prohibited eval() in executable JS: ${hits.join(', ')}`);
  return '0 eval( calls across mcps/ and bundle/ JS files';
}

function gate3ZeroKill9InInstallers() {
  const installerPaths = [
    path.join(ROOT_DIR, 'bundle/install.js'),
    path.join(ROOT_DIR, 'bundle/uninstall.js')
  ];
  const mcpsDir = path.join(ROOT_DIR, 'mcps');
  for (const entry of fs.readdirSync(mcpsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const fname of ['install.js', 'uninstall.js']) {
      const full = path.join(mcpsDir, entry.name, fname);
      if (fs.existsSync(full)) installerPaths.push(full);
    }
  }
  const hits = [];
  for (const filePath of installerPaths) {
    const src = fs.readFileSync(filePath, 'utf8');
    if (src.includes('kill -9')) {
      hits.push(path.relative(ROOT_DIR, filePath));
    }
  }
  assert.strictEqual(hits.length, 0, `Found prohibited kill -9 in installer/uninstaller: ${hits.join(', ')}`);
  return `0 kill -9 calls across ${installerPaths.length} installer/uninstaller scripts`;
}

function gate4ZeroBannedOverclaimPhrases() {
  const docPaths = [...PUBLIC_DOCS_10, ...getOptionalRootReadmePaths()];
  const bannedPatterns = [
    { label: 'unbypassable', rx: /\bun-?bypassable\b/i },
    { label: 'Polyglot AST Scanner', rx: /Polyglot AST Scanner/i },
    { label: 'LLM / AI Search GEO', rx: /LLM\s*\/\s*AI Search GEO/i },
    { label: '16-char HMAC', rx: /16-char HMAC/i }
  ];
  const hits = [];
  for (const rel of docPaths) {
    const text = fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8');
    for (const pat of bannedPatterns) {
      if (pat.rx.test(text)) {
        hits.push(`${rel} matched ${pat.label}`);
      }
    }
  }
  assert.strictEqual(hits.length, 0, `Banned overclaim phrases found: ${hits.join('; ')}`);
  return `0 banned overclaim phrases across ${docPaths.length} public docs`;
}

function gate5ThreatModelPresentInAllPublicDocs() {
  const docPaths = [...PUBLIC_DOCS_10, ...getOptionalRootReadmePaths()];
  const missing = [];
  for (const rel of docPaths) {
    const text = fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8');
    if (!/^#{2,3}\s+Threat Model\b/im.test(text)) {
      missing.push(rel);
    }
  }
  assert.strictEqual(missing.length, 0, `Missing Threat Model section in: ${missing.join(', ')}`);
  return `Threat Model section verified in ${docPaths.length}/${docPaths.length} public docs`;
}

function gate6FixtureSecretHygiene() {
  const fixturePath = path.join(ROOT_DIR, 'tests/adversarial_verification_fixture.mjs');
  assert.ok(fs.existsSync(fixturePath), `Missing tracked fixture at ${fixturePath}`);
  const src = fs.readFileSync(fixturePath, 'utf8');
  assert.strictEqual(
    /secretKey\s*=\s*['"]host-isolated-salt-secret['"]/.test(src),
    false,
    'Fixture must not ship with hardcoded static default secretKey'
  );
  assert.ok(
    src.includes('export const EPHEMERAL_RUNTIME_SECRET') && src.includes('crypto.randomBytes(32)'),
    'Fixture must define EPHEMERAL_RUNTIME_SECRET using 256-bit CSPRNG fallback'
  );
  return '0 hardcoded static secretKey; EPHEMERAL_RUNTIME_SECRET CSPRNG verified in tests/adversarial_verification_fixture.mjs';
}

function gate7StandaloneChecksumsAndTamperRejection() {
  assert.strictEqual(STANDALONE_PACKAGES.length, 4, 'Expected 4 standalone MCP packages');
  for (const pkg of STANDALONE_PACKAGES) {
    const checksumPath = resolvePackageFile(pkg, 'checksums.json');
    assert.ok(fs.existsSync(checksumPath), `Missing checksums.json at ${checksumPath}`);
    const parsed = JSON.parse(fs.readFileSync(checksumPath, 'utf8'));

    assert.strictEqual(parsed.schema, 'agy-gist-checksums-v1', `Invalid schema in ${checksumPath}`);
    assert.strictEqual(parsed.algorithm, 'sha256-lf', `Invalid algorithm in ${checksumPath}`);
    assert.strictEqual(parsed.gistId, pkg.gistId, `Invalid gistId in ${checksumPath}`);

    const expectedFiles = {};
    const remoteKeys = Object.keys(pkg.fileMap).filter((k) => k !== 'checksums.json').sort();
    for (const remoteName of remoteKeys) {
      const fullPath = resolvePackageFile(pkg, pkg.fileMap[remoteName]);
      assert.ok(fs.existsSync(fullPath), `Missing packaged file for ${pkg.name}: ${fullPath}`);
      expectedFiles[remoteName] = sha256NormalizedText(fs.readFileSync(fullPath, 'utf8'));
    }
    assert.deepStrictEqual(parsed.files, expectedFiles, `checksums.json LF-normalised SHA-256 mismatch for ${pkg.name}`);

    const installerPath = path.join(pkg.localDir, 'install.js');
    const installer = require(installerPath);
    assert.strictEqual(typeof installer.sha256NormalizedText, 'function', `${pkg.name} install.js missing sha256NormalizedText export`);
    assert.strictEqual(typeof installer.verifyRemoteChecksum, 'function', `${pkg.name} install.js missing verifyRemoteChecksum export`);

    const targetKey = Object.prototype.hasOwnProperty.call(parsed.files, 'server.js') ? 'server.js' : 'governance-guard.js';
    const targetPath = resolvePackageFile(pkg, pkg.fileMap[targetKey]);
    const content = fs.readFileSync(targetPath, 'utf8');
    const crlfVariant = content.replace(/\r?\n/g, '\r\n');
    const lfVariant = content.replace(/\r\n/g, '\n');

    assert.strictEqual(installer.verifyRemoteChecksum(targetKey, crlfVariant, parsed), true);
    assert.strictEqual(installer.verifyRemoteChecksum(targetKey, lfVariant, parsed), true);
    assert.throws(
      () => installer.verifyRemoteChecksum(targetKey, `${lfVariant}\n// tamper`, parsed),
      /CHECKSUM_MISMATCH/
    );
  }
  return '4/4 checksums.json LF-normalised SHA-256 parity and 1-byte tamper CHECKSUM_MISMATCH rejection verified';
}

function gate8PlanningGuardExact112Exports() {
  const pgServer = require(path.join(ROOT_DIR, 'mcps/planning-guard/server.js'));
  const exportCount = Object.keys(pgServer).length;
  assert.strictEqual(exportCount, 112, `Expected exact 112 exports in mcps/planning-guard/server.js, got ${exportCount}`);
  return 'Exact 112 exports verified in mcps/planning-guard/server.js';
}
const gate8PlanningGuardExact103Exports = gate8PlanningGuardExact112Exports;

function gate9CiWorkflowMatrixCheck() {
  const candidates = ['.github/workflows/ci.yml', 'public_repo/ci.yml'];
  const present = candidates.filter((rel) => fs.existsSync(path.join(ROOT_DIR, rel)));
  if (present.length === 0) {
    return 'Skipped (no CI workflow file present yet)';
  }
  for (const rel of present) {
    const yml = fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8');
    const requiredTokens = [
      'ubuntu-latest',
      'macos-latest',
      'windows-latest',
      'scripts/verify_public_fleet.js',
      'tests/adversarial_verification_fixture.mjs',
      'mcps/workbench-guard/verify.js',
      'mcps/session-guard/verify.js',
      'mcps/planning-guard/verify.js',
      'mcps/governance-guard/verify.js',
      'AGY_GOVERNANCE_SYNC_MODE',
      '--profile=core'
    ];
    for (const token of requiredTokens) {
      assert.ok(yml.includes(token), `CI workflow ${rel} missing required token: ${token}`);
    }
  }
  return `3-OS CI workflow matrix verified (${present.join(', ')})`;
}

function gate10NonTtyConinGuardParity() {
  const requiredGuardedFiles = [
    'mcps/workbench-guard/install.js',
    'mcps/workbench-guard/uninstall.js',
    'mcps/session-guard/install.js',
    'mcps/session-guard/uninstall.js',
    'mcps/planning-guard/install.js',
    'mcps/planning-guard/uninstall.js',
    'mcps/governance-guard/install.js',
    'mcps/governance-guard/uninstall.js',
    'mcps/governance-guard/cli.js',
    'mcps/governance-guard/governance-engine.js',
    'bundle/install.js',
    'bundle/uninstall.js'
  ];

  for (const rel of requiredGuardedFiles) {
    const full = path.join(ROOT_DIR, rel);
    assert.ok(fs.existsSync(full), `Missing expected CONIN$/tty target script: ${rel}`);
    const src = fs.readFileSync(full, 'utf8');
    assert.ok(
      src.includes("process.env.AGY_FORCE_CONIN !== '1'"),
      `${rel} must guard non-TTY console fallback with process.env.AGY_FORCE_CONIN !== '1'`
    );
  }

  const scanRoots = [
    path.join(ROOT_DIR, 'mcps'),
    path.join(ROOT_DIR, 'bundle'),
    path.join(ROOT_DIR, 'scripts')
  ];
  const unguarded = [];
  let guardedSites = 0;

  for (const root of scanRoots) {
    for (const filePath of walkJsFiles(root)) {
      const rel = path.relative(ROOT_DIR, filePath).replace(/\\/g, '/');
      const base = path.basename(filePath);
      if (base === 'verify.js' || rel === 'scripts/verify_public_fleet.js') continue;
      const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();
        if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
        if (line.includes('CONIN$') || line.includes('/dev/tty')) {
          let foundGuard = false;
          const windowStart = Math.max(0, i - 16);
          for (let j = i; j >= windowStart; j--) {
            if (lines[j].includes('AGY_FORCE_CONIN')) {
              foundGuard = true;
              break;
            }
            if (j < i && /^(?:async\s+)?function\b/.test(lines[j])) {
              break;
            }
          }
          if (!foundGuard) {
            unguarded.push(`${rel}:${i + 1}`);
          } else {
            guardedSites++;
          }
        }
      }
    }
  }

  assert.strictEqual(
    unguarded.length,
    0,
    `Found unguarded non-TTY CONIN$/dev/tty reference(s): ${unguarded.join(', ')}`
  );

  const bundleUninstallSrc = fs.readFileSync(path.join(ROOT_DIR, 'bundle/uninstall.js'), 'utf8');
  assert.ok(
    bundleUninstallSrc.includes('terminal: Boolean(inputSource.isTTY)') || bundleUninstallSrc.includes('terminal: inputSource.isTTY'),
    'bundle/uninstall.js createTerminalReader must not hardcode terminal: true on non-TTY stdin'
  );

  return `${requiredGuardedFiles.length}/${requiredGuardedFiles.length} fleet/bundle files and ${guardedSites} console device site(s) guarded by AGY_FORCE_CONIN`;
}

function isLowerCasePathExpr(expr) {
  return /\.toLowerCase\s*\(|(?:^|[^A-Za-z0-9_$])(?:absKey|[A-Za-z0-9_$]+(?:Key|Lower))(?:\b|$)/.test(expr);
}

function hasWin32PlatformGuard(lines, lineIdx) {
  const win32Rx = /process\.platform\s*===\s*['"]win32['"]/;
  if (win32Rx.test(lines[lineIdx])) return true;
  const windowStart = Math.max(0, lineIdx - 16);
  for (let j = lineIdx - 1; j >= windowStart; j--) {
    const prev = lines[j];
    if (/^(?:async\s+)?function\b/.test(prev) || /\}\s*else\b/.test(prev)) break;
    if (win32Rx.test(prev)) return true;
  }
  return false;
}

function extractPathRelativeArgs(line, startIdx) {
  let depth = 1;
  let quote = null;
  let commaIdx = -1;
  let endCommaOrParen = -1;
  for (let k = startIdx; k < line.length; k++) {
    const ch = line[k];
    if (quote !== null) {
      if (ch === '\\') {
        k++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '/' && line[k + 1] === '/') break;
    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) {
        if (commaIdx === -1) return null;
        if (endCommaOrParen === -1) endCommaOrParen = k;
        return [
          line.slice(startIdx, commaIdx).trim(),
          line.slice(commaIdx + 1, endCommaOrParen).trim()
        ];
      }
    } else if (ch === ',' && depth === 1) {
      if (commaIdx === -1) {
        commaIdx = k;
      } else if (endCommaOrParen === -1) {
        endCommaOrParen = k;
      }
    }
  }
  return null;
}

function findMixedCasePathRelativeViolations(lines) {
  const hits = [];
  const token = 'path.relative(';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
    if (!line.includes(token)) continue;
    let quote = null;
    for (let pos = 0; pos < line.length; pos++) {
      const ch = line[pos];
      if (quote !== null) {
        if (ch === '\\') {
          pos++;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch;
        continue;
      }
      if (ch === '/' && line[pos + 1] === '/') break;
      if (line.startsWith(token, pos) && (pos === 0 || !/[A-Za-z0-9_$.]/.test(line[pos - 1]))) {
        const args = extractPathRelativeArgs(line, pos + token.length);
        if (args && args[0] && args[1]) {
          const leftLower = isLowerCasePathExpr(args[0]);
          const rightLower = isLowerCasePathExpr(args[1]);
          if (leftLower !== rightLower && !hasWin32PlatformGuard(lines, i)) {
            hits.push({ line: i + 1, arg1: args[0], arg2: args[1] });
          }
        }
      }
    }
  }
  return hits;
}

function gate11PosixRelativeCaseParity() {
  const scanRoots = [
    path.join(ROOT_DIR, 'mcps'),
    path.join(ROOT_DIR, 'bundle'),
    path.join(ROOT_DIR, 'scripts')
  ];
  const violations = [];
  let scannedFiles = 0;

  for (const root of scanRoots) {
    for (const filePath of walkJsFiles(root)) {
      const rel = path.relative(ROOT_DIR, filePath).replace(/\\/g, '/');
      const base = path.basename(filePath);
      if (base === 'verify.js' || rel === 'scripts/verify_public_fleet.js') continue;
      scannedFiles++;
      const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
      for (const hit of findMixedCasePathRelativeViolations(lines)) {
        violations.push(`${rel}:${hit.line} (${hit.arg1}, ${hit.arg2})`);
      }
    }
  }

  assert.strictEqual(
    violations.length,
    0,
    `Found mixed-case path.relative() outside win32 guard: ${violations.join(', ')}`
  );

  const candidates = ['.github/workflows/ci.yml', 'public_repo/ci.yml'];
  const present = candidates.filter((rel) => fs.existsSync(path.join(ROOT_DIR, rel)));
  for (const rel of present) {
    const yml = fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8');
    assert.ok(/\bci-preflight\b/.test(yml), `CI workflow ${rel} must trigger on ci-preflight branch`);
  }

  const ciNote = present.length > 0 ? `; ci-preflight verified in ${present.join(', ')}` : '';
  return `POSIX path.relative() case parity verified across ${scannedFiles} file(s)${ciNote}`;
}

function runPublicFleetVerification() {
  const gates = [
    ['Gate 1 (Live MCP Tool Counts, Core & Facade Profiles)', gate1LiveToolCountsVsDocs],
    ['Gate 2 (Zero eval() in Executable JS)', gate2ZeroEvalCalls],
    ['Gate 3 (Zero kill -9 in Installers)', gate3ZeroKill9InInstallers],
    ['Gate 4 (Zero Banned Overclaim Phrases)', gate4ZeroBannedOverclaimPhrases],
    ['Gate 5 (Threat Model in All Public Docs)', gate5ThreatModelPresentInAllPublicDocs],
    ['Gate 6 (Fixture Ephemeral CSPRNG Secret Hygiene)', gate6FixtureSecretHygiene],
    ['Gate 7 (4/4 Checksums & 1-Byte Tamper Rejection)', gate7StandaloneChecksumsAndTamperRejection],
    ['Gate 8 (Exact 112 Planning-Guard Exports)', gate8PlanningGuardExact112Exports],
    ['Gate 9 (3-OS CI Workflow Matrix)', gate9CiWorkflowMatrixCheck],
    ['Gate 10 (Non-TTY CONIN$ Guard Parity)', gate10NonTtyConinGuardParity],
    ['Gate 11 (POSIX path.relative Case Parity & ci-preflight)', gate11PosixRelativeCaseParity]
  ];

  console.log('================================================================');
  console.log('         PUBLIC FLEET HONESTY & CHECKSUM VERIFIER (CI)          ');
  console.log('================================================================\n');

  let passed = 0;
  for (const [label, fn] of gates) {
    const summary = fn();
    passed++;
    console.log(`  [PASS] ${label}: ${summary}`);
  }

  console.log('\n================================================================');
  console.log(`PUBLIC VERIFIER SUMMARY: ${passed}/${gates.length} GATES PASSED`);
  console.log('================================================================');
}

function refreshStandaloneChecksums() {
  let updated = 0;
  for (const pkg of STANDALONE_PACKAGES) {
    const checksumPath = resolvePackageFile(pkg, 'checksums.json');
    const files = {};
    const remoteKeys = Object.keys(pkg.fileMap).filter((k) => k !== 'checksums.json').sort();
    for (const remoteName of remoteKeys) {
      const fullPath = resolvePackageFile(pkg, pkg.fileMap[remoteName]);
      assert.ok(fs.existsSync(fullPath), `Missing packaged file for ${pkg.name}: ${fullPath}`);
      files[remoteName] = sha256NormalizedText(fs.readFileSync(fullPath, 'utf8'));
    }
    const payload = {
      schema: 'agy-gist-checksums-v1',
      algorithm: 'sha256-lf',
      gistId: pkg.gistId,
      files
    };
    const nextText = JSON.stringify(payload, null, 2) + '\n';
    const prevText = fs.existsSync(checksumPath) ? fs.readFileSync(checksumPath, 'utf8').replace(/\r\n/g, '\n') : '';
    if (nextText !== prevText) {
      fs.writeFileSync(checksumPath, nextText, 'utf8');
      updated++;
    }
  }
  console.log(`[CHECKSUMS_REFRESH|PACKAGES:${STANDALONE_PACKAGES.length}|UPDATED:${updated}]`);
  return { total: STANDALONE_PACKAGES.length, updated };
}

if (require.main === module) {
  if (process.argv.includes('--refresh-checksums')) {
    refreshStandaloneChecksums();
  }
  runPublicFleetVerification();
}

module.exports = {
  runPublicFleetVerification,
  refreshStandaloneChecksums,
  sha256NormalizedText,
  findMixedCasePathRelativeViolations,
  gate1LiveToolCountsVsDocs,
  gate2ZeroEvalCalls,
  gate3ZeroKill9InInstallers,
  gate4ZeroBannedOverclaimPhrases,
  gate5ThreatModelPresentInAllPublicDocs,
  gate6FixtureSecretHygiene,
  gate7StandaloneChecksumsAndTamperRejection,
  gate8PlanningGuardExact112Exports,
  gate8PlanningGuardExact103Exports,
  gate9CiWorkflowMatrixCheck,
  gate10NonTtyConinGuardParity,
  gate11PosixRelativeCaseParity
};
