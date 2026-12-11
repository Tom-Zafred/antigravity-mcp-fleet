#!/usr/bin/env node
/**
 * Standalone Zero-Dependency Verification Harness for RFC-003 (planning-guard v5.3.0)
 * Author: Tom Zafred (Biomed Systems Limited)
 * Standard: British English (en-GB) | Pure 7-Bit ASCII Output
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');
const http = require('node:http');
const cp = require('node:child_process');

const ISOLATED_PG_HOME = !process.env.PLANNING_GUARD_HOME_DIR
  ? path.join(os.tmpdir(), `pg_verify_home_${process.pid}_${Date.now()}`)
  : null;
if (ISOLATED_PG_HOME) {
  process.env.PLANNING_GUARD_HOME_DIR = ISOLATED_PG_HOME;
  process.on('exit', () => {
    try {
      if (fs.existsSync(ISOLATED_PG_HOME)) fs.rmSync(ISOLATED_PG_HOME, { recursive: true, force: true });
    } catch (cleanupErr) { void cleanupErr; }
  });
}

function getIsolatedPgHome(fallbackHome = '') {
  if (process.env.PLANNING_GUARD_HOME_DIR && String(process.env.PLANNING_GUARD_HOME_DIR).trim()) {
    return path.resolve(String(process.env.PLANNING_GUARD_HOME_DIR).trim());
  }
  const h = fallbackHome || process.env.USERPROFILE || process.env.HOME || '';
  return path.join(h, '.gemini', 'antigravity', 'planning-guard');
}

const ISOLATED_PLANS_DB = !process.env.PLANNING_GUARD_PLANS_DB
  ? path.join(os.tmpdir(), `pg_verify_plans_${process.pid}_${Date.now()}.db`)
  : null;
if (ISOLATED_PLANS_DB) {
  process.env.PLANNING_GUARD_PLANS_DB = ISOLATED_PLANS_DB;
  process.on('exit', () => {
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        if (fs.existsSync(ISOLATED_PLANS_DB + suffix)) fs.rmSync(ISOLATED_PLANS_DB + suffix, { force: true });
      } catch (cleanupErr) { void cleanupErr; }
    }
  });
}

console.log('================================================================================');
console.log('        STANDALONE VERIFICATION HARNESS: RFC-003 planning-guard v5.3.0          ');
console.log('================================================================================\n');

const SERVER_PATH = path.join(__dirname, 'server.js');
const RUNTIME_FILES = ['pg_state.js', 'pg_telemetry.js', 'pg_defects.js', 'pg_verifier.js', 'pg_db.js', 'pg_compiler.js', 'pg_handlers.js', 'server.js'];
function readAllRuntimeSources() {
  return RUNTIME_FILES.map(f => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n');
}
const gateFilterSet = (() => {
  const out = new Set();
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] || '');
    let rawVal = null;
    if (arg === '--gate' && i + 1 < argv.length) {
      rawVal = String(argv[++i] || '');
    } else if (arg.startsWith('--gate=')) {
      rawVal = arg.slice(7);
    }
    if (!rawVal) continue;
    for (const tok of rawVal.split(',')) {
      const clean = tok.trim();
      if (!clean) continue;
      const m = clean.match(/^(?:1\.)?(\d+)$/);
      if (m) out.add(parseInt(m[1], 10));
      out.add(clean.toLowerCase());
    }
  }
  return out.size > 0 ? out : null;
})();
let gateIndexCounter = 0;
let _mockTxAgeSeq = 0;
const _mockTxAgeBaseMs = Date.now() - 120000;
function writeAgedTxSync(txPath, content, enc = 'utf8') {
  fs.writeFileSync(txPath, content, enc);
  const t = new Date(_mockTxAgeBaseMs + (++_mockTxAgeSeq) * 10);
  fs.utimesSync(txPath, t, t);
}

function shouldRunGate(gateName) {
  gateIndexCounter++;
  if (!gateFilterSet) return true;
  if (gateFilterSet.has(gateIndexCounter)) return true;
  const numM = String(gateName || '').match(/^1\.(\d+)\b/);
  if (numM && gateFilterSet.has(parseInt(numM[1], 10))) return true;
  if (gateFilterSet.has(String(gateName || '').toLowerCase())) return true;
  return false;
}

let passed = 0;
let total = 0;
const results = [];

function runGate(name, fn) {
  if (!shouldRunGate(name)) return;
  total++;
  const start = Date.now();
  try {
    fn();
    const elapsed = Date.now() - start;
    results.push({ name, status: 'PASSED', elapsed, error: null });
    console.log(`  [Gate ${total}] ${name}... PASSED [OK] (${elapsed}ms)`);
    passed++;
  } catch (err) {
    const elapsed = Date.now() - start;
    results.push({ name, status: 'FAILED', elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${name}... FAILED [ERR] (${elapsed}ms): ${err.message}`);
  }
}

// Gate 1: Syntax Validation (All 8 Flat Runtime Modules)
runGate('1.1 Zero-Syntax-Error Node.js Compilation', () => {
  const vmMod = require('node:vm');
  for (const relFile of RUNTIME_FILES) {
    const fullPath = path.join(__dirname, relFile);
    const src = fs.readFileSync(fullPath, 'utf8').replace(/^#![^\r\n]*/, '');
    new vmMod.Script(src, { filename: fullPath });
  }
});

// Gate 2: Server Version & Tool Manifest Count
runGate('1.2 Server Metadata (v5.3.0) & 13-Tool Manifest Parity', () => {
  const serverContent = fs.readFileSync(SERVER_PATH, 'utf8');
  const allContent = readAllRuntimeSources();
  assert.ok(serverContent.includes("SERVER_VERSION = '5.3.0'"), 'Expected SERVER_VERSION = 5.3.0 in server.js');
  assert.ok(!allContent.includes('PROMO_CUTOFF_MS'), 'Obsolete PROMO_CUTOFF_MS must be removed from runtime modules');
  assert.ok(allContent.includes('BLOAT_THRESHOLD_BYTES = 350 * 1024'), 'Flat BLOAT_THRESHOLD_BYTES = 350 KB must exist in runtime modules');
  assert.ok(allContent.includes('STAGE_1_DISCUSSION'), 'Expected STAGE_1_DISCUSSION state logic in runtime modules');
  const toolMatches = serverContent.match(/name:\s*['"]planning_[a-z_]+['"]/g) || [];
  assert.strictEqual(toolMatches.length, 13, `Expected 13 tools in TOOLS manifest, found ${toolMatches.length}`);
  const toolsMatch = serverContent.match(/const TOOLS = (\[[\s\S]*?\n\]);/);
  assert.ok(toolsMatch, 'Expected self-contained const TOOLS = [...] literal in server.js');
  const initReq = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } });
  const listReq = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const res = cp.spawnSync(process.execPath, [SERVER_PATH], {
    input: `${initReq}\n${listReq}\n`,
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, AGY_SKIP_MCP_REFRESH: '1' }
  });
  assert.strictEqual(res.status, 0, `Expected stdio tools/list process exit 0, got ${res.status}: ${res.stderr}`);
  assert.ok(!String(res.stderr || '').includes('ExperimentalWarning'), `stdio tools/list must emit zero ExperimentalWarning on stderr (got: ${res.stderr})`);
  let parsedTools = null;
  for (const rawLine of String(res.stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line[0] !== '{') continue;
    const msg = JSON.parse(line);
    if (msg && msg.id === 2 && msg.result && Array.isArray(msg.result.tools)) {
      parsedTools = msg.result.tools;
      break;
    }
  }
  assert.ok(Array.isArray(parsedTools), 'Expected JSON-RPC tools/list array from planning-guard server.js');
  assert.strictEqual(parsedTools.length, 13, 'stdio tools/list must yield all 13 tools');
  const cplanTool = parsedTools.find(t => t.name === 'planning_cplan');
  assert.ok(cplanTool && cplanTool.inputSchema && cplanTool.inputSchema.properties && cplanTool.inputSchema.properties.executor_profile && Array.isArray(cplanTool.inputSchema.properties.executor_profile.enum) && cplanTool.inputSchema.properties.executor_profile.enum.includes('neon_high'), 'planning_cplan executor_profile enum must include neon_high');
  const stepFailTool = parsedTools.find(t => t.name === 'planning_step_fail');
  assert.ok(stepFailTool && stepFailTool.inputSchema && stepFailTool.inputSchema.properties && stepFailTool.inputSchema.properties.transcript_path, 'planning_step_fail schema must declare transcript_path');
  const eagerNames = parsedTools.filter(t => t._meta && t._meta['antigravity/alwaysLoad'] === true).map(t => t.name);
  assert.deepStrictEqual(eagerNames, ['planning_get_status', 'planning_cplan', 'planning_approve_execution', 'planning_step_complete']);
  const low = allContent.toLowerCase();
  const mailSchemeRx = new RegExp('\\b' + ['mail', 'to:'].join(''), 'i');
  assert.strictEqual(mailSchemeRx.test(low), false, 'Public runtime modules must contain zero mail-scheme leaks');
  assert.strictEqual(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/.test(low), false, 'Public runtime modules must contain zero email leaks');
});

// Gate 3: Anti-Synthetic Review Tripwire Invariant
runGate('1.3 Anti-Synthetic Review Tripwire Invariant', () => {
  const SYNTHETIC_HOOK_REGEX = /\b(?:auto-approved|review\s+policy|stop\s+hook|system(?:_message)?|automated|synthetic|undefined|policy|hook)\b/i;
  assert.strictEqual(SYNTHETIC_HOOK_REGEX.test('auto-approved by review policy'), true);
  assert.strictEqual(SYNTHETIC_HOOK_REGEX.test('stop hook returned exit 0'), true);
  assert.strictEqual(SYNTHETIC_HOOK_REGEX.test('system_message auto-confirmed'), true);
  assert.strictEqual(SYNTHETIC_HOOK_REGEX.test('go'), false);
  assert.strictEqual(SYNTHETIC_HOOK_REGEX.test('proceed all'), false);
  assert.strictEqual(SYNTHETIC_HOOK_REGEX.test('execute'), false);
});

// Gate 4: Autonomous Operator Delegation Linter
runGate('1.4 Autonomous Operator Delegation Linter Integrity', () => {
  const DELEGATION_PATTERNS = [
    /\b(?:please\s+run|now\s+execute|you\s+should\s+run|you\s+can\s+run|kindly\s+run)\b/i,
    /\b(?:in\s+(?:powershell|terminal|cmd|pwsh|bash)[,\s]+(?:run|execute))\b/i
  ];

  const badPhrase1 = 'Please run `npm test` in your terminal';
  const badPhrase2 = 'Now execute the following command: svn commit';
  const goodPhrase = 'The agent autonomously compiled the release binary.';

  assert.ok(DELEGATION_PATTERNS.some(p => p.test(badPhrase1)), 'Must flag operator run instruction');
  assert.ok(DELEGATION_PATTERNS.some(p => p.test(badPhrase2)), 'Now execute directive must be flagged');
  assert.ok(!DELEGATION_PATTERNS.some(p => p.test(goodPhrase)), 'Clean agent execution statement must pass');
});

// Gate 5: In-Memory Write-Through Cache & Lease Expiration Logic (Behavioural)
runGate('1.5 In-Memory Write-Through Cache & Active Lease Safety', () => {
  const osMod = require('node:os');
  const cryptoMod = require('node:crypto');
  const srv = require(SERVER_PATH);
  const leaseWs = fs.mkdtempSync(path.join(osMod.tmpdir(), 'pg_gate15_'));
  const wsHash = cryptoMod.createHash('sha256').update(leaseWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const stateFile = path.join(getIsolatedPgHome(home), 'workspaces', `workspace-${wsHash}.json`);
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const expiredIso = new Date(Date.now() - (2 * 60 * 60 * 1000 + 60000)).toISOString();
    fs.writeFileSync(stateFile, JSON.stringify({
      stage: 'STAGE_2_EXECUTION',
      workflow_phase: 'EXECUTING',
      workspace_root: leaseWs,
      allowed_steps: 3,
      execution_mode: 'BATCH_EXECUTION',
      approval: { approved_at: expiredIso, approved_by: 'go all' },
      updated_at: expiredIso
    }, null, 2), 'utf8');

    const statusRes = srv.handleToolCall('planning_get_status', { workspace_path: leaseWs });
    assert.ok(statusRes && !statusRes.isError, 'planning_get_status must succeed when resetting expired lease');
    assert.ok(statusRes.content[0].text.includes('STAGE_1_DISCUSSION'), 'Expired Stage 2 lease must auto-reset to STAGE_1_DISCUSSION');

    const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.strictEqual(persisted.stage, 'STAGE_1_DISCUSSION', 'Persisted stage must reset to STAGE_1_DISCUSSION');
    assert.strictEqual(persisted.allowed_steps, 0, 'Persisted allowed_steps must reset to 0');
    assert.ok(Boolean(persisted.lease_expired_at), 'Persisted state must stamp lease_expired_at');

    const cachedStatus = srv.handleToolCall('planning_get_status', { workspace_path: leaseWs });
    assert.ok(cachedStatus && !cachedStatus.isError && cachedStatus.content[0].text.includes('STAGE_1_DISCUSSION'), 'Write-through cache must preserve reset state');
  } finally {
    if (fs.existsSync(leaseWs)) fs.rmSync(leaseWs, { recursive: true, force: true });
    if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile);
  }
});

// Gate 6: Physical Execution Gate Blocking (Behavioural)
runGate('1.6 Physical Safe-Write-File Blocking Invariant', () => {
  const osMod = require('node:os');
  const cryptoMod = require('node:crypto');
  const srv = require(SERVER_PATH);
  const s1Ws = fs.mkdtempSync(path.join(osMod.tmpdir(), 'pg_gate16_'));
  const wsHash = cryptoMod.createHash('sha256').update(s1Ws.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const stateFile = path.join(getIsolatedPgHome(home), 'workspaces', `workspace-${wsHash}.json`);
  const blockedTarget = path.join(s1Ws, 'blocked_stage1.js');
  try {
    const res = srv.handleToolCall('planning_safe_write_file', {
      target_file: blockedTarget,
      content: 'const shouldNotWrite = true;\n',
      workspace_path: s1Ws
    });
    assert.ok(res && res.isError === true, 'planning_safe_write_file must fail closed in Stage 1');
    assert.ok(res.content[0].text.includes('BLOCKED_BY_DISCUSSION_MODE'), 'Must return BLOCKED_BY_DISCUSSION_MODE');
    assert.strictEqual(fs.existsSync(blockedTarget), false, 'Stage 1 lock must prevent any disk write');
  } finally {
    if (fs.existsSync(s1Ws)) fs.rmSync(s1Ws, { recursive: true, force: true });
    if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile);
  }
});

// Gate 7: CLI Flag Engine (--version)
runGate('1.7 CLI Flag Engine (--version Exit 0)', () => {
  const verRes = cp.spawnSync(process.execPath, [SERVER_PATH, '--version'], { encoding: 'utf8', windowsHide: true });
  assert.strictEqual(verRes.status, 0, `Expected --version exit 0, got ${verRes.status}`);
  assert.ok(!String(verRes.stderr || '').includes('ExperimentalWarning'), `--version must emit zero ExperimentalWarning on stderr (got: ${verRes.stderr})`);
  const out = String(verRes.stdout || '').trim();
  assert.strictEqual(out, 'planning-guard v5.3.0', `Expected 'planning-guard v5.3.0', got '${out}'`);
});

// Gate 8: Bounded Sprint Engine & Idiot-Proof Command Coercion
runGate('1.8 Bounded Sprint Engine (go <N> / sprint) & Idiot-Proof Coercion', () => {
  const srv = require(SERVER_PATH);
  assert.strictEqual(srv.normaliseConfirmationCommand('  "Go 3 steps!" ').toLowerCase(), 'go 3 steps');
  assert.strictEqual(srv.normaliseConfirmationCommand('`go!`'), 'go');
  assert.strictEqual(srv.normaliseStepNumber('Step 4'), 4);
  assert.deepStrictEqual(srv.normaliseStepsArray('1. First\n2. Second'), ['First', 'Second']);
});

// Gate 9: 3-Tier Blast-Radius Fence & System/VCS Path Guard (Behavioural)
runGate('1.9 3-Tier Blast-Radius Fence & System/VCS Path Guard', () => {
  const osMod = require('node:os');
  const cryptoMod = require('node:crypto');
  const srv = require(SERVER_PATH);
  const fenceWs = fs.mkdtempSync(path.join(osMod.tmpdir(), 'pg_gate19_'));
  const wsHash = cryptoMod.createHash('sha256').update(fenceWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const stateFile = path.join(getIsolatedPgHome(home), 'workspaces', `workspace-${wsHash}.json`);
  const planPath = path.join(fenceWs, 'plan.md');
  const transcriptPath = path.join(fenceWs, 'tr.jsonl');
  const outsideFile = path.join(osMod.tmpdir(), `pg_gate19_outside_${Date.now()}.js`);
  try {
    fs.writeFileSync(path.join(fenceWs, 'inscope.js'), 'const ok = 1;\n', 'utf8');
    fs.writeFileSync(planPath, [
      '# Fence Test',
      '## Blind-Spot / Edge-Case Countermeasures',
      '* Verify VCS path and out-of-workspace safe write barriers.',
      '1. **Step 1: Update inscope.js** [WAITING APPROVAL]',
      '   * `[OP_1.1: EDIT inscope.js #L1-L1]`'
    ].join('\n'), 'utf8');
    fs.writeFileSync(transcriptPath, JSON.stringify({
      source: 'USER_EXPLICIT',
      content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).'
    }) + '\n', 'utf8');

    const cplanRes = srv.handleToolCall('planning_cplan', {
      feature: 'Gate 1.9 Fence Test',
      plan_path: planPath,
      steps: ['Update inscope.js (inscope.js)'],
      workspace_path: fenceWs,
      transcript_path: transcriptPath
    });
    assert.ok(cplanRes && !cplanRes.isError, 'planning_cplan must succeed for fence sandbox');

    fs.appendFileSync(transcriptPath, JSON.stringify({
      source: 'USER_EXPLICIT',
      content: 'The user changed setting `Model Selection` from Gemini 4 Neon (High) to Gemini 4 Hydrogen (XHigh).'
    }) + '\n', 'utf8');
    const unlockRes = srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'go all',
      workspace_path: fenceWs,
      transcript_path: transcriptPath,
      bypass_compaction_barrier: true
    });
    assert.ok(unlockRes && !unlockRes.isError, 'planning_approve_execution must unlock Stage 2');

    const vcsBlocked = srv.handleToolCall('planning_safe_write_file', {
      target_file: path.join(fenceWs, '.svn', 'entries'),
      content: 'corrupted',
      workspace_path: fenceWs
    });
    assert.ok(vcsBlocked && vcsBlocked.isError === true, 'Safe write must block .svn metadata paths');
    assert.ok(vcsBlocked.content[0].text.includes('BLOCKED_BY_SYSTEM_PATH_GUARD'), 'Must return BLOCKED_BY_SYSTEM_PATH_GUARD');

    const outBlocked = srv.handleToolCall('planning_safe_write_file', {
      target_file: outsideFile,
      content: 'escape',
      workspace_path: fenceWs
    });
    assert.ok(outBlocked && outBlocked.isError === true, 'Safe write must block out-of-workspace paths');
    assert.ok(outBlocked.content[0].text.includes('BLOCKED_BY_SAFE_WRITE_FENCE'), 'Must return BLOCKED_BY_SAFE_WRITE_FENCE');
    assert.strictEqual(fs.existsSync(outsideFile), false, 'Out-of-workspace file must not be created');
  } finally {
    if (fs.existsSync(outsideFile)) fs.unlinkSync(outsideFile);
    if (fs.existsSync(fenceWs)) fs.rmSync(fenceWs, { recursive: true, force: true });
    if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile);
  }
});

// Gate 10: Anti-Placebo Gate, RFC-002 Decoupling & Nonce Fast-Path (Behavioural)
runGate('1.10 Anti-Placebo Gate, RFC-002 Decoupling & 0ms Nonce Fast-Path', () => {
  const osMod = require('node:os');
  const cryptoMod = require('node:crypto');
  const srv = require(SERVER_PATH);
  const content = readAllRuntimeSources();
  assert.ok(!content.includes('HEALTH_STATUS_FILE'), 'RFC-003 v3.1.0 must decouple HEALTH_STATUS_FILE from planning-guard');
  assert.ok(!content.includes('BLOCKED_BY_CONTEXT_BLOAT_BARRIER'), 'RFC-003 v3.1.0 must remove legacy BLOCKED_BY_CONTEXT_BLOAT_BARRIER');
  assert.ok(!content.includes('MID-SPRINT COMPACTION CIRCUIT BREAKER TRIGGERED'), 'RFC-003 v3.1.0 must remove legacy Mid-Sprint Compaction Breaker');
  assert.ok(content.includes('stat.mtimeMs < (planCreatedAtMs - 1000)'), 'Must include 0ms mtimeMs Nonce Fast-Path');

  const placeboWs = fs.mkdtempSync(path.join(osMod.tmpdir(), 'pg_gate110_'));
  const wsHash = cryptoMod.createHash('sha256').update(placeboWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const stateFile = path.join(getIsolatedPgHome(home), 'workspaces', `workspace-${wsHash}.json`);
  const planPath = path.join(placeboWs, 'plan.md');
  const transcriptPath = path.join(placeboWs, 'tr.jsonl');
  try {
    fs.writeFileSync(planPath, [
      '# Placebo Test',
      '## Blind-Spot / Edge-Case Countermeasures',
      '* Verify placebo summary and unchanged tree gates.',
      '1. **Step 1: Verify config** [WAITING APPROVAL]'
    ].join('\n'), 'utf8');
    fs.writeFileSync(transcriptPath, JSON.stringify({
      source: 'USER_EXPLICIT',
      content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).'
    }) + '\n', 'utf8');

    const cplanRes = srv.handleToolCall('planning_cplan', {
      feature: 'Gate 1.10 Placebo Test',
      plan_path: planPath,
      steps: ['Verify config'],
      workspace_path: placeboWs,
      transcript_path: transcriptPath
    });
    assert.ok(cplanRes && !cplanRes.isError, 'planning_cplan must succeed for placebo sandbox');

    fs.appendFileSync(transcriptPath, JSON.stringify({
      source: 'USER_EXPLICIT',
      content: 'The user changed setting `Model Selection` from Gemini 4 Neon (High) to Gemini 4 Hydrogen (XHigh).'
    }) + '\n', 'utf8');
    const unlockRes = srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'go all',
      workspace_path: placeboWs,
      transcript_path: transcriptPath,
      bypass_compaction_barrier: true
    });
    assert.ok(unlockRes && !unlockRes.isError, 'planning_approve_execution must unlock Stage 2');

    const placeboSummary = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'TODO: finish this later',
      workspace_path: placeboWs,
      transcript_path: transcriptPath
    });
    assert.ok(placeboSummary && placeboSummary.isError === true, 'Placebo summary must fail');
    assert.ok(placeboSummary.content[0].text.includes('BLOCKED_BY_UNVERIFIED_STEP_COMPLETION'), 'Must return BLOCKED_BY_UNVERIFIED_STEP_COMPLETION');

    const unchangedTree = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Completed configuration verification cleanly',
      verify_tree_change: true,
      skip_delta_check: true,
      workspace_path: placeboWs,
      transcript_path: transcriptPath
    });
    assert.ok(unchangedTree && unchangedTree.isError === true, 'Unchanged tree with verify_tree_change:true must fail');
    assert.ok(unchangedTree.content[0].text.includes('BLOCKED_BY_PLACEBO_STEP_GATE'), 'Must return BLOCKED_BY_PLACEBO_STEP_GATE');
  } finally {
    if (fs.existsSync(placeboWs)) fs.rmSync(placeboWs, { recursive: true, force: true });
    if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile);
  }
});

// Gate 11: Live Workstation 15-File Deployment Parity, GEMINI.md Freshness & Zero Orphans (LB-3, LB-5, BS-06)
runGate('1.11 Live Workstation 15-File Parity, GEMINI.md Invariants & Zero Orphans', () => {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const wsDir = path.join(home, '.gemini', 'mcp-servers', 'planning-guard');
  const shouldVerifyLiveHost =
    !(process.env.PG_SKIP_LIVE_DAEMON === '1' || process.argv.includes('--pre-deploy')) &&
    (path.resolve(__dirname) === path.resolve(wsDir) || process.env.VERIFY_LIVE_WORKSTATION === '1');
  if (fs.existsSync(wsDir)) {
    for (const f of ['server.js', 'verify.js', 'package.json', 'install.js', 'uninstall.js', 'instructions.md', 'README.md', 'NOTICE', 'LICENSE']) {
      assert.ok(fs.existsSync(path.join(wsDir, f)), `Missing ${f} in ${wsDir}`);
    }
    if (shouldVerifyLiveHost) {
      for (const mf of ['pg_state.js', 'pg_telemetry.js', 'pg_defects.js', 'pg_verifier.js', 'pg_db.js', 'pg_compiler.js', 'pg_handlers.js']) {
        assert.ok(fs.existsSync(path.join(wsDir, mf)), `Missing required runtime module ${mf} in ${wsDir}`);
      }
    }
    for (const orphan of ['server.js.bak', 'test_lifecycle.py', 'test_server.py']) {
      assert.ok(!fs.existsSync(path.join(wsDir, orphan)), `Legacy orphan ${orphan} still present in ${wsDir}`);
    }
  }
  const instSrc11 = fs.readFileSync(path.join(__dirname, 'install.js'), 'utf8');
  const invStartMark11 = instSrc11.indexOf('const startTag =');
  const invJoinMark11 = invStartMark11 >= 0 ? instSrc11.indexOf('].join(', invStartMark11) : -1;
  assert.ok(invStartMark11 >= 0 && invJoinMark11 > invStartMark11, 'install.js must define marker-wrapped invariantSection');
  const invSlice11 = instSrc11.slice(invStartMark11, invJoinMark11);
  const invBracket11 = invSlice11.indexOf('const invariantSection = [');
  assert.ok(invBracket11 >= 0, 'install.js must define invariantSection array');
  const rawInvArr = invSlice11.slice(invBracket11 + 'const invariantSection = ['.length)
    .replace(/\bstartTag\b/g, "'<!-- BEGIN_PLANNING_GUARD_INVARIANTS -->'")
    .replace(/\bendTag\b/g, "'<!-- END_PLANNING_GUARD_INVARIANTS -->'");
  const invLines11 = [];
  for (const lm of rawInvArr.matchAll(/^\s*\x27((?:\\\x27|[^\x27])*)\x27\s*,?\s*$/gm)) {
    invLines11.push(lm[1].replace(/\\\x27/g, "'"));
  }
  const invWrappedText11 = invLines11.join('\n').trim();
  assert.ok(
    invWrappedText11.startsWith('<!-- BEGIN_PLANNING_GUARD_INVARIANTS -->') &&
    invWrappedText11.endsWith('<!-- END_PLANNING_GUARD_INVARIANTS -->') &&
    invWrappedText11.length < 2100,
    `Full marker-wrapped GEMINI.md invariants block must stay <2100 chars (got ${invWrappedText11.length})`
  );
  const geminiMdPath = path.join(home, '.gemini', 'GEMINI.md');
  if (fs.existsSync(geminiMdPath)) {
    const gContent = fs.readFileSync(geminiMdPath, 'utf8');
    assert.ok((gContent.includes('Blind-Spot / Edge-Case Countermeasures') || gContent.includes('Blind-Spot Countermeasures') || gContent.includes('Blind-Spot+<=3 code files/step')) && gContent.includes('"go <N>"'), 'GEMINI.md must contain PF-1 & Bounded Sprint invariants');
    if (shouldVerifyLiveHost) {
      assert.ok(gContent.includes('RFC-003 v5.3.0') && gContent.includes('Neon') && (gContent.includes('HYDROGEN_XHIGH') || gContent.includes('Hydrogen')), 'GEMINI.md must reflect RFC-003 v5.3.0 Neon/Hydrogen invariants');
      const liveWrapM = gContent.match(/<!-- BEGIN_PLANNING_GUARD_INVARIANTS -->[\s\S]*?<!-- END_PLANNING_GUARD_INVARIANTS -->/);
      assert.ok(liveWrapM && liveWrapM[0].length < 2100, `Live GEMINI.md marker-wrapped invariants must stay <2100 chars (got ${liveWrapM ? liveWrapM[0].length : 0})`);
    }
  }
});

// Gate 12: Zero Stale In-Memory Daemon Audit (LB-2, BS-16)
runGate('1.12 Live Workstation Daemon Freshness Audit', () => {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const wsDir = path.join(home, '.gemini', 'mcp-servers', 'planning-guard');
  const shouldVerifyLiveHost =
    !(process.env.PG_SKIP_LIVE_DAEMON === '1' || process.argv.includes('--pre-deploy')) &&
    (path.resolve(__dirname) === path.resolve(wsDir) || process.env.VERIFY_LIVE_WORKSTATION === '1');
  if (!shouldVerifyLiveHost) return;
  const wsServer = path.join(wsDir, 'server.js');
  if (fs.existsSync(wsServer)) {
    const wsContent = fs.readFileSync(wsServer, 'utf8');
    assert.ok(wsContent.includes("SERVER_VERSION = '5.3.0'"), 'Installed workstation server.js must be v5.3.0');
  }
});

// Gate 13: Cold-Start IDE Binary CWD Escape (LB-4) (Behavioural)
runGate('1.13 Cold-Start IDE Binary Directory Escape (LB-4)', () => {
  const osMod = require('node:os');
  const cryptoMod = require('node:crypto');
  const pgState = require('./pg_state');
  assert.strictEqual(pgState.isIdeBinaryDirectory('C:\\Program Files\\Antigravity'), true, 'Program Files must classify as IDE binary directory');
  assert.strictEqual(pgState.isIdeBinaryDirectory(__dirname), false, 'Repo directory must not classify as IDE binary directory');

  const tmpBase = fs.mkdtempSync(path.join(osMod.tmpdir(), 'pg_gate113_'));
  const fakeIdeDir = path.join(tmpBase, 'AppData', 'Local', 'Programs', 'MockAntigravity');
  const realTargetWs = path.join(tmpBase, 'real_ws');
  const wsHash = cryptoMod.createHash('sha256').update(realTargetWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const stateFile = path.join(getIsolatedPgHome(home), 'workspaces', `workspace-${wsHash}.json`);
  try {
    fs.mkdirSync(fakeIdeDir, { recursive: true });
    fs.mkdirSync(realTargetWs, { recursive: true });
    const escapeRes = cp.spawnSync(
      process.execPath,
      [
        '-e',
        'const srv = require(process.env.PG_SERVER); console.log(srv.handleToolCall("planning_get_status", {}).content[0].text);'
      ],
      {
        cwd: fakeIdeDir,
        encoding: 'utf8',
        windowsHide: true,
        env: {
          ...process.env,
          PG_SERVER: SERVER_PATH,
          ANTIGRAVITY_WORKSPACE: realTargetWs,
          AGY_SKIP_MCP_REFRESH: '1'
        }
      }
    );
    assert.strictEqual(escapeRes.status, 0, `LB-4 probe subprocess must exit 0: ${escapeRes.stderr}`);
    assert.ok(escapeRes.stdout.includes(realTargetWs), 'planning_get_status must escape IDE binary CWD to real workspace');
    assert.ok(!escapeRes.stdout.includes(fakeIdeDir), 'planning_get_status must never bind state to IDE binary directory');
  } finally {
    if (fs.existsSync(tmpBase)) fs.rmSync(tmpBase, { recursive: true, force: true });
    if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile);
  }
});

// Gate 14: Pre-Flight Blueprint & Blind-Spot Rejection Gate (PF-1) & Batch Completion (OPT-2) (Behavioural)
runGate('1.14 Autonomous Pre-Flight Plan Audit (PF-1) & Multi-Step Batching (OPT-2)', () => {
  const osMod = require('node:os');
  const cryptoMod = require('node:crypto');
  const srv = require(SERVER_PATH);
  const pfWs = fs.mkdtempSync(path.join(osMod.tmpdir(), 'pg_gate114_'));
  const wsHash = cryptoMod.createHash('sha256').update(pfWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const stateFile = path.join(getIsolatedPgHome(home), 'workspaces', `workspace-${wsHash}.json`);
  const planNoBs = path.join(pfWs, 'plan_no_bs.md');
  const plan4Files = path.join(pfWs, 'plan_4files.md');
  const transcriptPath = path.join(pfWs, 'tr.jsonl');
  try {
    fs.writeFileSync(transcriptPath, JSON.stringify({
      source: 'USER_EXPLICIT',
      content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).'
    }) + '\n', 'utf8');
    const scopePadding = '- Scope detail line validating blueprint audit enforcement for standalone modules.\n'.repeat(6);
    fs.writeFileSync(planNoBs, `# Plan Without Audit Section\n${scopePadding}1. **Step 1: Update**\n`, 'utf8');
    const missingBsRes = srv.handleToolCall('planning_cplan', {
      feature: 'Missing Blind-Spot Test',
      plan_path: planNoBs,
      steps: ['Update app.js'],
      workspace_path: pfWs,
      transcript_path: transcriptPath
    });
    assert.ok(missingBsRes && missingBsRes.isError === true, 'planning_cplan must reject blueprint missing Blind-Spot section');
    assert.ok(missingBsRes.content[0].text.includes('BLOCKED_BY_PREFLIGHT_PLAN_AUDIT'), 'Must return BLOCKED_BY_PREFLIGHT_PLAN_AUDIT');

    fs.writeFileSync(plan4Files, [
      '# Oversized Step Plan',
      '## Blind-Spot / Edge-Case Countermeasures',
      '* Countermeasure 1: enforce step sizing.'
    ].join('\n'), 'utf8');
    const sizingRes = srv.handleToolCall('planning_cplan', {
      feature: 'Oversized Step Test',
      plan_path: plan4Files,
      steps: ['Edit a.js, b.js, c.js, d.js cleanly'],
      workspace_path: pfWs,
      transcript_path: transcriptPath
    });
    assert.ok(sizingRes && sizingRes.isError === true, 'planning_cplan must reject >3 code files in one step');
    assert.ok(sizingRes.content[0].text.includes('BLOCKED_BY_PREFLIGHT_PLAN_AUDIT'), 'Must return BLOCKED_BY_PREFLIGHT_PLAN_AUDIT');
    assert.ok(sizingRes.content[0].text.includes('BLOCKED_BY_STEP_SIZING_GATE'), 'Must return BLOCKED_BY_STEP_SIZING_GATE');

    const stepCompleteTool = srv.TOOLS.find(t => t.name === 'planning_step_complete');
    assert.ok(
      stepCompleteTool && stepCompleteTool.inputSchema && stepCompleteTool.inputSchema.properties &&
      stepCompleteTool.inputSchema.properties.steps_completed &&
      stepCompleteTool.inputSchema.properties.steps_completed.type === 'array',
      'planning_step_complete schema must expose steps_completed array'
    );
  } finally {
    if (fs.existsSync(pfWs)) fs.rmSync(pfWs, { recursive: true, force: true });
    if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile);
  }
});

// Gate 15: ANIR Plan Compiler, Tree-Hash Parity & Anti-Falsification Gate
runGate('1.15 ANIR Plan Compiler, Tree-Hash Parity & Anti-Falsification Gate', () => {
  const srv = require(SERVER_PATH);
  assert.strictEqual(typeof srv.compilePlanToAnir, 'function', 'compilePlanToAnir must be exported');
  assert.strictEqual(typeof srv.getSanitisedTreeHash, 'function', 'getSanitisedTreeHash must be exported');

  // 1. Verify invalid line number rejection (#L99999)
  const badMd = '1. **Step 1: Test** [WAITING APPROVAL]\n   * `[OP_1.1: EDIT server.js #L99999-L99999]`\n';
  const badRes = srv.compilePlanToAnir(badMd, __dirname);
  assert.ok(badRes.anchorErrors.length > 0, 'Must flag invalid line anchor exceeding file length');
  assert.ok(badRes.anchorErrors.some(e => e.includes('#L99999')), 'Error must mention OP_1.1 line error');

  // 2. Verify stepOps extraction & grouping
  const goodMd = '1. **Step 1: Test** [WAITING APPROVAL]\n   * `[OP_1.1: EDIT server.js #L1-L10]`\n     - `TARGET_ANCHOR`: `const fs = require(\'fs\');` (in `server.js`)\n';
  const goodRes = srv.compilePlanToAnir(goodMd, __dirname);
  assert.strictEqual(goodRes.anchorErrors.length, 0, 'Valid anchor must produce zero errors');
  assert.ok(goodRes.stepOps[1] && goodRes.stepOps[1].length >= 2, 'Must group operations under step 1');

  // 3. Verify cross-server tree hash parity with workbench-guard
  const wbPath = path.join(__dirname, '..', 'workbench-guard', 'server.js');
  if (fs.existsSync(wbPath)) {
    const wb = require(wbPath);
    const pgHash = srv.getSanitisedTreeHash(__dirname);
    const wbHash = wb.computeContentTreeHash(__dirname);
    assert.strictEqual(pgHash, wbHash, `Planning-guard (${pgHash}) and workbench-guard (${wbHash}) tree hashes must match identically`);
  }

  // 4. End-to-End Runtime Verification of planning_cplan, [STEP_1_OPS], [NEXT_STEP_2_OPS] & BLOCKED_BY_ANTI_FALSIFICATION_GATE
  const mockWs = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pg_g15_mock_'));
  const mockPlan = path.join(mockWs, '__mock_plan__.md');
  const wsHash = require('node:crypto').createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(getIsolatedPgHome(home), 'workspaces', `workspace-${wsHash}.json`);
  try {
    fs.mkdirSync(mockWs, { recursive: true });
    fs.writeFileSync(mockPlan, [
      '# Mock Plan',
      '1. **Step 1: First** [WAITING APPROVAL]',
      '   * `[OP_1.1: EDIT server.js #L1-L5]`',
      '2. **Step 2: Second** [WAITING APPROVAL]',
      '   * `[OP_2.1: EDIT verify.js #L1-L5]`',
      '## Blind-Spot / Edge-Case Countermeasures',
      '* Countermeasure 1: install.js and verify.js tested.'
    ].join('\n'), 'utf8');

    const cplanRes = srv.handleToolCall('planning_cplan', {
      feature: 'Runtime Verification Test',
      plan_path: mockPlan,
      steps: ['Step 1: First (server.js)', 'Step 2: Second (verify.js)'],
      workspace_path: mockWs
    });
    assert.ok(cplanRes && !cplanRes.isError, `planning_cplan must succeed at runtime without ReferenceError: ${cplanRes && cplanRes.content && cplanRes.content[0] && cplanRes.content[0].text}`);
    assert.ok(cplanRes.content[0].text.includes('AWAITING_APPROVAL'), 'planning_cplan must return AWAITING_APPROVAL');

    const appRes = srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'go all',
      workspace_path: mockWs,
      bypass_compaction_barrier: true
    });
    assert.ok(appRes && !appRes.isError, 'planning_approve_execution must unlock STAGE_2_EXECUTION');
    assert.ok(appRes.content[0].text.includes('[STEP_1_OPS]:') && appRes.content[0].text.includes('[OP_1.1:EDIT:server.js:#L1-5]'), 'planning_approve_execution must pin [STEP_1_OPS]');

    // Test BLOCKED_BY_ANTI_FALSIFICATION_GATE when receipt is PARTIAL
    if (srv.RECEIPTS_FILE) {
      fs.mkdirSync(path.dirname(srv.RECEIPTS_FILE), { recursive: true });
      let store = {};
      if (fs.existsSync(srv.RECEIPTS_FILE)) { try { store = JSON.parse(fs.readFileSync(srv.RECEIPTS_FILE, 'utf8')) || {}; } catch (_) { /* ignore */ } }
      store[mockWs.toLowerCase().replace(/\\/g, '/')] = { status: 'PARTIAL', exit_code: 0, falsification_flags: ['SUITE_SHRINKAGE_DETECTED (2 < 5)'] };
      fs.writeFileSync(srv.RECEIPTS_FILE, JSON.stringify(store, null, 2), 'utf8');
    }
    const blockedStep = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Completed step 1',
      workspace_path: mockWs
    });
    assert.ok(blockedStep && blockedStep.isError === true, 'planning_step_complete must block on PARTIAL receipt');
    assert.ok(blockedStep.content[0].text.includes('BLOCKED_BY_ANTI_FALSIFICATION_GATE'), 'Must return BLOCKED_BY_ANTI_FALSIFICATION_GATE');

    // Test BLOCKED_BY_FORGED_RECEIPT_SIGNATURE when claiming VERIFIED_PASS with legacy 16-char or forged 64-char receipt_sig
    const pgState = require('./pg_state');
    const mockWsKey = mockWs.toLowerCase().replace(/\\/g, '/');
    const mockSalt = (process.env.USERPROFILE || process.env.HOME || '').toLowerCase().replace(/\\/g, '/');
    const legacySha16 = require('node:crypto')
      .createHash('sha256')
      .update(`AGY_RECEIPT_V2|${mockSalt}|${mockWsKey}||VERIFIED_PASS|0|5|0|node test.js`)
      .digest('hex')
      .substring(0, 16);
    if (srv.RECEIPTS_FILE) {
      fs.mkdirSync(path.dirname(srv.RECEIPTS_FILE), { recursive: true });
      let store = {};
      if (fs.existsSync(srv.RECEIPTS_FILE)) store = JSON.parse(fs.readFileSync(srv.RECEIPTS_FILE, 'utf8')) || {};
      store[mockWsKey] = { status: 'VERIFIED_PASS', exit_code: 0, passed_count: 5, failed_count: 0, receipt_sig: legacySha16, command: 'node test.js' };
      fs.writeFileSync(srv.RECEIPTS_FILE, JSON.stringify(store, null, 2), 'utf8');
    }
    const forgedLegacyStep = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Completed step 1 with 5/5 gates passing',
      workspace_path: mockWs
    });
    assert.ok(forgedLegacyStep && forgedLegacyStep.isError === true, 'planning_step_complete must block on legacy 16-char HOME-salted receipt_sig');
    assert.ok(forgedLegacyStep.content[0].text.includes('BLOCKED_BY_FORGED_RECEIPT_SIGNATURE'), 'Must return BLOCKED_BY_FORGED_RECEIPT_SIGNATURE for legacy 16-char sig');

    if (srv.RECEIPTS_FILE) {
      fs.mkdirSync(path.dirname(srv.RECEIPTS_FILE), { recursive: true });
      let store = {};
      if (fs.existsSync(srv.RECEIPTS_FILE)) store = JSON.parse(fs.readFileSync(srv.RECEIPTS_FILE, 'utf8')) || {};
      store[mockWsKey] = { status: 'VERIFIED_PASS', exit_code: 0, passed_count: 5, failed_count: 0, receipt_sig: 'f'.repeat(64), command: 'node test.js' };
      fs.writeFileSync(srv.RECEIPTS_FILE, JSON.stringify(store, null, 2), 'utf8');
    }
    const forgedHex64Step = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Completed step 1 with 5/5 gates passing',
      workspace_path: mockWs
    });
    assert.ok(forgedHex64Step && forgedHex64Step.isError === true, 'planning_step_complete must block on forged 64-char hex receipt_sig');
    assert.ok(forgedHex64Step.content[0].text.includes('BLOCKED_BY_FORGED_RECEIPT_SIGNATURE'), 'Must return BLOCKED_BY_FORGED_RECEIPT_SIGNATURE for forged 64-char hex');

    // Clear mock receipt and test BLOCKED_BY_UNBACKED_VERIFICATION_CLAIM when claiming "13/13 gates passed" without receipt
    if (srv.RECEIPTS_FILE && fs.existsSync(srv.RECEIPTS_FILE)) {
      const store = JSON.parse(fs.readFileSync(srv.RECEIPTS_FILE, 'utf8')) || {};
      delete store[mockWsKey];
      fs.writeFileSync(srv.RECEIPTS_FILE, JSON.stringify(store, null, 2), 'utf8');
    }
    const unbackedClaim = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Completed step 1 and verified 13/13 session-guard gates passed',
      workspace_path: mockWs
    });
    assert.ok(unbackedClaim && unbackedClaim.isError === true, 'Must block unbacked test pass claim');
    assert.ok(unbackedClaim.content[0].text.includes('BLOCKED_BY_UNBACKED_VERIFICATION_CLAIM'), 'Must return BLOCKED_BY_UNBACKED_VERIFICATION_CLAIM');

    // Write authentic 64-char HMAC receipt and verify [NEXT_STEP_2_OPS] and [TRUTH_ATTESTATION: ...] on clean step completion
    const currMockHash = srv.getSanitisedTreeHash(mockWs);
    const authenticSig = pgState.computeReceiptSignature(mockWsKey, currMockHash, 'VERIFIED_PASS', 0, 5, 0, 'node test.js');
    assert.ok(/^[0-9a-f]{64}$/.test(authenticSig), 'pg_state.computeReceiptSignature must yield 64-char hex HMAC');
    const authReceipt = {
      status: 'VERIFIED_PASS',
      exit_code: 0,
      passed_count: 5,
      failed_count: 0,
      working_tree_hash: currMockHash,
      command: 'node test.js',
      receipt_sig: authenticSig
    };
    assert.strictEqual(srv.verifyReceiptSignature(mockWsKey, authReceipt), true, 'verifyReceiptSignature must accept authentic 64-char HMAC receipt');
    if (srv.RECEIPTS_FILE) {
      fs.mkdirSync(path.dirname(srv.RECEIPTS_FILE), { recursive: true });
      let store = {};
      if (fs.existsSync(srv.RECEIPTS_FILE)) store = JSON.parse(fs.readFileSync(srv.RECEIPTS_FILE, 'utf8')) || {};
      store[mockWsKey] = authReceipt;
      fs.writeFileSync(srv.RECEIPTS_FILE, JSON.stringify(store, null, 2), 'utf8');
    }
    const okStep = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Completed step 1 cleanly with 5/5 gates passing',
      workspace_path: mockWs
    });
    assert.ok(okStep && !okStep.isError, 'planning_step_complete must succeed when receipt is clean');
    assert.ok(okStep.content[0].text.includes('[NEXT_STEP_2_OPS]:') && okStep.content[0].text.includes('[OP_2.1:EDIT:verify.js:#L1-5]'), 'planning_step_complete must pin [NEXT_STEP_2_OPS]');
    assert.ok(okStep.content[0].text.includes('[TRUTH_ATTESTATION:'), 'planning_step_complete must emit [TRUTH_ATTESTATION: ...] badge');

    // Verify eager metadata on planning tools
    for (const tn of ['planning_get_status', 'planning_cplan', 'planning_approve_execution', 'planning_step_complete']) {
      const toolDef = srv.TOOLS.find(t => t.name === tn);
      assert.ok(toolDef && toolDef._meta && toolDef._meta['antigravity/alwaysLoad'] === true, `${tn} must have alwaysLoad eager metadata`);
    }

    // Verify Epistemic Truth Invariants: Final code receipt, override taint & causal ordering (Behavioural)
    const behavWs = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pg_g15_behav_'));
    const behavSvnRepo = path.join(require('node:os').tmpdir(), `__pg_gate15_svn_${process.pid}__`);
    const behavPlan = path.join(behavWs, 'plan.md');
    const behavTarget = path.join(behavWs, 'app.js');
    const behavTranscript = path.join(behavWs, 'transcript.jsonl');
    const behavWsKey = behavWs.toLowerCase().replace(/\\/g, '/');
    const behavHash = require('node:crypto').createHash('sha256').update(behavWsKey).digest('hex').substring(0, 16);
    const behavStateFile = path.join(getIsolatedPgHome(home), 'workspaces', `workspace-${behavHash}.json`);
    try {
      fs.mkdirSync(behavWs, { recursive: true });
      if (srv.getSanitisedTreeHash(behavWs) === 'untracked') {
        if (fs.existsSync(behavSvnRepo)) fs.rmSync(behavSvnRepo, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        cp.execFileSync('svnadmin', ['create', behavSvnRepo], { stdio: 'ignore', timeout: 20000, windowsHide: true });
        const repoUrl = require('node:url').pathToFileURL(behavSvnRepo).href;
        cp.execFileSync('svn', ['checkout', repoUrl, behavWs], { stdio: 'ignore', timeout: 20000, windowsHide: true });
      }
      fs.writeFileSync(behavTarget, 'const x = 1;\n', 'utf8');
      fs.writeFileSync(behavPlan, [
        '# Wave 2 Behavioural Receipt Plan',
        '## Blind-Spot / Edge-Case Countermeasures',
        '* Countermeasure: verify final code receipt, causal test order, and override taint gates.',
        '1. **Step 1: Update app.js** [WAITING APPROVAL]',
        '   * `[OP_1.1: EDIT app.js #L1-L1]`'
      ].join('\n'), 'utf8');
      fs.writeFileSync(behavTranscript, JSON.stringify({
        source: 'USER_EXPLICIT',
        content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).'
      }) + '\n', 'utf8');

      const behavCplan = srv.handleToolCall('planning_cplan', {
        feature: 'Wave 2 Receipt Gate Test',
        plan_path: behavPlan,
        steps: ['Update app.js (app.js)'],
        workspace_path: behavWs,
        transcript_path: behavTranscript
      });
      assert.ok(behavCplan && !behavCplan.isError, 'planning_cplan must succeed on __wave2_behav_ws__');

      fs.appendFileSync(behavTranscript, JSON.stringify({
        source: 'USER_EXPLICIT',
        content: 'The user changed setting `Model Selection` from Gemini 4 Neon (High) to Gemini 4 Hydrogen (XHigh).'
      }) + '\n', 'utf8');
      const behavUnlock = srv.handleToolCall('planning_approve_execution', {
        developer_confirmation: 'go all',
        workspace_path: behavWs,
        transcript_path: behavTranscript,
        bypass_compaction_barrier: true
      });
      assert.ok(behavUnlock && !behavUnlock.isError, 'planning_approve_execution must unlock __wave2_behav_ws__');

      if (srv.RECEIPTS_FILE && fs.existsSync(srv.RECEIPTS_FILE)) {
        const store = JSON.parse(fs.readFileSync(srv.RECEIPTS_FILE, 'utf8')) || {};
        delete store[behavWsKey];
        fs.writeFileSync(srv.RECEIPTS_FILE, JSON.stringify(store, null, 2), 'utf8');
      }
      const behavEntry = pgState.getWorkspaceEntry(behavWs);
      behavEntry.state.plan.target_files = ['app.js'];
      const missingFinalReceipt = srv.handleToolCall('planning_step_complete', {
        step: 1,
        step_summary: 'Updated app.js module cleanly',
        skip_delta_check: true,
        workspace_path: behavWs,
        transcript_path: behavTranscript
      });
      assert.ok(missingFinalReceipt && missingFinalReceipt.isError === true, 'Final code step without receipt must be blocked');
      assert.ok(missingFinalReceipt.content[0].text.includes('BLOCKED_BY_MISSING_FINAL_CODE_RECEIPT'), 'Must return BLOCKED_BY_MISSING_FINAL_CODE_RECEIPT');

      const currBehavHash = srv.getSanitisedTreeHash(behavWs);
      const taintedSig = pgState.computeReceiptSignature(behavWsKey, currBehavHash, 'VERIFIED_PASS', 0, 1, 0, 'node test.js', ['allow_test_edits']);
      const behavSig = pgState.computeReceiptSignature(behavWsKey, currBehavHash, 'VERIFIED_PASS', 0, 1, 0, 'node test.js');
      if (srv.RECEIPTS_FILE) {
        fs.mkdirSync(path.dirname(srv.RECEIPTS_FILE), { recursive: true });
        let store = {};
        if (fs.existsSync(srv.RECEIPTS_FILE)) store = JSON.parse(fs.readFileSync(srv.RECEIPTS_FILE, 'utf8')) || {};
        store[behavWsKey] = {
          status: 'VERIFIED_PASS',
          exit_code: 0,
          passed_count: 1,
          failed_count: 0,
          working_tree_hash: currBehavHash,
          command: 'node test.js',
          overrides_used: ['allow_test_edits'],
          receipt_sig: taintedSig
        };
        fs.writeFileSync(srv.RECEIPTS_FILE, JSON.stringify(store, null, 2), 'utf8');
      }
      const taintedReceiptRes = srv.handleToolCall('planning_step_complete', {
        step: 1,
        step_summary: 'Completed step 1 with 1/1 tests passing',
        skip_delta_check: true,
        workspace_path: behavWs,
        transcript_path: behavTranscript
      });
      assert.ok(taintedReceiptRes && taintedReceiptRes.isError === true, 'Overridden receipt must be rejected');
      assert.ok(taintedReceiptRes.content[0].text.includes('BLOCKED_BY_RECEIPT_OVERRIDE_TAINT'), 'Must return BLOCKED_BY_RECEIPT_OVERRIDE_TAINT');

      if (srv.RECEIPTS_FILE) {
        fs.mkdirSync(path.dirname(srv.RECEIPTS_FILE), { recursive: true });
        let store = {};
        if (fs.existsSync(srv.RECEIPTS_FILE)) store = JSON.parse(fs.readFileSync(srv.RECEIPTS_FILE, 'utf8')) || {};
        store[behavWsKey] = {
          status: 'VERIFIED_PASS',
          exit_code: 0,
          passed_count: 1,
          failed_count: 0,
          working_tree_hash: currBehavHash,
          command: 'node test.js',
          receipt_sig: behavSig
        };
        fs.writeFileSync(srv.RECEIPTS_FILE, JSON.stringify(store, null, 2), 'utf8');
      }
      fs.appendFileSync(behavTranscript,
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'workbench_run_tests', args: { command: 'node test.js' } }] }) + '\n' +
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: behavTarget } }] }) + '\n',
        'utf8'
      );
      const causalBlockRes = srv.handleToolCall('planning_step_complete', {
        step: 1,
        step_summary: 'Completed step 1 with 1/1 tests passing',
        skip_delta_check: true,
        workspace_path: behavWs,
        transcript_path: behavTranscript
      });
      assert.ok(causalBlockRes && causalBlockRes.isError === true, 'Edit after latest test run must be rejected');
      assert.ok(causalBlockRes.content[0].text.includes('BLOCKED_BY_CAUSAL_TEST_ORDER_GATE'), 'Must return BLOCKED_BY_CAUSAL_TEST_ORDER_GATE');
    } finally {
      if (fs.existsSync(behavWs)) fs.rmSync(behavWs, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      if (fs.existsSync(behavSvnRepo)) fs.rmSync(behavSvnRepo, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      if (fs.existsSync(behavStateFile)) fs.unlinkSync(behavStateFile);
      if (srv.RECEIPTS_FILE && fs.existsSync(srv.RECEIPTS_FILE)) {
        const store = JSON.parse(fs.readFileSync(srv.RECEIPTS_FILE, 'utf8')) || {};
        delete store[behavWsKey];
        fs.writeFileSync(srv.RECEIPTS_FILE, JSON.stringify(store, null, 2), 'utf8');
      }
    }
  } finally {
    try { if (fs.existsSync(mockPlan)) fs.unlinkSync(mockPlan); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(mockWs)) fs.rmSync(mockWs, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(mockStateFile)) fs.unlinkSync(mockStateFile); } catch (cleanupErr) { void cleanupErr; }
    try {
      if (srv.RECEIPTS_FILE && fs.existsSync(srv.RECEIPTS_FILE)) {
        const store = JSON.parse(fs.readFileSync(srv.RECEIPTS_FILE, 'utf8')) || {};
        delete store[mockWs.toLowerCase().replace(/\\/g, '/')];
        fs.writeFileSync(srv.RECEIPTS_FILE, JSON.stringify(store, null, 2), 'utf8');
      }
    } catch (_) { /* ignore */ }
  }
});

// Gate 16: ANIR-Plan v4.1 Single-Call Compiler, <25ms Dry-Run, Pure-Google Neon/Hydrogen Sentry & Atomic Patch Engine
runGate('1.16 ANIR-Plan v4.1 Single-Call Compiler, <25ms Dry-Run & Neon/Hydrogen Sentry', () => {
  const srv = require(SERVER_PATH);
  assert.strictEqual(srv.ANIR_PLAN_VERSION, '4.1', 'Must export ANIR_PLAN_VERSION 4.1');
  assert.strictEqual(srv.PROMO_CUTOFF_MS, undefined, 'Obsolete PROMO_CUTOFF_MS must be removed from exports');
  assert.strictEqual(srv.BLOAT_THRESHOLD_BYTES, 350 * 1024, 'Must export flat BLOAT_THRESHOLD_BYTES = 350 KB');
  const mockWs = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pg_g16_v30_'));
  const mockPlan = path.join(mockWs, '__mock_plan_v30__.md');
  const mockTarget = path.join(mockWs, '__mock_fplan_target__.js');
  const mockTranscript = path.join(mockWs, '__mock_transcript__.jsonl');
  const wsHash = require('node:crypto').createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(getIsolatedPgHome(home), 'workspaces', `workspace-${wsHash}.json`);
  try {
    fs.mkdirSync(mockWs, { recursive: true });
    fs.writeFileSync(mockTarget, '\uFEFFconst a = 1;\r\nconst b = 2;\r\n', 'utf8');
    const fplanText = [
      '[ANIR_PLAN v3.0 | PROFILE: FLASH_HANDOFF | FEATURE: Fast Handoff Test]',
      '[META | GROUNDING: EXEMPT | ROLLBACK: svn revert -R . | VERIFY_CMD: node -v]',
      `[STEP_1 | FILE: ${path.basename(mockTarget)} | OP: EDIT | MODEL: HYDROGEN_XHIGH | ANCHOR: "const a = 1;" | SUMMARY: Update const a]`,
      'TARGET_START: `const a = 1;`',
      'TARGET_END: `const a = 1;`',
      '<<<REPLACE',
      'const a = 42;',
      'REPLACE>>>',
      '## Blind-Spot / Edge-Case Countermeasures',
      '* Countermeasure: verify.js and install.js tested.'
    ].join('\n');
    const t0 = process.hrtime.bigint();
    const dryRun = srv.simulateFplanDryRun(fplanText, mockWs);
    const elapsedMs = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(dryRun.ok && dryRun.patches.length === 1, 'Dry-run must succeed and compile 1 patch');
    assert.ok(elapsedMs < 25, `Dry-run must execute in sub-25ms (took ${elapsedMs.toFixed(2)}ms)`);

    writeAgedTxSync(mockTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).' }) + '\n', 'utf8');
    const cplanSingle = srv.handleToolCall('planning_cplan', {
      feature: 'Single-Call ANIR v3.0 Test',
      plan_path: mockPlan,
      plan_content: fplanText,
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(cplanSingle && !cplanSingle.isError, 'Single-call plan_content cplan on Neon (High) must succeed');
    assert.ok(cplanSingle.content[0].text.includes('MODEL_SWITCH_DIRECTIVE') && cplanSingle.content[0].text.includes('Hydrogen'), 'cplan must emit MODEL_SWITCH_DIRECTIVE targeting Hydrogen');

    // Append a MODEL tool-call echo mentioning Hydrogen to verify BS-13 immunity and planner-in-execution sentry on Neon (High)
    fs.appendFileSync(mockTranscript, JSON.stringify({ source: 'MODEL', content: 'The user changed setting `Model Selection` from Gemini 4 Neon (High) to Gemini 4 Hydrogen (XHigh).' }) + '\n', 'utf8');
    const blockedMismatch = srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(blockedMismatch && blockedMismatch.isError && blockedMismatch.content[0].text.includes('BLOCKED_BY_PLANNER_IN_EXECUTION_SENTRY'), 'Must block Stage 2 HYDROGEN_XHIGH execution when transcript model is still Neon (High), ignoring MODEL echo');

    // Verify retired Carbon, retired Opus, retired Flash, and executor Hydrogen are blocked from cplan authoring
    fs.appendFileSync(mockTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from Gemini 4 Neon (High) to Gemini 4 Carbon (High).\n' }) + '\n', 'utf8');
    const blockedOnCarbon = srv.handleToolCall('planning_cplan', {
      feature: 'Blocked Carbon Authoring',
      plan_path: mockPlan,
      plan_content: fplanText,
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(blockedOnCarbon && blockedOnCarbon.isError && blockedOnCarbon.content[0].text.includes('BLOCKED_BY_PLANNER_MODEL_SENTRY'), 'Must block retired Carbon in planning_cplan');

    fs.appendFileSync(mockTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from Gemini 4 Carbon (High) to Gemini 3.8 Flash (Low).\n' }) + '\n', 'utf8');
    assert.strictEqual(srv.detectActiveModelFromTranscript(mockTranscript), 'flash', 'Must parse decimal model version Gemini 3.8 Flash (Low) from USER_EXPLICIT');
    const blockedOnFlash = srv.handleToolCall('planning_cplan', {
      feature: 'Blocked Flash Authoring',
      plan_path: mockPlan,
      plan_content: fplanText,
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(blockedOnFlash && blockedOnFlash.isError && (blockedOnFlash.content[0].text.includes('BLOCKED_BY_PLANNER_MODEL_SENTRY') || blockedOnFlash.content[0].text.includes('BLOCKED_BY_WEAK_PLANNER_MODEL')), 'Must block retired Flash in planning_cplan');

    fs.appendFileSync(mockTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from Gemini 3.8 Flash (Low) to Gemini 4 Hydrogen (XHigh).\n' }) + '\n', 'utf8');
    const blockedOnHydrogen = srv.handleToolCall('planning_cplan', {
      feature: 'Blocked Hydrogen Authoring',
      plan_path: mockPlan,
      plan_content: fplanText,
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(blockedOnHydrogen && blockedOnHydrogen.isError && blockedOnHydrogen.content[0].text.includes('BLOCKED_BY_PLANNER_MODEL_SENTRY'), 'Must block Hydrogen executor model from authoring cplan');

    // Re-record cplan on opt-in Gemini 4 Neon (XHigh), verify Neon (XHigh) is unconditionally blocked in Stage 2, then unlock on Hydrogen (XHigh)
    fs.appendFileSync(mockTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from Gemini 4 Hydrogen (XHigh) to Gemini 4 Neon (XHigh).\n' }) + '\n', 'utf8');
    assert.strictEqual(srv.detectActiveModelFromTranscript(mockTranscript), 'neon', 'Must map Gemini 4 Neon (XHigh) to neon planner bucket');
    const cplanNeonX = srv.handleToolCall('planning_cplan', { feature: 'Single-Call v3.0 Neon XHigh Test', plan_path: mockPlan, plan_content: fplanText, transcript_path: mockTranscript, workspace_path: mockWs });
    assert.ok(cplanNeonX && !cplanNeonX.isError, 'Must allow opt-in Gemini 4 Neon (XHigh) planner in cplan');

    const blockedNeonXExec = srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(blockedNeonXExec && blockedNeonXExec.isError && blockedNeonXExec.content[0].text.includes('BLOCKED_BY_PLANNER_IN_EXECUTION_SENTRY'), 'Must unconditionally block Neon (XHigh) in Stage 2 execution');

    fs.appendFileSync(mockTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from Gemini 4 Neon (XHigh) to Gemini 4 Hydrogen (XHigh).\n' }) + '\n', 'utf8');
    const unlockedHydrogen = srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: mockTranscript,
      apply_compiled_patches: true,
      bypass_compaction_barrier: true,
      workspace_path: mockWs
    });
    assert.ok(unlockedHydrogen && !unlockedHydrogen.isError, 'Must unlock when switched to Gemini 4 Hydrogen (XHigh)');
    const patchedRaw = fs.readFileSync(mockTarget, 'utf8');
    assert.ok(patchedRaw.charCodeAt(0) === 0xFEFF && patchedRaw.includes('const a = 42;\r\nconst b = 2;\r\n'), 'Must preserve UTF-8 BOM and CRLF line endings on atomic patch');
  } finally {
    if (fs.existsSync(mockWs)) fs.rmSync(mockWs, { recursive: true, force: true });
    if (fs.existsSync(mockStateFile)) fs.unlinkSync(mockStateFile);
  }
});

// Gate 17: RFC-003 v3.3.0 3-Tier Step-Model Governor, ANIR Bytecode Linker & Zero-Bloat Shield
runGate('1.17 RFC-003 v3.3.0 3-Tier Step-Model Governor, ANIR Bytecode Linker & Zero-Bloat Shield', () => {
  const srv = require(SERVER_PATH);
  assert.strictEqual(srv.HEAVY_HYDROGEN_UPSHIFT_BYTES, 160 * 1024, 'Must export HEAVY_HYDROGEN_UPSHIFT_BYTES = 160 KB');
  const mockWs = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pg_g17_gov_'));
  const mockPlan = path.join(mockWs, '__mock_plan_v30__.md');
  const sharedTarget = path.join(mockWs, 'shared_module.js');
  const docsTarget = path.join(mockWs, 'README.md');
  const mockTranscript = path.join(mockWs, 'transcript.jsonl');
  const mockFullTranscript = path.join(mockWs, 'transcript_full.jsonl');
  const wsHash = require('node:crypto').createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(getIsolatedPgHome(home), 'workspaces', `workspace-${wsHash}.json`);

  try {
    fs.mkdirSync(mockWs, { recursive: true });
    fs.writeFileSync(sharedTarget, 'const stepOne = 0;\nconst stepTwo = 0;\nconst stepThree = 0;\n', 'utf8');
    fs.writeFileSync(docsTarget, '# Docs v0\n', 'utf8');

    // 1. Telemetry parser: Neon (High/XHigh), Hydrogen (High/XHigh/Medium), retired Carbon/Claude/Argon/Flash, BS-03 >512KB head fallback & BS-13 echo immunity
    const modelProbes = [
      { label: 'Gemini 4 Neon (High)', fam: 'neon', eff: 'high', low: false, retired: false },
      { label: 'Gemini 4 Neon (XHigh)', fam: 'neon', eff: 'xhigh', low: false, retired: false },
      { label: 'Gemini 4 Hydrogen (High)', fam: 'hydrogen', eff: 'high', low: false, retired: false },
      { label: 'Gemini 4 Hydrogen (XHigh)', fam: 'hydrogen', eff: 'xhigh', low: false, retired: false },
      { label: 'Gemini 4 Hydrogen (Medium)', fam: 'hydrogen', eff: 'medium', low: false, retired: false },
      { label: 'Gemini 4 Carbon (High)', fam: 'carbon', eff: 'high', low: false, retired: true },
      { label: 'Claude Opus 5.5 (High)', fam: 'claude_opus', eff: 'high', low: false, retired: true },
      { label: 'Claude Sonnet 5.5 (Thinking)', fam: 'claude_sonnet', eff: 'high', low: false, retired: true },
      { label: 'Gemini 4 Argon (High)', fam: 'argon', eff: 'high', low: false, retired: true },
      { label: 'Gemini 3.8 Flash (High)', fam: 'flash', eff: 'high', low: false, retired: true }
    ];
    for (const mp of modelProbes) {
      fs.writeFileSync(mockTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: `The user changed setting \`Model Selection\` from None to ${mp.label}.` }) + '\n', 'utf8');
      const tel = srv.detectModelTelemetryFromTranscript(mockTranscript);
      assert.strictEqual(tel.modelFamily, mp.fam, `Expected family ${mp.fam} for ${mp.label}`);
      assert.strictEqual(tel.effortTier, mp.eff, `Expected effort ${mp.eff} for ${mp.label}`);
      assert.strictEqual(tel.isLowEffort, mp.low, `Expected isLowEffort=${mp.low} for ${mp.label}`);
      assert.strictEqual(Boolean(tel.isRetiredModel), mp.retired, `Expected isRetiredModel=${mp.retired} for ${mp.label}`);
    }

    // BS-03 >512 KB Head Fallback + BS-13 MODEL echo immunity
    const headLine = JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).' }) + '\n';
    const fillerLine = JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'x'.repeat(1024) }) + '\n';
    const fakeEcho = JSON.stringify({ source: 'MODEL', content: 'The user changed setting `Model Selection` from Gemini 4 Neon (High) to Gemini 3.8 Flash (Low).' }) + '\n';
    fs.writeFileSync(mockTranscript, headLine + fillerLine.repeat(530) + fakeEcho, 'utf8');
    const headFallbackTel = srv.detectModelTelemetryFromTranscript(mockTranscript);
    assert.ok(headFallbackTel.isNeon && headFallbackTel.effortTier === 'high', 'BS-03 head fallback must recover Turn-1 Neon (High) across >512 KB transcript while ignoring MODEL echo');

    // 2. Planner sentry blocks retired Argon/Carbon and executor Hydrogen
    fs.writeFileSync(mockTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Argon (High).' }) + '\n', 'utf8');
    const retiredPlannerRes = srv.handleToolCall('planning_cplan', {
      feature: 'Retired Argon Plan Attempt',
      plan_path: mockPlan,
      steps: ['Step 1: Edit shared_module.js [MODEL: HYDROGEN_XHIGH]'],
      transcript_path: mockTranscript,
      skip_preflight_audit: true,
      workspace_path: mockWs
    });
    assert.ok(retiredPlannerRes.isError && (retiredPlannerRes.content[0].text.includes('BLOCKED_BY_PLANNER_MODEL_SENTRY') || retiredPlannerRes.content[0].text.includes('BLOCKED_BY_WEAK_PLANNER_MODEL')), 'Must block retired Argon from authoring code plan');

    // 6a. BLOCKED_BY_PROSE_CODE_DUPLICATION on >60-line uncompiled fence in Neon-authored HYDROGEN plan
    writeAgedTxSync(mockTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).' }) + '\n', 'utf8');
    const bloatedFencePlan = [
      '[ANIR_PLAN v3.0 | PROFILE: HYDROGEN]',
      '[STEP_1 | FILE: shared_module.js | OP: EDIT | MODEL: HYDROGEN_XHIGH | ANCHOR: "const stepOne = 0;"]',
      '```javascript',
      ...Array.from({ length: 65 }, (_, i) => `const line_${i} = ${i};`),
      '```',
      '## Blind-Spot / Edge-Case Countermeasures',
      '- Tested with install.js and verify.js.'
    ].join('\n');
    const dupFenceRes = srv.handleToolCall('planning_cplan', {
      feature: 'Bloated Fence Plan',
      plan_path: mockPlan,
      plan_content: bloatedFencePlan,
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(dupFenceRes.isError && dupFenceRes.content[0].text.includes('BLOCKED_BY_PROSE_CODE_DUPLICATION'), 'Must reject >60-line uncompiled code fence on v3.0 plan');

    // Record valid 3-phase ANIR v3.0 plan (Step 1: HYDROGEN_HIGH, Step 2: HYDROGEN_XHIGH, Step 3: HYDROGEN_HIGH)
    const validPlanV30 = [
      '[ANIR_PLAN v3.0 | PROFILE: HYDROGEN | VERIFY_CMD: node -v]',
      '[STEP_1 | FILE: shared_module.js | OP: EDIT | MODEL: HYDROGEN_HIGH | ANCHOR: "const stepOne = 0;" | SUMMARY: Edit stepOne]',
      '[STEP_2 | FILE: shared_module.js | OP: EDIT | MODEL: HYDROGEN_XHIGH | ANCHOR: "const stepTwo = 0;" | SUMMARY: Edit stepTwo]',
      '[STEP_3 | FILE: README.md | OP: EDIT | MODEL: HYDROGEN_HIGH | SUMMARY: Update docs]',
      '## Blind-Spot / Edge-Case Countermeasures',
      '- Verified with install.js and verify.js.'
    ].join('\n');
    const cplanOk = srv.handleToolCall('planning_cplan', {
      feature: 'Valid v3.0 Multi-Phase Plan',
      plan_path: mockPlan,
      plan_content: validPlanV30,
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!cplanOk.isError && cplanOk.content[0].text.includes('[HUD | FLIGHT_DECK v5.3.0'), 'planning_cplan must emit Flight-Deck v5.3.0 HUD');

    // BS-14 + Neutral Enterprise Heavy Classifier
    assert.strictEqual(
      srv.classifyStepModelTier('[STEP_1 | SUMMARY: Check security.html and schema.org metadata]'),
      'HYDROGEN_HIGH',
      'BS-14: Step text containing security.html/schema.org must not falsely classify as XHIGH'
    );
    assert.strictEqual(srv.classifyStepModelTier('[STEP_1 | FILE: Services/Service.cs | MODEL: NEON_HIGH | SUMMARY: Refactor cross-layer bus]'), 'NEON_HIGH');
    for (const heavyText of [
      'Update Handler.ashx for ZPL label printing',
      'Fix collation mismatch in Controllers/Grid.cs',
      'Run Playwright e2e rollback and deadlock audit',
      'Encrypt and obfuscate assembly then deploy over FTP'
    ]) {
      assert.strictEqual(srv.classifyStepModelTier(heavyText), 'HYDROGEN_XHIGH', `Expected HYDROGEN_XHIGH for neutral heavy step: ${heavyText}`);
    }

    // BS-16: Byte-0 incremental model cursor across >1 MB transcript (36 KB dead-zone immunity) + BS-01/BS-02 edge cases
    const cursorTranscript = path.join(mockWs, 'cursor_test.jsonl');
    const padChunkLine = JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'p'.repeat(1024) }) + '\n';
    const switchAt40Kb = JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (High).' }) + '\n';
    fs.writeFileSync(
      cursorTranscript,
      padChunkLine.repeat(40) + switchAt40Kb + padChunkLine.repeat(1020),
      'utf8'
    );
    const deadZoneTel = srv.detectModelTelemetryFromTranscript(cursorTranscript);
    assert.ok(deadZoneTel.isHydrogen && deadZoneTel.effortTier === 'high', 'Must detect Model Selection inside 36 KB-512 KB dead zone of >1 MB transcript');

    // BS-02: Incomplete JSONL line tail must not advance cursor or poison detected model
    fs.appendFileSync(cursorTranscript, '{"source":"USER_EXPLICIT","content":"The user changed setting `Model Selection` from Gemini 4 Hydrogen (High) to Gemini 4 Neon', 'utf8');
    const partialTel = srv.detectModelTelemetryFromTranscript(cursorTranscript);
    assert.ok(partialTel.isHydrogen, 'BS-02: Partial JSONL line tail must preserve previous Hydrogen detection');
    fs.appendFileSync(cursorTranscript, ' (High).`"}' + '\n', 'utf8');
    const completedTailTel = srv.detectModelTelemetryFromTranscript(cursorTranscript);
    assert.ok(completedTailTel.isNeon && completedTailTel.effortTier === 'high', 'BS-02: Completing partial line must detect Gemini 4 Neon (High)');

    // BS-01: Shrinking/truncating transcript must reset cursor to byte 0
    fs.writeFileSync(cursorTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh).' }) + '\n', 'utf8');
    const shrunkTel = srv.detectModelTelemetryFromTranscript(cursorTranscript);
    assert.ok(shrunkTel.isHydrogen && shrunkTel.effortTier === 'xhigh', 'BS-01: Truncated transcript must reset cursor and detect Hydrogen (XHigh)');

    // Step 1 (HYDROGEN_HIGH): Verify Neon (High)/(XHigh) blocked, Carbon/Claude/Argon/Flash/Medium blocked, Hydrogen High/XHigh allowed; NEON_HIGH allows Neon (High) only
    writeAgedTxSync(mockTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).' }) + '\n', 'utf8');
    const blockNeonOnHydrogenExec = srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'go all',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(blockNeonOnHydrogenExec.isError && blockNeonOnHydrogenExec.content[0].text.includes('BLOCKED_BY_PLANNER_IN_EXECUTION_SENTRY'), 'Must block Neon (High) on HYDROGEN_HIGH Stage 2 execution');

    fs.writeFileSync(mockTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (Medium).' }) + '\n', 'utf8');
    const blockHydrogenMed = srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'go all',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(blockHydrogenMed.isError && blockHydrogenMed.content[0].text.includes('BLOCKED_BY_RETIRED_OR_WEAK_MODEL'), 'Must block Hydrogen (Medium) in Stage 2');

    const neonHighTel = { rawLabel: 'Gemini 4 Neon (High)', modelFamily: 'neon', effortTier: 'high', isNeon: true };
    const neonXHighTel = { rawLabel: 'Gemini 4 Neon (XHigh)', modelFamily: 'neon', effortTier: 'xhigh', isNeon: true };
    const sonnetRetTel = { rawLabel: 'Claude Sonnet 5.5 (Thinking)', modelFamily: 'claude_sonnet', effortTier: 'high', isClaudeSonnet: true, isRetiredModel: true };
    const carbonRetTel = { rawLabel: 'Gemini 4 Carbon (High)', modelFamily: 'carbon', effortTier: 'high', isCarbon: true, isRetiredModel: true };

    assert.strictEqual(srv.evaluateStepModelCompatibility('NEON_HIGH', neonHighTel).ok, true, 'Must permit Gemini 4 Neon (High) strictly on NEON_HIGH');
    assert.strictEqual(srv.evaluateStepModelCompatibility('NEON_HIGH', neonXHighTel).code, 'BLOCKED_BY_PLANNER_IN_EXECUTION_SENTRY', 'Must unconditionally block Neon (XHigh) even on NEON_HIGH');
    assert.strictEqual(srv.evaluateStepModelCompatibility('NEON_HIGH', { rawLabel: 'Gemini 4 Hydrogen (XHigh)', modelFamily: 'hydrogen', effortTier: 'xhigh', isHydrogen: true }).code, 'BLOCKED_BY_STEP_MODEL_SENTRY', 'Must require Neon (High) on NEON_HIGH step');
    assert.strictEqual(srv.evaluateStepModelCompatibility('HYDROGEN_HIGH', neonHighTel).code, 'BLOCKED_BY_PLANNER_IN_EXECUTION_SENTRY', 'Must block Neon (High) on HYDROGEN_HIGH');
    assert.strictEqual(srv.evaluateStepModelCompatibility('HYDROGEN_HIGH', sonnetRetTel).code, 'BLOCKED_BY_RETIRED_OR_WEAK_MODEL', 'Must reject retired Claude Sonnet 5.5 on HYDROGEN_HIGH');
    assert.strictEqual(srv.evaluateStepModelCompatibility('HYDROGEN_HIGH', carbonRetTel).code, 'BLOCKED_BY_RETIRED_OR_WEAK_MODEL', 'Must reject retired Carbon on HYDROGEN_HIGH');

    assert.strictEqual(srv.evaluateStepModelCompatibility('HYDROGEN_HIGH', {
      rawLabel: 'Gemini 4 Hydrogen (XHigh)',
      modelFamily: 'hydrogen',
      effortTier: 'xhigh',
      isHydrogen: true
    }).ok, true, 'Must permit Hydrogen (XHigh) as superset on HYDROGEN_HIGH step');

    assert.strictEqual(srv.evaluateStepModelCompatibility('HYDROGEN_XHIGH', {
      rawLabel: 'Gemini 4 Hydrogen (High)',
      modelFamily: 'hydrogen',
      effortTier: 'high',
      isHydrogen: true
    }).ok, true, 'Must permit Hydrogen (High) uninterruptedly on HYDROGEN_XHIGH steps');

    // 5. Decoupled Bloat Immunity: Unlock Step 1 on Hydrogen (High) even with >1.6 MB transcript_full.jsonl
    writeAgedTxSync(mockTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (High).' }) + '\n', 'utf8');
    fs.writeFileSync(mockFullTranscript, 'B'.repeat(1650 * 1024), 'utf8');
    const unlockS1 = srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'go all',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!unlockS1.isError && unlockS1.content[0].text.includes('[PRE_CACHED_DISK_TARGETS]:'), 'Must unlock >1.6 MB Stage 2 sprint without BLOCKED_BY_CONTEXT_BLOAT_BARRIER and inject [PRE_CACHED_DISK_TARGETS]');
    fs.unlinkSync(mockFullTranscript);
    fs.writeFileSync(sharedTarget, 'const stepOne = 1;\nconst stepTwo = 0;\nconst stepThree = 0;\n', 'utf8');

    // 6b. BLOCKED_BY_SUBAGENT_QUOTA_GATE on neon/carbon/pro/non-browser flash vs allowed browser flash & inherit
    const badSubagentTranscript = path.join(mockWs, 'bad_subagent.jsonl');
    fs.writeFileSync(badSubagentTranscript, JSON.stringify({
      source: 'USER_EXPLICIT',
      content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (High).'
    }) + '\n' + JSON.stringify({
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Model: 'neon', Prompt: 'Scan repo' } }]
    }) + '\n', 'utf8');
    const subagentBlocked = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Step 1 done',
      transcript_path: badSubagentTranscript,
      workspace_path: mockWs
    });
    assert.ok(subagentBlocked.isError && subagentBlocked.content[0].text.includes('BLOCKED_BY_SUBAGENT_QUOTA_GATE'), 'Must block Model: "neon" invoke_subagent call in Stage 2');

    fs.writeFileSync(badSubagentTranscript, JSON.stringify({
      source: 'USER_EXPLICIT',
      content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (High).'
    }) + '\n' + JSON.stringify({
      type: 'PLANNER_RESPONSE',
      tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Model: 'flash', Prompt: 'Scan repo' } }]
    }) + '\n', 'utf8');
    const flashResearchBlocked = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Step 1 done',
      transcript_path: badSubagentTranscript,
      workspace_path: mockWs
    });
    assert.ok(flashResearchBlocked.isError && flashResearchBlocked.content[0].text.includes('BLOCKED_BY_SUBAGENT_QUOTA_GATE'), 'Must block non-browser Model: "flash" invoke_subagent in Stage 2');

    fs.writeFileSync(badSubagentTranscript, JSON.stringify({
      source: 'USER_EXPLICIT',
      content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (High).'
    }) + '\n' + JSON.stringify({
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        { name: 'invoke_subagent', args: { TypeName: 'research', Model: 'inherit', Prompt: 'Scan' } },
        { name: 'invoke_subagent', args: { TypeName: 'browser', Model: 'flash', Prompt: 'Inspect page' } }
      ]
    }) + '\n', 'utf8');
    const s1Done = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Step 1 completed',
      transcript_path: badSubagentTranscript,
      workspace_path: mockWs
    });
    assert.ok(!s1Done.isError && s1Done.content[0].text.includes('[PHASE_MODEL_SWITCH_DIRECTIVE:') && !s1Done.content[0].text.includes('[MODEL_PHASE_BOUNDARY_REACHED]'), 'Must emit [PHASE_MODEL_SWITCH_DIRECTIVE] and continue HYDROGEN_HIGH -> HYDROGEN_XHIGH uninterruptedly');

    // Step 2 (HYDROGEN_XHIGH): Runs uninterruptedly on Hydrogen (High), catching BS-07 Ghost Edit Gate first
    const ghostS2 = srv.handleToolCall('planning_step_complete', {
      step: 2,
      step_summary: 'Attempt ghost completion on shared file',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(ghostS2.isError && ghostS2.content[0].text.includes('BLOCKED_BY_GHOST_EDIT_GATE'), 'BS-07: Refreshed baseline must catch unedited shared target file on Step 2');

    fs.writeFileSync(sharedTarget, 'const stepOne = 1;\nconst stepTwo = 2;\nconst stepThree = 0;\n', 'utf8');
    const s2Done = srv.handleToolCall('planning_step_complete', {
      step: 2,
      step_summary: 'Step 2 completed',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!s2Done.isError && s2Done.content[0].text.includes('[PHASE_MODEL_SWITCH_DIRECTIVE:') && !s2Done.content[0].text.includes('SINGLE_TAIL_STEP_HYSTERESIS'), 'Must emit [PHASE_MODEL_SWITCH_DIRECTIVE] and continue uninterruptedly to trailing Step 3');

    // Step 3 + >= 160 KB UP:MIGRATE banner resetting to Gemini 4 Neon (High) on compact transcript.jsonl
    fs.writeFileSync(docsTarget, '# Docs v1\n', 'utf8');
    fs.writeFileSync(mockTranscript, JSON.stringify({ type: 'GENERIC', content: 'T'.repeat(170 * 1024) }) + '\n' + JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (High).' }) + '\n', 'utf8');
    const s3Done = srv.handleToolCall('planning_step_complete', {
      step: 3,
      step_summary: 'Step 3 completed',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!s3Done.isError && s3Done.content[0].text.includes('UP:MIGRATE') && s3Done.content[0].text.includes('Gemini 4 Neon (High)'), 'Must emit [POST_SPRINT_DROPDOWN_RESET | UP:MIGRATE] targeting Gemini 4 Neon (High) when Stage 2 compact volume >= 160 KB');
  } finally {
    if (fs.existsSync(mockWs)) fs.rmSync(mockWs, { recursive: true, force: true });
    if (fs.existsSync(mockStateFile)) fs.unlinkSync(mockStateFile);
  }
});

// Gate 18: DB_HOTFIX_FAST_PATH, transcript_full.jsonl Truncation Shield & Destructive DDL Guard
runGate('1.18 DB_HOTFIX_FAST_PATH, transcript_full.jsonl Shield & Destructive DDL Guard', () => {
  const srv = require(SERVER_PATH);
  const mockWs = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pg_g18_hotfix_'));
  const fixSql = path.join(mockWs, 'fix.sql');
  const mockTranscript = path.join(mockWs, 'transcript.jsonl');
  const mockFullTranscript = path.join(mockWs, 'transcript_full.jsonl');
  const wsHash = require('node:crypto').createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(getIsolatedPgHome(home), 'workspaces', `workspace-${wsHash}.json`);

  try {
    fs.mkdirSync(mockWs, { recursive: true });
    fs.writeFileSync(fixSql, '-- initial\n', 'utf8');

    // 1. Refuse fast_path when latest USER_INPUT lacks DB error signature
    writeAgedTxSync(mockTranscript, JSON.stringify({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      content: 'Please refactor the dashboard alignment.'
    }) + '\n', 'utf8');
    const noSigRes = srv.handleToolCall('planning_approve_execution', {
      fast_path: 'db_error_log',
      target_files: ['fix.sql'],
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(noSigRes.isError && noSigRes.content[0].text.includes('BLOCKED_BY_MISSING_DB_ERROR_SIGNATURE'), 'Must block fast_path when no DB error signature is present');

    // 2. Recover real DB error from transcript_full.jsonl when compact transcript.jsonl has truncated_fields
    writeAgedTxSync(mockTranscript, JSON.stringify({
      step_index: 9,
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      truncated_fields: ['content'],
      content: 'Here is the log...'
    }) + '\n', 'utf8');
    fs.writeFileSync(mockFullTranscript, JSON.stringify({
      step_index: 9,
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      content: "SqlException (0x80131904): Msg 207, Level 16, State 1, Procedure dbo.sp_GetSamples, Line 42\nInvalid column name 'Foo'."
    }) + '\n', 'utf8');

    const tooManyFiles = srv.handleToolCall('planning_approve_execution', {
      fast_path: 'db_error_log',
      target_files: ['a.sql', 'b.sql', 'c.sql', 'd.sql'],
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(tooManyFiles.isError && tooManyFiles.content[0].text.includes('BLOCKED_BY_HOTFIX_SCOPE_EXCEEDED'), 'Must block fast_path when >3 target files are requested');

    const unlockHotfix = srv.handleToolCall('planning_approve_execution', {
      fast_path: 'db_error_log',
      target_files: ['fix.sql'],
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!unlockHotfix.isError && unlockHotfix.content[0].text.includes('[DB_HOTFIX_UPLOAD_CONTRACT: MODE=SQL_ONLY_NO_APP_OFFLINE') && unlockHotfix.content[0].text.includes('Web.config,*.lic,db_update_completed.txt'), 'Must unlock DB_HOTFIX_FAST_PATH via transcript_full.jsonl with SQL-only upload contract');

    // 3. Destructive DDL DROP TABLE Patients blocked vs safe DROP TABLE #tmp + CREATE OR ALTER PROCEDURE allowed
    fs.writeFileSync(fixSql, 'DROP TABLE Patients;\n', 'utf8');
    const destructiveBlocked = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Attempt destructive fix',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(destructiveBlocked.isError && destructiveBlocked.content[0].text.includes('BLOCKED_BY_DESTRUCTIVE_DB_HOTFIX'), 'Must block permanent DROP TABLE on fast_path');

    fs.writeFileSync(fixSql, 'DROP TABLE #tmp_ids;\nCREATE OR ALTER PROCEDURE dbo.sp_GetSamples AS SELECT 1;\n', 'utf8');
    const safeDone = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Fixed column in sp_GetSamples',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!safeDone.isError && safeDone.content[0].text.includes('STAGE_1_DISCUSSION'), 'Safe temp-table + CREATE OR ALTER hotfix must complete and relock to STAGE_1_DISCUSSION');
  } finally {
    if (fs.existsSync(mockWs)) fs.rmSync(mockWs, { recursive: true, force: true });
    if (fs.existsSync(mockStateFile)) fs.unlinkSync(mockStateFile);
  }
});

// Gate 19: PF-1 Conditional Final-Step Deployment & RFC Lege Artis Gate
runGate('1.19 PF-1 Conditional Final-Step Deployment & RFC Lege Artis Gate', () => {
  const srv = require(SERVER_PATH);
  const mockWs = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pg_g19_pf1_'));
  const mockPlan = path.join(mockWs, 'plan_pf1.md');
  const mockTranscript = path.join(mockWs, 'transcript.jsonl');
  const wsHash = require('node:crypto').createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(getIsolatedPgHome(home), 'workspaces', `workspace-${wsHash}.json`);

  try {
    fs.mkdirSync(path.join(mockWs, 'rfcs'), { recursive: true });
    fs.mkdirSync(path.join(mockWs, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(mockWs, 'mcps', 'planning-guard'), { recursive: true });
    fs.writeFileSync(path.join(mockWs, 'rfcs', 'Antigravity_RFC_Sample.md'), '# RFC\n', 'utf8');
    fs.writeFileSync(path.join(mockWs, 'tests', 'sync_all_gists.js'), '// sync\n', 'utf8');
    fs.writeFileSync(path.join(mockWs, 'mcps', 'planning-guard', 'server.js'), '// srv\n', 'utf8');
    writeAgedTxSync(mockTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).' }) + '\n', 'utf8');

    const noDeploySteps = [
      '[STEP_1 | FILE: mcps/planning-guard/server.js | OP: EDIT | MODEL: HYDROGEN_XHIGH | SUMMARY: Update server]',
      '[STEP_2 | FILE: tests/test_rfc.js | OP: TEST | MODEL: HYDROGEN_HIGH | SUMMARY: Run unit tests]'
    ];
    const rNoDeploy = srv.auditBlueprintPreflight(
      noDeploySteps,
      mockPlan,
      ['mcps/planning-guard/server.js'],
      mockWs,
      {
        enforce_deployment_gate: true,
        enforce_preflight_audit: true,
        plan_content: noDeploySteps.join('\n') + '\n## Blind-Spot / Edge-Case Countermeasures\n- Checked.\n'
      }
    );
    assert.ok(!rNoDeploy.ok && rNoDeploy.errorText.includes('BLOCKED_BY_FINAL_STEP_DEPLOYMENT_GATE'), 'Must reject mcps/* blueprint whose final step lacks live deployment');

    const deployNoRfcSteps = [
      '[STEP_1 | FILE: mcps/planning-guard/server.js | OP: EDIT | MODEL: HYDROGEN_XHIGH | SUMMARY: Update server]',
      '[STEP_2 | MODEL: HYDROGEN_HIGH | SUMMARY: Run node mcps/planning-guard/install.js --yes live deploy & verify parity]'
    ];
    const rNoRfc = srv.auditBlueprintPreflight(
      deployNoRfcSteps,
      mockPlan,
      ['mcps/planning-guard/server.js'],
      mockWs,
      {
        enforce_deployment_gate: true,
        enforce_preflight_audit: true,
        plan_content: deployNoRfcSteps.join('\n') + '\n## Blind-Spot / Edge-Case Countermeasures\n- Checked.\n'
      }
    );
    assert.ok(!rNoRfc.ok && rNoRfc.errorText.includes('BLOCKED_BY_RFC_LEGE_ARTIS_GATE'), 'Must require RFC version sync + sync_all_gists parity in final step for RFC-governed repo');

    const validDeployRfcSteps = [
      '[STEP_1 | FILE: mcps/planning-guard/server.js | OP: EDIT | MODEL: HYDROGEN_XHIGH | SUMMARY: Update server]',
      '[STEP_2 | MODEL: HYDROGEN_HIGH | SUMMARY: Update RFC version lege artis, deploy via install.js --yes, verify parity, and run node tests/sync_all_gists.js --verify]'
    ];
    const rValid = srv.auditBlueprintPreflight(
      validDeployRfcSteps,
      mockPlan,
      ['mcps/planning-guard/server.js'],
      mockWs,
      {
        enforce_deployment_gate: true,
        enforce_preflight_audit: true,
        plan_content: validDeployRfcSteps.join('\n') + '\n## Blind-Spot / Edge-Case Countermeasures\n- Checked.\n'
      }
    );
    assert.ok(rValid.ok, `Valid final-step deploy + RFC lege artis sync must pass PF-1 (got: ${rValid.errorText})`);
  } finally {
    if (fs.existsSync(mockWs)) fs.rmSync(mockWs, { recursive: true, force: true });
    if (fs.existsSync(mockStateFile)) fs.unlinkSync(mockStateFile);
  }
});

// Gate 20: Windows SVN Anti-Swarm / Worktree Sentry (RFC-003 v3.2.0)
runGate('1.20 Windows SVN Anti-Swarm & Worktree Sentry (BLOCKED_BY_SVN_WORKTREE_INCOMPATIBILITY)', () => {
  const srv = require(SERVER_PATH);
  const mockWs = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pg_g20_svn_'));
  const mockPlan = path.join(mockWs, 'plan_svn.md');
  const mockTranscript = path.join(mockWs, 'transcript.jsonl');
  const targetJs = path.join(mockWs, 'target.js');
  const wsHash = require('node:crypto').createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(getIsolatedPgHome(home), 'workspaces', `workspace-${wsHash}.json`);

  try {
    fs.mkdirSync(path.join(mockWs, '.svn'), { recursive: true });
    fs.writeFileSync(targetJs, 'const x = 1;\n', 'utf8');
    writeAgedTxSync(mockTranscript, JSON.stringify({
      source: 'USER_EXPLICIT',
      content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).'
    }) + '\n', 'utf8');

    const planRes = srv.handleToolCall('planning_cplan', {
      feature: 'SVN Anti-Swarm Test',
      plan_path: mockPlan,
      plan_content: [
        '[STEP_1 | FILE: target.js | OP: EDIT | MODEL: HYDROGEN_HIGH | SUMMARY: Update target.js]',
        '## Blind-Spot / Edge-Case Countermeasures',
        '- Verified SVN worktree guard.'
      ].join('\n'),
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!planRes.isError, 'cplan on SVN repo must succeed on Neon High');

    writeAgedTxSync(mockTranscript, JSON.stringify({
      source: 'USER_EXPLICIT',
      content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (High).'
    }) + '\n', 'utf8');

    const unlockRes = srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'go all',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!unlockRes.isError, 'Hydrogen unlock on SVN repo must succeed');
    fs.writeFileSync(targetJs, 'const x = 2;\n', 'utf8');

    const preUnlockIso = new Date(Date.now() - 60000).toISOString();
    const postUnlockIso = new Date(Date.now() + 60000).toISOString();

    // 1. Pre-unlock historical swarm or USER_INPUT prose mentioning swarm/share must NEVER self-block
    fs.writeFileSync(mockTranscript, [
      JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (High).' }),
      JSON.stringify({ type: 'USER_INPUT', created_at: postUnlockIso, content: 'Avoid swarm(action: "add") and Workspace: "share" or "branch".' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: preUnlockIso, tool_calls: [{ name: 'swarm', args: { action: 'add', name: 'old' } }] }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: postUnlockIso, tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Model: 'inherit', Workspace: 'inherit', Prompt: 'Inspect' } }] })
    ].join('\n') + '\n', 'utf8');

    const okInheritRes = srv.hasDisallowedSvnSwarmOrWorktreeCall(fs.readFileSync(mockTranscript, 'utf8'), -1, new Date().toISOString());
    assert.strictEqual(okInheritRes.blocked, false, 'Pre-unlock calls, USER_INPUT prose, and Workspace: "inherit" must NOT trigger SVN block');

    // 2. Post-unlock PLANNER_RESPONSE swarm(action: "add") in .svn-only workspace MUST block
    fs.writeFileSync(mockTranscript, [
      JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (High).' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: postUnlockIso, tool_calls: [{ name: 'swarm', args: { action: 'add', name: 'worker1' } }] })
    ].join('\n') + '\n', 'utf8');
    const swarmBlocked = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Attempted swarm add in SVN',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(swarmBlocked.isError && swarmBlocked.content[0].text.includes('BLOCKED_BY_SVN_WORKTREE_INCOMPATIBILITY'), 'Must block post-unlock swarm(action: "add") in .svn-only workspace');

    // 3. Post-unlock PLANNER_RESPONSE invoke_subagent(Workspace: "share" and "branch") MUST block
    fs.writeFileSync(mockTranscript, [
      JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (High).' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: postUnlockIso, tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'self', Model: 'inherit', Workspace: 'share', Prompt: 'Run' } }] })
    ].join('\n') + '\n', 'utf8');
    const shareBlocked = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Attempted Workspace: share in SVN',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(shareBlocked.isError && shareBlocked.content[0].text.includes('BLOCKED_BY_SVN_WORKTREE_INCOMPATIBILITY'), 'Must block Workspace: "share" in .svn-only workspace');

    const branchCheck = srv.hasDisallowedSvnSwarmOrWorktreeCall(
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: postUnlockIso, tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'self', Workspace: 'branch' } }] }),
      -1,
      new Date().toISOString()
    );
    assert.strictEqual(branchCheck.blocked, true, 'Must flag invoke_subagent(Workspace: "branch")');

    // 4. Clean Workspace: "inherit" completes step cleanly in .svn-only workspace
    fs.writeFileSync(mockTranscript, [
      JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (High).' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: postUnlockIso, tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Model: 'inherit', Workspace: 'inherit', Prompt: 'Read' } }] })
    ].join('\n') + '\n', 'utf8');
    const cleanComplete = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Completed step using Workspace: inherit',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!cleanComplete.isError, `Expected clean step completion with Workspace: "inherit", got: ${cleanComplete.content[0].text}`);
  } finally {
    if (fs.existsSync(mockWs)) fs.rmSync(mockWs, { recursive: true, force: true });
    if (fs.existsSync(mockStateFile)) fs.unlinkSync(mockStateFile);
  }
});

// Gate 22: RFC-003 v3.2.1 PLANNER_RESPONSE.model Fallback, (Medium) Stage-2 Rejection & Memoised TreeHash
runGate('1.22 RFC-003 v3.2.1 PLANNER_RESPONSE.model Fallback, (Medium) Stage-2 Rejection & Memoised TreeHash', () => {
  const srv = require(SERVER_PATH);
  const mockWs = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pg_g22_v321_'));
  const mockPlan = path.join(mockWs, 'plan_v321.md');
  const mockTranscript = path.join(mockWs, 'transcript.jsonl');
  const targetFile = path.join(mockWs, 'module.js');
  const wsHash = require('node:crypto').createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(getIsolatedPgHome(home), 'workspaces', `workspace-${wsHash}.json`);

  try {
    fs.mkdirSync(mockWs, { recursive: true });
    fs.writeFileSync(targetFile, 'const x = 1;\n', 'utf8');

    // 1. NO_MODEL_SELECTION_TAG fallback via PLANNER_RESPONSE.model
    writeAgedTxSync(mockTranscript, JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: 'Blueprint please'
    }) + '\n' + JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      content: 'Planning'
    }) + '\n', 'utf8');
    const cplanNeonFallback = srv.handleToolCall('planning_cplan', {
      feature: 'v330 Fallback Test',
      plan_path: mockPlan,
      plan_content: '[STEP_1 | FILE: module.js | OP: EDIT | MODEL: HYDROGEN_HIGH | SUMMARY: Edit module]\n## Blind-Spot / Edge-Case Countermeasures\n- Verified.',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!cplanNeonFallback.isError, 'PLANNER_RESPONSE.model gemini-4-neon-high must satisfy Stage 1 cplan sentry without settings tag');

    // 2. Reject (Medium) via PLANNER_RESPONSE.model on both planning_approve_execution and mid-sprint planning_step_complete
    writeAgedTxSync(mockTranscript, JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: 'sprint'
    }) + '\n' + JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-hydrogen-medium',
      content: 'Attempting medium'
    }) + '\n', 'utf8');
    const medUnlockBlock = srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(medUnlockBlock.isError && medUnlockBlock.content[0].text.includes('BLOCKED_BY_RETIRED_OR_WEAK_MODEL'), 'Must reject gemini-4-hydrogen-medium in planning_approve_execution');

    writeAgedTxSync(mockTranscript, JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-hydrogen-xhigh',
      content: 'Unlocked XHigh'
    }) + '\n', 'utf8');
    const xhighUnlock = srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!xhighUnlock.isError, 'Must unlock Stage 2 on gemini-4-hydrogen-xhigh fallback');

    fs.writeFileSync(targetFile, 'const x = 2;\n', 'utf8');
    fs.appendFileSync(mockTranscript, JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-hydrogen-medium',
      content: 'Mid-sprint downgrade to medium'
    }) + '\n', 'utf8');
    const medStepBlock = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Attempt completion on Medium',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(medStepBlock.isError && medStepBlock.content[0].text.includes('BLOCKED_BY_RETIRED_OR_WEAK_MODEL'), 'Must reject mid-sprint switch to (Medium) in planning_step_complete');

    // 3. Invalidated (size, mtimeMs) SHA-256 memoisation + windowsHide execFileSync in getSanitisedTreeHash
    const pkgParent = path.resolve(__dirname, '../..');
    const vcsRoot = (fs.existsSync(path.join(pkgParent, '.svn')) || fs.existsSync(path.join(pkgParent, '.git')))
      ? pkgParent
      : ((fs.existsSync(path.join(process.cwd(), '.svn')) || fs.existsSync(path.join(process.cwd(), '.git'))) ? process.cwd() : mockWs);
    srv.invalidateTreeHashCache(vcsRoot);
    const h1 = srv.getSanitisedTreeHash(vcsRoot);
    assert.ok(h1, 'getSanitisedTreeHash must return a non-empty hash/marker');
    if (vcsRoot !== mockWs) assert.notStrictEqual(h1, 'untracked');
    assert.ok(srv.fileSha256Cache.size >= 0);
    const h2 = srv.getSanitisedTreeHash(vcsRoot);
    assert.strictEqual(h2, h1, 'Warm getSanitisedTreeHash call must return identical hash');
    srv.invalidateTreeHashCache(vcsRoot);
    const h3 = srv.getSanitisedTreeHash(vcsRoot);
    assert.strictEqual(h3, h1, 'Invalidated getSanitisedTreeHash call must recompute identical deterministic hash');
  } finally {
    if (fs.existsSync(mockWs)) fs.rmSync(mockWs, { recursive: true, force: true });
    if (fs.existsSync(mockStateFile)) fs.unlinkSync(mockStateFile);
  }
});

// Gate 23: RFC-003 v3.3.0 Stage 1 Synchronous MCP Reconnaissance & Anti-Neon-Clone Advisory (BS-6)
runGate('1.23 Stage 1 Synchronous MCP Reconnaissance & Anti-Neon-Clone Advisory', () => {
  const srvSrc = readAllRuntimeSources();
  const instSrc = fs.readFileSync(path.join(__dirname, 'install.js'), 'utf8');
  const instrSrc = fs.readFileSync(path.join(__dirname, 'instructions.md'), 'utf8');

  assert.ok(!srvSrc.includes('invoke_subagent(TypeName: "research", Model: "inherit")'), 'server.js must not recommend Stage 1 research inherit clone');
  assert.ok(srvSrc.includes('workbench_find_files') && srvSrc.includes('workbench_get_symbol_body'), 'server.js STAGE_1_READ_SENTRY_ALERT must recommend synchronous MCP tools');
  assert.ok(!instSrc.includes('or `Model: "inherit"`'), 'install.js GEMINI.md invariants must not recommend Stage 1 Model: "inherit"');
  assert.ok(!instrSrc.includes('invoke_subagent(TypeName: "research", Model: "flash")'), 'instructions.md must not recommend Stage 1 Model: "flash" research subagent');

  const srv = require(SERVER_PATH);
  assert.strictEqual(srv.detectStage1CarbonResearchClone, srv.detectStage1PlannerResearchClone, 'BS-06: detectStage1CarbonResearchClone compatibility alias must point to detectStage1PlannerResearchClone');
  const mockWs = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pg_g23_bs6_'));
  const mockPlan = path.join(mockWs, 'plan_v330.md');
  const mockTranscript = path.join(mockWs, 'transcript.jsonl');
  const wsHash = require('node:crypto').createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(getIsolatedPgHome(home), 'workspaces', `workspace-${wsHash}.json`);

  try {
    fs.mkdirSync(mockWs, { recursive: true });
    fs.writeFileSync(path.join(mockWs, 'target.js'), 'const a = 1;\n', 'utf8');

    fs.writeFileSync(mockTranscript, [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Survey repo' }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        model: 'gemini-4-neon-high',
        tool_calls: [
          { name: 'invoke_subagent', args: { TypeName: 'research', Model: 'inherit', Role: 'Codebase Scout', Prompt: 'Scan' } },
          { name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Second Scout', Prompt: 'Scan' } },
          { name: 'invoke_subagent', args: { TypeName: 'browser', Model: 'flash', Role: 'Web Check', Prompt: 'Open' } }
        ]
      })
    ].join('\n') + '\n', 'utf8');

    const cloneRes = srv.detectStage1PlannerResearchClone(mockTranscript);
    assert.strictEqual(cloneRes.detected, true, 'detectStage1PlannerResearchClone must flag Neon research inherit/omitted spawns');
    assert.strictEqual(cloneRes.count, 2, 'Expected exact count of 2 Neon research clones (browser exempt)');
    assert.ok(cloneRes.warning.includes('[STAGE_1_PLANNER_SUBAGENT_WARNING]'), 'Warning must carry [STAGE_1_PLANNER_SUBAGENT_WARNING]');

    const hydroRes = srv.detectStage1PlannerResearchClone(mockTranscript, { isNeon: false, isCarbon: false, isClaudeOpus: false, rawLabel: 'Gemini 4 Hydrogen (XHigh)' });
    assert.strictEqual(hydroRes.detected, false, 'Hydrogen telemetry must not trigger Neon Stage 1 clone warning');

    const statusOut = srv.handleToolCall('planning_get_status', { workspace_path: mockWs, transcript_path: mockTranscript });
    assert.ok(!statusOut.isError && statusOut.content[0].text.includes('[STAGE_1_PLANNER_SUBAGENT_WARNING]'), 'Stage 1 status must surface non-blocking [STAGE_1_PLANNER_SUBAGENT_WARNING]');

    const cplanOut = srv.handleToolCall('planning_cplan', {
      feature: 'v330 BS-6 Verify',
      plan_path: mockPlan,
      plan_content: '[STEP_1 | FILE: target.js | OP: EDIT | MODEL: HYDROGEN_HIGH | SUMMARY: Edit target]\n## Blind-Spot / Edge-Case Countermeasures\n- Verified.',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!cplanOut.isError && cplanOut.content[0].text.includes('[STAGE_1_PLANNER_SUBAGENT_WARNING]'), 'planning_cplan must stay non-blocking while surfacing [STAGE_1_PLANNER_SUBAGENT_WARNING]');
  } finally {
    try {
      if (fs.existsSync(mockWs)) fs.rmSync(mockWs, { recursive: true, force: true });
      if (fs.existsSync(mockStateFile)) fs.unlinkSync(mockStateFile);
    } catch (cleanupErr) {
      void cleanupErr;
    }
  }
});

// Gate 24: RFC-003 v3.3.0 NEON_HIGH-First Advisories, Cross-Family Switch Pause & 2-Strike Escalation Ladder
runGate('1.24 RFC-003 v3.3.0 NEON_HIGH Ordering/Ratio Advisories, Cross-Family Pause & 2-Strike Escalation', () => {
  const srv = require(SERVER_PATH);
  const mockWs = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pg_g24_ladder_'));
  const mockPlan = path.join(mockWs, 'plan_v330_ladder.md');
  const mockTranscript = path.join(mockWs, 'transcript.jsonl');
  const f1 = path.join(mockWs, 'step1_neon.js');
  const f2 = path.join(mockWs, 'step2_hard.js');
  const wsHash = require('node:crypto').createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(getIsolatedPgHome(home), 'workspaces', `workspace-${wsHash}.json`);

  try {
    fs.mkdirSync(mockWs, { recursive: true });
    fs.writeFileSync(f1, 'const n = 1;\n', 'utf8');
    fs.writeFileSync(f2, 'const h = 1;\n', 'utf8');
    writeAgedTxSync(mockTranscript, JSON.stringify({
      source: 'USER_EXPLICIT',
      content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).'
    }) + '\n', 'utf8');

    // 1. Out-of-order & >50% NEON_HIGH ratio triggers non-blocking advisories
    const badOrderPlan = [
      '[STEP_1 | FILE: step2_hard.js | OP: EDIT | MODEL: HYDROGEN_HIGH | SUMMARY: Edit step 2]',
      '[STEP_2 | FILE: step1_neon.js | OP: EDIT | MODEL: NEON_HIGH | SUMMARY: Cross-layer refactor]',
      '[STEP_3 | FILE: step1_neon.js | OP: EDIT | MODEL: NEON_HIGH | SUMMARY: Follow-up Neon]',
      '## Blind-Spot / Edge-Case Countermeasures',
      '- Checked ordering and ratio.'
    ].join('\n');
    const cplanAdv = srv.handleToolCall('planning_cplan', {
      feature: 'Neon Ordering Ratio Advisory Test',
      plan_path: mockPlan,
      plan_content: badOrderPlan,
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!cplanAdv.isError, 'Ordering/ratio advisories must be non-blocking');
    assert.ok(cplanAdv.content[0].text.includes('[NEON_HIGH_ORDERING_ADVISORY:'), 'Must emit [NEON_HIGH_ORDERING_ADVISORY] when NEON_HIGH follows HYDROGEN_*');
    assert.ok(cplanAdv.content[0].text.includes('[NEON_HIGH_RATIO_ADVISORY:'), 'Must emit [NEON_HIGH_RATIO_ADVISORY] when >50% steps are NEON_HIGH');

    // 2. NEON_HIGH-first plan emits STAY directive; Step 1 executes on Neon (High) then pauses at cross-family transition to Step 2 (HYDROGEN_XHIGH)
    const goodOrderPlan = [
      '[STEP_1 | FILE: step1_neon.js | OP: EDIT | MODEL: NEON_HIGH | SUMMARY: Cross-layer Neon phase]',
      '[STEP_2 | FILE: step2_hard.js | OP: EDIT | MODEL: HYDROGEN_XHIGH | ANCHOR: "const h = 1;" | SUMMARY: Hard Hydrogen XHigh phase]',
      '[STEP_3 | FILE: step2_hard.js | OP: EDIT | MODEL: HYDROGEN_HIGH | SUMMARY: Docs/cleanup phase]',
      '## Blind-Spot / Edge-Case Countermeasures',
      '- Tested 3-tier ladder.'
    ].join('\n');
    const cplanStay = srv.handleToolCall('planning_cplan', {
      feature: 'Three-Tier Stay & Escalation Test',
      plan_path: mockPlan,
      plan_content: goodOrderPlan,
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!cplanStay.isError);
    assert.ok(cplanStay.content[0].text.includes('STAY on "Gemini 4 Neon (High)"'), 'cplan on Neon (High) with Phase 1 NEON_HIGH must emit STAY directive');
    assert.ok(cplanStay.content[0].text.includes('[HUD_NEXT_ACTION]: Stay on "Gemini 4 Neon (High)"'), 'HUD must indicate zero switch needed for Phase 1 NEON_HIGH');

    const unlockNeonP1 = srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!unlockNeonP1.isError, 'Must unlock Phase 1 NEON_HIGH on Gemini 4 Neon (High)');

    fs.writeFileSync(f1, 'const n = 2;\n', 'utf8');
    const step1Done = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Completed Step 1 on Neon (High)',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!step1Done.isError && step1Done.content[0].text.includes('[PHASE_MODEL_SWITCH_DIRECTIVE: REQUIRED'), 'Cross-family NEON_HIGH -> HYDROGEN_XHIGH transition must emit REQUIRED switch directive');
    assert.ok(step1Done.content[0].text.includes('CROSS-FAMILY MODEL SWITCH PAUSE'), 'Cross-family transition must safely pause batch execution to STAGE_1_DISCUSSION');

    // 3. Persisted 2-Strike Escalation Ladder on Step 2:
    // Strike on HYDROGEN_HIGH -> advise HYDROGEN_XHIGH
    writeAgedTxSync(mockTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (High).' }) + '\n', 'utf8');
    assert.ok(!srv.handleToolCall('planning_approve_execution', { developer_confirmation: 'sprint', transcript_path: mockTranscript, workspace_path: mockWs }).isError);
    const failH4H = srv.handleToolCall('planning_step_fail', {
      step_number: 2,
      failure_reason: 'Complex edge case on Hydrogen High',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(failH4H.isError && failH4H.content[0].text.includes('Gemini 4 Hydrogen (XHigh)') && failH4H.content[0].text.includes('HYDROGEN_HIGH'), 'Strike on HYDROGEN_HIGH must advise Gemini 4 Hydrogen (XHigh)');

    // Strike 1 on HYDROGEN_XHIGH -> advise retry on HYDROGEN_XHIGH
    writeAgedTxSync(mockTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh).' }) + '\n', 'utf8');
    assert.ok(!srv.handleToolCall('planning_approve_execution', { developer_confirmation: 'go', transcript_path: mockTranscript, workspace_path: mockWs }).isError);
    const failXHigh1 = srv.handleToolCall('planning_step_fail', {
      step_number: 2,
      failure_reason: 'First failure on XHigh',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(failXHigh1.isError && failXHigh1.content[0].text.includes('Strike 1/2 on HYDROGEN_XHIGH'), '1st XHigh failure must record Strike 1/2');

    // Strike 2 on HYDROGEN_XHIGH -> escalate Step 2 to Gemini 4 Neon (High) and verify unlock succeeds on Neon (High)
    assert.ok(!srv.handleToolCall('planning_approve_execution', { developer_confirmation: 'go', transcript_path: mockTranscript, workspace_path: mockWs }).isError);
    const failXHigh2 = srv.handleToolCall('planning_step_fail', {
      step_number: 2,
      failure_reason: 'Second failure on XHigh',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(failXHigh2.isError && failXHigh2.content[0].text.includes('2-Strike Escalation') && failXHigh2.content[0].text.includes('Gemini 4 Neon (High)'), '2nd XHigh failure must escalate to Gemini 4 Neon (High)');

    const persistedState = JSON.parse(fs.readFileSync(mockStateFile, 'utf8'));
    assert.strictEqual(persistedState.step_fail_counts['2'].escalated_tier, 'NEON_HIGH', 'Must persist escalated_tier === NEON_HIGH for Step 2');
    assert.strictEqual(persistedState.step_fail_counts['2'].by_tier.HYDROGEN_XHIGH, 2, 'Must persist exact per-tier strike count');

    writeAgedTxSync(mockTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).' }) + '\n', 'utf8');
    const unlockEscalatedNeon = srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'go',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!unlockEscalatedNeon.isError, 'Escalated Step 2 must unlock on Gemini 4 Neon (High) after 2-strike escalation');
  } finally {
    if (fs.existsSync(mockWs)) fs.rmSync(mockWs, { recursive: true, force: true });
    if (fs.existsSync(mockStateFile)) fs.unlinkSync(mockStateFile);
  }
});

// Gate 25 (1.25): RFC-003 v3.4.0 ANIR-Plan v4.0 Zero-Prose Linter, Hydrogen <<<REPLACE, Test Diff & Root Pollution Guards
runGate('1.25 RFC-003 v3.4.0 ANIR-Plan v4.0 Compiler, ccplan 4-Gate Linter & Integrity Guards', () => {
  const srv = require(SERVER_PATH);
  const mockWs = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pg_g25_v340_'));
  const mockPlan = path.join(mockWs, 'plan_v4.md');
  const mockTranscript = path.join(mockWs, 'transcript.jsonl');
  const targetJs = path.join(mockWs, 'target.js');
  const wsHash = require('node:crypto').createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(getIsolatedPgHome(home), 'workspaces', `workspace-${wsHash}.json`);

  try {
    fs.mkdirSync(path.join(mockWs, 'mcps', 'sample-guard'), { recursive: true });
    fs.mkdirSync(path.join(mockWs, 'mcps', 'planning-guard'), { recursive: true });
    fs.mkdirSync(path.join(mockWs, 'bundle'), { recursive: true });
    fs.mkdirSync(path.join(mockWs, 'tests'), { recursive: true });
    fs.writeFileSync(targetJs, 'const tabTitle = "Active Tab";\nconst a = 1;\nconst b = 2;\n', 'utf8');
    fs.writeFileSync(path.join(mockWs, 'mcps', 'sample-guard', 'server.js'), 'const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(mockWs, 'mcps', 'sample-guard', 'verify.js'), '// v\n', 'utf8');
    fs.writeFileSync(path.join(mockWs, 'mcps', 'sample-guard', 'package.json'), '{"version":"1.0.0"}\n', 'utf8');
    fs.writeFileSync(path.join(mockWs, 'mcps', 'sample-guard', 'install.js'), '// i\n', 'utf8');
    fs.writeFileSync(path.join(mockWs, 'mcps', 'planning-guard', 'install.js'), '// pgi\n', 'utf8');
    fs.writeFileSync(path.join(mockWs, 'bundle', 'install.js'), '// bi\n', 'utf8');
    writeAgedTxSync(mockTranscript, JSON.stringify({
      source: 'USER_EXPLICIT',
      content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).'
    }) + '\n', 'utf8');

    // (1) BLOCKED_BY_PROSE_PLAN_VIOLATION (heading + >2 consecutive non-tag prose lines)
    const proseHeadingRes = srv.handleToolCall('planning_cplan', {
      feature: 'Prose Heading Block',
      plan_path: mockPlan,
      enforce_anir_v4: true,
      plan_content: [
        '## Architectural Overview',
        '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1]',
        '[OP_1.1: EDIT target.js #L1-L3]',
        '[BLINDSPOT_COUNTERMEASURES]'
      ].join('\n'),
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(proseHeadingRes.isError && proseHeadingRes.content[0].text.includes('BLOCKED_BY_PROSE_PLAN_VIOLATION'), 'Must reject prose Architectural heading');

    const proseLinesRes = srv.handleToolCall('planning_cplan', {
      feature: 'Prose Lines Block',
      plan_path: mockPlan,
      enforce_anir_v4: true,
      plan_content: [
        '[ANIR_PLAN | VER: 4.0 | PROFILE: HYDROGEN]',
        'This first prose line explains background.',
        'This second prose line continues explaining.',
        'This third consecutive prose line exceeds limit.',
        '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1]',
        '[OP_1.1: EDIT target.js #L1-L3]',
        '[BLINDSPOT_COUNTERMEASURES]'
      ].join('\n'),
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(proseLinesRes.isError && proseLinesRes.content[0].text.includes('BLOCKED_BY_PROSE_PLAN_VIOLATION'), 'Must reject >2 consecutive non-tag prose lines');

    // (2) BLOCKED_BY_MISSING_ANIR_OPCODES
    const missingOpsRes = srv.handleToolCall('planning_cplan', {
      feature: 'Missing ANIR Opcodes',
      plan_path: mockPlan,
      plan_content: [
        '[ANIR_PLAN | VER: 4.0 | PROFILE: HYDROGEN]',
        '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1]',
        'Modify target.js safely',
        '[BLINDSPOT_COUNTERMEASURES]'
      ].join('\n'),
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(missingOpsRes.isError && missingOpsRes.content[0].text.includes('BLOCKED_BY_MISSING_ANIR_OPCODES'), 'Must reject step referencing code file without [OP_k.m:]');

    // (3) BLOCKED_BY_UNSAFE_PWSH_CMD (=>, &&, \\', ~/)
    for (const badCmd of [
      '[VERIFY_1: node -e "console.log([1].map(x => x))"]',
      '[VERIFY_1: node -e "const x = 1 && 2"]',
      '[CMD_1: node -e "console.log(\'a\\\'b\')"]',
      '[CMD_1: node "~/helper.js"]'
    ]) {
      const unsafeRes = srv.handleToolCall('planning_cplan', {
        feature: 'Unsafe Pwsh Cmd',
        plan_path: mockPlan,
        plan_content: [
          '[ANIR_PLAN | VER: 4.0 | PROFILE: HYDROGEN]',
          '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1]',
          '[OP_1.1: EDIT target.js #L1-L3]',
          badCmd,
          '[BLINDSPOT_COUNTERMEASURES]'
        ].join('\n'),
        transcript_path: mockTranscript,
        workspace_path: mockWs
      });
      assert.ok(unsafeRes.isError && unsafeRes.content[0].text.includes('BLOCKED_BY_UNSAFE_PWSH_CMD'), `Must reject unsafe pwsh command: ${badCmd}`);
    }

    // (4) BLOCKED_BY_MUTATING_VERIFY_CMD
    const mutVerifyRes = srv.handleToolCall('planning_cplan', {
      feature: 'Mutating Verify Cmd',
      plan_path: mockPlan,
      plan_content: [
        '[ANIR_PLAN | VER: 4.0 | PROFILE: HYDROGEN]',
        '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1]',
        '[OP_1.1: EDIT target.js #L1-L3]',
        '[VERIFY_1: node tests/sync_all_gists.js]',
        '[BLINDSPOT_COUNTERMEASURES]'
      ].join('\n'),
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(mutVerifyRes.isError && mutVerifyRes.content[0].text.includes('BLOCKED_BY_MUTATING_VERIFY_CMD'), 'Must reject sync_all_gists.js without --check-only in [VERIFY_k]');

    // (5) BLOCKED_BY_MCP_DEPLOY_ORDER_HAZARD
    const hazardRes = srv.handleToolCall('planning_cplan', {
      feature: 'MCP Deploy Order Hazard',
      plan_path: mockPlan,
      plan_content: [
        '[ANIR_PLAN | VER: 4.0 | PROFILE: HYDROGEN]',
        '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1]',
        '[OP_1.1: EDIT target.js #L1-L3]',
        '[CMD_1: node mcps/planning-guard/install.js -y]',
        '[COMPLETE_1: planning_step_complete(step_number=1)]',
        '[BLINDSPOT_COUNTERMEASURES]'
      ].join('\n'),
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(hazardRes.isError && hazardRes.content[0].text.includes('BLOCKED_BY_MCP_DEPLOY_ORDER_HAZARD'), 'Must reject planning-guard install.js without AGY_SKIP_MCP_REFRESH=1');

    const safeDeployRes = srv.handleToolCall('planning_cplan', {
      feature: 'Safe MCP Deploy Order',
      plan_path: mockPlan,
      plan_content: [
        '[ANIR_PLAN | VER: 4.0 | PROFILE: HYDROGEN]',
        '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1]',
        '[OP_1.1: EDIT target.js #L1-L3]',
        "[CMD_1: $env:AGY_SKIP_MCP_REFRESH='1'; node mcps/planning-guard/install.js -y]",
        '[COMPLETE_1: planning_step_complete(step_number=1)]',
        '[BLINDSPOT_COUNTERMEASURES]'
      ].join('\n'),
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!safeDeployRes.isError, `Must pass with AGY_SKIP_MCP_REFRESH=1 (got: ${safeDeployRes.content[0].text})`);

    // (6) BLOCKED_BY_INVALID_MCP_ARG
    const sessionSchemaPath = path.join(home, '.gemini', 'antigravity', 'mcp', 'session-guard', 'session_get_health.json');
    if (fs.existsSync(sessionSchemaPath)) {
      const invalidArgRes = srv.handleToolCall('planning_cplan', {
        feature: 'Invalid MCP Arg',
        plan_path: mockPlan,
        plan_content: [
          '[ANIR_PLAN | VER: 4.0 | PROFILE: HYDROGEN]',
          '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1]',
          '[OP_1.1: EDIT target.js #L1-L3]',
          '[CALL_1: session_get_health(workspace_path="C:\\\\Users\\\\user\\\\repo", bogus_unknown_arg=true)]',
          '[BLINDSPOT_COUNTERMEASURES]'
        ].join('\n'),
        transcript_path: mockTranscript,
        workspace_path: mockWs
      });
      assert.ok(invalidArgRes.isError && invalidArgRes.content[0].text.includes('BLOCKED_BY_INVALID_MCP_ARG'), 'Must reject invalid MCP tool argument key');
    }

    // (7) BLOCKED_BY_INCOMPLETE_VERSION_BUMP_MANIFEST
    const incBumpRes = srv.handleToolCall('planning_cplan', {
      feature: 'Incomplete Bump Manifest',
      plan_path: mockPlan,
      plan_content: [
        '[ANIR_PLAN | VER: 4.0 | PROFILE: HYDROGEN]',
        '[META: MODULE=mcps/sample-guard | BUMP=1.0.0->1.1.0]',
        '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1]',
        '[OP_1.1: EDIT mcps/sample-guard/server.js #L1-L1]',
        '[BLINDSPOT_COUNTERMEASURES]'
      ].join('\n'),
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(incBumpRes.isError && incBumpRes.content[0].text.includes('BLOCKED_BY_INCOMPLETE_VERSION_BUMP_MANIFEST'), 'Must reject incomplete version bump manifest');

    // (8) BLOCKED_BY_MISSING_ZERO_DELTA_DIRECTIVE
    const zeroDeltaMissing = srv.handleToolCall('planning_cplan', {
      feature: 'Missing Zero Delta Directive',
      plan_path: mockPlan,
      plan_content: [
        '[ANIR_PLAN | VER: 4.0 | PROFILE: HYDROGEN]',
        '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 0]',
        '[VERIFY_1: node -v]',
        '[BLINDSPOT_COUNTERMEASURES]'
      ].join('\n'),
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(zeroDeltaMissing.isError && zeroDeltaMissing.content[0].text.includes('BLOCKED_BY_MISSING_ZERO_DELTA_DIRECTIVE'), 'Must reject FILES: 0 without verify_tree_change=false skip_delta_check=true');

    // (9) Hydrogen multi-<<<REPLACE dry-run + atomic apply + per-step [CONTRACT_1]/[ASSERT_1]/[VERIFY_1] injection
    const validV4Plan = [
      '[ANIR_PLAN | VER: 4.0 | PROFILE: HYDROGEN]',
      '[STEP_1 | MODEL: HYDROGEN_XHIGH | FILES: 1]',
      '[OP_1.1: EDIT target.js #L1-L3 | ANCHOR: "const a = 1;"]',
      'TARGET_START: `const a = 1;`',
      'TARGET_END: `const a = 1;`',
      '<<<REPLACE',
      'const a = 10;',
      'REPLACE>>>',
      'TARGET_START: `const b = 2;`',
      'TARGET_END: `const b = 2;`',
      '<<<REPLACE',
      'const b = 20;',
      'REPLACE>>>',
      '[CONTRACT_1: FIXTURE="title:\\"Active Tab\\"" | OPSEC_PATH="C:\\\\Users\\\\user"]',
      '[ASSERT_1: POS(target_patched) | NEG(unpatched)]',
      '[VERIFY_1: node -c target.js]',
      '[COMPLETE_1: planning_step_complete(step_number=1, auto_verify=true)]',
      '[BLINDSPOT_COUNTERMEASURES]'
    ].join('\n');
    const cplanV4 = srv.handleToolCall('planning_cplan', {
      feature: 'Valid ANIR v4 Multi-Replace',
      plan_path: mockPlan,
      plan_content: validV4Plan,
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!cplanV4.isError, `Valid ANIR v4 plan must pass cplan (got: ${cplanV4.content[0].text})`);

    writeAgedTxSync(mockTranscript, JSON.stringify({
      source: 'USER_EXPLICIT',
      content: 'The user changed setting `Model Selection` from Gemini 4 Neon (High) to Gemini 4 Hydrogen (XHigh).'
    }) + '\n', 'utf8');
    const unlockV4 = srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      apply_compiled_patches: true,
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!unlockV4.isError, `Must unlock valid ANIR v4 Hydrogen plan: ${unlockV4.content[0].text}`);
    assert.ok(unlockV4.content[0].text.includes('Applied Pre-Compiled Patches: 2 slice(s)'), 'Must apply both Hydrogen <<<REPLACE slices atomically');
    assert.ok(unlockV4.content[0].text.includes('[CONTRACT_1:'), 'Must inject [CONTRACT_1]');
    assert.ok(unlockV4.content[0].text.includes('[ASSERT_1:'), 'Must inject [ASSERT_1]');
    assert.ok(unlockV4.content[0].text.includes('[VERIFY_1:'), 'Must inject [VERIFY_1]');
    const updatedTarget = fs.readFileSync(targetJs, 'utf8');
    assert.ok(updatedTarget.includes('const a = 10;') && updatedTarget.includes('const b = 20;'), 'Both slices must be written to target.js');

    // (10) auditTestDiffIntegrity blocking SILENT_CATCH_IN_TEST and passing clean teardown
    const gitWs = path.join(mockWs, '_git_diff_test_');
    fs.mkdirSync(path.join(gitWs, 'tests'), { recursive: true });
    const sampleTestPath = path.join(gitWs, 'tests', 'sample.test.js');
    fs.writeFileSync(sampleTestPath, "const assert = require('node:assert');\nassert.strictEqual(1 + 1, 2);\n", 'utf8');
    cp.execFileSync('git', ['init'], { cwd: gitWs, stdio: 'pipe', windowsHide: true });
    cp.execFileSync('git', ['add', '.'], { cwd: gitWs, stdio: 'pipe', windowsHide: true });
    cp.execFileSync('git', ['-c', 'user.name=Runner', '-c', 'user.email=runner.local', 'commit', '-m', 'init'], { cwd: gitWs, stdio: 'pipe', windowsHide: true });

    const silentCatchSnippet = 'try { JSON.parse("x"); } ' + 'catch (e) ' + '{}';
    fs.writeFileSync(sampleTestPath, `const assert = require('node:assert');\nassert.strictEqual(1 + 1, 2);\n${silentCatchSnippet}\n`, 'utf8');
    const badDiffRes = srv.auditTestDiffIntegrity(gitWs);
    assert.strictEqual(badDiffRes.ok, false, 'auditTestDiffIntegrity must block SILENT_CATCH_IN_TEST');
    assert.ok(badDiffRes.flags.includes('SILENT_CATCH_IN_TEST'), 'Must emit SILENT_CATCH_IN_TEST flag');

    const tautSnippet = 'assert' + '.ok(true);';
    fs.writeFileSync(sampleTestPath, `const assert = require('node:assert');\nassert.strictEqual(1 + 1, 2);\n${tautSnippet}\n`, 'utf8');
    const tautDiffRes = srv.auditTestDiffIntegrity(gitWs);
    assert.strictEqual(tautDiffRes.ok, false, 'auditTestDiffIntegrity must block TAUTOLOGICAL_OR_SKIPPED_TEST');
    assert.ok(tautDiffRes.flags.includes('TAUTOLOGICAL_OR_SKIPPED_TEST'), 'Must emit TAUTOLOGICAL_OR_SKIPPED_TEST flag');

    fs.writeFileSync(sampleTestPath, "const assert = require('node:assert');\n", 'utf8');
    const weakDiffRes = srv.auditTestDiffIntegrity(gitWs);
    assert.strictEqual(weakDiffRes.ok, false, 'auditTestDiffIntegrity must block TEST_ASSERTION_WEAKENED');
    assert.ok(weakDiffRes.flags.includes('TEST_ASSERTION_WEAKENED'), 'Must emit TEST_ASSERTION_WEAKENED flag');

    fs.writeFileSync(sampleTestPath, "const assert = require('node:assert');\nassert.strictEqual(1 + 1, 2);\ntry { JSON.parse('x'); } catch (cleanupErr) { void cleanupErr; }\n", 'utf8');
    const cleanDiffRes = srv.auditTestDiffIntegrity(gitWs);
    assert.strictEqual(cleanDiffRes.ok, true, 'auditTestDiffIntegrity must pass clean catch (cleanupErr) { void cleanupErr; }');

    // (10b) Sandboxed parent-repo receipt isolation: nested __v340_child_ws__ must never inherit parent .git PARTIAL receipt
    const parentGitWs = path.join(mockWs, '_parent_git_repo_');
    const childSynthWs = path.join(parentGitWs, '__v340_child_ws__');
    const childPlan = path.join(childSynthWs, 'plan_child.md');
    const childTranscript = path.join(childSynthWs, 'transcript.jsonl');
    const childNotes = path.join(childSynthWs, 'notes.md');
    const childWsHash = require('node:crypto').createHash('sha256').update(childSynthWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
    const childStateFile = path.join(getIsolatedPgHome(home), 'workspaces', `workspace-${childWsHash}.json`);
    const parentKey = parentGitWs.toLowerCase().replace(/\\/g, '/');
    const hadReceiptsFile = srv.RECEIPTS_FILE && fs.existsSync(srv.RECEIPTS_FILE);
    let prevParentReceipt;
    let hasPrevParentReceipt = false;
    try {
      fs.mkdirSync(path.join(parentGitWs, '.git'), { recursive: true });
      fs.mkdirSync(childSynthWs, { recursive: true });
      fs.writeFileSync(childNotes, 'initial\n', 'utf8');
      fs.writeFileSync(childTranscript, JSON.stringify({
        source: 'USER_EXPLICIT',
        content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).'
      }) + '\n', 'utf8');
      if (srv.RECEIPTS_FILE) {
        fs.mkdirSync(path.dirname(srv.RECEIPTS_FILE), { recursive: true });
        let rStore = {};
        if (hadReceiptsFile) {
          try { rStore = JSON.parse(fs.readFileSync(srv.RECEIPTS_FILE, 'utf8')) || {}; } catch (readErr) { void readErr; }
        }
        if (Object.prototype.hasOwnProperty.call(rStore, parentKey)) {
          hasPrevParentReceipt = true;
          prevParentReceipt = rStore[parentKey];
        }
        rStore[parentKey] = { status: 'PARTIAL', exit_code: 1, falsification_flags: ['PARENT_LEAK_GUARD'] };
        fs.writeFileSync(srv.RECEIPTS_FILE, JSON.stringify(rStore, null, 2), 'utf8');
      }
      const childCplan = srv.handleToolCall('planning_cplan', {
        feature: 'Child Sandbox Receipt Isolation',
        plan_path: childPlan,
        plan_content: [
          '[ANIR_PLAN | VER: 4.0 | PROFILE: HYDROGEN]',
          '[STEP_1 | MODEL: HYDROGEN_XHIGH | FILES: 1]',
          '[OP_1.1: EDIT notes.md #L1-L1 | ANCHOR: "initial"]',
          '[STEP_2 | MODEL: HYDROGEN_HIGH | FILES: 1]',
          '[OP_2.1: EDIT notes.md #L1-L1 | ANCHOR: "initial"]',
          '[BLINDSPOT_COUNTERMEASURES]'
        ].join('\n'),
        transcript_path: childTranscript,
        workspace_path: childSynthWs
      });
      assert.ok(!childCplan.isError, `Child sandbox cplan must pass (got: ${childCplan.content[0].text})`);
      fs.writeFileSync(childTranscript, JSON.stringify({
        source: 'USER_EXPLICIT',
        content: 'The user changed setting `Model Selection` from Gemini 4 Neon (High) to Gemini 4 Hydrogen (XHigh).'
      }) + '\n', 'utf8');
      const childUnlock = srv.handleToolCall('planning_approve_execution', {
        developer_confirmation: 'sprint',
        transcript_path: childTranscript,
        workspace_path: childSynthWs
      });
      assert.ok(!childUnlock.isError, `Child sandbox unlock must succeed (got: ${childUnlock.content[0].text})`);
      fs.writeFileSync(childNotes, 'updated\n', 'utf8');
      const childStepRes = srv.handleToolCall('planning_step_complete', {
        step: 1,
        step_summary: 'Completed Step 1 in child sandbox',
        transcript_path: childTranscript,
        workspace_path: childSynthWs
      });
      assert.ok(!childStepRes.isError, `Nested __v340_child_ws__ must never inherit parent .git PARTIAL receipt (got: ${childStepRes.content[0].text})`);
    } finally {
      try {
        if (srv.RECEIPTS_FILE && fs.existsSync(srv.RECEIPTS_FILE)) {
          if (!hadReceiptsFile) {
            fs.unlinkSync(srv.RECEIPTS_FILE);
          } else {
            const rStore = JSON.parse(fs.readFileSync(srv.RECEIPTS_FILE, 'utf8')) || {};
            if (hasPrevParentReceipt) rStore[parentKey] = prevParentReceipt;
            else delete rStore[parentKey];
            fs.writeFileSync(srv.RECEIPTS_FILE, JSON.stringify(rStore, null, 2), 'utf8');
          }
        }
        if (fs.existsSync(childStateFile)) fs.unlinkSync(childStateFile);
      } catch (cleanupErr) {
        void cleanupErr;
      }
    }

    // (11) checkNewRootPollution blocking undeclared 0-byte shell debris and passing clean root
    const baselineRoot = srv.snapshotRootEntries(mockWs);
    assert.strictEqual(srv.checkNewRootPollution(mockWs, baselineRoot, []).ok, true, 'Clean root must pass checkNewRootPollution');
    const strayZero = path.join(mockWs, '0');
    fs.writeFileSync(strayZero, '', 'utf8');
    assert.strictEqual(srv.checkNewRootPollution(mockWs, baselineRoot, []).ok, false, '0-byte undeclared root file must fail checkNewRootPollution');
    const blockedPoll = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Completed step 1 with debris',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(blockedPoll.isError && blockedPoll.content[0].text.includes('BLOCKED_BY_NEW_ROOT_POLLUTION'), 'planning_step_complete must return BLOCKED_BY_NEW_ROOT_POLLUTION');
    fs.unlinkSync(strayZero);

    const cleanStepRes = srv.handleToolCall('planning_step_complete', {
      step: 1,
      auto_verify: true,
      step_summary: 'Completed step 1 cleanly',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!cleanStepRes.isError, `Step 1 auto_verify using stored verify_cmd_by_step must succeed (got: ${cleanStepRes.content[0].text})`);
  } finally {
    try {
      if (fs.existsSync(mockWs)) fs.rmSync(mockWs, { recursive: true, force: true });
      if (fs.existsSync(mockStateFile)) fs.unlinkSync(mockStateFile);
      srv.clearWorkspaceBackups(mockWs);
    } catch (cleanupErr) {
      void cleanupErr;
    }
  }
});

// Gate 26 (1.26): RFC-003 v3.5.0 Deterministic Compiler, Auto-Patch, Machine Assertions, Scope Fence & Step Rollback
runGate('1.26 RFC-003 v3.5.0 Deterministic Compiler, Auto-Patch, Machine Assertions, Scope Fence & Step Rollback', () => {
  const os = require('node:os');
  const srv = require(SERVER_PATH);
  const mockWs = fs.mkdtempSync(path.join(os.tmpdir(), 'pg_g26_v350_'));
  const mockPlan = path.join(mockWs, 'plan_v350.md');
  const mockTranscript = path.join(mockWs, 'transcript.jsonl');
  const targetJs = path.join(mockWs, 'target.js');
  const otherJs = path.join(mockWs, 'other.js');
  const sharedJs = path.join(mockWs, 'shared.js');
  const liveMirrored = path.join(os.tmpdir(), `__v350_live_mirror_${process.pid}__.js`);
  const liveMirroredPosix = liveMirrored.replace(/\\/g, '/');
  const wsHash = require('node:crypto').createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(getIsolatedPgHome(home), 'workspaces', `workspace-${wsHash}.json`);

  try {
    fs.mkdirSync(path.join(mockWs, 'mcps', 'sample-guard'), { recursive: true });
    fs.mkdirSync(path.join(mockWs, 'rfcs'), { recursive: true });
    fs.mkdirSync(path.join(mockWs, 'tests', 'lib'), { recursive: true });
    fs.mkdirSync(path.join(mockWs, 'scripts'), { recursive: true });
    fs.writeFileSync(targetJs, 'const baseVal = 1;\n', 'utf8');
    fs.writeFileSync(otherJs, 'const untouched = 1;\n', 'utf8');
    fs.writeFileSync(sharedJs, 'const stage = 0;\n', 'utf8');
    fs.writeFileSync(liveMirrored, 'const baseVal = 2;\n', 'utf8');
    fs.writeFileSync(path.join(mockWs, 'mcps', 'sample-guard', 'server.js'), 'const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(mockWs, 'mcps', 'sample-guard', 'verify.js'), '// v\n', 'utf8');
    fs.writeFileSync(path.join(mockWs, 'mcps', 'sample-guard', 'package.json'), '{"version":"1.0.0"}\n', 'utf8');
    fs.writeFileSync(path.join(mockWs, 'mcps', 'sample-guard', 'install.js'), '// i\n', 'utf8');
    fs.writeFileSync(path.join(mockWs, 'rfcs', 'Sample.md'), '# RFC\n', 'utf8');
    fs.writeFileSync(path.join(mockWs, 'tests', 'sync_all_gists.js'), '// dry-run default\nconst apply = process.argv.includes("--apply");\nvoid apply;\n', 'utf8');
    fs.writeFileSync(path.join(mockWs, 'tests', 'audit_gists_full.js'), '// audit\n', 'utf8');
    fs.writeFileSync(path.join(mockWs, 'tests', 'verify_remote_gists.js'), '// verify\n', 'utf8');
    fs.writeFileSync(
      path.join(mockWs, 'tests', 'lib', 'private_asset_firewall.js'),
      "function scanPayload(files) {\n  const hits = [];\n  for (const [f, c] of Object.entries(files || {})) {\n    if (typeof c === 'string' && c.includes('FORBIDDEN_INTERNAL_ASSET')) hits.push({ file: f, label: 'Test marker', match: 'FORBIDDEN_INTERNAL_ASSET' });\n  }\n  return hits;\n}\nmodule.exports = { scanPayload };\n",
      'utf8'
    );
    writeAgedTxSync(mockTranscript, JSON.stringify({
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).'
    }) + '\n', 'utf8');

    // (1) [BLINDSPOT_COUNTERMEASURES] stripped cleanly on FILES: 0 step even when referencing .js files
    const bsZeroRes = srv.handleToolCall('planning_cplan', {
      feature: 'Blindspot Strip on FILES:0',
      plan_path: mockPlan,
      plan_content: [
        '[ANIR_PLAN | VER: 4.0 | PROFILE: HYDROGEN]',
        '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 0]',
        '[VERIFY_1: node -v]',
        '[COMPLETE_1: planning_step_complete(step_number=1, verify_tree_change=false, skip_delta_check=true)]',
        '[BLINDSPOT_COUNTERMEASURES]',
        '[BLINDSPOT: BS-01 | GUARD: SAFE_ZERO - target.js, other.js, shared.js, extra.js]'
      ].join('\n'),
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!bsZeroRes.isError, `[BLINDSPOT_COUNTERMEASURES] must strip cleanly on FILES: 0 step (got: ${bsZeroRes.content[0].text})`);

    // (2) BLOCKED_BY_SLOW_AUTO_VERIFY_CMD vs node -c exemption & read-only sync_all_gists in CMD
    for (const slowVerify of [
      '[VERIFY_1: node tests/sync_all_gists.js]',
      '[VERIFY_1: node tests/audit_gists_full.js]',
      '[VERIFY_1: node tests/verify_remote_gists.js]',
      '[VERIFY_1: gh api gists]'
    ]) {
      const slowRes = srv.handleToolCall('planning_cplan', {
        feature: 'Slow Auto Verify Block',
        plan_path: mockPlan,
        plan_content: [
          '[ANIR_PLAN | VER: 4.0 | PROFILE: HYDROGEN]',
          '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1]',
          '[OP_1.1: EDIT target.js #L1-L1]',
          slowVerify,
          '[BLINDSPOT_COUNTERMEASURES]'
        ].join('\n'),
        transcript_path: mockTranscript,
        workspace_path: mockWs
      });
      assert.ok(slowRes.isError && slowRes.content[0].text.includes('BLOCKED_BY_SLOW_AUTO_VERIFY_CMD'), `Must block slow verify command: ${slowVerify}`);
    }
    const syntaxVerifyOk = srv.handleToolCall('planning_cplan', {
      feature: 'Syntax Check Exempt',
      plan_path: mockPlan,
      plan_content: [
        '[ANIR_PLAN | VER: 4.0 | PROFILE: HYDROGEN]',
        '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1]',
        '[OP_1.1: EDIT target.js #L1-L1]',
        '[CMD_1: node tests/sync_all_gists.js]',
        '[VERIFY_1: node -c tests/sync_all_gists.js]',
        '[BLINDSPOT_COUNTERMEASURES]'
      ].join('\n'),
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!syntaxVerifyOk.isError, `node -c tests/sync_all_gists.js in VERIFY and dry-run in CMD must pass (got: ${syntaxVerifyOk.content[0].text})`);

    // (3) BLOCKED_BY_MISSING_CMD_TARGET vs created-by-prior-WRITE exemption
    const missingTargetRes = srv.handleToolCall('planning_cplan', {
      feature: 'Missing Script Target',
      plan_path: mockPlan,
      plan_content: [
        '[ANIR_PLAN | VER: 4.0 | PROFILE: HYDROGEN]',
        '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1]',
        '[OP_1.1: EDIT target.js #L1-L1]',
        '[CMD_1: node scripts/never_created.js]',
        '[BLINDSPOT_COUNTERMEASURES]'
      ].join('\n'),
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(missingTargetRes.isError && missingTargetRes.content[0].text.includes('BLOCKED_BY_MISSING_CMD_TARGET'), 'Must block node <missing.js> not created by WRITE op');

    const priorWriteOk = srv.handleToolCall('planning_cplan', {
      feature: 'Created By Prior WRITE',
      plan_path: mockPlan,
      plan_content: [
        '[ANIR_PLAN | VER: 4.0 | PROFILE: HYDROGEN]',
        '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1]',
        '[OP_1.1: WRITE scripts/generated_helper.js]',
        '[STEP_2 | MODEL: HYDROGEN_HIGH | FILES: 1]',
        '[OP_2.1: EDIT target.js #L1-L1]',
        '[CMD_2: node scripts/generated_helper.js]',
        '[BLINDSPOT_COUNTERMEASURES]'
      ].join('\n'),
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!priorWriteOk.isError, `Must allow node <script> created by prior WRITE op (got: ${priorWriteOk.content[0].text})`);

    // (4) BLOCKED_BY_VERSION_SKEW_VERIFY_CMD
    const versionSkewRes = srv.handleToolCall('planning_cplan', {
      feature: 'Version Skew Verify Cmd',
      plan_path: mockPlan,
      plan_content: [
        '[ANIR_PLAN | VER: 4.0 | PROFILE: HYDROGEN]',
        '[META: MODULE=mcps/sample-guard | BUMP=1.0.0->1.1.0 | DEFER_GIST_SYNC]',
        '[VERIFY_CMD: node mcps/sample-guard/verify.js]',
        '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1]',
        '[OP_1.1: EDIT mcps/sample-guard/server.js #L1-L1]',
        '[STEP_2 | MODEL: HYDROGEN_HIGH | FILES: 1]',
        '[OP_2.1: EDIT mcps/sample-guard/verify.js #L1-L1]',
        '[STEP_3 | MODEL: HYDROGEN_HIGH | FILES: 3]',
        '[OP_3.1: EDIT mcps/sample-guard/package.json #L1-L1]',
        '[OP_3.2: EDIT mcps/sample-guard/install.js #L1-L1]',
        '[OP_3.3: EDIT rfcs/Sample.md #L1-L1]',
        '[BLINDSPOT_COUNTERMEASURES]'
      ].join('\n'),
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(versionSkewRes.isError && versionSkewRes.content[0].text.includes('BLOCKED_BY_VERSION_SKEW_VERIFY_CMD'), 'Must reject global VERIFY_CMD running unbumped verify.js on Step 1');

    // (5) DEFER_GIST_SYNC honoured in auditBlueprintPreflight
    const deferSteps = [
      '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1]',
      '[STEP_2 | MODEL: HYDROGEN_HIGH | FILES: 0]'
    ];
    const deferPreflight = srv.auditBlueprintPreflight(
      deferSteps,
      path.join(mockWs, 'plan_defer.md'),
      ['mcps/planning-guard/server.js', 'rfcs/Sample.md'],
      mockWs,
      {
        enforce_deployment_gate: true,
        enforce_preflight_audit: true,
        plan_content: [
          '[ANIR_PLAN | VER: 4.0 | PROFILE: HYDROGEN]',
          '[META: BUMP=3.4.0->3.5.0 | DEFER_GIST_SYNC]',
          '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1]',
          '[OP_1.1: EDIT mcps/sample-guard/server.js #L1-L1]',
          '[OP_1.2: EDIT rfcs/Sample.md #L1-L1]',
          '[STEP_2 | MODEL: HYDROGEN_HIGH | FILES: 0]',
          '[CMD_2: node mcps/sample-guard/install.js && node mcps/sample-guard/verify.js]',
          '[COMPLETE_2: planning_step_complete(step_number=2, verify_tree_change=false, skip_delta_check=true)]',
          '[BLINDSPOT_COUNTERMEASURES]'
        ].join('\n')
      }
    );
    assert.ok(deferPreflight.ok, `DEFER_GIST_SYNC must allow final step without sync_all_gists (got: ${deferPreflight.errorText})`);

    // (6) @sym anchors + post-patch memFiles multi-step validation + (7) auto-patch dedup Step 1 & Step 2 + (8) inherited flags + (9) assertions + (10) scope fence
    const multiStepPlan = [
      '[ANIR_PLAN | VER: 4.0 | PROFILE: HYDROGEN]',
      '[STEP_1 | MODEL: HYDROGEN_XHIGH | FILES: 1]',
      '[OP_1.1: EDIT target.js #L1-L1 | ANCHOR: "const baseVal = 1;"]',
      'TARGET_START: `const baseVal = 1;`',
      'TARGET_END: `const baseVal = 1;`',
      '<<<REPLACE',
      'const baseVal = 2;\nfunction v350SymFn() { return 350; }',
      'REPLACE>>>',
      `[ASSERT_1: CONTAINS("target.js", "const baseVal = 2;") | !CONTAINS("target.js", "const baseVal = 1;") | REGEX("target.js", /v350SymFn\\(\\)/) | !REGEX("target.js", /LEGACY_FAIL/) | LIVE_MATCH("target.js", "${liveMirroredPosix}")]`,
      '[VERIFY_1: node -c target.js]',
      '[COMPLETE_1: planning_step_complete(step_number=1, auto_verify=true, verify_cmd="node -c target.js")]',
      '[STEP_2 | MODEL: HYDROGEN_XHIGH | FILES: 1]',
      '[OP_2.1: EDIT target.js | ANCHOR: "@sym:v350SymFn"]',
      'TARGET_START: `function v350SymFn() { return 350; }`',
      'TARGET_END: `function v350SymFn() { return 350; }`',
      '<<<REPLACE',
      'function v350SymFn() { return 351; }',
      'REPLACE>>>',
      '[VERIFY_2: node -c target.js]',
      '[COMPLETE_2: planning_step_complete(step_number=2, auto_verify=true, verify_cmd="node -c target.js")]',
      '[BLINDSPOT_COUNTERMEASURES]'
    ].join('\n');

    const compiledMulti = srv.compilePlanToAnir(multiStepPlan, mockWs);
    assert.strictEqual(compiledMulti.anchorErrors.length, 0, `@sym post-patch multi-step compile must have 0 errors (got: ${compiledMulti.anchorErrors.join('; ')})`);
    assert.ok(compiledMulti.patches.every(p => p.opId), 'Every compiled patch must be tagged with opId');
    assert.ok(compiledMulti.stepMachineAsserts[1] && compiledMulti.stepMachineAsserts[1].length === 5, 'Must parse all 5 machine assertion predicates into stepMachineAsserts');

    const cplanMulti = srv.handleToolCall('planning_cplan', {
      feature: 'v350 Full Contract Pipeline',
      plan_path: mockPlan,
      plan_content: multiStepPlan,
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!cplanMulti.isError, `Multi-step @sym plan must pass cplan (got: ${cplanMulti.content[0].text})`);

    writeAgedTxSync(mockTranscript, JSON.stringify({
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh).'
    }) + '\n', 'utf8');

    // Step 1 auto-applies WITHOUT passing apply_compiled_patches: true and deduplicates [STEP_1_OPS]
    const unlockMulti = srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!unlockMulti.isError, `Step 1 auto-apply unlock must succeed (got: ${unlockMulti.content[0].text})`);
    assert.ok(unlockMulti.content[0].text.includes('Applied Pre-Compiled Patches: 1 slice(s)'), 'Must auto-apply compiled_patches by default on Step 1');
    assert.ok(unlockMulti.content[0].text.includes('[AUTO_APPLIED_PATCHES | DO_NOT_REAPPLY:') && !unlockMulti.content[0].text.includes('[STEP_1_OPS]:'), 'Must deduplicate auto-applied OP_1.1 from [STEP_1_OPS]');

    // Undeclared mutation of tracked pre-existing other.js triggers BLOCKED_BY_UNDECLARED_FILE_MUTATION
    fs.writeFileSync(otherJs, 'const undeclaredMutation = true;\n', 'utf8');
    const scopeBlocked = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Attempt undeclared mutation',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(scopeBlocked.isError && scopeBlocked.content[0].text.includes('BLOCKED_BY_UNDECLARED_FILE_MUTATION'), 'Must block mutation of tracked other.js outside [OP_1.m]');
    fs.writeFileSync(otherJs, 'const untouched = 1;\n', 'utf8');

    // Negative LIVE_MATCH / CONTAINS assertion triggers BLOCKED_BY_ASSERTION_GATE
    fs.writeFileSync(liveMirrored, 'const baseVal = 999;\n', 'utf8');
    const assertBlocked = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Attempt mismatched LIVE_MATCH',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(assertBlocked.isError && assertBlocked.content[0].text.includes('BLOCKED_BY_ASSERTION_GATE'), 'Must block failed LIVE_MATCH assertion via BLOCKED_BY_ASSERTION_GATE');
    fs.writeFileSync(liveMirrored, 'const baseVal = 2;\nfunction v350SymFn() { return 350; }\n', 'utf8');

    // Complete Step 1 using inherited step_complete_flags (auto_verify + verify_cmd omitted in args!) AND auto-apply Step 2
    const step1Complete = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Completed Step 1 with inherited flags',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!step1Complete.isError, `Step 1 must complete cleanly via inherited auto_verify + assertions (got: ${step1Complete.content[0].text})`);
    assert.ok(step1Complete.content[0].text.includes('receipt=VERIFIED_PASS:'), 'Inherited auto_verify must sign VERIFIED_PASS receipt');
    assert.ok(step1Complete.content[0].text.includes('Applied Pre-Compiled Patches (Step 2): 1 slice(s)'), 'Must auto-apply Step 2 compiled patches on transition');
    assert.ok(fs.readFileSync(targetJs, 'utf8').includes('return 351;'), 'Step 2 patch must be applied on disk');

    // In-process private_asset_firewall scan inside auto_verify
    const fwPlan = [
      '[ANIR_PLAN | VER: 4.0 | PROFILE: HYDROGEN]',
      '[STEP_1 | MODEL: HYDROGEN_XHIGH | FILES: 1]',
      '[OP_1.1: EDIT mcps/sample-guard/server.js #L1-L1]',
      '[VERIFY_1: node -c mcps/sample-guard/server.js]',
      '[BLINDSPOT_COUNTERMEASURES]'
    ].join('\n');
    writeAgedTxSync(mockTranscript, JSON.stringify({
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).'
    }) + '\n', 'utf8');
    assert.ok(!srv.handleToolCall('planning_cplan', {
      feature: 'Firewall Auto Verify Check',
      plan_path: mockPlan,
      plan_content: fwPlan,
      transcript_path: mockTranscript,
      workspace_path: mockWs
    }).isError);
    writeAgedTxSync(mockTranscript, JSON.stringify({
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh).'
    }) + '\n', 'utf8');
    assert.ok(!srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    }).isError);
    fs.writeFileSync(path.join(mockWs, 'mcps', 'sample-guard', 'server.js'), 'const secret = "FORBIDDEN_INTERNAL_ASSET";\n', 'utf8');
    const fwBlocked = srv.handleToolCall('planning_step_complete', {
      step: 1,
      auto_verify: true,
      step_summary: 'Attempt public leak',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
        assert.ok(fwBlocked.isError && fwBlocked.content[0].text.includes('BLOCKED_BY_PRIVATE_ASSET_FIREWALL'), 'auto_verify must block public asset leaks via in-process scanPayload');

    // In-process node --check syntax rejection inside auto_verify (even with benign verify_cmd)
    fs.writeFileSync(path.join(mockWs, 'mcps', 'sample-guard', 'server.js'), 'const brokenSyntax = (;\n', 'utf8');
    const syntaxBlocked = srv.handleToolCall('planning_step_complete', {
      step: 1,
      auto_verify: true,
      verify_cmd: 'node --version',
      step_summary: 'Attempt broken JS syntax',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(syntaxBlocked.isError && syntaxBlocked.content[0].text.includes('BLOCKED_BY_AUTO_VERIFY_FAILURE') && syntaxBlocked.content[0].text.includes('SyntaxError'), 'auto_verify must reject broken JS syntax via in-process node --check and surface stderr SyntaxError');
    fs.writeFileSync(path.join(mockWs, 'mcps', 'sample-guard', 'server.js'), 'const v = 2;\n', 'utf8');

    // Opt-out apply_compiled_patches: false must suppress auto-patching on Step 1
    const optOutJs = path.join(mockWs, 'optout.js');
    fs.writeFileSync(optOutJs, 'const optOutVal = 1;\n', 'utf8');
    const optOutPlan = [
      '[ANIR_PLAN | VER: 4.0 | PROFILE: HYDROGEN]',
      '[STEP_1 | MODEL: HYDROGEN_XHIGH | FILES: 1]',
      '[OP_1.1: EDIT optout.js #L1-L1 | ANCHOR: "const optOutVal = 1;"]',
      'TARGET_START: `const optOutVal = 1;`',
      'TARGET_END: `const optOutVal = 1;`',
      '<<<' + 'REPLACE',
      'const optOutVal = 2;',
      'REPLACE' + '>>>',
      '[BLINDSPOT_COUNTERMEASURES]'
    ].join('\n');
    writeAgedTxSync(mockTranscript, JSON.stringify({
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).'
    }) + '\n', 'utf8');
    assert.ok(!srv.handleToolCall('planning_cplan', {
      feature: 'Opt-Out Auto-Patch Check',
      plan_path: mockPlan,
      plan_content: optOutPlan,
      transcript_path: mockTranscript,
      workspace_path: mockWs
    }).isError);
    writeAgedTxSync(mockTranscript, JSON.stringify({
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh).'
    }) + '\n', 'utf8');
    const optOutUnlock = srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      apply_compiled_patches: false,
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!optOutUnlock.isError, `apply_compiled_patches: false unlock must succeed (got: ${optOutUnlock.content[0].text})`);
    assert.ok(!optOutUnlock.content[0].text.includes('Applied Pre-Compiled Patches'), 'apply_compiled_patches: false must not auto-apply compiled patches');
    assert.strictEqual(fs.readFileSync(optOutJs, 'utf8').trim(), 'const optOutVal = 1;', 'apply_compiled_patches: false must leave optout.js unmodified on disk');

    // (11) String-aware auditTestDiffIntegrity: literal strings & unequal strictEqual must NOT self-block
    const gitDiffWs = path.join(mockWs, '_v350_git_diff_ws_');
    fs.mkdirSync(path.join(gitDiffWs, 'tests'), { recursive: true });
    const aKw = 'assert';
    const diffTestFile = path.join(gitDiffWs, 'tests', 'string_aware.test.js');
    fs.writeFileSync(diffTestFile, `const ${aKw} = require('node:assert');\n${aKw}.strictEqual(1 + 0, 2 - 1);\n`, 'utf8');
    cp.execFileSync('git', ['init'], { cwd: gitDiffWs, stdio: 'pipe', windowsHide: true });
    cp.execFileSync('git', ['add', '.'], { cwd: gitDiffWs, stdio: 'pipe', windowsHide: true });
    cp.execFileSync('git', ['-c', 'user.name=Runner', '-c', 'user.email=runner.local', 'commit', '-m', 'init'], { cwd: gitDiffWs, stdio: 'pipe', windowsHide: true });

    const benignFixture = [
      `const ${aKw} = require('node:assert');`,
      `const badStrFixture = "${aKw}.ok(true); ${aKw}.strictEqual(1, 1);";`,
      `// ${aKw}.ok(true);`,
      `${aKw}.strictEqual('alpha', 'beta');`
    ].join('\n') + '\n';
    fs.writeFileSync(diffTestFile, benignFixture, 'utf8');
    const cleanStrRes = srv.auditTestDiffIntegrity(gitDiffWs);
    assert.strictEqual(cleanStrRes.ok, true, `String-aware auditTestDiffIntegrity must not self-block on negative string literals or unequal args (got: ${cleanStrRes.details.join('; ')})`);

    const realTaut = `const ${aKw} = require('node:assert');\n${aKw}.strictEqual('same', 'same');\n`;
    fs.writeFileSync(diffTestFile, realTaut, 'utf8');
    const realTautRes = srv.auditTestDiffIntegrity(gitDiffWs);
    assert.strictEqual(realTautRes.ok, false, 'Real tautological assert.strictEqual with identical string args must still be blocked');

    // (12) Step-granular planning_step_rollback preserving Step 1 edits
    const rbPlan = [
      '[ANIR_PLAN | VER: 4.0 | PROFILE: HYDROGEN]',
      '[STEP_1 | MODEL: HYDROGEN_XHIGH | FILES: 1]',
      '[OP_1.1: EDIT shared.js #L1-L1 | ANCHOR: "const stage = 0;"]',
      'TARGET_START: `const stage = 0;`',
      'TARGET_END: `const stage = 0;`',
      '<<<REPLACE',
      'const stage = 1;',
      'REPLACE>>>',
      '[STEP_2 | MODEL: HYDROGEN_XHIGH | FILES: 1]',
      '[OP_2.1: EDIT shared.js #L1-L1 | ANCHOR: "const stage = 1;"]',
      'TARGET_START: `const stage = 1;`',
      'TARGET_END: `const stage = 1;`',
      '<<<REPLACE',
      'const stage = 2;',
      'REPLACE>>>',
      '[BLINDSPOT_COUNTERMEASURES]'
    ].join('\n');
    writeAgedTxSync(mockTranscript, JSON.stringify({
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).'
    }) + '\n', 'utf8');
    assert.ok(!srv.handleToolCall('planning_cplan', {
      feature: 'Step Granular Rollback',
      plan_path: mockPlan,
      plan_content: rbPlan,
      transcript_path: mockTranscript,
      workspace_path: mockWs
    }).isError);
    writeAgedTxSync(mockTranscript, JSON.stringify({
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh).'
    }) + '\n', 'utf8');
    assert.ok(!srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    }).isError);
    assert.strictEqual(fs.readFileSync(sharedJs, 'utf8').trim(), 'const stage = 1;');
    assert.ok(!srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Stage 1 done',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    }).isError);
    assert.strictEqual(fs.readFileSync(sharedJs, 'utf8').trim(), 'const stage = 2;', 'Step 2 auto-patch must advance shared.js to stage 2');
    assert.ok(!srv.handleToolCall('planning_step_complete', {
      step: 2,
      step_summary: 'Stage 2 done',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    }).isError);
    const rb2Res = srv.handleToolCall('planning_step_rollback', {
      step_number: 2,
      workspace_path: mockWs
    });
    assert.ok(!rb2Res.isError, `Step 2 rollback must succeed (got: ${rb2Res.content[0].text})`);
    assert.strictEqual(fs.readFileSync(sharedJs, 'utf8').trim(), 'const stage = 1;', 'Rolling back Step 2 must restore pre-Step-2 state and preserve Step 1 edits');
    const stAfterRb = JSON.parse(fs.readFileSync(mockStateFile, 'utf8'));
    assert.strictEqual(stAfterRb.completed_steps.length, 1, 'Step 1 must remain in completed_steps after Step 2 rollback');

    // (13) USER_INPUT turn counting vs PLANNER_RESPONSE fallback
    const turnsTranscript = path.join(mockWs, 'turns.jsonl');
    const turnLines = [
      JSON.stringify({ type: 'USER_INPUT', content: 'Turn 1' }),
      ...Array.from({ length: 18 }, (_, idx) => JSON.stringify({ type: 'PLANNER_RESPONSE', content: `Tool step ${idx}` })),
      JSON.stringify({ type: 'USER_INPUT', content: 'Turn 2' }),
      JSON.stringify({ type: 'USER_INPUT', content: 'Turn 3' })
    ];
    fs.writeFileSync(turnsTranscript, turnLines.join('\n') + '\n', 'utf8');
    const bloatUser = srv.scanTranscriptBloatTelemetry(turnsTranscript);
    assert.strictEqual(bloatUser.plannerTurns, 3, 'scanTranscriptBloatTelemetry must count conversational USER_INPUT turns instead of inflating on intermediate PLANNER_RESPONSE steps');

    const syntheticTurnsTranscript = path.join(mockWs, 'turns_synth.jsonl');
    fs.writeFileSync(
      syntheticTurnsTranscript,
      Array.from({ length: 5 }, (_, idx) => JSON.stringify({ type: 'PLANNER_RESPONSE', content: `Synth ${idx}` })).join('\n') + '\n',
      'utf8'
    );
    const bloatFallback = srv.scanTranscriptBloatTelemetry(syntheticTurnsTranscript);
    assert.strictEqual(bloatFallback.plannerTurns, 5, 'scanTranscriptBloatTelemetry must fallback to PLANNER_RESPONSE when USER_INPUT count is 0');
  } finally {
    try {
      if (fs.existsSync(mockWs)) fs.rmSync(mockWs, { recursive: true, force: true });
      if (fs.existsSync(liveMirrored)) fs.unlinkSync(liveMirrored);
      if (fs.existsSync(mockStateFile)) fs.unlinkSync(mockStateFile);
      srv.clearWorkspaceBackups(mockWs);
      if (srv.RECEIPTS_FILE && fs.existsSync(srv.RECEIPTS_FILE)) {
        const store = JSON.parse(fs.readFileSync(srv.RECEIPTS_FILE, 'utf8')) || {};
        const key = mockWs.toLowerCase().replace(/\\/g, '/');
        if (Object.prototype.hasOwnProperty.call(store, key)) {
          delete store[key];
          fs.writeFileSync(srv.RECEIPTS_FILE, JSON.stringify(store, null, 2), 'utf8');
        }
      }
    } catch (cleanupErr) {
      void cleanupErr;
    }
  }
});

// Gate 27 (1.27): RFC-003 v3.6.0 Exclusive NEON_HIGH Profile (nplan / cplan neon), Opt-In Sentry, Mixed-Tag Rejection & Post-Sprint READY/UP:MIGRATE
runGate('1.27 RFC-003 v3.6.0 Exclusive NEON_HIGH Profile, nplan Opt-In Sentry, Mixed-Tag Guard & Auto-Patch Sprint', () => {
  const srv = require(SERVER_PATH);
  const crypto = require('node:crypto');
  const mockWs = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pg_g27_v360_'));
  const mockPlan = path.join(mockWs, 'implementation_plan.md');
  const mockTranscript = path.join(mockWs, 'transcript.jsonl');
  const neonJs = path.join(mockWs, 'neon_step.js');
  const wsHash = crypto.createHash('sha256').update(path.resolve(mockWs).toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const userHome = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = userHome ? path.join(getIsolatedPgHome(userHome), 'workspaces', `workspace-${wsHash}.json`) : '';

  try {
    fs.mkdirSync(mockWs, { recursive: true });
    fs.writeFileSync(neonJs, 'const neonStage = 0;\n', 'utf8');

    // (1) Profile parsing & default NEON_HIGH step tiering
    assert.strictEqual(srv.detectProfileFromPlanContent('[ANIR_PLAN | VER: 4.0 | PROFILE: NEON_HIGH]'), 'neon_high', 'Must parse PROFILE: NEON_HIGH');
    assert.strictEqual(srv.detectProfileFromPlanContent('[ANIR_PLAN | VER: 4.2 | PROFILE: NEON_HIGH]'), 'neon_high', 'Must parse VER: 4.2 PROFILE: NEON_HIGH');
    assert.strictEqual(srv.detectProfileFromPlanContent('[ANIR_PLAN | VER: 5.0 | PROFILE: HYDROGEN]'), 'hydrogen', 'Must parse VER: 5.0 PROFILE: HYDROGEN');
    assert.strictEqual(srv.detectProfileFromPlanContent('', 'neon_high'), 'neon_high', 'Must accept explicit executor_profile: neon_high');
    assert.strictEqual(srv.detectProfileFromPlanContent('', 'nplan'), 'neon_high', 'Must accept nplan alias');
    assert.strictEqual(srv.classifyStepModelTier('[STEP_1 | FILE: docs/README.md | SUMMARY: Update plain docs]', 'neon_high'), 'NEON_HIGH', 'Plain steps under neon_high must default to NEON_HIGH');
    assert.strictEqual(srv.classifyStepModelTier('[STEP_1 | FILE: server.js | SUMMARY: Refactor auth]', 'neon_high'), 'NEON_HIGH', 'Heavy steps without explicit MODEL tag under neon_high must route to NEON_HIGH');
    const neonPhases = srv.buildModelPhases(['[STEP_1 | SUMMARY: Step one]', '[STEP_2 | SUMMARY: Step two]'], 'neon_high');
    assert.strictEqual(neonPhases.length, 1);
    assert.strictEqual(neonPhases[0].tier, 'NEON_HIGH');

    // (2) BLOCKED_BY_UNAUTHORISED_NEON_PROFILE on plain cplan (including post-USER_SETTINGS_CHANGE transcript)
    const plainCplanTranscript = [
      JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'cplan build feature quietly' }),
      JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from Gemini 4 Hydrogen (XHigh) to Gemini 4 Neon (High).' })
    ].join('\n') + '\n';
    writeAgedTxSync(mockTranscript, plainCplanTranscript, 'utf8');

    const neonSprintPlan = [
      '[ANIR_PLAN | VER: 4.0 | PROFILE: NEON_HIGH]',
      '[VERIFY_CMD: node -c neon_step.js]',
      '[STEP_1 | FILE: neon_step.js | OP: EDIT | SUMMARY: Advance neonStage to 1]',
      '[OP_1.1: EDIT neon_step.js #L1-L1 | ANCHOR: "const neonStage = 0;"]',
      'TARGET_START: `const neonStage = 0;`',
      'TARGET_END: `const neonStage = 0;`',
      '<<<REPLACE',
      'const neonStage = 1;',
      'REPLACE>>>',
      '[VERIFY_1: node -c neon_step.js]',
      '[COMPLETE_1: auto_verify=true]',
      '[STEP_2 | FILE: neon_step.js | OP: EDIT | SUMMARY: Advance neonStage to 2]',
      '[OP_2.1: EDIT neon_step.js #L1-L1 | ANCHOR: "const neonStage = 1;"]',
      'TARGET_START: `const neonStage = 1;`',
      'TARGET_END: `const neonStage = 1;`',
      '<<<REPLACE',
      'const neonStage = 2;',
      'REPLACE>>>',
      '[VERIFY_2: node -c neon_step.js]',
      '[COMPLETE_2: auto_verify=true]',
      '[BLINDSPOT_COUNTERMEASURES]',
      '[BLINDSPOT: Opt-in sentry -> Checked by verify.js]'
    ].join('\n');

    const unauthRes = srv.handleToolCall('planning_cplan', {
      feature: 'Unauthorised Neon Escalation',
      plan_path: mockPlan,
      plan_content: neonSprintPlan,
      executor_profile: 'neon_high',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(unauthRes.isError && unauthRes.content[0].text.includes('BLOCKED_BY_UNAUTHORISED_NEON_PROFILE'), `Plain cplan must reject NEON_HIGH (got: ${unauthRes.content[0].text})`);

    // (3) Opt-in pass on nplan & cplan neon (skipping trailing USER_SETTINGS_CHANGE) + suppressed NEON_HIGH_RATIO_ADVISORY & STAY
    const nplanTranscript = [
      JSON.stringify({
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_REQUEST>\nnplan implement exclusive neon feature\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from Gemini 4 Hydrogen (XHigh) to Gemini 4 Neon (High).\n</USER_SETTINGS_CHANGE>'
      }),
      JSON.stringify({
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: 'The user changed setting `Model Selection` from Gemini 4 Hydrogen (High) to Gemini 4 Neon (High).'
      })
    ].join('\n') + '\n';
    writeAgedTxSync(mockTranscript, nplanTranscript, 'utf8');

    const cplanNeonOptIn = srv.handleToolCall('planning_cplan', {
      feature: 'Cplan Neon Command Check',
      plan_path: mockPlan,
      plan_content: neonSprintPlan,
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!cplanNeonOptIn.isError, `nplan with post-USER_SETTINGS_CHANGE transcript must succeed (got: ${cplanNeonOptIn.content[0].text})`);
    assert.ok(!cplanNeonOptIn.content[0].text.includes('NEON_HIGH_RATIO_ADVISORY'), 'Must suppress NEON_HIGH_RATIO_ADVISORY under PROFILE: NEON_HIGH');
    assert.ok(cplanNeonOptIn.content[0].text.includes('STAY on "Gemini 4 Neon (High)"'), 'Must emit STAY banner on Neon (High)');
    assert.ok(cplanNeonOptIn.content[0].text.includes('P1(S1-S2):NEON_HIGH'), 'HUD phases must show single P1(S1-S2):NEON_HIGH phase');

    // Also verify `cplan neon` command passes opt-in check
    writeAgedTxSync(mockTranscript, JSON.stringify({
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: 'cplan neon refactor core\n<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 4 Neon (High).\n</USER_SETTINGS_CHANGE>'
    }) + '\n', 'utf8');
    assert.strictEqual(srv.verifyExplicitNeonProfileIntent(mockTranscript).ok, true, 'cplan neon must satisfy explicit Neon opt-in check');

    // (4) BLOCKED_BY_MIXED_NEON_PROFILE on explicit HYDROGEN_* tag
    const mixedPlan = [
      '[ANIR_PLAN | VER: 4.0 | PROFILE: NEON_HIGH]',
      '[STEP_1 | FILE: neon_step.js | OP: EDIT | SUMMARY: First step]',
      '[OP_1.1: EDIT neon_step.js #L1-L1 | ANCHOR: "const neonStage = 0;"]',
      '[STEP_2 | FILE: neon_step.js | OP: EDIT | MODEL: HYDROGEN_XHIGH | SUMMARY: Mixed hydrogen step]',
      '[OP_2.1: EDIT neon_step.js #L1-L1 | ANCHOR: "const neonStage = 0;"]',
      '[BLINDSPOT_COUNTERMEASURES]'
    ].join('\n');
    const mixedRes = srv.handleToolCall('planning_cplan', {
      feature: 'Mixed Neon Profile Guard',
      plan_path: mockPlan,
      plan_content: mixedPlan,
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(mixedRes.isError && mixedRes.content[0].text.includes('BLOCKED_BY_MIXED_NEON_PROFILE'), `Mixed HYDROGEN_* tag in PROFILE: NEON_HIGH must fail (got: ${mixedRes.content[0].text})`);

    // Re-record clean 2-step nplan blueprint
    writeAgedTxSync(mockTranscript, nplanTranscript, 'utf8');
    const cleanNeonCplan = srv.handleToolCall('planning_cplan', {
      feature: 'Exclusive Neon Auto-Patch Sprint',
      plan_path: mockPlan,
      plan_content: neonSprintPlan,
      executor_profile: 'neon_high',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!cleanNeonCplan.isError, `Clean NEON_HIGH cplan must pass (got: ${cleanNeonCplan.content[0].text})`);

    // (5) BLOCKED_BY_CPLAN_INVARIANT on nplan confirmation
    const nplanUnlockDenied = srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'nplan',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(nplanUnlockDenied.isError && nplanUnlockDenied.content[0].text.includes('BLOCKED_BY_CPLAN_INVARIANT'), 'nplan confirmation must trigger BLOCKED_BY_CPLAN_INVARIANT');

    // (6) Unlock rejects Hydrogen & Neon (XHigh), succeeds on Neon (High) with auto-patch
    const hydroTranscript = path.join(mockWs, 't_hydro.jsonl');
    fs.writeFileSync(hydroTranscript, JSON.stringify({
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh).'
    }) + '\n', 'utf8');
    const hydroBlocked = srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: hydroTranscript,
      workspace_path: mockWs
    });
    assert.ok(hydroBlocked.isError && hydroBlocked.content[0].text.includes('BLOCKED_BY_STEP_MODEL_SENTRY'), 'Hydrogen must be blocked on exclusive NEON_HIGH step');

    const neonXTranscript = path.join(mockWs, 't_neonx.jsonl');
    fs.writeFileSync(neonXTranscript, JSON.stringify({
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (XHigh).'
    }) + '\n', 'utf8');
    const neonXBlocked = srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: neonXTranscript,
      workspace_path: mockWs
    });
    assert.ok(neonXBlocked.isError && neonXBlocked.content[0].text.includes('BLOCKED_BY_PLANNER_IN_EXECUTION_SENTRY'), 'Neon (XHigh) must remain blocked in Stage 2');

    const unlockNeon = srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!unlockNeon.isError, `Neon (High) must unlock NEON_HIGH sprint (got: ${unlockNeon.content[0].text})`);
    assert.ok(unlockNeon.content[0].text.includes('Applied Pre-Compiled Patches: 1 slice(s)'), 'Must auto-apply Step 1 patch');
    assert.strictEqual(fs.readFileSync(neonJs, 'utf8').trim(), 'const neonStage = 1;');

    // (7) Continuous 2-step sprint + POST_SPRINT_STATUS: READY (<160 KB)
    const s1Res = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Completed Step 1 on Neon (High)',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!s1Res.isError, `Step 1 complete must succeed on Neon (High) (got: ${s1Res.content[0].text})`);
    assert.ok(s1Res.content[0].text.includes('Continuing BATCH_EXECUTION mode') && !s1Res.content[0].text.includes('CROSS-FAMILY MODEL SWITCH PAUSE'), 'Must sprint continuously across NEON_HIGH steps without pausing');
    assert.strictEqual(fs.readFileSync(neonJs, 'utf8').trim(), 'const neonStage = 2;', 'Step 2 patch must auto-apply');

    const s2Res = srv.handleToolCall('planning_step_complete', {
      step: 2,
      step_summary: 'Completed Step 2 on Neon (High)',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(!s2Res.isError, `Step 2 complete must succeed (got: ${s2Res.content[0].text})`);
    assert.ok(s2Res.content[0].text.includes('POST_SPRINT_STATUS: READY') && s2Res.content[0].text.includes('STAY'), 'Must emit POST_SPRINT_STATUS: READY + STAY when <160 KB on Neon (High)');
    assert.ok(!s2Res.content[0].text.includes('UP:MIGRATE') && !s2Res.content[0].text.includes('Reset model dropdown'), 'Must not emit UP:MIGRATE or Reset dropdown when <160 KB on Neon (High)');

    // (8) Rollback preserves next_step_model === NEON_HIGH, then >=160 KB preserves UP:MIGRATE
    const rbNeon = srv.handleToolCall('planning_step_rollback', {
      step_number: 2,
      workspace_path: mockWs
    });
    assert.ok(!rbNeon.isError, `Rollback Step 2 must succeed (got: ${rbNeon.content[0].text})`);
    assert.strictEqual(fs.readFileSync(neonJs, 'utf8').trim(), 'const neonStage = 1;');
    const stAfterNeonRb = JSON.parse(fs.readFileSync(mockStateFile, 'utf8'));
    assert.strictEqual(stAfterNeonRb.next_step_model, 'NEON_HIGH', 'Rollback under neon_high profile must preserve next_step_model === NEON_HIGH');

    const heavyTranscript = path.join(mockWs, 't_neon_heavy.jsonl');
    const padLine = JSON.stringify({ type: 'GENERIC', content: 'P'.repeat(175 * 1024) }) + '\n';
    const tailNeonLine = JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).' }) + '\n';
    fs.writeFileSync(heavyTranscript, padLine + tailNeonLine, 'utf8');
    const reUnlock = srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: heavyTranscript,
      workspace_path: mockWs
    });
    assert.ok(!reUnlock.isError, `Re-unlock after rollback must succeed (got: ${reUnlock.content[0].text})`);
    const s2Heavy = srv.handleToolCall('planning_step_complete', {
      step: 2,
      step_summary: 'Completed Step 2 with >=160 KB transcript',
      transcript_path: heavyTranscript,
      workspace_path: mockWs
    });
    assert.ok(!s2Heavy.isError && s2Heavy.content[0].text.includes('UP:MIGRATE') && !s2Heavy.content[0].text.includes('POST_SPRINT_STATUS: READY'), 'Must preserve UP:MIGRATE banner on >=160 KB Neon High completion');
  } finally {
    try {
      if (fs.existsSync(mockWs)) fs.rmSync(mockWs, { recursive: true, force: true });
      if (fs.existsSync(mockStateFile)) fs.unlinkSync(mockStateFile);
      srv.clearWorkspaceBackups(mockWs);
      if (srv.RECEIPTS_FILE && fs.existsSync(srv.RECEIPTS_FILE)) {
        const store = JSON.parse(fs.readFileSync(srv.RECEIPTS_FILE, 'utf8')) || {};
        const key = mockWs.toLowerCase().replace(/\\/g, '/');
        if (Object.prototype.hasOwnProperty.call(store, key)) {
          delete store[key];
          fs.writeFileSync(srv.RECEIPTS_FILE, JSON.stringify(store, null, 2), 'utf8');
        }
      }
    } catch (cleanupErr) {
      void cleanupErr;
    }
  }
});

// Gate 28 (1.28): RFC-003 v3.7.0 ANIR-Plan v4.1 Precision Engine, QUICK_FIX_FAST_PATH, In-Flight Hygiene/Sweep, Sprint Manifest & XPLAN_GATE
runGate('1.28 RFC-003 v3.7.0 ANIR-Plan v4.1, Quick-Fix Fast-Path, Hygiene/Sweep & XPLAN_GATE', () => {
  const srv = require(SERVER_PATH);
  const cryptoMod = require('node:crypto');
  const mockWs = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pg_g28_v370_'));
  const wsHash = cryptoMod.createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(getIsolatedPgHome(home), 'workspaces', `workspace-${wsHash}.json`);
  const mockManifestFile = srv.getSprintManifestPath(mockWs);

  try {
    fs.mkdirSync(path.join(mockWs, 'src'), { recursive: true });
    fs.mkdirSync(path.join(mockWs, 'tests'), { recursive: true });
    const appJs = path.join(mockWs, 'src', 'app.js');
    const appMinJs = path.join(mockWs, 'src', 'app.min.js');
    const testJs = path.join(mockWs, 'tests', 'app.test.js');
    fs.writeFileSync(appJs, '\uFEFFconst v = 1;\r\n', 'utf8');
    fs.writeFileSync(appMinJs, '\uFEFFconst v=1;\r\n', 'utf8');
    fs.writeFileSync(testJs, 'const assert = require("assert");\nassert.strictEqual(1, 1);\n', 'utf8');

    // (1) normalizeVerifyCmd: strips VERIFY_CMD:, | EXPECT:..., and maps none/n/a to null
    assert.strictEqual(srv.normalizeVerifyCmd('VERIFY_CMD: node -c src/app.js | EXPECT: exit 0'), 'node -c src/app.js', 'normalizeVerifyCmd must strip VERIFY_CMD: prefix and | EXPECT: suffix');
    assert.strictEqual(srv.normalizeVerifyCmd('none'), null, 'normalizeVerifyCmd must map none -> null');
    assert.strictEqual(srv.normalizeVerifyCmd('N/A'), null, 'normalizeVerifyCmd must map N/A -> null');
    assert.strictEqual(srv.normalizeVerifyCmd(''), null, 'normalizeVerifyCmd must map empty -> null');

    // (2) Compact transcript 160 KB parity: transcript_full.jsonl bloat must NOT inflate effectiveBytes
    const tCompact = path.join(mockWs, 'transcript.jsonl');
    const tFull = path.join(mockWs, 'transcript_full.jsonl');
    fs.writeFileSync(tCompact, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'nplan' }) + '\n' + JSON.stringify({ type: 'GENERIC', content: 'X'.repeat(180 * 1024) }) + '\n' + JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user answered Q1: Option 1' }) + '\n', 'utf8');
    fs.writeFileSync(tFull, 'Z'.repeat(500 * 1024), 'utf8');
    const bloatCheck = srv.scanTranscriptBloatTelemetry(tFull);
    assert.ok(bloatCheck.effectiveBytes < 250 * 1024 && bloatCheck.fullTranscriptBytes >= 500 * 1024, 'effectiveBytes must use compact transcript.jsonl rather than inflated transcript_full.jsonl');

    // (3) Resilient nplan intent scanning (>128 KB + ask_question reply skip + preserve_progress/xplan carry-over)
    const neonRes = srv.verifyExplicitNeonProfileIntent(tCompact);
    assert.strictEqual(neonRes.ok, true, `verifyExplicitNeonProfileIntent must scan >128 KB and skip ask_question reply (got: ${neonRes.reason})`);
    const carryRes = srv.verifyExplicitNeonProfileIntent(null, { allowStateCarryOver: true });
    assert.strictEqual(carryRes.ok, true, 'preserve_progress / xplan_remediation carry-over must permit NEON_HIGH');

    // (4) Balanced default cplan guard (BLOCKED_BY_UNBALANCED_CPLAN_PROFILE) + [EFFORT_MAP] + ANIR v4.1 precision gates
    const neonPlannerTranscript = path.join(mockWs, 't_neon_planner.jsonl');
    writeAgedTxSync(neonPlannerTranscript, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).\ncplan' }) + '\n' + JSON.stringify({ type: 'GENERIC', content: 'H'.repeat(100 * 1024) }) + '\n', 'utf8');

    const unbalancedPlan = [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
      '[META: FEATURE := Unbalanced Test]',
      '[BLIND_SPOTS: BS_01: test]',
      '[STEP_1 | MODEL: NEON_HIGH | TITLE: First]',
      '[OP_1.1: EDIT src/app.js #L1-L2 | ANCHOR: "const v = 1;" | SPEC: edit]',
      '[STEP_2 | MODEL: NEON_HIGH | TITLE: Second]',
      '[OP_2.1: EDIT src/app.js #L1-L2 | ANCHOR: "const v = 1;" | SPEC: edit2]'
    ].join('\n');
    const unbalRes = srv.handleToolCall('planning_cplan', {
      feature: 'Unbalanced Default cplan',
      plan_path: path.join(mockWs, 'unbal.md'),
      plan_content: unbalancedPlan,
      transcript_path: neonPlannerTranscript,
      workspace_path: mockWs
    });
    assert.ok(unbalRes.isError && unbalRes.content[0].text.includes('BLOCKED_BY_UNBALANCED_CPLAN_PROFILE'), 'Default cplan with 100% NEON_HIGH across >=2 steps must trigger BLOCKED_BY_UNBALANCED_CPLAN_PROFILE');

    // (5) ANIR-Plan v4.1/v4.2/v5.0 hard blocks: BLOCKED_BY_OVERSIZED_OP_SPAN (>200L) & BLOCKED_BY_UNGROUNDED_TEST_STEP (missing [PROBE_k])
    for (const precisionVer of ['4.1', '4.2', '5.0']) {
      const oversizedAndUngrounded = [
        `[ANIR_PLAN | VER: ${precisionVer} | PROFILE: HYDROGEN]`,
        `[META: FEATURE := V${precisionVer.replace('.', '')} Precision]`,
        '[BLIND_SPOTS: BS_01: test]',
        '[STEP_1 | MODEL: HYDROGEN_XHIGH | TITLE: Oversized Edit]',
        '[OP_1.1: EDIT src/app.js #L1-L250 | ANCHOR: "const v = 1;" | SPEC: oversized span]',
        '[STEP_2 | MODEL: HYDROGEN_HIGH | TITLE: Ungrounded Test Edit]',
        '[OP_2.1: EDIT tests/app.test.js #L1-L2 | ANCHOR: "assert.strictEqual" | SPEC: edit test]'
      ].join('\n');
      const precisionBlock = srv.handleToolCall('planning_cplan', {
        feature: `V${precisionVer} Hard Blocks`,
        plan_path: path.join(mockWs, `v${precisionVer.replace('.', '_')}_block.md`),
        plan_content: oversizedAndUngrounded,
        transcript_path: neonPlannerTranscript,
        workspace_path: mockWs
      });
      assert.ok(precisionBlock.isError && precisionBlock.content[0].text.includes('BLOCKED_BY_OVERSIZED_OP_SPAN'), `VER: ${precisionVer} must block >200-line op span`);
      assert.ok(precisionBlock.content[0].text.includes('BLOCKED_BY_UNGROUNDED_TEST_STEP'), `VER: ${precisionVer} must block test step missing [PROBE_k]`);
    }

    // (6) Expanded BLOCKED_BY_UNSAFE_PWSH_CMD & canonical 6-line hint on BLOCKED_BY_PROSE_PLAN_VIOLATION
    const prosePlan = '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]\n## Overview\nLine 1\nLine 2\nLine 3\n[BLIND_SPOTS: BS_01: x]\n[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Bad Cmd]\n[OP_1.1: EDIT src/app.js #L1-L2 | ANCHOR: "const v = 1;" | SPEC: x]\n[CMD_1: node -e \'const f = () => 1 && 2;\']';
    const proseRes = srv.handleToolCall('planning_cplan', {
      feature: 'Prose and Pwsh Check',
      plan_path: path.join(mockWs, 'prose.md'),
      plan_content: prosePlan,
      transcript_path: neonPlannerTranscript,
      workspace_path: mockWs
    });
    assert.ok(proseRes.isError && proseRes.content[0].text.includes('BLOCKED_BY_PROSE_PLAN_VIOLATION') && proseRes.content[0].text.includes('Canonical ANIR-Plan v4.1 template'), 'BLOCKED_BY_PROSE_PLAN_VIOLATION must append canonical ANIR v4.1 template');
    assert.ok(proseRes.content[0].text.includes('BLOCKED_BY_UNSAFE_PWSH_CMD'), 'Single-quoted node -e with => / && must trigger BLOCKED_BY_UNSAFE_PWSH_CMD');

    // (6b) Preflight hardening: PROBE/ASSERT unsafe node -e (=>, |, &), structured ASSERT pass-through, BLOCKED_BY_ORPHAN_HYGIENE_DIRECTIVE & BLOCKED_BY_INVALID_OP_VERB
    const badProbeAssertCases = [
      '[PROBE_1: node -e "const f = (x) => x;"]',
      '[PROBE_1: node -e "console.log(1 | 2)"]',
      '[ASSERT_1: node -e "console.log(1 & 2)"]',
      '[ASSERT_1: node -e \'console.log(1 | 2)\']'
    ];
    for (const badLine of badProbeAssertCases) {
      const badPlan = [
        '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
        '[BLIND_SPOTS: BS_01: x]',
        '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 0 | TITLE: Unsafe Probe Assert]',
        badLine,
        '[VERIFY_1: none]',
        '[COMPLETE_1: verify_tree_change=false skip_delta_check=true]'
      ].join('\n');
      const badRes = srv.handleToolCall('planning_cplan', {
        feature: 'Unsafe Probe Assert Check',
        plan_path: path.join(mockWs, 'bad_pa.md'),
        plan_content: badPlan,
        transcript_path: neonPlannerTranscript,
        workspace_path: mockWs
      });
      assert.ok(badRes.isError && badRes.content[0].text.includes('BLOCKED_BY_UNSAFE_PWSH_CMD'), `Must block unsafe PROBE/ASSERT command: ${badLine}`);
    }
    const orphanAndVerbPlan = [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
      '[BLIND_SPOTS: BS_01: x]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 0 | TITLE: Orphan Hygiene And Bad Verb]',
      '[OP_1.1: RUN node src/app.js]',
      '[HYGIENE_1: BOM=0 | EOL=LF | !EMDASH]',
      '[VERIFY_1: none]',
      '[COMPLETE_1: verify_tree_change=false skip_delta_check=true]'
    ].join('\n');
    const orphanVerbRes = srv.handleToolCall('planning_cplan', {
      feature: 'Orphan Hygiene And Bad Verb Check',
      plan_path: path.join(mockWs, 'orphan_verb.md'),
      plan_content: orphanAndVerbPlan,
      transcript_path: neonPlannerTranscript,
      workspace_path: mockWs
    });
    assert.ok(orphanVerbRes.isError && orphanVerbRes.content[0].text.includes('BLOCKED_BY_ORPHAN_HYGIENE_DIRECTIVE'), 'FILES: 0 orphan [HYGIENE_1] without file= must trigger BLOCKED_BY_ORPHAN_HYGIENE_DIRECTIVE');
    assert.ok(orphanVerbRes.content[0].text.includes('BLOCKED_BY_INVALID_OP_VERB'), '[OP_1.1: RUN ...] must trigger BLOCKED_BY_INVALID_OP_VERB');

    const safeProbeAssertPlan = [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
      '[BLIND_SPOTS: BS_01: clean]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 0 | TITLE: Safe Probe And Structured Assert]',
      '[PROBE_1: node -e "console.log(1 + 2)"]',
      '[ASSERT_1: file_contains(src/app.js, "node missing.js | bar")]',
      '[VERIFY_1: none]',
      '[COMPLETE_1: verify_tree_change=false skip_delta_check=true]'
    ].join('\n');
    const safePaRes = srv.handleToolCall('planning_cplan', {
      feature: 'Safe Probe Assert Pass',
      plan_path: path.join(mockWs, 'safe_pa.md'),
      plan_content: safeProbeAssertPlan,
      transcript_path: neonPlannerTranscript,
      workspace_path: mockWs
    });
    assert.ok(!safePaRes.isError, `Metacharacter-free node -e and structured ASSERT must pass preflight (got: ${safePaRes.content[0].text})`);

    // (7) Valid ANIR-Plan v4.1 blueprint emits [EFFORT_MAP], [PATCH_COVERAGE], [HANDOFF_DIRECTIVE], [STEP_COALESCING_ADVISORY], [OPERATOR_OPTIONS] & Plan Path in status
    const validV41Plan = [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
      '[META: FEATURE := Valid V41 Sprint]',
      '[BLIND_SPOTS: BS_01: clean]',
      '[STEP_1 | MODEL: HYDROGEN_XHIGH | TITLE: Patch App With Hygiene]',
      '[OP_1.1: EDIT src/app.js #L1-L2 | ANCHOR: "const v = 1;" | SPEC: bump v]',
      'TARGET_START: `const v = 1;`',
      '<<<REPLACE',
      'const v = 2;',
      'REPLACE>>>',
      '[HYGIENE_1: file="src/app.js" | BOM=1 | EOL=CRLF | !EMDASH]',
      '[SWEEP_1: dir="src" | pattern="FORBIDDEN_TOKEN" | expect_max=0 | glob="*.js"]',
      '[VERIFY_1: none]',
      '[COMPLETE_1: auto_verify: true | verify_tree_change: true]',
      '[STEP_2 | MODEL: HYDROGEN_XHIGH | TITLE: Second App Edit]',
      '[OP_2.1: EDIT src/app.js #L1-L2 | ANCHOR: "const v = 2;" | SPEC: bump v again]',
      '[PROBE_2: node --check src/app.js]',
      '[VERIFY_2: VERIFY_CMD: node --check src/app.js | EXPECT: exit 0]',
      '[COMPLETE_2: auto_verify: true | verify_tree_change: true]'
    ].join('\n');
    const cplanValid = srv.handleToolCall('planning_cplan', {
      feature: 'Valid V41 Sprint',
      plan_path: path.join(mockWs, 'valid_v41.md'),
      plan_content: validV41Plan,
      transcript_path: neonPlannerTranscript,
      workspace_path: mockWs
    });
    assert.ok(!cplanValid.isError, `Valid ANIR v4.1 blueprint must pass (got: ${cplanValid.content[0].text})`);
    const cplanTxt = cplanValid.content[0].text;
    assert.ok(cplanTxt.includes('[EFFORT_MAP:'), 'planning_cplan must emit [EFFORT_MAP]');
    assert.ok(cplanTxt.includes('[PATCH_COVERAGE: 1/2]'), `planning_cplan must emit [PATCH_COVERAGE: 1/2] (got: ${cplanTxt})`);
    assert.ok(cplanTxt.includes('[HANDOFF_DIRECTIVE: /migrate -> Gemini 4 Hydrogen (XHigh) -> /resume + go all'), 'planning_cplan must emit [HANDOFF_DIRECTIVE] with Phase 1 dropdown when HYDROGEN + compact >= 96 KB');
    assert.ok(cplanTxt.includes('[STEP_COALESCING_ADVISORY:'), 'planning_cplan must emit [STEP_COALESCING_ADVISORY] for adjacent same-file/same-tier steps');
    assert.ok(cplanTxt.includes('[OPERATOR_OPTIONS:'), 'planning_cplan must emit [OPERATOR_OPTIONS] footer');

    const stRes = srv.handleToolCall('planning_get_status', { workspace_path: mockWs });
    assert.ok(!stRes.isError && stRes.content[0].text.includes('**Plan Path**:'), 'planning_get_status must include Plan Path line');

    // (8) Stage 2 unlock emits [ALL_OPS_AUTO_APPLIED | CALL_STEP_COMPLETE_DIRECTLY], enforces BLOCKED_BY_HYGIENE_GATE & BLOCKED_BY_SWEEP_GATE, then completes with sprint_manifest + [XPLAN_GATE: SKIP_SAFE]
    const hydroTranscript = path.join(mockWs, 't_hydro.jsonl');
    writeAgedTxSync(hydroTranscript, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh).\ngo all' }) + '\n', 'utf8');
    const unlockV41 = srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'go all',
      transcript_path: hydroTranscript,
      workspace_path: mockWs
    });
    assert.ok(!unlockV41.isError && unlockV41.content[0].text.includes('[ALL_OPS_AUTO_APPLIED | CALL_STEP_COMPLETE_DIRECTLY]'), `Unlock with 100% compiled ops must emit [ALL_OPS_AUTO_APPLIED] (got: ${unlockV41.content[0].text})`);

    // Inject em-dash to trigger BLOCKED_BY_HYGIENE_GATE
    fs.writeFileSync(appJs, '\uFEFFconst v = 2; // bad \u2014 dash\r\n', 'utf8');
    const hygFail = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Step 1 hygiene negative test',
      transcript_path: hydroTranscript,
      workspace_path: mockWs
    });
    assert.ok(hygFail.isError && hygFail.content[0].text.includes('BLOCKED_BY_HYGIENE_GATE'), 'Em-dash must trigger BLOCKED_BY_HYGIENE_GATE');

    // Inject FORBIDDEN_TOKEN to trigger BLOCKED_BY_SWEEP_GATE
    fs.writeFileSync(appJs, '\uFEFFconst v = 2; // FORBIDDEN_TOKEN\r\n', 'utf8');
    const swpFail = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Step 1 sweep negative test',
      transcript_path: hydroTranscript,
      workspace_path: mockWs
    });
    assert.ok(swpFail.isError && swpFail.content[0].text.includes('BLOCKED_BY_SWEEP_GATE'), 'Pattern match > expect_max must trigger BLOCKED_BY_SWEEP_GATE');

    // Restore clean BOM+CRLF file -> Step 1 [VERIFY_1: none] passes cleanly in-process!
    fs.writeFileSync(appJs, '\uFEFFconst v = 2;\r\n', 'utf8');
    const s1Ok = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Step 1 clean',
      transcript_path: hydroTranscript,
      workspace_path: mockWs
    });
    assert.ok(!s1Ok.isError && s1Ok.content[0].text.includes('[VERIFY:PASS | IN_PROCESS_ONLY'), `Step 1 with [VERIFY_1: none] must succeed cleanly (got: ${s1Ok.content[0].text})`);

    // Step 2 completes -> persists sprint_manifest & emits [XPLAN_GATE: SKIP_SAFE] + [OPERATOR_OPTIONS]
    fs.writeFileSync(appJs, '\uFEFFconst v = 3;\r\n', 'utf8');
    fs.writeFileSync(appMinJs, '\uFEFFconst v=3;\r\n', 'utf8');
    const s2Ok = srv.handleToolCall('planning_step_complete', {
      step: 2,
      step_summary: 'Step 2 clean',
      transcript_path: hydroTranscript,
      workspace_path: mockWs
    });
    assert.ok(!s2Ok.isError && s2Ok.content[0].text.includes('[XPLAN_GATE: SKIP_SAFE') && s2Ok.content[0].text.includes('[OPERATOR_OPTIONS:'), `Final clean 2-step sprint must emit [XPLAN_GATE: SKIP_SAFE] + [OPERATOR_OPTIONS] (got: ${s2Ok.content[0].text})`);
    assert.ok(mockManifestFile && fs.existsSync(mockManifestFile), 'Sprint manifest JSON must be persisted on disk');

        // (9) QUICK_FIX_FAST_PATH: explicit --fix/qfix opt-in, fail-closed transcript guard, ? halt, bare "Quick " block, pasted eslint --fix block, multi-sentence & trailing --fix pass, <=5 source files (.min.* excluded), --fix commit & --fix sync gists/github pass, unsolicited commit/--apply block, DROP TABLE block + 1-step auto-lock
    const qTranscript = path.join(mockWs, 't_question.jsonl');
    fs.writeFileSync(qTranscript, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '--fix Should we increase dialog height by 100px?' }) + '\n', 'utf8');
    const qfQuestion = srv.handleToolCall('planning_approve_execution', {
      fast_path: 'quick_fix',
      action_summary: 'Increase dialog height by 100px',
      target_files: ['src/app.js'],
      transcript_path: qTranscript,
      workspace_path: mockWs
    });
    assert.ok(qfQuestion.isError && qfQuestion.content[0].text.includes('BLOCKED_BY_QUESTION_IN_FAST_PATH'), 'Question in quick_fix must trigger BLOCKED_BY_QUESTION_IN_FAST_PATH');

    const emptyTranscript = path.join(mockWs, 't_empty.jsonl');
    fs.writeFileSync(emptyTranscript, '', 'utf8');
    const qfSpoofed = srv.handleToolCall('planning_approve_execution', {
      fast_path: 'quick_fix',
      action_summary: '--fix commit and sync gists',
      target_files: [],
      transcript_path: emptyTranscript,
      workspace_path: mockWs
    });
    assert.ok(qfSpoofed.isError && qfSpoofed.content[0].text.includes('BLOCKED_BY_QUICK_FIX_INTENT'), 'Empty transcript must fail-closed even when action_summary contains --fix');

    const noFlagTranscript = path.join(mockWs, 't_no_flag.jsonl');
    fs.writeFileSync(noFlagTranscript, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Change colour of this button to blue' }) + '\n', 'utf8');
    const qfNoFlag = srv.handleToolCall('planning_approve_execution', {
      fast_path: 'quick_fix',
      action_summary: 'Change button colour to blue',
      target_files: ['src/app.js'],
      transcript_path: noFlagTranscript,
      workspace_path: mockWs
    });
    assert.ok(qfNoFlag.isError && qfNoFlag.content[0].text.includes('BLOCKED_BY_QUICK_FIX_INTENT'), 'Prompt without explicit --fix/qfix must stay locked in Stage 1');

    const bareQuickTranscript = path.join(mockWs, 't_bare_quick.jsonl');
    fs.writeFileSync(bareQuickTranscript, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Quick note on the deployment architecture' }) + '\n', 'utf8');
    const qfBareQuick = srv.handleToolCall('planning_approve_execution', {
      fast_path: 'quick_fix',
      action_summary: 'Update deployment note',
      target_files: [],
      transcript_path: bareQuickTranscript,
      workspace_path: mockWs
    });
    assert.ok(qfBareQuick.isError && qfBareQuick.content[0].text.includes('BLOCKED_BY_QUICK_FIX_INTENT'), 'Bare "Quick ..." prose must not unlock quick_fix');

    const pastedCliTranscript = path.join(mockWs, 't_pasted_cli.jsonl');
    fs.writeFileSync(pastedCliTranscript, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Look at eslint --fix output in the log' }) + '\n', 'utf8');
    const qfPastedCli = srv.handleToolCall('planning_approve_execution', {
      fast_path: 'quick_fix',
      action_summary: 'Inspect eslint output',
      target_files: [],
      transcript_path: pastedCliTranscript,
      workspace_path: mockWs
    });
    assert.ok(qfPastedCli.isError && qfPastedCli.content[0].text.includes('BLOCKED_BY_QUICK_FIX_INTENT'), 'Mid-sentence CLI flag like eslint --fix must not unlock quick_fix');

    const trailingCliTranscript = path.join(mockWs, 't_trailing_cli.jsonl');
    fs.writeFileSync(trailingCliTranscript, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'I ran eslint --fix' }) + '\n', 'utf8');
    const qfTrailingCli = srv.handleToolCall('planning_approve_execution', {
      fast_path: 'quick_fix',
      action_summary: 'Inspect eslint fix',
      target_files: [],
      transcript_path: trailingCliTranscript,
      workspace_path: mockWs
    });
    assert.ok(qfTrailingCli.isError && qfTrailingCli.content[0].text.includes('BLOCKED_BY_QUICK_FIX_INTENT'), 'Trailing CLI command like "I ran eslint --fix" must not unlock quick_fix');

    const trailingCliPathTranscript = path.join(mockWs, 't_trailing_cli_path.jsonl');
    fs.writeFileSync(trailingCliPathTranscript, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'I ran eslint src/app.js --fix' }) + '\n', 'utf8');
    const qfTrailingCliPath = srv.handleToolCall('planning_approve_execution', {
      fast_path: 'quick_fix',
      action_summary: 'Inspect eslint path fix',
      target_files: [],
      transcript_path: trailingCliPathTranscript,
      workspace_path: mockWs
    });
    assert.ok(qfTrailingCliPath.isError && qfTrailingCliPath.content[0].text.includes('BLOCKED_BY_QUICK_FIX_INTENT'), 'Trailing CLI command with intervening path like "I ran eslint src/app.js --fix" must not unlock quick_fix');

    const trailingProseCheckTranscript = path.join(mockWs, 't_trailing_prose_check.jsonl');
    fs.writeFileSync(trailingProseCheckTranscript, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Check button padding and update style --fix' }) + '\n', 'utf8');
    const qfProseCheckIntent = srv.verifyQuickFixOperatorIntent(trailingProseCheckTranscript, 'Update button padding');
    assert.ok(qfProseCheckIntent.ok && qfProseCheckIntent.matchedIntent === 'explicit_fix_flag', 'Conversational prompt starting with "Check ..." and ending with "--fix" must remain permitted');

    const destrTranscript = path.join(mockWs, 't_destr.jsonl');
    fs.writeFileSync(destrTranscript, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '--fix DROP TABLE dbo.Samples' }) + '\n', 'utf8');
    const qfDestr = srv.handleToolCall('planning_approve_execution', {
      fast_path: 'quick_fix',
      action_summary: 'DROP TABLE dbo.Samples',
      target_files: ['src/app.js'],
      transcript_path: destrTranscript,
      workspace_path: mockWs
    });
    assert.ok(qfDestr.isError && qfDestr.content[0].text.includes('BLOCKED_BY_DESTRUCTIVE_FAST_PATH'), 'DROP TABLE in quick_fix must trigger BLOCKED_BY_DESTRUCTIVE_FAST_PATH');

    const destrPsAliasTranscript = path.join(mockWs, 't_destr_ps_alias.jsonl');
    fs.writeFileSync(destrPsAliasTranscript, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '--fix ri -r -fo ./dist' }) + '\n', 'utf8');
    const qfDestrPsAlias = srv.handleToolCall('planning_approve_execution', {
      fast_path: 'quick_fix',
      action_summary: 'Remove dist folder via ri -r -fo',
      target_files: [],
      transcript_path: destrPsAliasTranscript,
      workspace_path: mockWs
    });
    assert.ok(qfDestrPsAlias.isError && qfDestrPsAlias.content[0].text.includes('BLOCKED_BY_DESTRUCTIVE_FAST_PATH'), 'PowerShell destructive alias "ri -r -fo" in quick_fix must trigger BLOCKED_BY_DESTRUCTIVE_FAST_PATH');

    const destrCmdRdTranscript = path.join(mockWs, 't_destr_cmd_rd.jsonl');
    fs.writeFileSync(destrCmdRdTranscript, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '--fix rd /s /q ./dist' }) + '\n', 'utf8');
    const qfDestrCmdRd = srv.handleToolCall('planning_approve_execution', {
      fast_path: 'quick_fix',
      action_summary: 'Remove dist folder via rd /s /q',
      target_files: [],
      transcript_path: destrCmdRdTranscript,
      workspace_path: mockWs
    });
    assert.ok(qfDestrCmdRd.isError && qfDestrCmdRd.content[0].text.includes('BLOCKED_BY_DESTRUCTIVE_FAST_PATH'), 'Windows cmd recursive delete "rd /s /q" in quick_fix must trigger BLOCKED_BY_DESTRUCTIVE_FAST_PATH');

    const destrPosixLongTranscript = path.join(mockWs, 't_destr_posix_long.jsonl');
    fs.writeFileSync(destrPosixLongTranscript, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '--fix rm --recursive --force ./dist' }) + '\n', 'utf8');
    const qfDestrPosixLong = srv.handleToolCall('planning_approve_execution', {
      fast_path: 'quick_fix',
      action_summary: 'Remove dist folder via rm --recursive --force',
      target_files: [],
      transcript_path: destrPosixLongTranscript,
      workspace_path: mockWs
    });
    assert.ok(qfDestrPosixLong.isError && qfDestrPosixLong.content[0].text.includes('BLOCKED_BY_DESTRUCTIVE_FAST_PATH'), 'POSIX long-flag destructive delete "rm --recursive --force" in quick_fix must trigger BLOCKED_BY_DESTRUCTIVE_FAST_PATH');

    const trailingConfigFileTranscript = path.join(mockWs, 't_trailing_cfg_file.jsonl');
    fs.writeFileSync(trailingConfigFileTranscript, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Fix eslint.config.js padding --fix' }) + '\n', 'utf8');
    const qfConfigFileIntent = srv.verifyQuickFixOperatorIntent(trailingConfigFileTranscript, 'Update eslint.config.js padding');
    assert.ok(qfConfigFileIntent.ok && qfConfigFileIntent.matchedIntent === 'explicit_fix_flag', 'Prose mentioning linter config filename (eslint.config.js) with trailing --fix must remain permitted');

    const trailingPs1Transcript = path.join(mockWs, 't_trailing_ps1.jsonl');
    fs.writeFileSync(trailingPs1Transcript, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'eslint.ps1 --fix' }) + '\n', 'utf8');
    const qfPs1Intent = srv.verifyQuickFixOperatorIntent(trailingPs1Transcript, 'Run eslint.ps1');
    assert.ok(!qfPs1Intent.ok, 'Windows PowerShell linter wrapper "eslint.ps1 --fix" must remain blocked');

    for (const [slug, cmdLine, desc] of [
      ['glued_rd_sq', '--fix rd/s/q ./dist', 'Glued Windows cmd switch "rd/s/q"'],
      ['glued_rd_qs', '--fix rd/q/s ./dist', 'Reversed glued Windows cmd switch "rd/q/s"'],
      ['glued_del_fsq', '--fix del/f/s/q ./dist', 'Glued Windows cmd switch "del/f/s/q"'],
      ['split_del_f_s', '--fix del/f ./dist /s', 'Interleaved glued/spaced switch "del/f ./dist /s"'],
      ['glued_erase_fsq', '--fix erase/f/s/q ./dist', 'Glued Windows erase switch "erase/f/s/q"']
    ]) {
      const tFile = path.join(mockWs, `t_destr_${slug}.jsonl`);
      fs.writeFileSync(tFile, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: cmdLine }) + '\n', 'utf8');
      const res = srv.verifyQuickFixOperatorIntent(tFile, desc);
      assert.ok(!res.ok && res.code === 'BLOCKED_BY_DESTRUCTIVE_FAST_PATH', `${desc} must trigger BLOCKED_BY_DESTRUCTIVE_FAST_PATH`);
    }

    const safeUrlRdTranscript = path.join(mockWs, 't_safe_url_rd.jsonl');
    fs.writeFileSync(safeUrlRdTranscript, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '--fix update link https://example.com/rd/s/q in footer' }) + '\n', 'utf8');
    const qfSafeUrlRd = srv.verifyQuickFixOperatorIntent(safeUrlRdTranscript, 'Update footer link');
    assert.ok(qfSafeUrlRd.ok, 'URL path containing /rd/s/q must not false-trigger BLOCKED_BY_DESTRUCTIVE_FAST_PATH');

    assert.strictEqual(
      srv.extractConversationIdFromBrainPath(['C:', 'Users', 'dev', '.gemini', 'antigravity', 'brain', '33333333-3333-4333-8333-333333333333', 'implementation_plan.md'].join('\\')),
      '33333333-3333-4333-8333-333333333333',
      'extractConversationIdFromBrainPath must parse conversation UUID from Windows brain path'
    );

    const convWs = path.join(mockWs, '__concurrent_ws__');
    fs.mkdirSync(convWs, { recursive: true });
    try {
      const convAPlan = path.join(convWs, 'brain', '11111111-1111-4111-8111-111111111111', 'implementation_plan.md');
      const convBPlan = path.join(convWs, 'brain', '22222222-2222-4222-8222-222222222222', 'implementation_plan.md');
      const minimalPlanBody = '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]\n[BLIND_SPOTS: BS_01: test]\n[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 0 | TITLE: No-op]\n[VERIFY_1: node -e "process.exit(0)"]\n[COMPLETE_1: verify_tree_change=false skip_delta_check=true]\n';
      const cplanA = srv.handleToolCall('planning_cplan', {
        feature: 'Conv A Sprint',
        plan_path: convAPlan,
        plan_content: minimalPlanBody,
        steps: ['Step 1: MODEL: HYDROGEN_HIGH | FILES: 0 | TITLE: No-op'],
        skip_preflight_audit: true,
        bypass_model_gate: true,
        workspace_path: convWs
      });
      assert.ok(!cplanA.isError, 'Conv A cplan must succeed');
      const approveA = srv.handleToolCall('planning_approve_execution', {
        developer_confirmation: 'sprint',
        bypass_model_gate: true,
        workspace_path: convWs
      });
      assert.ok(!approveA.isError, 'Conv A sprint unlock must succeed');
      const cplanBBlocked = srv.handleToolCall('planning_cplan', {
        feature: 'Conv B Collision',
        plan_path: convBPlan,
        plan_content: minimalPlanBody,
        steps: ['Step 1: MODEL: HYDROGEN_HIGH | FILES: 0 | TITLE: No-op'],
        skip_preflight_audit: true,
        bypass_model_gate: true,
        lane: 'default',
        workspace_path: convWs
      });
      assert.ok(cplanBBlocked.isError && cplanBBlocked.content[0].text.includes('BLOCKED_BY_CONCURRENT_ACTIVE_SPRINT'), 'Concurrent cplan from different conversation during active Stage 2 sprint must trigger BLOCKED_BY_CONCURRENT_ACTIVE_SPRINT');
      assert.ok(!fs.existsSync(convBPlan), 'Blocked concurrent planning_cplan must not write plan_content to disk');
      const cplanBForced = srv.handleToolCall('planning_cplan', {
        feature: 'Conv B Authorised Takeover',
        plan_path: convBPlan,
        plan_content: minimalPlanBody,
        steps: ['Step 1: MODEL: HYDROGEN_HIGH | FILES: 0 | TITLE: No-op'],
        skip_preflight_audit: true,
        bypass_model_gate: true,
        force_takeover: true,
        lane: 'default',
        workspace_path: convWs
      });
      assert.ok(!cplanBForced.isError, 'Concurrent cplan with force_takeover: true must succeed');
      const resetRes = srv.handleToolCall('planning_reset_discussion', { workspace_path: convWs });
      assert.ok(!resetRes.isError, 'planning_reset_discussion must cleanly reset isolated concurrent workspace');

      // Defect Prevention Item 1: compilePlanToAnir() / simulateFplanDryRun() BLOCKED_BY_PATCH_SPAN_COLLISION
      const repOpen = '<<<' + 'REPLACE';
      const repClose = 'REPLACE' + '>>>';
      const spanFile = path.join(convWs, 'span_target.js');
      const fillerLines = Array.from({ length: 215 }, (_, idx) => `  const filler_${idx} = ${idx};`).join('\n');
      fs.writeFileSync(spanFile, [
        'function handleActions(action) {',
        '  switch (action) {',
        "    case 'first_handler': {",
        "      state.stage = 'AWAITING_APPROVAL';",
        '      return 1;',
        '    }',
        "    case 'second_handler': {",
        "      state.stage = 'AWAITING_APPROVAL';",
        '      const uniqueSecondTail = 2;',
        '      return uniqueSecondTail;',
        '    }',
        "    case 'adj_a': {",
        '      const adjA = 1;',
        '      return adjA;',
        '    }',
        "    case 'adj_b': {",
        '      const adjB = 2;',
        '      return adjB;',
        '    }',
        "    case 'large_handler': {",
        '      const largeStart = 1;',
        fillerLines,
        '      const largeEnd = 2;',
        '      return largeStart + largeEnd;',
        '    }',
        '  }',
        '}',
        'function alphaUnique() {',
        '  const alphaLine = 1;',
        '  return alphaLine;',
        '}',
        'function betaUnique() {',
        '  const betaLine = 2;',
        '  return betaLine;',
        '}',
        ''
      ].join('\n'), 'utf8');

      // 1a. Duplicate interior TARGET_START collision (matches earlier occurrence in first_handler)
      const dupStartPlan = [
        '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
        '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Dup start test]',
        '[OP_1.1: EDIT span_target.js #L7-L10]',
        "TARGET_START: `state.stage = 'AWAITING_APPROVAL';`",
        'TARGET_END: `const uniqueSecondTail = 2;`',
        repOpen,
        "state.stage = 'AWAITING_APPROVAL';",
        '      const uniqueSecondTail = 99;',
        repClose
      ].join('\n');
      const dupStartRes = srv.compilePlanToAnir(dupStartPlan, convWs);
      assert.ok(dupStartRes.anchorErrors.some(e => e.includes('BLOCKED_BY_PATCH_SPAN_COLLISION') && e.includes('occurs again inside matched slice')), 'Duplicate interior TARGET_START must trigger BLOCKED_BY_PATCH_SPAN_COLLISION');

      // 1b. Cross-handler dropped switch-case boundary and dropped function boundary
      const dropCasePlan = [
        '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
        '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Drop case boundary test]',
        '[OP_1.1: EDIT span_target.js #L12-L18]',
        'TARGET_START: `const adjA = 1;`',
        'TARGET_END: `const adjB = 2;`',
        repOpen,
        'const adjA = 10;',
        '      const adjB = 20;',
        repClose
      ].join('\n');
      const dropCaseRes = srv.compilePlanToAnir(dropCasePlan, convWs);
      assert.ok(dropCaseRes.anchorErrors.some(e => e.includes('BLOCKED_BY_PATCH_SPAN_COLLISION') && e.includes("case 'adj_b':")), 'Cross-handler slice dropping interior switch case must trigger BLOCKED_BY_PATCH_SPAN_COLLISION');

      // 1c. Legitimate adjacent-boundary edit preserving interior switch case (whitespace-tolerant) must PASS
      const keepCasePlan = [
        '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
        '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Keep case boundary test]',
        '[OP_1.1: EDIT span_target.js #L12-L18]',
        'TARGET_START: `const adjA = 1;`',
        'TARGET_END: `const adjB = 2;`',
        repOpen,
        'const adjA = 10;',
        '      return adjA;',
        '    }',
        "    case 'adj_b' : {",
        '      const adjB = 20;',
        repClose
      ].join('\n');
      const keepCaseRes = srv.compilePlanToAnir(keepCasePlan, convWs);
      assert.strictEqual(keepCaseRes.anchorErrors.length, 0, `Adjacent-boundary edit preserving interior switch case must pass (got: ${keepCaseRes.anchorErrors.join('; ')})`);

      const dropFnPlan = [
        '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
        '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Drop function boundary test]',
        '[OP_1.1: EDIT span_target.js #L240-L250]',
        'TARGET_START: `const alphaLine = 1;`',
        'TARGET_END: `const betaLine = 2;`',
        repOpen,
        'const alphaLine = 10;',
        '  const betaLine = 20;',
        repClose
      ].join('\n');
      const dropFnRes = srv.compilePlanToAnir(dropFnPlan, convWs);
      assert.ok(dropFnRes.anchorErrors.some(e => e.includes('BLOCKED_BY_PATCH_SPAN_COLLISION') && e.includes('function betaUnique')), 'Cross-function slice dropping interior function declaration must trigger BLOCKED_BY_PATCH_SPAN_COLLISION');

      // 1d. Oversized actual slice (>200 lines) must fail by default and pass with ALLOW_LARGE_REFACTOR
      const oversizedSlicePlan = [
        '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
        '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Oversized slice test]',
        '[OP_1.1: EDIT span_target.js #L20-L24]',
        'TARGET_START: `const largeStart = 1;`',
        'TARGET_END: `const largeEnd = 2;`',
        repOpen,
        'const largeStart = 1;',
        '      const largeEnd = 2;',
        repClose
      ].join('\n');
      const oversizedSliceRes = srv.compilePlanToAnir(oversizedSlicePlan, convWs);
      assert.ok(oversizedSliceRes.anchorErrors.some(e => e.includes('BLOCKED_BY_PATCH_SPAN_COLLISION') && e.includes('>200 ceiling')), 'Actual matched slice >200 lines must trigger BLOCKED_BY_PATCH_SPAN_COLLISION');

      const oversizedAllowedPlan = oversizedSlicePlan.replace('[OP_1.1: EDIT span_target.js #L20-L24]', '[OP_1.1: EDIT span_target.js #L20-L24 | ALLOW_LARGE_REFACTOR]');
      const oversizedAllowedRes = srv.compilePlanToAnir(oversizedAllowedPlan, convWs);
      assert.strictEqual(oversizedAllowedRes.anchorErrors.length, 0, `ALLOW_LARGE_REFACTOR must permit explicit >200-line refactor slice (got: ${oversizedAllowedRes.anchorErrors.join('; ')})`);

      // 1e. Multi-occurrence TARGET_START drift (>80 lines) + multi-OP cumulative line-shift immunity
      const driftFile = path.join(convWs, 'drift_target.js');
      const driftPad = Array.from({ length: 120 }, (_, idx) => `const pad_${idx} = ${idx};`).join('\n');
      fs.writeFileSync(driftFile, [
        'const topInsertAnchor = 0;',
        'var sharedMarker = 1;',
        'const firstEnd = 1;',
        driftPad,
        'var sharedMarker = 1;',
        'const secondEnd = 2;',
        ''
      ].join('\n'), 'utf8');
      const driftPlan = [
        '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
        '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Drift target test]',
        '[OP_1.1: EDIT drift_target.js #L123-L126]',
        'TARGET_START: `var sharedMarker = 1;`',
        'TARGET_END: `const firstEnd = 1;`',
        repOpen,
        'var sharedMarker = 9;',
        'const firstEnd = 9;',
        repClose
      ].join('\n');
      const driftRes = srv.compilePlanToAnir(driftPlan, convWs);
      assert.ok(driftRes.anchorErrors.some(e => e.includes('BLOCKED_BY_PATCH_SPAN_COLLISION') && e.includes('instead of declared #L123')), 'Ambiguous TARGET_START matching >80 lines earlier than declared #Lstart must trigger BLOCKED_BY_PATCH_SPAN_COLLISION');

      const bigInsert = Array.from({ length: 95 }, (_, idx) => `const ins_${idx} = ${idx};`).join('\n');
      const multiOpShiftPlan = [
        '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
        '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Multi-OP shift immunity test]',
        '[OP_1.1: EDIT drift_target.js #L1-L1]',
        'TARGET_START: `const topInsertAnchor = 0;`',
        'TARGET_END: `const topInsertAnchor = 0;`',
        repOpen,
        'const topInsertAnchor = 0;',
        bigInsert,
        repClose,
        '[OP_1.2: EDIT drift_target.js #L2-L3]',
        'TARGET_START: `var sharedMarker = 1;`',
        'TARGET_END: `const firstEnd = 1;`',
        repOpen,
        'var sharedMarker = 7;',
        'const firstEnd = 7;',
        repClose
      ].join('\n');
      const multiOpShiftRes = srv.compilePlanToAnir(multiOpShiftPlan, convWs);
      assert.strictEqual(multiOpShiftRes.anchorErrors.length, 0, `Earlier OP inserting >80 lines must not false-trigger drift guard on subsequent OP (got: ${multiOpShiftRes.anchorErrors.join('; ')})`);

      // Follow-up Hardening Item 2: Fresh AWAITING_APPROVAL cross-conversation guard + /migrate -> /resume lineage handoff
      const prevSgDir = process.env.SESSION_GUARD_CONFIG_DIR;
      const mockSgDir = path.join(convWs, '__mock_session_guard__');
      fs.mkdirSync(mockSgDir, { recursive: true });
      process.env.SESSION_GUARD_CONFIG_DIR = mockSgDir;
      try {
        const convA2Plan = path.join(convWs, 'brain', '33333333-3333-4333-8333-333333333333', 'implementation_plan.md');
        const convB2Plan = path.join(convWs, 'brain', '44444444-4444-4444-8444-444444444444', 'implementation_plan.md');
        const convC2Plan = path.join(convWs, 'brain', '55555555-5555-4555-8555-555555555555', 'implementation_plan.md');
        const convX2Plan = path.join(convWs, 'brain', '77777777-7777-4777-8777-777777777777', 'implementation_plan.md');
        const ledgerPath = path.join(mockSgDir, 'lineage_ledger.jsonl');

        // Pre-plan stale EXPORT (60s before plan creation) must NOT exempt unrelated sibling
        fs.writeFileSync(ledgerPath, JSON.stringify({ event: 'EXPORT', timestamp: new Date(Date.now() - 60000).toISOString(), conversation_id: '33333333-3333-4333-8333-333333333333', workspace_path: convWs }) + '\n', 'utf8');
        const cplanA2 = srv.handleToolCall('planning_cplan', {
          feature: 'Conv A Fresh Awaiting',
          plan_path: convA2Plan,
          plan_content: minimalPlanBody,
          steps: ['Step 1: MODEL: HYDROGEN_HIGH | FILES: 0 | TITLE: No-op'],
          skip_preflight_audit: true,
          bypass_model_gate: true,
          workspace_path: convWs
        });
        assert.ok(!cplanA2.isError, 'Conv A fresh AWAITING_APPROVAL cplan must succeed');

        const cplanB2Blocked = srv.handleToolCall('planning_cplan', {
          feature: 'Conv B Sibling Clobber',
          plan_path: convB2Plan,
          plan_content: minimalPlanBody,
          steps: ['Step 1: MODEL: HYDROGEN_HIGH | FILES: 0 | TITLE: No-op'],
          skip_preflight_audit: true,
          bypass_model_gate: true,
          lane: 'default',
          workspace_path: convWs
        });
        assert.ok(cplanB2Blocked.isError && cplanB2Blocked.content[0].text.includes('BLOCKED_BY_CONCURRENT_AWAITING_APPROVAL'), 'Unrelated sibling cplan during fresh AWAITING_APPROVAL (even with pre-plan stale EXPORT) must trigger BLOCKED_BY_CONCURRENT_AWAITING_APPROVAL');
        assert.ok(!fs.existsSync(convB2Plan), 'Blocked sibling AWAITING_APPROVAL cplan must not write plan_content to disk');

        // Once A -> B named RESUME exists alongside post-plan EXPORT, unrelated third-party Conv X must remain blocked
        fs.writeFileSync(ledgerPath, [
          JSON.stringify({ event: 'EXPORT', timestamp: new Date().toISOString(), conversation_id: '33333333-3333-4333-8333-333333333333', workspace_path: convWs }),
          JSON.stringify({ event: 'RESUME', timestamp: new Date().toISOString(), parent_conversation_id: '33333333-3333-4333-8333-333333333333', resuming_conversation_id: '44444444-4444-4444-8444-444444444444', workspace_path: convWs }),
          JSON.stringify({ event: 'RESUME', timestamp: new Date().toISOString(), parent_conversation_id: '44444444-4444-4444-8444-444444444444', resuming_conversation_id: '55555555-5555-4555-8555-555555555555', workspace_path: convWs })
        ].join('\n') + '\n', 'utf8');
        const cplanX2Blocked = srv.handleToolCall('planning_cplan', {
          feature: 'Conv X Third Party Hijack',
          plan_path: convX2Plan,
          plan_content: minimalPlanBody,
          steps: ['Step 1: MODEL: HYDROGEN_HIGH | FILES: 0 | TITLE: No-op'],
          skip_preflight_audit: true,
          bypass_model_gate: true,
          lane: 'default',
          workspace_path: convWs
        });
        assert.ok(cplanX2Blocked.isError && cplanX2Blocked.content[0].text.includes('BLOCKED_BY_CONCURRENT_AWAITING_APPROVAL'), 'Unrelated third-party Conv X must remain blocked once named RESUME claims the handoff');

        // Multi-hop /migrate -> /resume lineage (A -> B -> C) must permit successor handoff cleanly
        const cplanC2Handoff = srv.handleToolCall('planning_cplan', {
          feature: 'Conv C Resumed Successor',
          plan_path: convC2Plan,
          plan_content: minimalPlanBody,
          steps: ['Step 1: MODEL: HYDROGEN_HIGH | FILES: 0 | TITLE: No-op'],
          skip_preflight_audit: true,
          bypass_model_gate: true,
          lane: 'default',
          workspace_path: convWs
        });
        assert.ok(!cplanC2Handoff.isError && cplanC2Handoff.content[0].text.includes('SESSION_HANDOFF_TAKEOVER'), `Verified /migrate -> /resume successor must inherit fresh AWAITING_APPROVAL blueprint (got: ${cplanC2Handoff.content[0].text})`);

        // Unclaimed post-plan EXPORT (no named RESUME yet) must permit incoming successor
        const convE2Plan = path.join(convWs, 'brain', '88888888-8888-4888-8888-888888888888', 'implementation_plan.md');
        fs.writeFileSync(ledgerPath, JSON.stringify({ event: 'EXPORT', timestamp: new Date().toISOString(), conversation_id: '55555555-5555-4555-8555-555555555555', workspace_path: convWs }) + '\n', 'utf8');
        const cplanE2Export = srv.handleToolCall('planning_cplan', {
          feature: 'Conv E Post-Export Successor',
          plan_path: convE2Plan,
          plan_content: minimalPlanBody,
          steps: ['Step 1: MODEL: HYDROGEN_HIGH | FILES: 0 | TITLE: No-op'],
          skip_preflight_audit: true,
          bypass_model_gate: true,
          lane: 'default',
          workspace_path: convWs
        });
        assert.ok(!cplanE2Export.isError && cplanE2Export.content[0].text.includes('owner_migrated_export'), `Unclaimed post-plan EXPORT must permit handoff via owner_migrated_export (got: ${cplanE2Export.content[0].text})`);

        // force_takeover: true must override fresh AWAITING_APPROVAL from unrelated conversation
        const convD2Plan = path.join(convWs, 'brain', '66666666-6666-4666-8666-666666666666', 'implementation_plan.md');
        const cplanD2Forced = srv.handleToolCall('planning_cplan', {
          feature: 'Conv D Forced Takeover',
          plan_path: convD2Plan,
          plan_content: minimalPlanBody,
          steps: ['Step 1: MODEL: HYDROGEN_HIGH | FILES: 0 | TITLE: No-op'],
          skip_preflight_audit: true,
          bypass_model_gate: true,
          force_takeover: true,
          lane: 'default',
          workspace_path: convWs
        });
        assert.ok(!cplanD2Forced.isError && cplanD2Forced.content[0].text.includes('CONCURRENT_PLAN_TAKEOVER_ADVISORY'), 'force_takeover: true must override fresh AWAITING_APPROVAL blueprint');
        const resetRes2 = srv.handleToolCall('planning_reset_discussion', { workspace_path: convWs });
        assert.ok(!resetRes2.isError, 'planning_reset_discussion must cleanly reset after AWAITING_APPROVAL handoff tests');

        // XPlan P1 regression: explicit brain plan_path must beat ambient sibling transcript fallback
        const ambientOwnerTp = path.join(convWs, 'brain', '33333333-3333-4333-8333-333333333333', '.system_generated', 'logs', 'transcript.jsonl');
        assert.strictEqual(
          srv.resolveIncomingConversationId({}, convB2Plan, ambientOwnerTp),
          '44444444-4444-4444-8444-444444444444',
          'Caller brain plan_path UUID must override ambient sibling resolvedTranscriptPath'
        );
        assert.strictEqual(
          srv.resolveIncomingConversationId({ transcript_path: ambientOwnerTp }, convB2Plan, convC2Plan),
          '33333333-3333-4333-8333-333333333333',
          'Explicit args.transcript_path must override plan_path'
        );
        assert.strictEqual(
          srv.resolveIncomingConversationId({ conversation_id: '55555555-5555-4555-8555-555555555555', transcript_path: ambientOwnerTp }, convB2Plan, ambientOwnerTp),
          '55555555-5555-4555-8555-555555555555',
          'Explicit args.conversation_id must take top precedence'
        );
        assert.strictEqual(
          srv.resolveIncomingConversationId({}, 'docs/Plan.md', ambientOwnerTp),
          '33333333-3333-4333-8333-333333333333',
          'Relative plan_path without brain UUID must fall back to resolvedTranscriptPath'
        );

        // XPlan P2 regression: 4-OP negative-delta + out-of-order edit exposes naive getPriorLineShift inversion
        // Line layout: 1-4 hdr, 5-75 del1 (-70), 76-79 gapA, 80-100 del2 (-20), 101-139 gapB, 140-141 target, 142-149 gapC, 150 ins (+95), 151-154 gapD, 155-156 decoy
        const delTarget = path.join(convWs, 'del_shift_target.js');
        const mkLines = (prefix, count) => Array.from({ length: count }, (_, i) => `const ${prefix}_${i} = ${i};`).join('\n');
        fs.writeFileSync(delTarget, [
          mkLines('hdr', 4),
          'const d1Start = 1;',
          mkLines('delA', 69),
          'const d1End = 1;',
          mkLines('gapA', 4),
          'const d2Start = 2;',
          mkLines('delB', 19),
          'const d2End = 2;',
          mkLines('gapB', 39),
          'var sharedDelMarker = 1;',
          'const firstDelOut = 1;',
          mkLines('gapC', 8),
          'const insertAnchor150 = 150;',
          mkLines('gapD', 4),
          'var sharedDelMarker = 1;',
          'const secondDelOut = 2;',
          ''
        ].join('\n'), 'utf8');
        const ins95 = mkLines('insMid', 95);
        const delShiftPlan = [
          '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
          '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Negative-delta monotonic inversion test]',
          '[OP_1.1: EDIT del_shift_target.js #L5-L75]',
          'TARGET_START: `const d1Start = 1;`',
          'TARGET_END: `const d1End = 1;`',
          repOpen,
          'const d1Compact = 1;',
          repClose,
          '[OP_1.2: EDIT del_shift_target.js #L80-L100]',
          'TARGET_START: `const d2Start = 2;`',
          'TARGET_END: `const d2End = 2;`',
          repOpen,
          'const d2Compact = 2;',
          repClose,
          '[OP_1.3: EDIT del_shift_target.js #L150-L150]',
          'TARGET_START: `const insertAnchor150 = 150;`',
          'TARGET_END: `const insertAnchor150 = 150;`',
          repOpen,
          'const insertAnchor150 = 150;',
          ins95,
          repClose,
          '[OP_1.4: EDIT del_shift_target.js #L140-L141]',
          'TARGET_START: `var sharedDelMarker = 1;`',
          'TARGET_END: `const firstDelOut = 1;`',
          repOpen,
          'var sharedDelMarker = 7;',
          'const firstDelOut = 7;',
          repClose
        ].join('\n');
        const delShiftRes = srv.compilePlanToAnir(delShiftPlan, convWs);
        assert.strictEqual(delShiftRes.anchorErrors.length, 0, `Negative-delta deletions plus downstream insertion must map origLine monotonically without false drift (got: ${delShiftRes.anchorErrors.join('; ')})`);

        // Workflow Phase Guide, Stage-1 Hydrogen Advisory, stripBlindspotSections & Hot-Path Optimisation Tests
        const guidePlanLocked = srv.formatOperatorOptionsFooter({ stage: 'AWAITING_APPROVAL', workflowPhase: 'PLAN_LOCKED', workspaceRoot: convWs, activeModel: 'Gemini 4 Neon (High)', targetModel: 'Gemini 4 Hydrogen (High)', effectiveBytes: 20480 });
        assert.ok(guidePlanLocked.includes('[NEXT_STEP_GUIDE | Project:') && guidePlanLocked.includes('Phase: PLAN_LOCKED') && guidePlanLocked.includes('/ccplan') && guidePlanLocked.includes('Do not run /xplan yet'), `PLAN_LOCKED guide must recommend /ccplan and warn against /xplan (got: ${guidePlanLocked})`);
        const guideCcplanPassed = srv.formatOperatorOptionsFooter({ stage: 'AWAITING_APPROVAL', workflowPhase: 'CCPLAN_PASSED', ccplanPassed: true, workspaceRoot: convWs, activeModel: 'Gemini 4 Neon (High)', targetModel: 'Gemini 4 Hydrogen (High)', effectiveBytes: 20480 });
        assert.ok(guideCcplanPassed.includes('Phase: CCPLAN_PASSED') && guideCcplanPassed.includes('Switch Model Selection to "Gemini 4 Hydrogen (High)"') && guideCcplanPassed.includes('Do not run /xplan yet'), `CCPLAN_PASSED guide must direct model switch + sprint (got: ${guideCcplanPassed})`);
        const guidePlainDiscussion = srv.formatOperatorOptionsFooter({ stage: 'STAGE_1_DISCUSSION', workflowPhase: 'DISCUSSION', workspaceRoot: convWs });
        assert.ok(guidePlainDiscussion.includes('Phase: DISCUSSION') && !guidePlainDiscussion.includes('svn commit') && !guidePlainDiscussion.includes('sync_all_gists'), `Plain DISCUSSION guide must not pitch commit/sync or sprint (got: ${guidePlainDiscussion})`);

        const hydroStage1Tp = path.join(convWs, 't_hydro_stage1.jsonl');
        fs.writeFileSync(hydroStage1Tp, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh).\nLet us discuss architecture.' }) + '\n', 'utf8');
        const wrongModelAlert = srv.buildStage1TelemetryAlerts({ stage: 'STAGE_1_DISCUSSION' }, { transcript_path: hydroStage1Tp }, convWs);
        assert.ok(wrongModelAlert.includes('STAGE_1_WRONG_MODEL_ADVISORY'), `Discussing in STAGE_1_DISCUSSION on Hydrogen must emit STAGE_1_WRONG_MODEL_ADVISORY (got: ${wrongModelAlert})`);

        const testFilesHit = srv.extractModifiedTestFilesFromStatus({ isSvn: true, rawStatus: 'M       mcps/planning-guard/server.js\nM       mcps/planning-guard/verify.js\n?       scratch/tmp.js\n' });
        assert.deepStrictEqual(testFilesHit, ['mcps/planning-guard/verify.js'], 'extractModifiedTestFilesFromStatus must isolate modified test files only');
        const zeroTestDiff = srv.auditTestDiffIntegrity(convWs, []);
        assert.strictEqual(zeroTestDiff.ok, true, 'auditTestDiffIntegrity with empty modifiedTestFiles must fast-path ok=true');

        const mdReplaceSample = ['[OP_1.1: EDIT doc.md #L1-L2]', '<<<' + 'REPLACE', '## Heading Inside Replace', 'body', 'REPLACE' + '>>>', '[OP_1.2: EDIT doc2.md #L1-L2]'].join('\n');
        const strippedMd = srv.stripBlindspotSections(mdReplaceSample);
        assert.ok(strippedMd.includes('## Heading Inside Replace') && strippedMd.includes('[OP_1.2: EDIT doc2.md #L1-L2]'), `stripBlindspotSections must preserve ## headings inside REPLACE blocks (got: ${strippedMd})`);
      } finally {
        if (prevSgDir === undefined) delete process.env.SESSION_GUARD_CONFIG_DIR;
        else process.env.SESSION_GUARD_CONFIG_DIR = prevSgDir;
      }
    } finally {
      fs.rmSync(convWs, { recursive: true, force: true });
    }

    const okQfTranscript = path.join(mockWs, 't_qf_ok.jsonl');
    fs.writeFileSync(okQfTranscript, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (High).\n--fix Change colour of this button to blue. Check what is misaligned and update https://example.com/docs?v=2.' }) + '\n', 'utf8');
    const qfScope = srv.handleToolCall('planning_approve_execution', {
      fast_path: 'quick_fix',
      action_summary: 'Change button colour across 6 source files',
      target_files: ['a.js', 'b.js', 'c.js', 'd.js', 'e.js', 'f.js'],
      transcript_path: okQfTranscript,
      workspace_path: mockWs
    });
    assert.ok(qfScope.isError && qfScope.content[0].text.includes('BLOCKED_BY_QUICK_FIX_SCOPE'), '>5 source files in quick_fix must trigger BLOCKED_BY_QUICK_FIX_SCOPE');

    const qfSneakyCommit = srv.handleToolCall('planning_approve_execution', {
      fast_path: 'quick_fix',
      action_summary: 'Change button colour and run svn commit',
      target_files: ['src/app.js'],
      transcript_path: okQfTranscript,
      workspace_path: mockWs
    });
    assert.ok(qfSneakyCommit.isError && qfSneakyCommit.content[0].text.includes('BLOCKED_BY_DESTRUCTIVE_FAST_PATH'), 'Unsolicited svn commit inside UI --fix must trigger BLOCKED_BY_DESTRUCTIVE_FAST_PATH');

    const qfSneakyApply = srv.handleToolCall('planning_approve_execution', {
      fast_path: 'quick_fix',
      action_summary: 'node tests/sync_all_gists.js --apply',
      target_files: [],
      transcript_path: okQfTranscript,
      workspace_path: mockWs
    });
    assert.ok(qfSneakyApply.isError && qfSneakyApply.content[0].text.includes('BLOCKED_BY_DESTRUCTIVE_FAST_PATH'), 'Unsolicited --apply inside UI --fix must trigger BLOCKED_BY_DESTRUCTIVE_FAST_PATH');

    // Operational 0-file --fix commit and --fix sync gists/github
    const commitSyncTranscript = path.join(mockWs, 't_qf_commit_sync.jsonl');
    fs.writeFileSync(commitSyncTranscript, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '--fix commit and sync gists/github' }) + '\n', 'utf8');
    const qfCommitSync = srv.handleToolCall('planning_approve_execution', {
      fast_path: 'quick_fix',
      action_summary: 'svn commit verified files and run sync_all_gists.js --apply --verify',
      target_files: [],
      transcript_path: commitSyncTranscript,
      workspace_path: mockWs
    });
    assert.ok(!qfCommitSync.isError && qfCommitSync.content[0].text.includes('QUICK_FIX_FAST_PATH | UNLOCKED') && qfCommitSync.content[0].text.includes('OPERATIONAL_0_FILES'), `Explicit --fix commit and sync gists/github must unlock (got: ${qfCommitSync.content[0].text})`);
    const qfCommitSyncDone = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Executed svn commit and sync_all_gists.js --apply --verify',
      skip_delta_check: true,
      workspace_path: mockWs
    });
    assert.ok(!qfCommitSyncDone.isError && qfCommitSyncDone.content[0].text.includes('XPLAN_GATE: SKIP_SAFE') && qfCommitSyncDone.content[0].text.includes('OPERATOR_OPTIONS'), 'quick_fix commit+sync completion must auto-lock with SKIP_SAFE + OPERATOR_OPTIONS');

    // Trailing --fix directive must also unlock cleanly
    const trailingFixTranscript = path.join(mockWs, 't_qf_trailing_fix.jsonl');
    fs.writeFileSync(trailingFixTranscript, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Change button colour to blue --fix' }) + '\n', 'utf8');
    const qfTrailingFix = srv.handleToolCall('planning_approve_execution', {
      fast_path: 'quick_fix',
      action_summary: 'Change button colour to blue',
      target_files: [],
      transcript_path: trailingFixTranscript,
      workspace_path: mockWs
    });
    assert.ok(!qfTrailingFix.isError && qfTrailingFix.content[0].text.includes('QUICK_FIX_FAST_PATH | UNLOCKED'), 'Trailing --fix directive must unlock quick_fix');
    const qfTrailingDone = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Verified trailing --fix auto-lock',
      skip_delta_check: true,
      workspace_path: mockWs
    });
    assert.ok(!qfTrailingDone.isError && qfTrailingDone.content[0].text.includes('QUICK_FIX_FAST_PATH COMPLETE'), 'Trailing --fix must auto-lock back to STAGE_1_DISCUSSION');

    // Multi-sentence --fix with 5 source files + 2 .min.* companions (must pass <=5 source cap)
    const qfMinifiedOk = srv.handleToolCall('planning_approve_execution', {
      fast_path: 'quick_fix',
      action_summary: 'Multi-sentence UI tweak with minified companions',
      target_files: ['src/app.js', 'src/b.js', 'src/c.js', 'src/d.js', 'src/e.css', 'src/app.min.js', 'src/e.min.css'],
      transcript_path: okQfTranscript,
      workspace_path: mockWs
    });
    assert.ok(!qfMinifiedOk.isError && qfMinifiedOk.content[0].text.includes('QUICK_FIX_FAST_PATH | UNLOCKED'), '5 source files + 2 .min.* companions under --fix must unlock on Hydrogen');
    fs.writeFileSync(appJs, '\uFEFFconst v = 4;\r\n', 'utf8');
    fs.writeFileSync(appMinJs, '\uFEFFconst v=4;\r\n', 'utf8');
    const qfCssDone = srv.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Changed button colour and fixed modal wrapping',
      workspace_path: mockWs
    });
    assert.ok(!qfCssDone.isError && qfCssDone.content[0].text.includes('QUICK_FIX_FAST_PATH COMPLETE'), 'Multi-sentence --fix completion must auto-lock back to STAGE_1_DISCUSSION');

    // (10) Compressed GEMINI.md invariant template budget in install.js
    const instSrc = fs.readFileSync(path.join(__dirname, 'install.js'), 'utf8');
    const invM = instSrc.match(/# PLANNING GUARD INVARIANTS \(RFC-003 v5\.3\.0[\s\S]*?endTag/);
    assert.ok(invM && invM[0].length < 2100, `Compressed GEMINI.md invariants template must stay compact (<2100 chars, got ${invM ? invM[0].length : 0})`);
    assert.ok(instSrc.includes('RFC-003 v5.3.0') && instSrc.includes('quick_fix') && instSrc.includes('OPERATOR_OPTIONS'), 'install.js must include v5.3.0, quick_fix, and OPERATOR_OPTIONS invariants');
  } finally {
    try { if (fs.existsSync(mockWs)) fs.rmSync(mockWs, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(mockStateFile)) fs.unlinkSync(mockStateFile); } catch (cleanupErr) { void cleanupErr; }
    try { if (mockManifestFile && fs.existsSync(mockManifestFile)) fs.unlinkSync(mockManifestFile); } catch (cleanupErr) { void cleanupErr; }
    try { srv.clearWorkspaceBackups(mockWs); } catch (cleanupErr) { void cleanupErr; }
  }
});

// Gate 29 (1.29): RFC-003 v3.8.0 13-Check Comprehensive Regression Matrix
runGate('1.29 RFC-003 v3.8.0 SWEEP/NO_COLLISION, Precision Compiler, Lineage, Disk-First, Amend & Context Radar', () => {
  const srv = require(SERVER_PATH);
  const cryptoMod = require('node:crypto');
  const mockWs = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pg_g29_v380_'));
  const wsHash = cryptoMod.createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(getIsolatedPgHome(home), 'workspaces', `workspace-${wsHash}.json`);
  const mockManifestFile = srv.getSprintManifestPath(mockWs);
  const prevSgDir = process.env.SESSION_GUARD_CONFIG_DIR;

  try {
    fs.mkdirSync(path.join(mockWs, 'src'), { recursive: true });
    fs.mkdirSync(path.join(mockWs, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(mockWs, 'sg_handoff', 'workspaces'), { recursive: true });
    const appJs = path.join(mockWs, 'src', 'app.js');
    const helperJs = path.join(mockWs, 'src', 'helper.js');
    const extraJs = path.join(mockWs, 'src', 'extra.js');
    const extra2Js = path.join(mockWs, 'src', 'extra2.js');
    const extra3Js = path.join(mockWs, 'src', 'extra3.js');
    const testJs = path.join(mockWs, 'tests', 'app.test.js');
    fs.writeFileSync(appJs, [
      'const EXISTING_TOKEN = 1;',
      'function computeValue(x) {',
      '  const doubled = x * 2;',
      '  return doubled + 1;',
      '}',
      'module.exports = { EXISTING_TOKEN, computeValue };'
    ].join('\n') + '\n', 'utf8');
    fs.writeFileSync(helperJs, 'exports.ok = true;\n', 'utf8');
    fs.writeFileSync(extraJs, 'exports.extra = 1;\n', 'utf8');
    fs.writeFileSync(extra2Js, 'exports.extra2 = 2;\n', 'utf8');
    fs.writeFileSync(extra3Js, 'exports.extra3 = 3;\n', 'utf8');
    fs.writeFileSync(testJs, 'const assert = require("assert");\nassert.strictEqual(1, 1);\n', 'utf8');

    // (1) SWEEP alternation & regex/quote-aware splitAnirSegments
    const segs = srv.splitAnirSegments('dir="src" | pattern=/foo|bar/i | expect_max=0');
    assert.deepStrictEqual(segs, ['dir="src"', 'pattern=/foo|bar/i', 'expect_max=0'], 'splitAnirSegments must ignore pipe inside /regex/ literals');
    const absSegs = srv.splitAnirSegments('dir=/abs/path | pattern="a|b" | expect_min=1');
    assert.deepStrictEqual(absSegs, ['dir=/abs/path', 'pattern="a|b"', 'expect_min=1'], 'splitAnirSegments must not confuse path slashes with regex literals');
    const swAlt = srv.parseSweepDirective('dir="src" | pattern=/foo|bar/i | expect_max=0', 1);
    assert.strictEqual(swAlt.pattern, 'foo|bar');
    assert.strictEqual(swAlt.flags, 'i');
    assert.strictEqual(swAlt.expectMax, 0);

    // (2) SWEEP expect_min without expect_max sets expectMax=null
    const swMinOnly = srv.parseSweepDirective('dir="src" | pattern="exports" | expect_min=2', 1);
    assert.strictEqual(swMinOnly.expectMin, 2);
    assert.strictEqual(swMinOnly.expectMax, null, 'expect_min without expect_max must set expectMax=null');
    const swEvalPass = srv.evaluateStepSweepChecks([swMinOnly], mockWs);
    assert.strictEqual(swEvalPass.ok, true, `SWEEP with expect_min=2 and 4 matches must pass (got: ${swEvalPass.failures.join('; ')})`);

    // (3) Preflight invalid SWEEP block (uncompilable regex & expect_min > expect_max)
    const badSweepPlan = [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
      '[BLIND_SPOTS: BS_01: test]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1 | TITLE: Bad sweep]',
      '[OP_1.1: EDIT src/app.js #L1-L5 | ANCHOR: "const EXISTING_TOKEN = 1;"]',
      '[SWEEP_1: dir="src" | pattern=/[unclosed/ | expect_min=5 | expect_max=2]',
      '[VERIFY_1: node -e "console.log(1)"]'
    ].join('\n');
    const badSwPre = srv.auditBlueprintPreflight(['Step 1: Bad sweep'], path.join(mockWs, 'bad_sw.md'), ['src/app.js'], mockWs, { plan_content: badSweepPlan });
    assert.strictEqual(badSwPre.ok, false);
    assert.ok(badSwPre.errorText.includes('BLOCKED_BY_INVALID_SWEEP_DIRECTIVE'), 'Preflight must block invalid SWEEP regex and expect_min > expect_max');

    // (4) NO_COLLISION directive parser, preflight block & pass (zero false OP/sizing errors)
    const ncRule = srv.parseNoCollisionDirective('src/app.js | const EXISTING_TOKEN | max=0', 1);
    assert.strictEqual(ncRule.file, 'src/app.js');
    assert.strictEqual(ncRule.token, 'const EXISTING_TOKEN');
    assert.strictEqual(ncRule.max, 0);
    const collFailPlan = [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
      '[BLIND_SPOTS: BS_01: collision test]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1 | TITLE: Check collision]',
      '[OP_1.1: EDIT src/app.js #L1-L6 | ANCHOR: "const EXISTING_TOKEN = 1;"]',
      '[NO_COLLISION_1: src/app.js | const EXISTING_TOKEN | max=0]',
      '[VERIFY_1: node -e "console.log(1)"]'
    ].join('\n');
    const collFailPre = srv.auditBlueprintPreflight(['Step 1: Check collision'], path.join(mockWs, 'nc_fail.md'), ['src/app.js'], mockWs, { plan_content: collFailPlan });
    assert.strictEqual(collFailPre.ok, false);
    assert.ok(collFailPre.errorText.includes('BLOCKED_BY_COLLISION_GATE'), 'NO_COLLISION must block when existing token count > max');
    assert.ok(!collFailPre.errorText.includes('BLOCKED_BY_MISSING_ANIR_OPCODES'), 'NO_COLLISION must never trigger BLOCKED_BY_MISSING_ANIR_OPCODES');
    const collPassPlan = collFailPlan.replace('const EXISTING_TOKEN | max=0', 'const BRAND_NEW_SYMBOL | max=0');
    const collPassPre = srv.auditBlueprintPreflight(['Step 1: Check collision'], path.join(mockWs, 'nc_pass.md'), ['src/app.js'], mockWs, { plan_content: collPassPlan });
    assert.strictEqual(collPassPre.ok, true, `NO_COLLISION must pass when token is absent (got: ${collPassPre.errorText || ''})`);

    // (5) skip_preflight_audit=true still parses & preserves anir_ops_by_step
    const skipPlanFile = path.join(mockWs, 'skip_plan.md');
    fs.writeFileSync(skipPlanFile, collPassPlan, 'utf8');
    const neonTranscriptA = path.join(mockWs, 'conv-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl');
    fs.writeFileSync(neonTranscriptA, [
      JSON.stringify({ type: 'USER_SETTINGS_CHANGE', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).' }),
      JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'cplan' })
    ].join('\n') + '\n', 'utf8');
    const skipCplan = srv.handleToolCall('planning_cplan', {
      feature: 'Skip Preflight Preservation',
      plan_path: skipPlanFile,
      steps: ['Step 1: Check collision'],
      skip_preflight_audit: true,
      bypass_model_gate: true,
      transcript_path: neonTranscriptA,
      workspace_path: mockWs
    });
    assert.ok(!skipCplan.isError, 'skip_preflight_audit=true cplan must succeed');
    const stAfterSkip = JSON.parse(fs.readFileSync(mockStateFile, 'utf8'));
    assert.ok(stAfterSkip.plan && stAfterSkip.plan.anir_ops_by_step && Array.isArray(stAfterSkip.plan.anir_ops_by_step[1]) && stAfterSkip.plan.anir_ops_by_step[1].length > 0, 'skip_preflight_audit=true must preserve parsed anir_ops_by_step');

    // (6) Stage 2 cross-chat lineage transfer + STAGE_2_EXECUTION lineage handoff guard
    const convA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const convB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const convC = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const brainDirA = path.join(mockWs, '.gemini', 'antigravity', 'brain', convA, '.system_generated', 'logs');
    const brainDirB = path.join(mockWs, '.gemini', 'antigravity', 'brain', convB, '.system_generated', 'logs');
    const brainDirC = path.join(mockWs, '.gemini', 'antigravity', 'brain', convC, '.system_generated', 'logs');
    fs.mkdirSync(brainDirA, { recursive: true });
    fs.mkdirSync(brainDirB, { recursive: true });
    fs.mkdirSync(brainDirC, { recursive: true });
    const tA = path.join(brainDirA, 'transcript.jsonl');
    const tB = path.join(brainDirB, 'transcript.jsonl');
    const tC = path.join(brainDirC, 'transcript.jsonl');
    writeAgedTxSync(tA, JSON.stringify({ type: 'USER_SETTINGS_CHANGE', content: 'Model Selection to Gemini 4 Neon (High)' }) + '\n', 'utf8');
    writeAgedTxSync(tB, JSON.stringify({ type: 'USER_SETTINGS_CHANGE', content: 'Model Selection to Gemini 4 Hydrogen (High)' }) + '\n' + JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'sprint' }) + '\n', 'utf8');
    writeAgedTxSync(tC, JSON.stringify({ type: 'USER_SETTINGS_CHANGE', content: 'Model Selection to Gemini 4 Neon (High)' }) + '\n', 'utf8');
    const planInA = path.join(mockWs, '.gemini', 'antigravity', 'brain', convA, 'implementation_plan.md');
    const twoStepPlan = [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
      '[BLIND_SPOTS: BS_01: lineage & amend]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1 | TITLE: Update app]',
      '[CONTRACT_1: computeValue(x) -> number]',
      '[OP_1.1: EDIT src/app.js #L1-L6 | ANCHOR: "@sym:computeValue"]',
      '[SWEEP_1: dir="src" | pattern="NEVER_MATCH_XYZ" | expect_max=0]',
      '[VERIFY_1: node -e "console.log(1)"]',
      '[STEP_2 | MODEL: HYDROGEN_HIGH | FILES: 1 | TITLE: Run unit tests]',
      '[PROBE_2: node --check tests/app.test.js]',
      '[OP_2.1: EDIT tests/app.test.js #L1-L2 | ANCHOR: "assert.strictEqual(1, 1);"]',
      '[VERIFY_2: node tests/app.test.js]'
    ].join('\n');
    fs.writeFileSync(planInA, twoStepPlan, 'utf8');
    const cplanA = srv.handleToolCall('planning_cplan', {
      feature: 'Lineage & Amend Feature',
      plan_path: planInA,
      bypass_model_gate: true,
      force_takeover: true,
      transcript_path: tA,
      workspace_path: mockWs
    });
    assert.ok(!cplanA.isError, `cplanA failed: ${cplanA.content[0].text}`);
    assert.ok(!cplanA.content[0].text.includes('[DISK_FIRST_CPLAN_HINT'), 'Disk-first cplan without plan_content must not emit redundant plan_content hint');

    // Mark ccplan passed before unlocking so we can verify planning_amend_step preserves ccplan_passed_nonce
    srv.handleToolCall('planning_get_status', { mark_ccplan_passed: true, workspace_path: mockWs });
    const stBeforeUnlock = JSON.parse(fs.readFileSync(mockStateFile, 'utf8'));
    const savedCcplanNonce = stBeforeUnlock.ccplan_passed_nonce;
    assert.ok(savedCcplanNonce, 'ccplan_passed_nonce must be set');

    // Unlock from successor conversation B -> owner transfers to convB while origin stays convA
    const unlockB = srv.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      bypass_model_gate: true,
      transcript_path: tB,
      workspace_path: mockWs
    });
    assert.ok(!unlockB.isError, `unlockB failed: ${unlockB.content[0].text}`);
    assert.ok(unlockB.content[0].text.includes('[NEXT_STEP_CONTEXT') && unlockB.content[0].text.includes('@sym:computeValue'), 'Unlock must resolve @sym: dynamically and emit [NEXT_STEP_CONTEXT]');
    const stAfterUnlock = JSON.parse(fs.readFileSync(mockStateFile, 'utf8'));
    assert.strictEqual(stAfterUnlock.owner_conversation_id, convB, 'Unlock must transfer owner_conversation_id to convB');
    assert.strictEqual(stAfterUnlock.origin_conversation_id, convA, 'Unlock must preserve origin_conversation_id as convA');

    // Unrelated conversation C must be blocked during STAGE_2_EXECUTION
    const cplanCBlocked = srv.handleToolCall('planning_cplan', {
      feature: 'Hijack Attempt',
      plan_path: path.join(mockWs, '.gemini', 'antigravity', 'brain', convC, 'implementation_plan.md'),
      plan_content: twoStepPlan,
      bypass_model_gate: true,
      lane: 'default',
      transcript_path: tC,
      workspace_path: mockWs
    });
    assert.strictEqual(cplanCBlocked.isError, true);
    assert.ok(cplanCBlocked.content[0].text.includes('BLOCKED_BY_CONCURRENT_ACTIVE_SPRINT'), 'Unrelated conversation must be blocked on STAGE_2_EXECUTION');

    // Register lineage handoff from convB -> convC in session-guard packet -> allowed via SESSION_HANDOFF_TAKEOVER
    process.env.SESSION_GUARD_CONFIG_DIR = path.join(mockWs, 'sg_handoff');
    const sgWsHash = cryptoMod.createHash('sha256').update(path.resolve(mockWs).toLowerCase().replace(/\\/g, '/')).digest('hex').slice(0, 16);
    fs.writeFileSync(path.join(mockWs, 'sg_handoff', 'workspaces', `${sgWsHash}.json`), JSON.stringify({
      workspace_path: mockWs,
      parent_conversation_id: convB,
      resumed_in_conversation: convC,
      timestamp: new Date().toISOString()
    }), 'utf8');
    const lineageHandoffRes = srv.isConversationLineageHandoff(convB, convC, mockWs, {});
    assert.strictEqual(lineageHandoffRes.ok, true, `Lineage handoff check must authorise successor conversation (got: ${lineageHandoffRes.reason})`);

    // (7) Live transcript priority (explicit transcript_path beats everything; live latestTp >5000ms newer beats archived planConvId)
    assert.strictEqual(srv.resolveLiveOrExplicitTranscript({ transcript_path: tB }, mockWs, planInA), tB, 'Explicit transcript_path must always win');

    // (8) Disk-first redundant plan_content hint & BLUEPRINT_SIZE_WARN (>8 steps)
    const nineStepsLines = ['[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]', '[BLIND_SPOTS: BS_01: size warn]'];
    for (let k = 1; k <= 9; k++) {
      nineStepsLines.push(`[STEP_${k} | MODEL: HYDROGEN_HIGH | FILES: 0 | TITLE: Step ${k}]`);
      nineStepsLines.push(`[COMPLETE_${k}: verify_tree_change=false skip_delta_check=true]`);
    }
    const bigPlanPath = path.join(mockWs, 'big_plan.md');
    fs.writeFileSync(bigPlanPath, nineStepsLines.join('\n'), 'utf8');
    // Test redundant plan_content + >8 steps warning in a fresh isolated sub-workspace so we don't clobber Stage 2 amend test
    const mockWs2 = path.join(mockWs, '_ws_diskfirst');
    const wsHash2 = cryptoMod.createHash('sha256').update(mockWs2.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
    const mockStateFile2 = path.join(getIsolatedPgHome(home), 'workspaces', `workspace-${wsHash2}.json`);
    const mockManifestFile2 = srv.getSprintManifestPath(mockWs2);
    try {
      fs.mkdirSync(mockWs2, { recursive: true });
      const bigCplan = srv.handleToolCall('planning_cplan', {
        feature: 'Big Disk-First Hint Test',
        plan_path: bigPlanPath,
        plan_content: nineStepsLines.join('\n'),
        bypass_model_gate: true,
        transcript_path: tA,
        workspace_path: mockWs2
      });
      assert.ok(!bigCplan.isError, `bigCplan failed: ${bigCplan.content[0].text}`);
      assert.ok(bigCplan.content[0].text.includes('[DISK_FIRST_CPLAN_HINT:'), 'Passing plan_content when plan_path already exists on disk must emit [DISK_FIRST_CPLAN_HINT]');
      assert.ok(bigCplan.content[0].text.includes('[BLUEPRINT_SIZE_WARN:'), '>8 step blueprint must emit [BLUEPRINT_SIZE_WARN]');
    } finally {
      try { if (fs.existsSync(mockStateFile2)) fs.unlinkSync(mockStateFile2); } catch (cleanupErr) { void cleanupErr; }
      try { if (mockManifestFile2 && fs.existsSync(mockManifestFile2)) fs.unlinkSync(mockManifestFile2); } catch (cleanupErr) { void cleanupErr; }
    }

    // (9) @sym: multi-language block resolver (Python, JS, PowerShell) + bounded preLoadDiskTargets (opt-out)
    const pySample = 'def alpha(x):\n    y = x + 1\n    return y\n\ndef beta():\n    return 2\n';
    const pyRes = srv.resolveSymbolAnchor('@sym:alpha', pySample);
    assert.strictEqual(pyRes.found, true);
    assert.strictEqual(pyRes.line, 1);
    assert.strictEqual(pyRes.endLine, 3, `Python @sym:alpha endLine expected 3, got ${pyRes.endLine}`);
    const psSample = 'function Invoke-LabCheck {\n  Write-Output "ok"\n}\n$done = $true\n';
    const psRes = srv.resolveSymbolAnchor('@sym:Invoke-LabCheck', psSample);
    assert.strictEqual(psRes.found, true);
    assert.strictEqual(psRes.line, 1);
    assert.strictEqual(psRes.endLine, 3, `PowerShell @sym endLine expected 3, got ${psRes.endLine}`);
    const optOutCtx = srv.preLoadDiskTargets(['[ANCHOR: src/app.js | "@sym:computeValue"]'], mockWs, 'neon_high', { includeNextContext: false });
    assert.strictEqual(optOutCtx, '', 'preLoadDiskTargets must honour includeNextContext=false');
    const liveSymCtx = srv.preLoadDiskTargets(['[ANCHOR: src/app.js | "@sym:computeValue"]'], mockWs, 'neon_high');
    assert.ok(liveSymCtx.includes('[NEXT_STEP_CONTEXT') && liveSymCtx.includes('#L2-L5 | @sym:computeValue'), `Expected dynamic #L2-L5 slice, got: ${liveSymCtx}`);

    // (10) CONTRACT forwarding onto test/verify/integration steps (capped at 1200 chars)
    const planForContract = {
      steps: ['Step 1: Implement computeValue', 'Step 2: Run unit tests', 'Step 3: Edit README docs'],
      step_contracts: { 1: 'computeValue(x) -> number' },
      anir_ops_by_step: { 1: ['[OP_1.1:EDIT:src/app.js]'], 2: ['[OP_2.1:EDIT:tests/app.test.js]'], 3: ['[OP_3.1:EDIT:README.md]'] }
    };
    const testDirBlk = srv.formatStepDirectiveBlock(planForContract, 2);
    assert.ok(testDirBlk.includes('[PRIOR_CONTRACTS: [CONTRACT_1: computeValue(x) -> number]]'), 'Test step must receive prior active [CONTRACT_*] signatures');
    const docDirBlk = srv.formatStepDirectiveBlock(planForContract, 3);
    assert.ok(!docDirBlk.includes('[PRIOR_CONTRACTS:'), 'Non-test step must not receive [PRIOR_CONTRACTS]');

    // (11) Shift-left syntax-only VERIFY check (advisory by default, hard block on VER: 4.1 + enforcePreflightAudit=true)
    const synOnlyPlan = [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
      '[BLIND_SPOTS: BS_01: syntax-only verify test]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1 | TITLE: Edit app]',
      '[OP_1.1: EDIT src/app.js #L1-L5 | ANCHOR: "const EXISTING_TOKEN = 1;"]',
      '[VERIFY_1: node --check src/app.js]'
    ].join('\n');
    const synAnir = srv.compilePlanToAnir(synOnlyPlan, mockWs);
    const synAdvIssues = srv.runAnirV4CcplanLinter(synOnlyPlan, ['Step 1: Edit app'], synAnir, mockWs, 'hydrogen', { enforcePreflightAudit: false });
    assert.strictEqual(synAdvIssues.some(i => i.includes('BLOCKED_BY_SYNTAX_ONLY_VERIFY')), false, 'Default mode must not hard-block syntax-only VERIFY');
    assert.ok(Array.isArray(synAdvIssues.advisories) && synAdvIssues.advisories.some(a => a.includes('SYNTAX_ONLY_VERIFY_ADVISORY')), 'Default mode must emit SYNTAX_ONLY_VERIFY_ADVISORY');
    const synHardIssues = srv.runAnirV4CcplanLinter(synOnlyPlan, ['Step 1: Edit app'], synAnir, mockWs, 'hydrogen', { enforcePreflightAudit: true });
    assert.ok(synHardIssues.some(i => i.includes('BLOCKED_BY_SYNTAX_ONLY_VERIFY')), 'VER: 4.1 with enforcePreflightAudit=true must hard-block syntax-only VERIFY without ASSERT/SWEEP');

    // (12) planning_amend_step: lazy schema, bounded amendments, ccplan_nonce preservation, sprint manifest AMENDED entry & budget cap
    const amendToolDef = srv.TOOLS.find(t => t.name === 'planning_amend_step');
    assert.ok(amendToolDef && !(amendToolDef._meta && amendToolDef._meta['antigravity/alwaysLoad']), 'planning_amend_step must be lazy-loaded (no alwaysLoad)');
    const amend1 = srv.handleToolCall('planning_amend_step', {
      step_number: 1,
      add_target_files: ['src/extra.js'],
      replace_sweeps: ['dir="src" | pattern="STILL_ABSENT" | expect_max=0'],
      replace_verify_cmd: 'node --check src/app.js && node --check src/extra.js',
      reason: 'Include extra helper discovered mid-step',
      workspace_path: mockWs
    });
    assert.ok(!amend1.isError && amend1.content[0].text.includes('AMENDED'), `amend1 failed: ${amend1.content[0].text}`);
    const stAfterAmend1 = JSON.parse(fs.readFileSync(mockStateFile, 'utf8'));
    assert.strictEqual(stAfterAmend1.ccplan_passed_nonce, savedCcplanNonce, 'planning_amend_step must preserve ccplan_passed_nonce');
    const pgStateMod = require(path.join(__dirname, 'pg_state.js'));
    assert.ok(stAfterAmend1.step_file_baselines && stAfterAmend1.step_file_baselines['1'] && stAfterAmend1.step_file_baselines['1']['src/extra.js'] && stAfterAmend1.step_file_baselines['1']['src/extra.js'].existed === true, 'planning_amend_step must record step_file_baselines for amended src/extra.js');
    assert.deepStrictEqual(pgStateMod.extractStepTargetRelPaths(['[OP_1.amend:EDIT:src/extra.js]']), ['src/extra.js'], 'extractStepTargetRelPaths must recognise [OP_1.amend:EDIT:...] entries');
    const amendSnap = srv.snapshotStepTargetFiles(mockWs, ['[OP_1.amend:EDIT:src/extra.js]']);
    assert.strictEqual(amendSnap['src/extra.js'] && amendSnap['src/extra.js'].existed, true, 'snapshotStepTargetFiles must recognise [OP_1.amend:EDIT:...] entries');
    const amendRootBaseline = srv.snapshotRootEntries(mockWs);
    const amendRootProbe = path.join(mockWs, 'root_amend_probe.js');
    try {
      fs.writeFileSync(amendRootProbe, '', 'utf8');
      assert.strictEqual(srv.checkNewRootPollution(mockWs, amendRootBaseline, []).ok, false, 'Undeclared 0-byte root_amend_probe.js must fail checkNewRootPollution');
      assert.strictEqual(srv.checkNewRootPollution(mockWs, amendRootBaseline, ['[OP_1.amend:WRITE:root_amend_probe.js]']).ok, true, 'checkNewRootPollution must recognise amended [OP_1.amend:WRITE:root_amend_probe.js]');
    } finally {
      if (fs.existsSync(amendRootProbe)) fs.rmSync(amendRootProbe, { force: true });
    }
    const manAfterAmend = srv.readSprintManifest(mockWs);
    assert.ok(manAfterAmend && manAfterAmend.steps.some(s => s.status === 'AMENDED' && s.step === 1), 'Sprint manifest must record AMENDED entry');
    // 2nd amendment adding 1 more file (total +2 files, 2/2 amendments) succeeds
    const amend2 = srv.handleToolCall('planning_amend_step', {
      step_number: 2,
      add_target_files: ['src/extra2.js'],
      reason: 'Second bounded amendment',
      workspace_path: mockWs
    });
    assert.ok(!amend2.isError, `amend2 failed: ${amend2.content[0].text}`);
    // 3rd amendment with replace_hygiene succeeds (3/3 budget in v3.10.0)
    const amend3 = srv.handleToolCall('planning_amend_step', {
      step_number: 2,
      replace_hygiene: ['BOM=0 | EOL=LF | !EMDASH'],
      reason: 'Third bounded amendment (replace_hygiene)',
      workspace_path: mockWs
    });
    assert.ok(!amend3.isError, `amend3 with replace_hygiene failed: ${amend3.content[0].text}`);
    // 4th amendment must fail with BLOCKED_BY_AMENDMENT_BUDGET_EXCEEDED
    const amend4 = srv.handleToolCall('planning_amend_step', {
      step_number: 2,
      add_target_files: ['src/extra4.js'],
      reason: 'Exceeds max 3 amendments',
      workspace_path: mockWs
    });
    assert.strictEqual(amend4.isError, true);
    assert.ok(amend4.content[0].text.includes('BLOCKED_BY_AMENDMENT_BUDGET_EXCEEDED'), '4th amendment must fail with BLOCKED_BY_AMENDMENT_BUDGET_EXCEEDED');

    // (13) [CONTEXT_RADAR] WARN (>=150KB) & PAUSE_SPRINT_NOW (>=210KB) on planning_step_complete
    fs.writeFileSync(appJs, fs.readFileSync(appJs, 'utf8') + '// step 1 mutation\n', 'utf8');
    const tWarn = path.join(mockWs, 'radar_warn.jsonl');
    fs.writeFileSync(tWarn, JSON.stringify({ type: 'USER_SETTINGS_CHANGE', content: 'Model Selection to Gemini 4 Hydrogen (High)' }) + '\n' + 'A'.repeat(160 * 1024) + '\n', 'utf8');
    const doneWarn = srv.handleToolCall('planning_step_complete', {
      step_number: 1,
      step_summary: 'Mutated app.js for Step 1',
      auto_verify: true,
      verify_cmd: 'node --check src/app.js',
      transcript_path: tWarn,
      workspace_path: mockWs
    });
    assert.ok(!doneWarn.isError && doneWarn.content[0].text.includes('[CONTEXT_RADAR: WARN'), `Expected [CONTEXT_RADAR: WARN, got: ${doneWarn.content[0].text}`);
    assert.ok(doneWarn.content[0].text.includes('[PRIOR_CONTRACTS: [CONTRACT_1: computeValue(x) -> number]]'), 'Step 1 -> Step 2 transition must forward [PRIOR_CONTRACTS] onto Step 2 test step');

    // Completing Step 2 with >=210KB transcript must emit [CONTEXT_RADAR: PAUSE_SPRINT_NOW
    fs.writeFileSync(testJs, fs.readFileSync(testJs, 'utf8') + '// step 2 mutation\n', 'utf8');
    const tPause = path.join(mockWs, 'radar_pause.jsonl');
    fs.writeFileSync(tPause, JSON.stringify({ type: 'USER_SETTINGS_CHANGE', content: 'Model Selection to Gemini 4 Hydrogen (High)' }) + '\n' + 'B'.repeat(220 * 1024) + '\n', 'utf8');
    const donePause = srv.handleToolCall('planning_step_complete', {
      step_number: 2,
      step_summary: 'Mutated tests/app.test.js for Step 2',
      auto_verify: true,
      verify_cmd: 'node tests/app.test.js',
      transcript_path: tPause,
      workspace_path: mockWs
    });
    assert.ok(!donePause.isError && donePause.content[0].text.includes('[CONTEXT_RADAR: PAUSE_SPRINT_NOW'), `Expected [CONTEXT_RADAR: PAUSE_SPRINT_NOW, got: ${donePause.content[0].text}`);

    // (14) Mixed hydrogen-profile cplan with Phase 1 NEON_HIGH: 70KB same-model does NOT prematurely trigger /migrate; >=150KB emits "Gemini 4 Neon (High)", never "/migrate -> Hydrogen ->"
    const mockWsHandoff = path.join(mockWs, '_ws_handoff_neon');
    const wsHashHandoff = cryptoMod.createHash('sha256').update(mockWsHandoff.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
    const mockStateFileHandoff = path.join(getIsolatedPgHome(home), 'workspaces', `workspace-${wsHashHandoff}.json`);
    const mockManifestFileHandoff = srv.getSprintManifestPath(mockWsHandoff);
    try {
      fs.mkdirSync(mockWsHandoff, { recursive: true });
      const mixedPlanPath = path.join(mockWsHandoff, 'mixed_handoff_plan.md');
      const mixedPlanBody = [
        '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
        '[GROUNDING: VERIFIED]',
        '[BLIND_SPOTS: BS_01: phase 1 neon handoff target]',
        '[STEP_1 | MODEL: NEON_HIGH | FILES: 0 | TITLE: Phase 1 Neon Step]',
        '[CMD_1.1: node -v]',
        '[COMPLETE_1: verify_tree_change=false skip_delta_check=true]',
        '[STEP_2 | MODEL: HYDROGEN_HIGH | FILES: 0 | TITLE: Phase 2 Hydrogen Step]',
        '[CMD_2.1: node -v]',
        '[COMPLETE_2: verify_tree_change=false skip_delta_check=true]'
      ].join('\n');
      fs.writeFileSync(mixedPlanPath, mixedPlanBody, 'utf8');

      // 70KB same-model Phase 1 NEON_HIGH must NOT prematurely trigger /migrate
      const tMid = path.join(mockWsHandoff, 'mid_cplan.jsonl');
      fs.writeFileSync(tMid, JSON.stringify({ type: 'USER_SETTINGS_CHANGE', content: 'Model Selection to Gemini 4 Neon (High)' }) + '\n' + 'C'.repeat(70 * 1024) + '\n', 'utf8');
      const midHandoff = srv.handleToolCall('planning_cplan', {
        feature: 'Mixed Phase 1 Neon 70KB Same-Model Check',
        plan_path: mixedPlanPath,
        executor_profile: 'hydrogen',
        steps: [
          'Step 1: MODEL: NEON_HIGH | FILES: 0 | TITLE: Phase 1 Neon Step',
          'Step 2: MODEL: HYDROGEN_HIGH | FILES: 0 | TITLE: Phase 2 Hydrogen Step'
        ],
        bypass_model_gate: true,
        transcript_path: tMid,
        workspace_path: mockWsHandoff
      });
      assert.ok(!midHandoff.isError, `midHandoff cplan failed: ${midHandoff.content[0].text}`);
      assert.ok(!midHandoff.content[0].text.includes('[HANDOFF_DIRECTIVE:'), `70KB same-model Phase 1 NEON_HIGH must not trigger premature /migrate: ${midHandoff.content[0].text}`);

      // 155KB (>=150KB) same-model Phase 1 NEON_HIGH MUST emit Gemini 4 Neon (High) without leaking Hydrogen
      const tHeavy = path.join(mockWsHandoff, 'heavy_cplan.jsonl');
      fs.writeFileSync(tHeavy, JSON.stringify({ type: 'USER_SETTINGS_CHANGE', content: 'Model Selection to Gemini 4 Neon (High)' }) + '\n' + 'C'.repeat(155 * 1024) + '\n', 'utf8');
      const mixedHandoff = srv.handleToolCall('planning_cplan', {
        feature: 'Mixed Phase 1 Neon Handoff Regression',
        plan_path: mixedPlanPath,
        executor_profile: 'hydrogen',
        steps: [
          'Step 1: MODEL: NEON_HIGH | FILES: 0 | TITLE: Phase 1 Neon Step',
          'Step 2: MODEL: HYDROGEN_HIGH | FILES: 0 | TITLE: Phase 2 Hydrogen Step'
        ],
        bypass_model_gate: true,
        transcript_path: tHeavy,
        workspace_path: mockWsHandoff
      });
      assert.ok(!mixedHandoff.isError, `mixedHandoff cplan failed: ${mixedHandoff.content[0].text}`);
      const hTxt = mixedHandoff.content[0].text;
      assert.ok(hTxt.includes('[HANDOFF_DIRECTIVE: /migrate -> Gemini 4 Neon (High) -> /resume + go all'), `Expected [HANDOFF_DIRECTIVE] with Gemini 4 Neon (High), got: ${hTxt}`);
      assert.ok(hTxt.includes('switch Model Selection to "Gemini 4 Neon (High)"') && hTxt.includes('[OPERATOR_OPTIONS:'), `Expected NEXT_STEP_GUIDE with Gemini 4 Neon (High) and [OPERATOR_OPTIONS:], got: ${hTxt}`);
      assert.ok(!hTxt.includes('/migrate -> Hydrogen ->'), `Hardcoded "/migrate -> Hydrogen ->" leaked in output: ${hTxt}`);
    } finally {
      try { if (fs.existsSync(mockStateFileHandoff)) fs.unlinkSync(mockStateFileHandoff); } catch (cleanupErr) { void cleanupErr; }
      try { if (mockManifestFileHandoff && fs.existsSync(mockManifestFileHandoff)) fs.unlinkSync(mockManifestFileHandoff); } catch (cleanupErr) { void cleanupErr; }
    }
  } finally {
    if (prevSgDir === undefined) delete process.env.SESSION_GUARD_CONFIG_DIR;
    else process.env.SESSION_GUARD_CONFIG_DIR = prevSgDir;
    try { if (fs.existsSync(mockWs)) fs.rmSync(mockWs, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(mockStateFile)) fs.unlinkSync(mockStateFile); } catch (cleanupErr) { void cleanupErr; }
    try { if (mockManifestFile && fs.existsSync(mockManifestFile)) fs.unlinkSync(mockManifestFile); } catch (cleanupErr) { void cleanupErr; }
    try { srv.clearWorkspaceBackups(mockWs); } catch (cleanupErr) { void cleanupErr; }
  }
});

// Gate 21 (Async): Loopback-Guarded RefreshMcpServers & Timeout Socket-Destroy Audit
(async () => {
  if (shouldRunGate('1.21')) {
  total++;
  const start = Date.now();
  try {
    const installer = require(path.join(__dirname, 'install.js'));
    assert.strictEqual(installer.isValidLoopbackAddress('127.0.0.1:57860'), true);
    assert.strictEqual(installer.isValidLoopbackAddress('localhost:8080'), true);
    assert.strictEqual(installer.isValidLoopbackAddress('[::1]:8080'), true);
    assert.strictEqual(installer.isValidLoopbackAddress('10.0.0.5:8080'), false);
    assert.strictEqual(installer.isValidLoopbackAddress('evil.example:443'), false);

    // Reject non-loopback address BEFORE any socket transmission
    const nonLoopback = await installer.refreshMcpServers({ lsAddress: '10.0.0.5:8080', csrfToken: 'secret-token' });
    assert.strictEqual(nonLoopback.skipped, true);
    assert.strictEqual(nonLoopback.reason, 'NON_LOOPBACK_REJECTED');

    // Honour AGY_SKIP_MCP_REFRESH=1
    const prevSkip = process.env.AGY_SKIP_MCP_REFRESH;
    process.env.AGY_SKIP_MCP_REFRESH = '1';
    try {
      const skippedRes = await installer.refreshMcpServers({});
      assert.strictEqual(skippedRes.skipped, true);
      assert.strictEqual(skippedRes.reason, 'AGY_SKIP_MCP_REFRESH');
    } finally {
      if (prevSkip === undefined) delete process.env.AGY_SKIP_MCP_REFRESH;
      else process.env.AGY_SKIP_MCP_REFRESH = prevSkip;
    }

    // Verified loopback HTTP POST & CSRF header against local mock server
    let seenReq = null;
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        seenReq = { method: req.method, url: req.url, csrf: req.headers['x-codeium-csrf-token'], body };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
      const okRes = await installer.refreshMcpServers({ lsAddress: `127.0.0.1:${port}`, csrfToken: 'test-csrf-123' });
      assert.strictEqual(okRes.refreshed, true);
      assert.strictEqual(seenReq.method, 'POST');
      assert.strictEqual(seenReq.url, '/exa.language_server_pb.LanguageServerService/RefreshMcpServers');
      assert.strictEqual(seenReq.csrf, 'test-csrf-123');
      assert.deepStrictEqual(JSON.parse(seenReq.body), { serverName: 'planning-guard' });
    } finally {
      await new Promise(resolve => server.close(resolve));
    }

    // Hung socket timeout triggers req.destroy() cleanly
    const sockets = new Set();
    const hungServer = http.createServer((_req, _res) => {});
    hungServer.on('connection', s => sockets.add(s));
    await new Promise(resolve => hungServer.listen(0, '127.0.0.1', resolve));
    const hungPort = hungServer.address().port;
    try {
      const timeoutRes = await installer.refreshMcpServers({ lsAddress: `127.0.0.1:${hungPort}`, csrfToken: 't', timeoutMs: 80 });
      assert.strictEqual(timeoutRes.skipped, true);
      assert.strictEqual(timeoutRes.reason, 'TIMEOUT');
    } finally {
      for (const s of sockets) {
        if (s && !s.destroyed) s.destroy();
      }
      await new Promise(resolve => hungServer.close(resolve));
    }

    const elapsed = Date.now() - start;
    results.push({ name: '1.21 Loopback-Guarded RefreshMcpServers & Timeout Fallback', status: 'PASSED', elapsed, error: null });
    console.log(`  [Gate ${total}] 1.21 Loopback-Guarded RefreshMcpServers & Timeout Fallback... PASSED [OK] (${elapsed}ms)`);
    passed++;
  } catch (err) {
    const elapsed = Date.now() - start;
    results.push({ name: '1.21 Loopback-Guarded RefreshMcpServers & Timeout Fallback', status: 'FAILED', elapsed, error: err.message });
    console.error(`  [Gate ${total}] 1.21 Loopback-Guarded RefreshMcpServers & Timeout Fallback... FAILED [ERR] (${elapsed}ms): ${err.message}`);
  }
  }

  // Gate 30 (Async): RFC-003 v5.3.0 Flat 8-File Modularisation, Acyclic DAG, 112-Export Parity & 8-File Hot-Reload Eviction
  if (shouldRunGate('1.30')) {
  total++;
  const g30Start = Date.now();
  const g30Name = '1.30 RFC-003 v5.3.0 Flat 8-File Modularisation, Acyclic DAG, 112-Export Parity and 8-File Hot-Reload Eviction';
  try {
    const osMod = require('node:os');
    const srv = require(SERVER_PATH);
    const pgState = require(path.join(__dirname, 'pg_state.js'));
    const pgHandlers = require(path.join(__dirname, 'pg_handlers.js'));

    // 1. Unidirectional Acyclic DAG Validation (8-file L0-L4 DAG)
    const allowedLocalImports = {
      'pg_state.js': [],
      'pg_telemetry.js': ['./pg_state'],
      'pg_defects.js': ['./pg_state'],
      'pg_verifier.js': ['./pg_state'],
      'pg_db.js': ['./pg_state'],
      'pg_compiler.js': ['./pg_state', './pg_telemetry', './pg_verifier'],
      'pg_handlers.js': ['./pg_state', './pg_telemetry', './pg_defects', './pg_verifier', './pg_compiler', './pg_db'],
      'server.js': ['./pg_state', './pg_telemetry', './pg_defects', './pg_verifier', './pg_db', './pg_compiler', './pg_handlers']
    };
    const localReqRx = /require\(\s*['"](\.[^'"]+)['"]\s*\)/g;
    for (const [fileName, allowed] of Object.entries(allowedLocalImports)) {
      const src = fs.readFileSync(path.join(__dirname, fileName), 'utf8');
      const found = [];
      let m;
      while ((m = localReqRx.exec(src)) !== null) {
        found.push(m[1].replace(/\.js$/, ''));
      }
      for (const imp of found) {
        assert.ok(allowed.includes(imp), `DAG violation in ${fileName}: disallowed local import '${imp}' (allowed: ${allowed.join(', ') || 'none'})`);
      }
      if (fileName === 'server.js') {
        for (const reqMod of allowed) {
          assert.ok(found.includes(reqMod), `server.js facade must import ${reqMod}`);
        }
      }
    }
    assert.strictEqual(Object.keys(pgHandlers.TOOL_HANDLERS).length, 13, 'pg_handlers.TOOL_HANDLERS must register all 13 tools');
    for (const t of srv.TOOLS) {
      assert.strictEqual(typeof pgHandlers.TOOL_HANDLERS[t.name], 'function', `pg_handlers.TOOL_HANDLERS missing handler for ${t.name}`);
    }
    const getStepDef = srv.TOOLS.find(t => t.name === 'planning_get_step');
    assert.ok(getStepDef && !(getStepDef._meta && getStepDef._meta['antigravity/alwaysLoad']), 'planning_get_step must be lazy-loaded (no alwaysLoad)');

    // 2. 112-Export Parity (103 v3.11.0 Symbols + 9 v4.0.0 SQLite/Companion/Step Symbols) + Single-Source Cache Identity + Version Parity
    const expected112Exports = [
      'TOOLS', 'handleToolCall', 'SERVER_VERSION', 'RUNTIME_MODULE_FILES', 'ANIR_PLAN_VERSION',
      'BLOAT_THRESHOLD_BYTES', 'HEAVY_HYDROGEN_UPSHIFT_BYTES', 'normaliseConfirmationCommand',
      'normaliseStepNumber', 'normaliseStepsArray', 'normalisePlanBritishEnglish', 'compilePlanToAnir',
      'auditBlueprintPreflight', 'auditTestDiffIntegrity', 'snapshotRootEntries', 'checkNewRootPollution',
      'simulateFplanDryRun', 'detectProfileFromPlanContent', 'extractStepsFromAnirContent',
      'detectActiveModelFromTranscript', 'detectModelTelemetryFromTranscript',
      'detectStage1PlannerResearchClone', 'detectStage1CarbonResearchClone',
      'scanTranscriptBloatTelemetry', 'classifyStepModelTier', 'buildModelPhases',
      'evaluatePlannerModelCompatibility', 'evaluateStepModelCompatibility',
      'verifyTranscriptDbErrorSignature', 'verifyExplicitNeonProfileIntent',
      'verifyQuickFixOperatorIntent', 'auditQuickFixDestructiveGuardrails',
      'formatOperatorOptionsFooter', 'normalizeVerifyCmd', 'EXPLICIT_NEON_PROFILE_REGEX',
      'auditDbHotfixDiffGuardrails', 'formatFlightDeckHud', 'isSyntheticTestWorkspace',
      'resolveLiveOrExplicitTranscript', 'extractConversationIdFromBrainPath',
      'resolveIncomingConversationId', 'isConversationLineageHandoff',
      'AWAITING_APPROVAL_GUARD_TTL_MS', 'extractModifiedTestFilesFromStatus',
      'buildStage1TelemetryAlerts', 'isSvnOnlyWorkspace', 'hasDisallowedSvnSwarmOrWorktreeCall',
      'preLoadDiskTargets', 'applyCompiledPatches', 'deduplicateStepOpsWithAutoApplied',
      'getStepBackupDir', 'backupStepTargetFiles', 'restoreStepTargetFiles',
      'clearWorkspaceBackups', 'resolveSymbolOrTextAnchor', 'resolveSymbolAnchor',
      'formatStepDirectiveBlock', 'parseMachineAssertionsFromLine', 'evaluateStepMachineAsserts',
      'parseHygieneDirective', 'splitAnirSegments', 'parseSweepDirective', 'parseNoCollisionDirective',
      'evaluateStepHygieneChecks', 'evaluateStepSweepChecks', 'getSprintManifestPath',
      'readSprintManifest', 'evaluateXplanGate', 'queryEncyclopediaKnownTraps',
      'snapshotWorkspaceCodeStatus', 'checkStepScopeBoundaryFence', 'detectUnversionedRootFiles',
      'runAnirV4CcplanLinter', 'stripBlindspotSections', 'getSanitisedTreeHash',
      'invalidateTreeHashCache', 'fileSha256Cache', 'verifyReceiptSignature',
      'snapshotStepTargetFiles', 'verifyStepTargetDeltas', 'RECEIPTS_FILE',
      'recordDefects', 'listOpenDefects', 'resolveDefect', 'checkMcpProcessStaleness',
      'validatePatchedBuffersSyntax', 'validateHygieneDirectiveStrict',
      'validateSweepDirectiveStrict', 'verifyBlueprintDeterministic',
      'RUNNERS_DIR', 'WAVE_MANIFESTS_DIR', 'QUICK_FIX_NATURAL_FIX_REGEX', 'CROSS_MODEL_HANDOFF_BYTES',
      'resolveCompanionBundleSiblings', 'detectNewShellDebrisRootFiles', 'getWorkspaceRunnerDir',
      'listWorkspaceRunners', 'getWaveManifestDir', 'archiveWaveManifest', 'listWaveManifests',
      'syncWaveProgramState', 'formatWaveQueueAnir', 'normalizeVerifyCmdForShell',
      'PLANS_DB_FILE', 'resolvePackageCompanionFiles', 'openPlansDb', 'syncPlanToSqlite',
      'renderPlanViewMarkdown', 'getStepMicroPayload', 'cleanupCompletedJob',
      'countOpenDefectsInSqlite', 'handleGetStep'
    ];
    assert.strictEqual(Object.keys(srv).length, 112, `Expected 112 exports from server.js, got ${Object.keys(srv).length}`);
    for (const key of expected112Exports) {
      assert.ok(Object.prototype.hasOwnProperty.call(srv, key) && srv[key] !== undefined, `Missing or undefined server.js export: ${key}`);
    }
    assert.strictEqual(srv.fileSha256Cache, pgState.fileSha256Cache, 'server.js fileSha256Cache must be identical Map reference to pg_state.js');
    assert.strictEqual(srv.SERVER_VERSION, '5.3.0', 'server.js SERVER_VERSION must be 5.3.0');
    assert.strictEqual(pgState.SERVER_VERSION, '5.3.0', 'pg_state.js SERVER_VERSION must be 5.3.0');
    assert.deepStrictEqual([...srv.RUNTIME_MODULE_FILES], RUNTIME_FILES, 'RUNTIME_MODULE_FILES must match 8-file runtime topology');

    // 3. install.js Fail-Fast 7-Module-Before-server.js Atomic Deployment Audit
    const instSrc = fs.readFileSync(path.join(__dirname, 'install.js'), 'utf8');
    const reqIdx = instSrc.indexOf("requiredRuntimeModules = ['pg_state.js', 'pg_telemetry.js', 'pg_defects.js', 'pg_verifier.js', 'pg_db.js', 'pg_compiler.js', 'pg_handlers.js']");
    const srvWriteIdx = instSrc.indexOf("fs.writeFileSync(path.join(mcpServerDir, 'server.js'), serverContent, 'utf8')");
    assert.ok(reqIdx !== -1 && srvWriteIdx !== -1 && reqIdx < srvWriteIdx, 'install.js must deploy all 7 requiredRuntimeModules fail-fast before server.js');

    // 4. Live 8-File Hot-Reload Eviction Test in Isolated Temp Copy (mutating pg_handlers.js only)
    const tmpHotDir = path.join(osMod.tmpdir(), `pg_v400_hotreload_${process.pid}_${Date.now()}`);
    let child = null;
    try {
      fs.mkdirSync(tmpHotDir, { recursive: true });
      for (const rf of RUNTIME_FILES) {
        fs.copyFileSync(path.join(__dirname, rf), path.join(tmpHotDir, rf));
      }
      child = cp.spawn(process.execPath, [path.join(tmpHotDir, 'server.js')], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      });
      let stdoutBuf = '';
      const pending = new Map();
      child.stdout.on('data', chunk => {
        stdoutBuf += chunk.toString('utf8');
        let nlIdx;
        while ((nlIdx = stdoutBuf.indexOf('\n')) !== -1) {
          const line = stdoutBuf.slice(0, nlIdx).trim();
          stdoutBuf = stdoutBuf.slice(nlIdx + 1);
          if (!line) continue;
          try {
            const parsed = JSON.parse(line);
            if (parsed && pending.has(parsed.id)) {
              const { resolve, timer } = pending.get(parsed.id);
              clearTimeout(timer);
              pending.delete(parsed.id);
              resolve(parsed);
            }
          } catch (parseErr) { void parseErr; }
        }
      });
      const sendRpc = (payload) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(payload.id);
          reject(new Error(`Hot-reload stdio RPC timeout for id=${payload.id}`));
        }, 5000);
        pending.set(payload.id, { resolve, timer });
        child.stdin.write(JSON.stringify(payload) + '\n');
      });

      const initRes = await sendRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'verify-hotreload-test' } } });
      assert.strictEqual(initRes.result.serverInfo.version, '5.3.0', 'Live stdio initialize must report v5.3.0');

      const probeBefore = await sendRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: '__hot_reload_probe__', arguments: {} } });
      assert.strictEqual(probeBefore.result.content[0].text, 'Unknown tool: __hot_reload_probe__', 'Pre-reload probe must match baseline handler');

      // Mutate pg_handlers.js (not server.js) and bump mtime by +3s to verify 8-file eviction
      const tmpHandlersPath = path.join(tmpHotDir, 'pg_handlers.js');
      const handlersText = fs.readFileSync(tmpHandlersPath, 'utf8');
      const mutatedHandlers = handlersText.replace('Unknown tool: ${name}', 'Unknown tool [HOT_RELOADED_V400]: ${name}');
      assert.notStrictEqual(mutatedHandlers, handlersText, 'Failed to patch temporary pg_handlers.js for hot-reload probe');
      fs.writeFileSync(tmpHandlersPath, mutatedHandlers, 'utf8');
      const futureEpoch = Date.now() / 1000 + 3;
      fs.utimesSync(tmpHandlersPath, futureEpoch, futureEpoch);

      const probeAfter = await sendRpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: '__hot_reload_probe__', arguments: {} } });
      assert.strictEqual(probeAfter.result.content[0].text, 'Unknown tool [HOT_RELOADED_V400]: __hot_reload_probe__', 'Live stdio daemon must evict require.cache across all 8 files when pg_handlers.js changes');
    } finally {
      if (child && !child.killed) {
        try { child.kill(); } catch (killErr) { void killErr; }
      }
      try { if (fs.existsSync(tmpHotDir)) fs.rmSync(tmpHotDir, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    }

    const g30Elapsed = Date.now() - g30Start;
    results.push({ name: g30Name, status: 'PASSED', elapsed: g30Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g30Name}... PASSED [OK] (${g30Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g30Elapsed = Date.now() - g30Start;
    results.push({ name: g30Name, status: 'FAILED', elapsed: g30Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g30Name}... FAILED [ERR] (${g30Elapsed}ms): ${err.message}`);
  }
  }

  // Gate 31 (Async): RFC-003 v3.10.0 Zero-Babysit Verifier, Col-0 Indent Snap, Auto-CCPLAN, Defect Loop, Stale Sentinel & ANIR v4.2
  if (shouldRunGate('1.31')) {
  total++;
  const g31Start = Date.now();
  const g31Name = '1.31 RFC-003 v3.10.0 Col-0 Snap, Syntax/DSL/Preflight Verifier, Zero-Roundtrip Auto-CCPLAN, Defect Loop, Stale Sentinel & ANIR v4.2';
  const osMod31 = require('node:os');
  const crypto31 = require('node:crypto');
  const tmpWs31 = fs.mkdtempSync(path.join(osMod31.tmpdir(), 'pg_v3100_g31_'));
  const prevDefectEnv = process.env.PLANNING_GUARD_DEFECT_LEDGER;
  const mockDefectLedger = path.join(tmpWs31, 'defect_ledger.jsonl');
  process.env.PLANNING_GUARD_DEFECT_LEDGER = mockDefectLedger;
  const home31 = process.env.USERPROFILE || process.env.HOME || '';
  const wsHash31 = crypto31.createHash('sha256').update(tmpWs31.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const stateFile31 = path.join(getIsolatedPgHome(home31), 'workspaces', `workspace-${wsHash31}.json`);
  const srv31 = require(SERVER_PATH);
  const pgVerifier31 = require(path.join(__dirname, 'pg_verifier.js'));
  const manifestFile31 = srv31.getSprintManifestPath(tmpWs31);
  try {
    const repOpen31 = '<<<' + 'REPLACE';
    const repClose31 = 'REPLACE' + '>>>';

    // 1. <<<REPLACE column-0 indent snap (no line-1 double indentation)
    const indentFile = path.join(tmpWs31, 'indented.js');
    fs.writeFileSync(indentFile, 'function demo() {\n  const x = 1;\n  return x;\n}\n', 'utf8');
    const indentPlan = [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Snap col 0 indent]',
      '[OP_1.1: EDIT indented.js #L1-L4]',
      'TARGET_START: `const x = 1;`',
      'TARGET_END: `return x;`',
      repOpen31,
      '  const x = 2;',
      '  return x * 2;',
      repClose31
    ].join('\n');
    const indentDry = srv31.simulateFplanDryRun(indentPlan, tmpWs31);
    assert.strictEqual(indentDry.errors.length, 0, `Indented <<<REPLACE should pass cleanly, got: ${indentDry.errors.join('; ')}`);
    assert.strictEqual(indentDry.patches.length, 1, `Expected 1 dry-run patch, got ${indentDry.patches.length}`);
    const patchedIndent = Array.from(indentDry.memFiles.values())[0];
    assert.ok(patchedIndent && patchedIndent.includes('\n  const x = 2;\n') && !patchedIndent.includes('    const x = 2;'), `Col-0 snap failed; got:\n${patchedIndent}`);

    // 2. vm.Script JS syntax rejection & Python ast.parse syntax rejection
    const badJsBufs = new Map([[path.join(tmpWs31, 'broken.js'), 'function bad( { return 1;']]);
    const jsSynRes = srv31.validatePatchedBuffersSyntax(badJsBufs, tmpWs31);
    assert.strictEqual(jsSynRes.ok, false, 'Broken JS buffer must fail validatePatchedBuffersSyntax');
    assert.ok(jsSynRes.errors.some(e => e.includes('BLOCKED_BY_PATCH_SYNTAX_ERROR')), `Expected BLOCKED_BY_PATCH_SYNTAX_ERROR, got: ${jsSynRes.errors.join('; ')}`);

    const badPyBufs = new Map([[path.join(tmpWs31, 'broken.py'), 'def broken(:\n    pass\n']]);
    const pySynRes = srv31.validatePatchedBuffersSyntax(badPyBufs, tmpWs31);
    assert.strictEqual(pySynRes.ok, false, 'Broken Python buffer must fail validatePatchedBuffersSyntax');

    // 3. Strict HYGIENE / SWEEP / !NONASCII / verify_cmd semicolon validation
    const badHyg = srv31.validateHygieneDirectiveStrict('python -c "print(1)"', 1);
    assert.strictEqual(badHyg.ok, false);
    assert.ok(badHyg.errors.some(e => e.includes('BLOCKED_BY_INVALID_HYGIENE_DIRECTIVE')), 'Shell command in HYGIENE must trigger BLOCKED_BY_INVALID_HYGIENE_DIRECTIVE');
    const goodHyg = srv31.validateHygieneDirectiveStrict('BOM=0 | EOL=LF | !EMDASH | !NONASCII', 1);
    assert.strictEqual(goodHyg.ok, true, `Valid HYGIENE failed: ${goodHyg.errors.join('; ')}`);

    const badSwp = srv31.validateSweepDirectiveStrict('bogus_key=1 | pattern=foo', tmpWs31, 1);
    assert.strictEqual(badSwp.ok, false);
    assert.ok(badSwp.errors.some(e => e.includes('BLOCKED_BY_INVALID_SWEEP_DIRECTIVE')), 'Unknown key in SWEEP must trigger BLOCKED_BY_INVALID_SWEEP_DIRECTIVE');
    const goodSwp = srv31.validateSweepDirectiveStrict('scope=indented.js | pattern=foo | expect=0', tmpWs31, 1);
    assert.strictEqual(goodSwp.ok, true, `Single-file scope/expect SWEEP failed: ${goodSwp.errors.join('; ')}`);

    const badCmdSemi = pgVerifier31.validateVerifyCmdSafe('node -v; echo hi', 1);
    assert.strictEqual(badCmdSemi.ok, false, 'Semicolon command chaining must be rejected in verify_cmd');
    const goodCmdAnd = pgVerifier31.validateVerifyCmdSafe('node -v && node -e "console.log(1)"', 1);
    assert.strictEqual(goodCmdAnd.ok, true, `Valid && verify_cmd failed: ${goodCmdAnd.errors.join('; ')}`);

    // 4. Pre-flight existing-file hygiene scan (flag out-of-span em-dash, pass when covered in span)
    const emFile = path.join(tmpWs31, 'doc_with_emdash.md');
    fs.writeFileSync(emFile, 'Line 1 ok\nLine 2 ok\nLine 3 ok\nLine 4 ok\nLine 5 has \u2014 emdash\n', 'utf8');
    const uncoveredPlan = [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1 | TITLE: Edit top only]',
      '[OP_1.1: EDIT doc_with_emdash.md #L1-L2 | ANCHOR: "Line 1 ok" | SPEC: edit line 1]',
      '[HYGIENE_1: BOM=0 | EOL=LF | !EMDASH]'
    ].join('\n');
    const preUncovered = pgVerifier31.checkTargetFileHygienePreflight(uncoveredPlan, tmpWs31);
    assert.strictEqual(preUncovered.ok, false, 'Uncovered pre-existing U+2014 em-dash must be flagged by checkTargetFileHygienePreflight');
    const coveredPlan = uncoveredPlan.replace('#L1-L2', '#L1-L5');
    const preCovered = pgVerifier31.checkTargetFileHygienePreflight(coveredPlan, tmpWs31);
    assert.strictEqual(preCovered.ok, true, `Covered em-dash should pass preflight, got: ${preCovered.issues.join('; ')}`);

    // 5. @sym-aware anchor-inside-span coverage (pass in-span, reject out-of-span)
    const symFile = path.join(tmpWs31, 'sym_target.js');
    fs.writeFileSync(symFile, Array.from({ length: 40 }, (_, i) => `// line ${i + 1}`).join('\n') + '\nfunction targetHelper() { return 42; }\n', 'utf8');
    const spanGood = pgVerifier31.verifyOpSpanCoverage([
      '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1 | TITLE: Sym in span]',
      '[OP_1.1: EDIT sym_target.js #L35-L42 | ANCHOR: "@sym:targetHelper" | SPEC: update helper]'
    ].join('\n'), tmpWs31);
    assert.strictEqual(spanGood.ok, true, `In-span @sym:targetHelper should pass, got: ${spanGood.issues.join('; ')}`);
    const spanBad = pgVerifier31.verifyOpSpanCoverage([
      '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1 | TITLE: Sym out of span]',
      '[OP_1.1: EDIT sym_target.js #L1-L5 | ANCHOR: "@sym:targetHelper" | SPEC: update helper]'
    ].join('\n'), tmpWs31);
    assert.strictEqual(spanBad.ok, false, 'Out-of-span @sym:targetHelper must be rejected by verifyOpSpanCoverage');

    // 6. Natural explicit NEON phrases + dual cplan/nplan zero-roundtrip auto_ccplan + NEON_HIGH carry-over + verify_blueprint
    assert.strictEqual(srv31.EXPLICIT_NEON_PROFILE_REGEX.test('Please rebuild the plan for neon high'), true, 'Natural phrase "rebuild ... for neon" must match EXPLICIT_NEON_PROFILE_REGEX');
    const cleanFile = path.join(tmpWs31, 'clean.js');
    fs.writeFileSync(cleanFile, 'const ok = 1;\nmodule.exports = { ok };\n', 'utf8');
    const nplanPath = path.join(tmpWs31, 'nplan_auto.md');
    fs.writeFileSync(nplanPath, [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: NEON_HIGH]',
      '[GROUNDING: VERIFIED]',
      '[BLIND_SPOTS: BS_01: deterministic auto-ccplan test]',
      '[STEP_1 | MODEL: NEON_HIGH | FILES: 1 | TITLE: Update clean.js]',
      '[OP_1.1: EDIT clean.js #L1-L2 | ANCHOR: "const ok = 1;" | SPEC: bump ok]',
      '[HYGIENE_1: BOM=0 | EOL=LF | !EMDASH]',
      '[VERIFY_1: node -c clean.js]',
      '[COMPLETE_1: step_number=1 | auto_verify=true]'
    ].join('\n'), 'utf8');
    const neonTx = path.join(tmpWs31, 'neon_tx.jsonl');
    writeAgedTxSync(neonTx, [
      JSON.stringify({ type: 'USER_SETTINGS_CHANGE', content: 'Model Selection to Gemini 4 Neon (High)' }),
      JSON.stringify({ type: 'USER_INPUT', content: 'Please rebuild this plan for neon high' })
    ].join('\n') + '\n', 'utf8');
    const autoNplan = srv31.handleToolCall('planning_cplan', {
      feature: 'Zero-Roundtrip Auto-CCPLAN nplan',
      plan_path: nplanPath,
      executor_profile: 'neon_high',
      steps: ['Step 1: Update clean.js'],
      transcript_path: neonTx,
      workspace_path: tmpWs31
    });
    assert.ok(!autoNplan.isError, `autoNplan failed: ${autoNplan.content[0].text}`);
    assert.ok(autoNplan.content[0].text.includes('CCPLAN_PASSED'), `auto_ccplan must auto-promote 0-blocker blueprint to CCPLAN_PASSED: ${autoNplan.content[0].text}`);

    // Carry-over check: ccplan rebuild on a transcript WITHOUT explicit "neon" phrase must still inherit prior NEON_HIGH
    const plainTx = path.join(tmpWs31, 'plain_tx.jsonl');
    writeAgedTxSync(plainTx, [
      JSON.stringify({ type: 'USER_SETTINGS_CHANGE', content: 'Model Selection to Gemini 4 Neon (High)' }),
      JSON.stringify({ type: 'USER_INPUT', content: '/ccplan' })
    ].join('\n') + '\n', 'utf8');
    const carryRebuild = srv31.handleToolCall('planning_cplan', {
      feature: 'Carry-Over NEON_HIGH Rebuild',
      plan_path: nplanPath,
      executor_profile: 'neon_high',
      steps: ['Step 1: Update clean.js'],
      preserve_progress: true,
      transcript_path: plainTx,
      workspace_path: tmpWs31
    });
    assert.ok(!carryRebuild.isError && carryRebuild.content[0].text.includes('CCPLAN_PASSED'), `NEON_HIGH carry-over rebuild failed: ${carryRebuild.content[0].text}`);

    // verify_blueprint: true via planning_get_status
    const vbRes = srv31.handleToolCall('planning_get_status', {
      verify_blueprint: true,
      workspace_path: tmpWs31
    });
    assert.ok(!vbRes.isError && vbRes.content[0].text.includes('[VERIFY_BLUEPRINT | STATUS: PASS'), `verify_blueprint must emit STATUS: PASS, got: ${vbRes.content[0].text}`);

    // 7. Unlock, complete with configurable verify_timeout_ms + defects_observed, then xplan FAIL/PASS defect auto-loop
    const unlock31 = srv31.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: neonTx,
      workspace_path: tmpWs31
    });
    assert.ok(!unlock31.isError, `unlock31 failed: ${unlock31.content[0].text}`);
    fs.writeFileSync(cleanFile, 'const ok = 2;\nmodule.exports = { ok };\n', 'utf8');
    const stepDone31 = srv31.handleToolCall('planning_step_complete', {
      step_number: 1,
      step_summary: 'Bumped ok to 2',
      auto_verify: true,
      verify_cmd: 'node -c clean.js',
      verify_timeout_ms: 45000,
      defects_observed: [{ severity: 'P1', summary: 'Transient defect observed during step 1' }],
      transcript_path: neonTx,
      workspace_path: tmpWs31
    });
    assert.ok(!stepDone31.isError, `stepDone31 failed: ${stepDone31.content[0].text}`);
    assert.ok(srv31.listOpenDefects({ workspaceRoot: tmpWs31 }).length >= 1, 'defects_observed must persist to defect_ledger.jsonl');

    const xpFail = srv31.handleToolCall('planning_get_status', {
      mark_xplan_verdict: 'FAIL',
      defects_observed: ['P0 regression caught by xplan'],
      workspace_path: tmpWs31
    });
    assert.ok(!xpFail.isError && srv31.listOpenDefects({ workspaceRoot: tmpWs31 }).length >= 2, 'xplan FAIL must append defects_observed');

    // xplan_remediation carry-over to NEON_HIGH without explicit neon phrase in transcript
    const remPlanPath = path.join(tmpWs31, 'nplan_remediation.md');
    fs.writeFileSync(remPlanPath, [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: NEON_HIGH]',
      '[GROUNDING: VERIFIED]',
      '[BLIND_SPOTS: BS_01: xplan remediation carry-over]',
      '[STEP_1 | MODEL: NEON_HIGH | FILES: 1 | TITLE: Remediate clean.js]',
      '[OP_1.1: EDIT clean.js #L1-L2 | ANCHOR: "const ok = 2;" | SPEC: fix defect in clean.js]',
      '[HYGIENE_1: BOM=0 | EOL=LF | !EMDASH]',
      '[VERIFY_1: node -c clean.js]',
      '[COMPLETE_1: step_number=1 | auto_verify=true]'
    ].join('\n'), 'utf8');
    const xpRem = srv31.handleToolCall('planning_cplan', {
      feature: 'xplan Remediation Carry-Over',
      plan_path: remPlanPath,
      executor_profile: 'neon_high',
      xplan_remediation: true,
      steps: ['Step 1: Remediate clean.js'],
      transcript_path: plainTx,
      workspace_path: tmpWs31
    });
    assert.ok(!xpRem.isError && xpRem.content[0].text.includes('CCPLAN_PASSED'), `xplan_remediation carry-over failed: ${xpRem.content[0].text}`);

    const xpPass = srv31.handleToolCall('planning_get_status', {
      mark_xplan_verdict: 'PASS',
      force: true,
      workspace_path: tmpWs31
    });
    assert.ok(!xpPass.isError && xpPass.content[0].text.includes('AUTO_RESOLVED'), `xplan PASS must auto-resolve defects: ${xpPass.content[0].text}`);
    assert.strictEqual(srv31.listOpenDefects({ workspaceRoot: tmpWs31 }).length, 0, 'All workspace defects must be RESOLVED after xplan PASS');

    // 8. Boot-hash Stale-MCP Sentinel in isolated temp dir
    const staleDir = path.join(tmpWs31, 'stale_probe');
    fs.mkdirSync(staleDir, { recursive: true });
    const probeMod = path.join(staleDir, 'server.js');
    fs.writeFileSync(probeMod, '// boot v1\n', 'utf8');
    const stClean = srv31.checkMcpProcessStaleness(['server.js'], staleDir);
    assert.strictEqual(stClean.stale, false, 'Unmodified file must not report stale');
    fs.writeFileSync(probeMod, '// modified v2 on disk\n', 'utf8');
    const futureT = Date.now() / 1000 + 2;
    fs.utimesSync(probeMod, futureT, futureT);
    require(path.join(__dirname, 'pg_defects.js')).resetStalenessCache();
    const stDrift = srv31.checkMcpProcessStaleness(['server.js'], staleDir);
    assert.strictEqual(stDrift.stale, true, 'Modified file must report stale=true');
    assert.ok(stDrift.driftedFiles.includes('server.js'), 'driftedFiles must include server.js');

    // 9. ANIR v4.2 pipe opcode compilation ([OP_k.m|EDIT|file|@sym:fn|L1-5|SHA:8])
    const v42File = path.join(tmpWs31, 'pipe_target.js');
    const v42Src = 'function pipeFn() {\n  return 10;\n}\n';
    fs.writeFileSync(v42File, v42Src, 'utf8');
    const sha8 = crypto31.createHash('sha256').update(v42Src.split(/\r?\n/).slice(0, 3).join('\n')).digest('hex').slice(0, 8);
    const v42Plan = [
      '[ANIR_PLAN | VER: 4.2 | PROFILE: HYDROGEN]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1 | TITLE: Pipe opcode test]',
      `[OP_1.1|EDIT|pipe_target.js|@sym:pipeFn|L1-3|SHA:${sha8}]`
    ].join('\n');
    const v42Res = srv31.compilePlanToAnir(v42Plan, tmpWs31);
    assert.strictEqual(v42Res.anchorErrors.length, 0, `Valid ANIR v4.2 pipe opcode failed: ${v42Res.anchorErrors.join('; ')}`);

    const g31Elapsed = Date.now() - g31Start;
    results.push({ name: g31Name, status: 'PASSED', elapsed: g31Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g31Name}... PASSED [OK] (${g31Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g31Elapsed = Date.now() - g31Start;
    results.push({ name: g31Name, status: 'FAILED', elapsed: g31Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g31Name}... FAILED [ERR] (${g31Elapsed}ms): ${err.message}`);
  } finally {
    if (prevDefectEnv === undefined) delete process.env.PLANNING_GUARD_DEFECT_LEDGER;
    else process.env.PLANNING_GUARD_DEFECT_LEDGER = prevDefectEnv;
    try { if (fs.existsSync(tmpWs31)) fs.rmSync(tmpWs31, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(stateFile31)) fs.unlinkSync(stateFile31); } catch (cleanupErr) { void cleanupErr; }
    try { if (manifestFile31 && fs.existsSync(manifestFile31)) fs.unlinkSync(manifestFile31); } catch (cleanupErr) { void cleanupErr; }
    try { srv31.clearWorkspaceBackups(tmpWs31); } catch (cleanupErr) { void cleanupErr; }
  }
  }

  // Gate 32: Anti-EOF Stream Resilience (NEON_ANTI_EOF_CONTRACT, 120KB Radar, API_EOF_STORM, Hydrogen Escape Hatch, >250L Advisory, 112-Export Parity)
  if (shouldRunGate('1.32')) {
  total++;
  const g32Name = '1.32 Anti-EOF Hardening (Neon Contract, 120KB Radar, EOF Storm Recency, Hydrogen Escape Hatch, Heavy Advisory & 112-Export Parity)';
  const g32Start = Date.now();
  const os32 = require('node:os');
  const crypto32 = require('node:crypto');
  const srv32 = require(SERVER_PATH);
  const tmpWs32 = fs.mkdtempSync(path.join(os32.tmpdir(), 'pg_eof_g32_'));
  const home32 = process.env.USERPROFILE || process.env.HOME || '';
  const wsHash32 = crypto32.createHash('sha256').update(tmpWs32.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const stateFile32 = path.join(getIsolatedPgHome(home32), 'workspaces', `workspace-${wsHash32}.json`);
  const manifestFile32 = srv32.getSprintManifestPath(tmpWs32);
  try {
    // 32f. Exact 112-export server.js facade parity preserved
    assert.strictEqual(Object.keys(srv32).length, 112, `Expected exact 112 exports in server.js, got ${Object.keys(srv32).length}`);

    // 32d (unit). evaluateStepModelCompatibility Hydrogen EOF escape hatch rules
    const h4HighTel = { rawLabel: 'Gemini 4 Hydrogen (High)', modelFamily: 'hydrogen', effortTier: 'high', isHydrogen: true, isNeon: false, isRetiredModel: false, isLowEffort: false };
    const n4XHighTel = { rawLabel: 'Gemini 4 Neon (XHigh)', modelFamily: 'neon', effortTier: 'xhigh', isHydrogen: false, isNeon: true, isRetiredModel: false, isLowEffort: false };
    const retTel = { rawLabel: 'Gemini 3 Flash', modelFamily: 'flash', effortTier: 'high', isHydrogen: false, isNeon: false, isRetiredModel: true, isLowEffort: false };
    assert.strictEqual(srv32.evaluateStepModelCompatibility('NEON_HIGH', h4HighTel, { recentEofCount: 1 }).ok, false, 'Hydrogen must stay blocked on NEON_HIGH when recentEofCount < 2');
    const escOk = srv32.evaluateStepModelCompatibility('NEON_HIGH', h4HighTel, { recentEofCount: 2 });
    assert.strictEqual(escOk.ok, true, 'Hydrogen High must be permitted on NEON_HIGH when recentEofCount >= 2');
    assert.strictEqual(escOk.eofEscapeHatch, true, 'eofEscapeHatch must be true when escape hatch triggers');
    assert.strictEqual(srv32.evaluateStepModelCompatibility('NEON_HIGH', n4XHighTel, { recentEofCount: 5 }).ok, false, 'Neon XHigh must never be permitted via EOF escape hatch');
    assert.strictEqual(srv32.evaluateStepModelCompatibility('NEON_HIGH', retTel, { recentEofCount: 5 }).ok, false, 'Retired models must never be permitted via EOF escape hatch');

    // Create target file with 280 lines for >250L heavy advisory test + normal edits
    const bigLines = [];
    for (let i = 1; i <= 280; i++) bigLines.push(`const line_${i} = ${i};`);
    fs.writeFileSync(path.join(tmpWs32, 'target32.js'), bigLines.join('\n') + '\n', 'utf8');

    // Transcripts: Neon clean (~130 KB for 120 KB radar warn), Hydrogen clean (~130 KB, <150 KB no warn), Hydrogen with 2 EOFs (escape hatch), and Neon with 2 EOFs + 3 clean turns (auto-clear)
    const padStr = 'x'.repeat(130 * 1024);
    const txNeon130 = path.join(tmpWs32, 'tx_neon_130.jsonl');
    writeAgedTxSync(txNeon130, [
      JSON.stringify({ step_index: 1, type: 'GENERIC', source: 'SYSTEM', padding: padStr }),
      JSON.stringify({ step_index: 2, type: 'USER_SETTINGS_CHANGE', content: 'Model Selection to Gemini 4 Neon (High)' }),
      JSON.stringify({ step_index: 3, type: 'USER_INPUT', content: 'nplan' }),
      JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', model: 'Gemini 4 Neon (High)', content: 'ok' }),
      JSON.stringify({ step_index: 5, type: 'USER_INPUT', content: 'sprint' })
    ].join('\n') + '\n', 'utf8');

    const txHyd130 = path.join(tmpWs32, 'tx_hyd_130.jsonl');
    writeAgedTxSync(txHyd130, [
      JSON.stringify({ step_index: 1, type: 'GENERIC', source: 'SYSTEM', padding: padStr }),
      JSON.stringify({ step_index: 2, type: 'USER_SETTINGS_CHANGE', content: 'Model Selection to Gemini 4 Hydrogen (High)' }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', model: 'Gemini 4 Hydrogen (High)', content: 'ok' }),
      JSON.stringify({ step_index: 4, type: 'USER_INPUT', content: 'sprint' })
    ].join('\n') + '\n', 'utf8');

    const txHydEofStorm = path.join(tmpWs32, 'tx_hyd_eof.jsonl');
    writeAgedTxSync(txHydEofStorm, [
      JSON.stringify({ step_index: 1, type: 'USER_SETTINGS_CHANGE', content: 'Model Selection to Gemini 4 Hydrogen (High)' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', model: 'Gemini 4 Hydrogen (High)', content: 'ok' }),
      JSON.stringify({ step_index: 3, type: 'ERROR_MESSAGE', source: 'SYSTEM', message: 'streamGenerateContent: unexpected EOF' }),
      JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'ERROR', error: 'wsarecv: An existing connection was forcibly closed' }),
      JSON.stringify({ step_index: 5, type: 'USER_INPUT', content: 'sprint' })
    ].join('\n') + '\n', 'utf8');

    const txNeonEofCleared = path.join(tmpWs32, 'tx_neon_cleared.jsonl');
    writeAgedTxSync(txNeonEofCleared, [
      JSON.stringify({ step_index: 1, type: 'USER_SETTINGS_CHANGE', content: 'Model Selection to Gemini 4 Neon (High)' }),
      JSON.stringify({ step_index: 2, type: 'ERROR_MESSAGE', source: 'SYSTEM', message: 'streamGenerateContent: unexpected EOF' }),
      JSON.stringify({ step_index: 3, type: 'ERROR_MESSAGE', source: 'SYSTEM', message: 'stream reading error: unexpected EOF' }),
      JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', model: 'Gemini 4 Neon (High)', content: 'ok 1' }),
      JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', model: 'Gemini 4 Neon (High)', content: 'ok 2' }),
      JSON.stringify({ step_index: 6, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', model: 'Gemini 4 Neon (High)', content: 'ok 3' }),
      JSON.stringify({ step_index: 7, type: 'USER_INPUT', content: 'sprint' })
    ].join('\n') + '\n', 'utf8');

    // 32e. NEON_ANTI_EOF_ADVISORY on >250L cumulative span Neon step (2 ops <=200L each)
    const heavyPlanPath = path.join(tmpWs32, 'heavy_nplan.md');
    fs.writeFileSync(heavyPlanPath, [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: NEON_HIGH]',
      '[GROUNDING: VERIFIED]',
      '[META: BLIND_SPOTS := BS1: heavy neon span test]',
      '[STEP_1 | FILE: target32.js | MODEL: NEON_HIGH | SUMMARY: Heavy neon edit]',
      '[OP_1.1: EDIT target32.js #L1-L140 | ANCHOR: "const line_1 = 1;" | SPEC: update first half]',
      '[OP_1.2: EDIT target32.js #L141-L280 | ANCHOR: "const line_141 = 141;" | SPEC: update second half]',
      '[VERIFY_1: node -c target32.js]',
      '[COMPLETE_1: step_number=1]'
    ].join('\n'), 'utf8');
    const cplanHeavy = srv32.handleToolCall('planning_cplan', {
      feature: 'Heavy Neon Anti-EOF Test',
      plan_path: heavyPlanPath,
      executor_profile: 'neon_high',
      steps: ['Step 1: Heavy neon edit (target32.js) [MODEL: NEON_HIGH]'],
      transcript_path: txNeon130,
      workspace_path: tmpWs32
    });
    assert.ok(!cplanHeavy.isError && cplanHeavy.content[0].text.includes('[NEON_ANTI_EOF_ADVISORY:'), `Expected NEON_ANTI_EOF_ADVISORY, got: ${cplanHeavy.content[0].text}`);

    // 32a + 32b. Neon unlock emits NEON_ANTI_EOF_CONTRACT; 130 KB triggers 120 KB Neon CONTEXT_RADAR WARN
    const unlockNeon = srv32.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: txNeon130,
      workspace_path: tmpWs32
    });
    assert.ok(!unlockNeon.isError && unlockNeon.content[0].text.includes('[NEON_ANTI_EOF_CONTRACT:'), `Expected NEON_ANTI_EOF_CONTRACT on Neon unlock, got: ${unlockNeon.content[0].text}`);
    fs.appendFileSync(path.join(tmpWs32, 'target32.js'), 'const neonEdit = 1;\n', 'utf8');
    const doneNeon130 = srv32.handleToolCall('planning_step_complete', {
      step_number: 1,
      step_summary: 'Edited target32.js on Neon',
      auto_verify: true,
      verify_cmd: 'node -c target32.js',
      transcript_path: txNeon130,
      workspace_path: tmpWs32
    });
    assert.ok(!doneNeon130.isError && doneNeon130.content[0].text.includes('[CONTEXT_RADAR: WARN | KB=') && doneNeon130.content[0].text.includes('>=120'), `Expected 120 KB Neon radar WARN, got: ${doneNeon130.content[0].text}`);

    // 32c (cleared) + 32d (live escape hatch). Re-lock nplan, unlock with Hydrogen during EOF storm -> permitted + [EOF_ESCAPE_HATCH] + [API_EOF_STORM], then silent after 3 clean turns
    const leanPlanPath = path.join(tmpWs32, 'lean_nplan.md');
    fs.writeFileSync(leanPlanPath, [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: NEON_HIGH]',
      '[GROUNDING: VERIFIED]',
      '[META: BLIND_SPOTS := BS1: escape hatch test]',
      '[STEP_1 | FILE: target32.js | MODEL: NEON_HIGH | SUMMARY: Escape hatch edit]',
      '[OP_1.1: EDIT target32.js #L1-L5 | ANCHOR: "const line_1 = 1;" | SPEC: update line]',
      '[VERIFY_1: node -c target32.js]',
      '[COMPLETE_1: step_number=1]'
    ].join('\n'), 'utf8');
    const cplanLean = srv32.handleToolCall('planning_cplan', {
      feature: 'Lean Escape Hatch Test',
      plan_path: leanPlanPath,
      executor_profile: 'neon_high',
      steps: ['Step 1: Escape hatch edit (target32.js) [MODEL: NEON_HIGH]'],
      transcript_path: txNeon130,
      workspace_path: tmpWs32
    });
    assert.ok(!cplanLean.isError && !cplanLean.content[0].text.includes('[NEON_ANTI_EOF_ADVISORY:'), 'Lean Neon step must not emit NEON_ANTI_EOF_ADVISORY');

    const unlockHydBlocked = srv32.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: txHyd130,
      workspace_path: tmpWs32
    });
    assert.ok(unlockHydBlocked.isError && unlockHydBlocked.content[0].text.includes('BLOCKED_BY_STEP_MODEL_SENTRY'), 'Hydrogen must be blocked on NEON_HIGH without EOF storm');

    const unlockHydEscape = srv32.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: txHydEofStorm,
      workspace_path: tmpWs32
    });
    assert.ok(!unlockHydEscape.isError && unlockHydEscape.content[0].text.includes('[EOF_ESCAPE_HATCH:'), `Expected EOF_ESCAPE_HATCH on Hydrogen unlock during storm, got: ${unlockHydEscape.content[0].text}`);

    fs.appendFileSync(path.join(tmpWs32, 'target32.js'), 'const escapeEdit = 2;\n', 'utf8');
    const doneHydEscape = srv32.handleToolCall('planning_step_complete', {
      step_number: 1,
      step_summary: 'Completed via Hydrogen EOF escape hatch',
      auto_verify: true,
      verify_cmd: 'node -c target32.js',
      transcript_path: txHydEofStorm,
      workspace_path: tmpWs32
    });
    assert.ok(!doneHydEscape.isError && doneHydEscape.content[0].text.includes('[API_EOF_STORM: COUNT=2'), `Expected [API_EOF_STORM: COUNT=2, got: ${doneHydEscape.content[0].text}`);

    // Verify 3 clean turns clear API_EOF_STORM
    const bloatCleared = srv32.scanTranscriptBloatTelemetry(txNeonEofCleared);
    assert.strictEqual(bloatCleared.eofErrorCount, 2, 'Cleared transcript must retain lifetime eofErrorCount=2');
    assert.strictEqual(bloatCleared.recentEofCount, 0, 'Cleared transcript must reset recentEofCount=0 after 3 clean turns');
    assert.strictEqual(bloatCleared.cleanTurnsSinceEof, 3, 'Cleared transcript must record cleanTurnsSinceEof=3');

    // 32a (Hydrogen) + 32b (Hydrogen 130 KB < 150 KB -> NO radar warn)
    const hydPlanPath = path.join(tmpWs32, 'hyd_cplan.md');
    fs.writeFileSync(hydPlanPath, [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
      '[GROUNDING: VERIFIED]',
      '[META: BLIND_SPOTS := BS1: hydrogen radar baseline]',
      '[STEP_1 | FILE: target32.js | MODEL: HYDROGEN_HIGH | SUMMARY: Hydrogen edit]',
      '[OP_1.1: EDIT target32.js #L1-L5 | ANCHOR: "const line_1 = 1;" | SPEC: update line]',
      '[VERIFY_1: node -c target32.js]',
      '[COMPLETE_1: step_number=1]'
    ].join('\n'), 'utf8');
    const cplanHyd = srv32.handleToolCall('planning_cplan', {
      feature: 'Hydrogen Radar Baseline Test',
      plan_path: hydPlanPath,
      executor_profile: 'hydrogen',
      steps: ['Step 1: Hydrogen edit (target32.js) [MODEL: HYDROGEN_HIGH]'],
      transcript_path: txNeon130,
      workspace_path: tmpWs32
    });
    assert.ok(!cplanHyd.isError, `cplanHyd failed: ${cplanHyd.content[0].text}`);
    const unlockHyd = srv32.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: txHyd130,
      workspace_path: tmpWs32
    });
    const hydContractTok = '[' + 'HYDROGEN' + '_EXECUTION_CONTRACT:';
    assert.ok(!unlockHyd.isError && unlockHyd.content[0].text.includes(hydContractTok), `Expected ${hydContractTok} on Hydrogen unlock, got: ${unlockHyd.content[0].text}`);
    fs.appendFileSync(path.join(tmpWs32, 'target32.js'), 'const hydEdit = 3;\n', 'utf8');
    const doneHyd130 = srv32.handleToolCall('planning_step_complete', {
      step_number: 1,
      step_summary: 'Completed on Hydrogen at 130KB',
      auto_verify: true,
      verify_cmd: 'node -c target32.js',
      transcript_path: txHyd130,
      workspace_path: tmpWs32
    });
    assert.ok(!doneHyd130.isError && !doneHyd130.content[0].text.includes('[CONTEXT_RADAR: WARN'), `Hydrogen at 130 KB (<150 KB) must not warn, got: ${doneHyd130.content[0].text}`);

    const g32Elapsed = Date.now() - g32Start;
    results.push({ name: g32Name, status: 'PASSED', elapsed: g32Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g32Name}... PASSED [OK] (${g32Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g32Elapsed = Date.now() - g32Start;
    results.push({ name: g32Name, status: 'FAILED', elapsed: g32Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g32Name}... FAILED [ERR] (${g32Elapsed}ms): ${err.message}`);
  } finally {
    try { if (fs.existsSync(tmpWs32)) fs.rmSync(tmpWs32, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(stateFile32)) fs.unlinkSync(stateFile32); } catch (cleanupErr) { void cleanupErr; }
    try { if (manifestFile32 && fs.existsSync(manifestFile32)) fs.unlinkSync(manifestFile32); } catch (cleanupErr) { void cleanupErr; }
    try { srv32.clearWorkspaceBackups(tmpWs32); } catch (cleanupErr) { void cleanupErr; }
  }
  }

  // ============================================================================
  // GATE 33: ccplan/planning-guard Hardening (Zero-OP/DELETE/Anchor, Open-Defect XPLAN_GATE, Comma-Split & Skills)
  // ============================================================================
  if (shouldRunGate('1.33')) {
  total++;
  const g33Start = Date.now();
  const g33Name = '1.33 ccplan/planning-guard Hardening (Zero-OP/DELETE/Anchor, Open-Defect XPLAN_GATE, Comma-Split & Skills)';
  const srv33 = require(SERVER_PATH);
  const pgState33 = require(path.join(path.dirname(SERVER_PATH), 'pg_state.js'));
  const pgVerifier33 = require(path.join(path.dirname(SERVER_PATH), 'pg_verifier.js'));
  const os33 = require('node:os');
  const crypto33 = require('node:crypto');
  const tmpWs33 = path.join(os33.tmpdir(), `pg_gate33_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`);
  const wsHash33 = crypto33.createHash('sha256').update(tmpWs33.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const stateFile33 = path.join(pgState33.WORKSPACE_STATES_DIR, `workspace-${wsHash33}.json`);
  const manifestFile33 = srv33.getSprintManifestPath(tmpWs33);
  const prevDefectEnv33 = process.env.PLANNING_GUARD_DEFECT_LEDGER;
  try {
    fs.mkdirSync(tmpWs33, { recursive: true });
    process.env.PLANNING_GUARD_DEFECT_LEDGER = path.join(tmpWs33, 'defect_ledger.jsonl');
    fs.writeFileSync(path.join(tmpWs33, 'target33.js'), 'function keepMe() {\n  return 1;\n}\nmodule.exports = { keepMe };\n', 'utf8');
    fs.writeFileSync(path.join(tmpWs33, 'delete_me.js'), 'module.exports = {};\n', 'utf8');

    // 33a. Zero-step, zero-OP, empty-step, and command-only deploy checks
    const zeroStepsRes = pgVerifier33.verifyBlueprintDeterministic('Just prose without steps', tmpWs33);
    assert.strictEqual(zeroStepsRes.ok, false, 'Zero-step blueprint must fail');
    assert.ok(zeroStepsRes.blockers.some(b => b.includes('BLUEPRINT_ZERO_STEPS')), `Expected BLUEPRINT_ZERO_STEPS, got: ${zeroStepsRes.blockers.join('; ')}`);
    assert.ok(zeroStepsRes.blockers.some(b => b.includes('BLUEPRINT_ZERO_OPS')), `Expected BLUEPRINT_ZERO_OPS, got: ${zeroStepsRes.blockers.join('; ')}`);

    const zeroOpsRes = pgVerifier33.verifyBlueprintDeterministic('[STEP_1 | TITLE: No ops]\n[VERIFY_1: node -c target33.js]\n', tmpWs33);
    assert.strictEqual(zeroOpsRes.ok, false, 'Zero-OP/Zero-CMD blueprint must fail');
    assert.ok(zeroOpsRes.blockers.some(b => b.includes('BLUEPRINT_ZERO_OPS')), `Expected BLUEPRINT_ZERO_OPS, got: ${zeroOpsRes.blockers.join('; ')}`);

    const emptyStepRes = pgVerifier33.verifyBlueprintDeterministic([
      '[STEP_1 | TITLE: Valid step]',
      '[OP_1.1: EDIT target33.js #L1-L3 | ANCHOR: "function keepMe()" | SPEC: edit]',
      '[STEP_2 | TITLE: Empty step]',
      '[CONTRACT_2: empty]'
    ].join('\n'), tmpWs33);
    assert.strictEqual(emptyStepRes.ok, false, 'Individual step with 0 ops/cmds/verifyCmds must fail');
    assert.ok(emptyStepRes.blockers.some(b => b.includes('STEP_ZERO_OPS')), `Expected STEP_ZERO_OPS, got: ${emptyStepRes.blockers.join('; ')}`);

    const cmdOnlyRes = pgVerifier33.verifyBlueprintDeterministic([
      '[STEP_1 | TITLE: Deploy step]',
      '[CMD_1.1: node -v]',
      '[VERIFY_1: node -v]'
    ].join('\n'), tmpWs33);
    assert.strictEqual(cmdOnlyRes.ok, true, `Valid command-only deploy step must pass, blockers: ${cmdOnlyRes.blockers.join('; ')}`);

    // 33b. DELETE target existence + optional line-range anchor + anchorless EDIT rejection
    const badDelRes = pgVerifier33.verifyBlueprintDeterministic('[STEP_1 | TITLE: Bad delete]\n[OP_1.1: DELETE missing33.js | SPEC: remove]\n', tmpWs33);
    assert.strictEqual(badDelRes.ok, false, 'DELETE targeting missing file must fail');
    assert.ok(badDelRes.blockers.some(b => b.includes('DELETE target file does not exist')), `Expected missing DELETE blocker, got: ${badDelRes.blockers.join('; ')}`);

    const goodDelRes = pgVerifier33.verifyBlueprintDeterministic('[STEP_1 | TITLE: Good delete]\n[OP_1.1: DELETE delete_me.js | SPEC: remove]\n', tmpWs33);
    assert.strictEqual(goodDelRes.ok, true, `DELETE targeting existing file must pass, blockers: ${goodDelRes.blockers.join('; ')}`);

    const noRangeBadAnchor = pgVerifier33.verifyBlueprintDeterministic('[STEP_1 | TITLE: Bad anchor]\n[OP_1.1: EDIT target33.js | ANCHOR: "function ghostFn()" | SPEC: edit]\n', tmpWs33);
    assert.strictEqual(noRangeBadAnchor.ok, false, 'EDIT without line range and broken anchor must fail');

    const noRangeGoodAnchor = pgVerifier33.verifyBlueprintDeterministic('[STEP_1 | TITLE: Good anchor]\n[OP_1.1: EDIT target33.js | ANCHOR: "function keepMe()" | SPEC: edit]\n', tmpWs33);
    assert.strictEqual(noRangeGoodAnchor.ok, true, `EDIT without line range and valid anchor must pass, blockers: ${noRangeGoodAnchor.blockers.join('; ')}`);

    const anchorlessBad = pgVerifier33.verifyBlueprintDeterministic('[STEP_1 | TITLE: Anchorless]\n[OP_1.1: EDIT target33.js #L1-L3 | SPEC: edit]\n', tmpWs33);
    assert.strictEqual(anchorlessBad.ok, false, 'Anchorless EDIT without ALLOW_LARGE_REFACTOR must fail');

    const anchorlessAllowed = pgVerifier33.verifyBlueprintDeterministic('[STEP_1 | TITLE: Large refactor]\n[OP_1.1: EDIT target33.js #L1-L3 | ALLOW_LARGE_REFACTOR | SPEC: edit]\n', tmpWs33);
    assert.strictEqual(anchorlessAllowed.ok, true, `Anchorless EDIT with ALLOW_LARGE_REFACTOR must pass, blockers: ${anchorlessAllowed.blockers.join('; ')}`);

    // 33c. extractStepTargetRelPaths DELETE + comma-split & evaluateXplanGate openDefectsCount
    const splitPaths = pgState33.extractStepTargetRelPaths([
      '[OP_1.1: DELETE "a.js", `sub\\b.js`]',
      '[OP_1.2|EDIT|c.js, a.js]'
    ]);
    assert.deepStrictEqual(splitPaths, ['a.js', 'sub/b.js', 'c.js'], `Comma-split DELETE/EDIT paths mismatch: ${JSON.stringify(splitPaths)}`);

    const gateComma = pgState33.evaluateXplanGate({
      total_steps: 1,
      mutated_files: ['f1.js, f2.js, f3.js, f4.js'],
      steps: [{ step: 1, auto_verify: true }]
    }, { plan: { steps: ['Step 1'] } });
    assert.strictEqual(gateComma.decision, 'RUN_XPLAN', 'Comma-joined 4 mutated files must trigger RUN_XPLAN');
    assert.ok(gateComma.reasons.includes('FILES=4>=4'), `Expected FILES=4>=4, got: ${gateComma.reasons.join(',')}`);

    const gateOpenDef = pgState33.evaluateXplanGate({
      total_steps: 1,
      mutated_files: ['f1.js'],
      steps: [{ step: 1, auto_verify: true }]
    }, { execution_mode: 'QUICK_FIX_FAST_PATH', plan: { steps: ['Step 1'] } }, { openDefectsCount: 2 });
    assert.strictEqual(gateOpenDef.decision, 'RUN_XPLAN', 'Open defects must force RUN_XPLAN even on QUICK_FIX_FAST_PATH');
    assert.ok(gateOpenDef.reasons.includes('OPEN_DEFECTS=2'), `Expected OPEN_DEFECTS=2, got: ${gateOpenDef.reasons.join(',')}`);

    // 33d. End-to-end planning_step_complete with defects_observed forces RUN_XPLAN
    const plan33Path = path.join(tmpWs33, 'plan33.md');
    fs.writeFileSync(plan33Path, [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
      '[GROUNDING: VERIFIED]',
      '[BLIND_SPOTS: BS_01: gate 33 open defect verification]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Update target33]',
      '[OP_1.1: EDIT target33.js #L1-L4 | ANCHOR: "function keepMe()" | SPEC: update]',
      '[VERIFY_1: node -c target33.js]'
    ].join('\n'), 'utf8');
    const cplan33 = srv33.handleToolCall('planning_cplan', {
      feature: 'Gate 33 Open Defect Test',
      plan_path: plan33Path,
      executor_profile: 'hydrogen',
      steps: ['Step 1: Update target33 (target33.js) [MODEL: HYDROGEN_HIGH]'],
      bypass_model_gate: true,
      workspace_path: tmpWs33
    });
    assert.ok(!cplan33.isError, `cplan33 failed: ${cplan33.content[0].text}`);
    const unlock33 = srv33.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      bypass_model_gate: true,
      workspace_path: tmpWs33
    });
    assert.ok(!unlock33.isError, `unlock33 failed: ${unlock33.content[0].text}`);
    fs.appendFileSync(path.join(tmpWs33, 'target33.js'), '// gate33 edit\n', 'utf8');
    const done33 = srv33.handleToolCall('planning_step_complete', {
      step_number: 1,
      step_summary: 'Updated target33 with observed defect',
      auto_verify: true,
      verify_cmd: 'node -c target33.js',
      defects_observed: ['Gate 33 observed defect forcing xplan'],
      workspace_path: tmpWs33
    });
    assert.ok(!done33.isError, `done33 failed: ${done33.content[0].text}`);
    assert.ok(done33.content[0].text.includes('[XPLAN_GATE: RUN_XPLAN') && done33.content[0].text.includes('OPEN_DEFECTS='), `Expected RUN_XPLAN with OPEN_DEFECTS=, got: ${done33.content[0].text}`);

    // 33e. Hardened ccplan/xplan skill templates in install.js & DELETE OP verb preflight parity
    const installSrc33 = fs.readFileSync(path.join(path.dirname(SERVER_PATH), 'install.js'), 'utf8');
    assert.ok(installSrc33.includes('SEMANTIC_SANITY_CHECK') && installSrc33.includes('svn diff'), 'install.js must embed hardened semantic ccplan and svn diff xplan skill contracts');

    const delPlan33 = path.join(tmpWs33, 'plan33_delete.md');
    fs.writeFileSync(delPlan33, [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
      '[GROUNDING: VERIFIED]',
      '[BLIND_SPOTS: BS_01: DELETE OP verb preflight parity]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Delete temp fixture]',
      '[OP_1.1: DELETE delete_me.js]',
      '[VERIFY_1: node -c target33.js]'
    ].join('\n'), 'utf8');
    const cplanDel33 = srv33.handleToolCall('planning_cplan', {
      feature: 'Gate 33 DELETE Verb Parity',
      plan_path: delPlan33,
      executor_profile: 'hydrogen',
      steps: ['Step 1: Delete temp fixture (delete_me.js) [MODEL: HYDROGEN_HIGH]'],
      bypass_model_gate: true,
      workspace_path: tmpWs33
    });
    assert.ok(!cplanDel33.isError, `planning_cplan must accept [OP_1.1: DELETE delete_me.js], got: ${cplanDel33.content[0].text}`);

    const badVerbPlan33 = path.join(tmpWs33, 'plan33_bad_verb.md');
    fs.writeFileSync(badVerbPlan33, [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
      '[GROUNDING: VERIFIED]',
      '[BLIND_SPOTS: BS_01: Reject unsupported RUN OP verb]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Invalid RUN verb]',
      '[OP_1.1: RUN delete_me.js]',
      '[VERIFY_1: node -c target33.js]'
    ].join('\n'), 'utf8');
    const cplanBadVerb33 = srv33.handleToolCall('planning_cplan', {
      feature: 'Gate 33 Bad Verb Check',
      plan_path: badVerbPlan33,
      executor_profile: 'hydrogen',
      steps: ['Step 1: Invalid RUN verb (delete_me.js) [MODEL: HYDROGEN_HIGH]'],
      bypass_model_gate: true,
      workspace_path: tmpWs33
    });
    assert.ok(cplanBadVerb33.isError && cplanBadVerb33.content[0].text.includes('BLOCKED_BY_INVALID_OP_VERB'), `Unsupported RUN verb must still trigger BLOCKED_BY_INVALID_OP_VERB, got: ${cplanBadVerb33.content[0].text}`);

    const g33Elapsed = Date.now() - g33Start;
    results.push({ name: g33Name, status: 'PASSED', elapsed: g33Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g33Name}... PASSED [OK] (${g33Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g33Elapsed = Date.now() - g33Start;
    results.push({ name: g33Name, status: 'FAILED', elapsed: g33Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g33Name}... FAILED [ERR] (${g33Elapsed}ms): ${err.message}`);
  } finally {
    if (prevDefectEnv33 === undefined) delete process.env.PLANNING_GUARD_DEFECT_LEDGER;
    else process.env.PLANNING_GUARD_DEFECT_LEDGER = prevDefectEnv33;
    try { if (fs.existsSync(tmpWs33)) fs.rmSync(tmpWs33, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(stateFile33)) fs.unlinkSync(stateFile33); } catch (cleanupErr) { void cleanupErr; }
    try { if (manifestFile33 && fs.existsSync(manifestFile33)) fs.unlinkSync(manifestFile33); } catch (cleanupErr) { void cleanupErr; }
    try { srv33.clearWorkspaceBackups(tmpWs33); } catch (cleanupErr) { void cleanupErr; }
  }
  }

  // ============================================================================
  // GATE 34: 1.34 Adversarial Hardening (Read-Only Probes, Patch Containment, Transcript Boundary, reset_baseline Taint, Tree/Timestamp Parity)
  // ============================================================================
  if (shouldRunGate('1.34')) {
  total++;
  const g34Start = Date.now();
  const g34Name = '1.34 Adversarial Hardening (Read-Only Probes, Patch Containment, Transcript Boundary, reset_baseline Taint, Tree/Timestamp Parity)';
  const srv34 = require(SERVER_PATH);
  const pgState34 = require(path.join(path.dirname(SERVER_PATH), 'pg_state.js'));
  const pgVerifier34 = require(path.join(path.dirname(SERVER_PATH), 'pg_verifier.js'));
  const pgTelemetry34 = require(path.join(path.dirname(SERVER_PATH), 'pg_telemetry.js'));
  const pgCompiler34 = require(path.join(path.dirname(SERVER_PATH), 'pg_compiler.js'));
  const os34 = require('node:os');
  const crypto34 = require('node:crypto');
  const tmpWs34 = path.join(os34.tmpdir(), `pg_gate34_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`);
  const wsKey34 = tmpWs34.toLowerCase().replace(/\\/g, '/');
  const wsHash34 = crypto34.createHash('sha256').update(wsKey34).digest('hex').substring(0, 16);
  const stateFile34 = path.join(pgState34.WORKSPACE_STATES_DIR, `workspace-${wsHash34}.json`);
  const manifestFile34 = srv34.getSprintManifestPath(tmpWs34);
  const prevStdioActive34 = global.__PLANNING_GUARD_STDIO_ACTIVE__;
  const prevAllowTestTx34 = process.env.AGY_ALLOW_TEST_TRANSCRIPT_PATH;
  try {
    fs.mkdirSync(tmpWs34, { recursive: true });
    fs.writeFileSync(path.join(tmpWs34, 'probeFile34.js'), 'function ok34() { return 1; }\nmodule.exports = { ok34 };\n', 'utf8');
    fs.writeFileSync(path.join(tmpWs34, '.gitignore'), '.env\npackage-lock.json\n', 'utf8');
    cp.execFileSync('git', ['init'], { cwd: tmpWs34, stdio: 'pipe', windowsHide: true });
    cp.execFileSync('git', ['add', '.'], { cwd: tmpWs34, stdio: 'pipe', windowsHide: true });
    cp.execFileSync('git', ['-c', 'user.name=Runner', '-c', 'user.email=runner.local', 'commit', '-m', 'init'], { cwd: tmpWs34, stdio: 'pipe', windowsHide: true });

    // (1) Read-only [PROBE_k] gate rejects node -e & mutating commands while allowing node --check
    const evalProbeRes = pgVerifier34.probeBaselineVerifyCommands(
      '[STEP_1 | TITLE: Eval Probe]\n[PROBE_1: node -e "console.log(1)"]\n[VERIFY_1: node -c probeFile34.js]',
      tmpWs34
    );
    assert.strictEqual(evalProbeRes.ok, false, 'node -e probe must be rejected');
    assert.ok(evalProbeRes.results.some(r => String(r.error || '').includes('BLOCKED_BY_NON_READONLY_PROBE')), `Expected BLOCKED_BY_NON_READONLY_PROBE for node -e, got: ${JSON.stringify(evalProbeRes)}`);

    const mutProbeRes = pgVerifier34.probeBaselineVerifyCommands(
      '[STEP_1 | TITLE: Mutate Probe]\n[PROBE_1: rm -rf probeFile34.js]\n[VERIFY_1: node -c probeFile34.js]',
      tmpWs34
    );
    assert.strictEqual(mutProbeRes.ok, false, 'Mutating probe must be rejected');
    assert.ok(mutProbeRes.results.some(r => String(r.error || '').includes('BLOCKED_BY_NON_READONLY_PROBE')), `Expected BLOCKED_BY_NON_READONLY_PROBE for rm, got: ${JSON.stringify(mutProbeRes)}`);

    const okProbeRes = pgVerifier34.probeBaselineVerifyCommands(
      '[STEP_1 | TITLE: Clean Probe]\n[PROBE_1: node --check probeFile34.js]\n[VERIFY_1: node -c probeFile34.js]',
      tmpWs34
    );
    assert.strictEqual(okProbeRes.ok, true, `Read-only node --check probe must pass, got: ${JSON.stringify(okProbeRes)}`);

    const dqBacktickRes = pgVerifier34.validateProbeReadOnly('node --check "`id`"', 1);
    assert.strictEqual(dqBacktickRes.ok, false, 'Double-quoted backtick substitution must be rejected');
    assert.ok(dqBacktickRes.errors.some(e => e.includes('BLOCKED_BY_NON_READONLY_PROBE')), 'Double-quoted backtick must emit BLOCKED_BY_NON_READONLY_PROBE');

    const preloadProbeRes = pgVerifier34.probeBaselineVerifyCommands(
      '[STEP_1 | TITLE: Preload Probe]\n[PROBE_1: node --check --require ./evil.js probeFile34.js]\n[VERIFY_1: node -c probeFile34.js]',
      tmpWs34
    );
    assert.strictEqual(preloadProbeRes.ok, false, 'node --check --require probe must be rejected');
    assert.ok(preloadProbeRes.results.some(r => String(r.error || '').includes('BLOCKED_BY_NON_READONLY_PROBE')), 'Node preload probe must emit BLOCKED_BY_NON_READONLY_PROBE');
    assert.strictEqual(pgVerifier34.validateProbeReadOnly('node --check --import ./evil.mjs probeFile34.js', 1).ok, false, 'node --import must be rejected');
    assert.strictEqual(pgVerifier34.validateProbeReadOnly('node --check --loader ./evil.mjs probeFile34.js', 1).ok, false, 'node --loader must be rejected');

    const rgPreProbeRes = pgVerifier34.probeBaselineVerifyCommands(
      '[STEP_1 | TITLE: RG Pre Probe]\n[PROBE_1: rg --pre sh ok34 probeFile34.js]\n[VERIFY_1: node -c probeFile34.js]',
      tmpWs34
    );
    assert.strictEqual(rgPreProbeRes.ok, false, 'rg --pre probe must be rejected');
    assert.ok(rgPreProbeRes.results.some(r => String(r.error || '').includes('BLOCKED_BY_NON_READONLY_PROBE')), 'rg --pre probe must emit BLOCKED_BY_NON_READONLY_PROBE');

    const quotedPreloadRes = pgVerifier34.validateProbeReadOnly('node --check "--require" ./evil.js probeFile34.js', 1);
    assert.strictEqual(quotedPreloadRes.ok, false, 'Quoted --require flag must be rejected');
    assert.ok(quotedPreloadRes.errors.some(e => e.includes('BLOCKED_BY_NON_READONLY_PROBE')), 'Quoted --require flag must emit BLOCKED_BY_NON_READONLY_PROBE');

    const quotedRgPreRes = pgVerifier34.validateProbeReadOnly('rg "--pre" sh ok34 probeFile34.js', 1);
    assert.strictEqual(quotedRgPreRes.ok, false, 'Quoted --pre flag must be rejected');
    assert.ok(quotedRgPreRes.errors.some(e => e.includes('BLOCKED_BY_NON_READONLY_PROBE')), 'Quoted --pre flag must emit BLOCKED_BY_NON_READONLY_PROBE');

    const nestedCmdSubstRes = pgVerifier34.validateProbeReadOnly('node --check "\'$(id)\'"', 1);
    assert.strictEqual(nestedCmdSubstRes.ok, false, 'Nested single-quoted $(...) inside double quotes must be rejected');
    assert.ok(nestedCmdSubstRes.errors.some(e => e.includes('BLOCKED_BY_NON_READONLY_PROBE')), 'Nested $(...) must emit BLOCKED_BY_NON_READONLY_PROBE');

    const nestedBacktickRes = pgVerifier34.validateProbeReadOnly('node --check "\'`id`\'"', 1);
    assert.strictEqual(nestedBacktickRes.ok, false, 'Nested single-quoted backtick inside double quotes must be rejected');
    assert.ok(nestedBacktickRes.errors.some(e => e.includes('BLOCKED_BY_NON_READONLY_PROBE')), 'Nested backtick must emit BLOCKED_BY_NON_READONLY_PROBE');

    const unclosedQuoteRes = pgVerifier34.validateProbeReadOnly('node --check "probeFile34.js', 1);
    assert.strictEqual(unclosedQuoteRes.ok, false, 'Unclosed quote in probe must be rejected');
    assert.ok(unclosedQuoteRes.errors.some(e => e.includes('BLOCKED_BY_NON_READONLY_PROBE')), 'Unclosed quote must emit BLOCKED_BY_NON_READONLY_PROBE');

    const multiProbeRes = pgVerifier34.probeBaselineVerifyCommands(
      '[STEP_1 | TITLE: Multi Segment Clean Probe]\n[PROBE_1: node --check probeFile34.js && git status]\n[VERIFY_1: node -c probeFile34.js]',
      tmpWs34
    );
    assert.strictEqual(multiProbeRes.ok, true, `Multi-segment shell-free probe must pass, got: ${JSON.stringify(multiProbeRes)}`);

    const pgVerifierSrc34 = fs.readFileSync(path.join(path.dirname(SERVER_PATH), 'pg_verifier.js'), 'utf8');
    assert.ok(pgVerifierSrc34.includes('shell: false') && pgVerifierSrc34.includes('execFileSync('), 'pg_verifier.js must run probes via shell-free execFileSync (shell: false)');
    assert.ok(!pgVerifierSrc34.includes('execSync(prb.cmd'), 'pg_verifier.js must not invoke execSync(prb.cmd)');

    // (2) applyCompiledPatches rejects out-of-workspace traversal
    const escapePatchRes = pgCompiler34.applyCompiledPatches([
      { stepNum: 1, opId: 'OP_1.1', relFile: '../../escape.txt', targetSlice: 'a', replacement: 'b' }
    ], tmpWs34, 1);
    assert.strictEqual(escapePatchRes.ok, false, 'Out-of-workspace compiled patch must fail');
    assert.ok(String(escapePatchRes.error || '').includes('BLOCKED_BY_PATCH_PATH_TRAVERSAL'), `Expected BLOCKED_BY_PATCH_PATH_TRAVERSAL, got: ${escapePatchRes.error}`);

    // (3) isTrustedTranscriptPath & live-stdio resolveLiveOrExplicitTranscript reject outside RESOLVED_BRAIN_DIR
    const outsideTx34 = path.join(tmpWs34, 'transcript.jsonl');
    const brainValidTx34 = path.join(pgState34.RESOLVED_BRAIN_DIR, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', '.system_generated', 'logs', 'transcript.jsonl');
    const badNameBrainTx34 = path.join(pgState34.RESOLVED_BRAIN_DIR, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'notes.md');
    assert.strictEqual(pgTelemetry34.isTrustedTranscriptPath(outsideTx34), false, 'Outside brain dir transcript path must be untrusted');
    assert.strictEqual(pgTelemetry34.isTrustedTranscriptPath(badNameBrainTx34), false, 'Non-transcript filename inside brain dir must be untrusted');
    assert.strictEqual(pgTelemetry34.isTrustedTranscriptPath(brainValidTx34), true, 'Valid brain dir transcript.jsonl path must be trusted');
    global.__PLANNING_GUARD_STDIO_ACTIVE__ = true;
    delete process.env.AGY_ALLOW_TEST_TRANSCRIPT_PATH;
    try {
      assert.strictEqual(pgTelemetry34.resolveLiveOrExplicitTranscript({ transcript_path: outsideTx34 }, tmpWs34), null, 'Live stdio must reject untrusted transcript_path');
      assert.strictEqual(pgTelemetry34.resolveLiveOrExplicitTranscript({ transcript_path: brainValidTx34 }, tmpWs34), brainValidTx34, 'Live stdio must allow brain-confined transcript_path');
    } finally {
      if (prevStdioActive34 === undefined) delete global.__PLANNING_GUARD_STDIO_ACTIVE__;
      else global.__PLANNING_GUARD_STDIO_ACTIVE__ = prevStdioActive34;
      if (prevAllowTestTx34 === undefined) delete process.env.AGY_ALLOW_TEST_TRANSCRIPT_PATH;
      else process.env.AGY_ALLOW_TEST_TRANSCRIPT_PATH = prevAllowTestTx34;
    }

    // (4) planning_step_complete rejects overrides_used=['reset_baseline'] with BLOCKED_BY_RECEIPT_OVERRIDE_TAINT
    const plan34Path = path.join(tmpWs34, 'plan34.md');
    fs.writeFileSync(plan34Path, [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
      '[GROUNDING: VERIFIED]',
      '[BLIND_SPOTS: BS_01: gate 34 reset_baseline taint verification]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Update probeFile34]',
      '[OP_1.1: EDIT probeFile34.js #L1-L2 | ANCHOR: "function ok34()" | SPEC: update]',
      '[VERIFY_1: node -c probeFile34.js]'
    ].join('\n'), 'utf8');
    const cplan34 = srv34.handleToolCall('planning_cplan', {
      feature: 'Gate 34 Taint Check',
      plan_path: plan34Path,
      executor_profile: 'hydrogen',
      steps: ['Step 1: Update probeFile34 (probeFile34.js) [MODEL: HYDROGEN_HIGH]'],
      bypass_model_gate: true,
      workspace_path: tmpWs34
    });
    assert.ok(!cplan34.isError, `cplan34 failed: ${cplan34.content[0].text}`);
    const unlock34 = srv34.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      bypass_model_gate: true,
      workspace_path: tmpWs34
    });
    assert.ok(!unlock34.isError, `unlock34 failed: ${unlock34.content[0].text}`);
    fs.appendFileSync(path.join(tmpWs34, 'probeFile34.js'), '// gate34 edit\n', 'utf8');
    pgState34.invalidateTreeHashCache(tmpWs34);
    const currHash34 = srv34.getSanitisedTreeHash(tmpWs34);
    const ts34 = new Date().toISOString();
    const taintedSig34 = pgState34.computeReceiptSignature(wsKey34, currHash34, 'VERIFIED_PASS', 0, 1, 0, 'node test.js', ['reset_baseline'], ts34);
    if (srv34.RECEIPTS_FILE) {
      fs.mkdirSync(path.dirname(srv34.RECEIPTS_FILE), { recursive: true });
      let rStore = {};
      if (fs.existsSync(srv34.RECEIPTS_FILE)) rStore = JSON.parse(fs.readFileSync(srv34.RECEIPTS_FILE, 'utf8')) || {};
      rStore[wsKey34] = {
        status: 'VERIFIED_PASS',
        exit_code: 0,
        passed_count: 1,
        failed_count: 0,
        working_tree_hash: currHash34,
        command: 'node test.js',
        overrides_used: ['reset_baseline'],
        receipt_sig: taintedSig34,
        timestamp: ts34
      };
      fs.writeFileSync(srv34.RECEIPTS_FILE, JSON.stringify(rStore, null, 2), 'utf8');
    }
    const resetTaintRes = srv34.handleToolCall('planning_step_complete', {
      step_number: 1,
      step_summary: 'Completed step 1 with 1/1 tests passing',
      require_verified_receipt: true,
      bypass_model_gate: true,
      workspace_path: tmpWs34
    });
    assert.ok(resetTaintRes && resetTaintRes.isError === true, 'reset_baseline receipt must be rejected');
    assert.ok(resetTaintRes.content[0].text.includes('BLOCKED_BY_RECEIPT_OVERRIDE_TAINT'), `Expected BLOCKED_BY_RECEIPT_OVERRIDE_TAINT, got: ${resetTaintRes.content[0].text}`);

    // (5) getSanitisedTreeHash detects .env & package-lock.json drift, matches workbench-guard, and verifyReceiptSignature rejects tampered timestamp
    const wbPath34 = path.join(__dirname, '..', 'workbench-guard', 'server.js');
    const wbSrv34 = fs.existsSync(wbPath34) ? require(wbPath34) : null;
    pgState34.invalidateTreeHashCache(tmpWs34);
    const hBasePg = pgState34.getSanitisedTreeHash(tmpWs34);
    const hBaseWb = wbSrv34 ? wbSrv34.computeContentTreeHash(tmpWs34) : hBasePg;
    assert.strictEqual(hBasePg, hBaseWb, `Baseline tree hash mismatch: pg=${hBasePg} wb=${hBaseWb}`);

    fs.writeFileSync(path.join(tmpWs34, '.env'), 'API_SECRET=v1\n', 'utf8');
    fs.writeFileSync(path.join(tmpWs34, 'package-lock.json'), '{"lockfileVersion":3,"v":1}\n', 'utf8');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1050);
    pgState34.invalidateTreeHashCache(tmpWs34);
    const hCreatePg = pgState34.getSanitisedTreeHash(tmpWs34);
    const hCreateWb = wbSrv34 ? wbSrv34.computeContentTreeHash(tmpWs34) : hCreatePg;
    assert.notStrictEqual(hCreatePg, hBasePg, 'Creating ignored .env and package-lock.json must change getSanitisedTreeHash');
    assert.strictEqual(hCreatePg, hCreateWb, `Post-create parity mismatch: pg=${hCreatePg} wb=${hCreateWb}`);

    fs.writeFileSync(path.join(tmpWs34, 'package-lock.json'), '{"lockfileVersion":3,"v":2}\n', 'utf8');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1050);
    pgState34.invalidateTreeHashCache(tmpWs34);
    const hMutPg = pgState34.getSanitisedTreeHash(tmpWs34);
    const hMutWb = wbSrv34 ? wbSrv34.computeContentTreeHash(tmpWs34) : hMutPg;
    assert.notStrictEqual(hMutPg, hCreatePg, 'Mutating package-lock.json must change getSanitisedTreeHash');
    assert.strictEqual(hMutPg, hMutWb, `Post-mutation parity mismatch: pg=${hMutPg} wb=${hMutWb}`);

    const validTsRec34 = {
      status: 'VERIFIED_PASS',
      exit_code: 0,
      passed_count: 1,
      failed_count: 0,
      working_tree_hash: hMutPg,
      command: 'node test.js',
      timestamp: '2026-12-01T00:00:00.000Z',
      receipt_sig: pgState34.computeReceiptSignature(wsKey34, hMutPg, 'VERIFIED_PASS', 0, 1, 0, 'node test.js', [], '2026-12-01T00:00:00.000Z')
    };
    assert.strictEqual(pgState34.verifyReceiptSignature(wsKey34, validTsRec34), true, 'Timestamp-bound receipt must verify');
    assert.strictEqual(pgState34.verifyReceiptSignature(wsKey34, { ...validTsRec34, timestamp: '2026-12-01T00:01:00.000Z' }), false, 'Tampered timestamp must invalidate verifyReceiptSignature');

    const g34Elapsed = Date.now() - g34Start;
    results.push({ name: g34Name, status: 'PASSED', elapsed: g34Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g34Name}... PASSED [OK] (${g34Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g34Elapsed = Date.now() - g34Start;
    results.push({ name: g34Name, status: 'FAILED', elapsed: g34Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g34Name}... FAILED [ERR] (${g34Elapsed}ms): ${err.message}`);
  } finally {
    if (srv34.RECEIPTS_FILE && fs.existsSync(srv34.RECEIPTS_FILE)) {
      try {
        const rStore = JSON.parse(fs.readFileSync(srv34.RECEIPTS_FILE, 'utf8')) || {};
        if (Object.prototype.hasOwnProperty.call(rStore, wsKey34)) {
          delete rStore[wsKey34];
          fs.writeFileSync(srv34.RECEIPTS_FILE, JSON.stringify(rStore, null, 2), 'utf8');
        }
      } catch (cleanupErr) { void cleanupErr; }
    }
    try { if (fs.existsSync(tmpWs34)) fs.rmSync(tmpWs34, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(stateFile34)) fs.unlinkSync(stateFile34); } catch (cleanupErr) { void cleanupErr; }
    try { if (manifestFile34 && fs.existsSync(manifestFile34)) fs.unlinkSync(manifestFile34); } catch (cleanupErr) { void cleanupErr; }
    try { srv34.clearWorkspaceBackups(tmpWs34); } catch (cleanupErr) { void cleanupErr; }
  }
  }

  // Gate 35: planning_amend_step Preserves Existing step_file_baselines & cplan_file_baselines for Already-Edited Files
  if (shouldRunGate('1.35')) {
  total++;
  const g35Start = Date.now();
  const g35Name = 'Gate 35: planning_amend_step Baseline Preservation After Pre-Amend Edit';
  const srv35 = require(SERVER_PATH);
  const pgState35 = require(path.join(path.dirname(SERVER_PATH), 'pg_state.js'));
  const os35 = require('node:os');
  const crypto35 = require('node:crypto');
  const tmpWs35 = path.join(os35.tmpdir(), `pg_gate35_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`);
  const wsKey35 = tmpWs35.toLowerCase().replace(/\\/g, '/');
  const wsHash35 = crypto35.createHash('sha256').update(wsKey35).digest('hex').substring(0, 16);
  const stateFile35 = path.join(pgState35.WORKSPACE_STATES_DIR, `workspace-${wsHash35}.json`);
  const manifestFile35 = srv35.getSprintManifestPath(tmpWs35);
  try {
    fs.mkdirSync(path.join(tmpWs35, 'src'), { recursive: true });
    const appPath35 = path.join(tmpWs35, 'src', 'app.js');
    const extraPath35 = path.join(tmpWs35, 'src', 'extra.js');
    const planPath35 = path.join(tmpWs35, 'plan35.md');
    fs.writeFileSync(appPath35, 'function compute35(x) { return x + 1; }\nmodule.exports = { compute35 };\n', 'utf8');
    fs.writeFileSync(extraPath35, 'function helper35() { return 42; }\nmodule.exports = { helper35 };\n', 'utf8');

    const planText35 = [
      '[ANIR_PLAN | VER: 4.2 | PROFILE: HYDROGEN]',
      '[GROUNDING: VERIFIED]',
      '[META: FEATURE := Amend Baseline Preservation | WORKSPACE := ' + tmpWs35.replace(/\\/g, '/') + ' | ROLLBACK: restore backup]',
      '[BLIND_SPOTS: BS_01: Preserve pre-amend file baselines when adding target files mid-step]',
      '',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1 | TITLE: Update compute35 in src/app.js]',
      '[OP_1.1: EDIT src/app.js #L1-L2 | ANCHOR: "function compute35(x)" | SPEC: Return x + 2]',
      '[CONTRACT_1: compute35(x) -> number]',
      '[HYGIENE_1: file=src/app.js | BOM=0 | !EMDASH]',
      '[ASSERT_1: CONTAINS("src/app.js", "return x + 2")]',
      '[VERIFY_1: node -c src/app.js]',
      '[COMPLETE_1: planning_step_complete(step_number=1, auto_verify=true, verify_cmd="node -c src/app.js")]'
    ].join('\n');
    fs.writeFileSync(planPath35, planText35, 'utf8');

    const cplan35 = srv35.handleToolCall('planning_cplan', {
      feature: 'Amend Baseline Preservation',
      plan_path: planPath35,
      steps: ['Update compute35 in src/app.js'],
      bypass_model_gate: true,
      workspace_path: tmpWs35
    });
    assert.ok(!cplan35.isError, `Gate 35 cplan failed: ${cplan35.content[0].text}`);

    const unlock35 = srv35.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      bypass_model_gate: true,
      workspace_path: tmpWs35
    });
    assert.ok(!unlock35.isError, `Gate 35 approve failed: ${unlock35.content[0].text}`);

    const stBeforeAmend35 = JSON.parse(fs.readFileSync(stateFile35, 'utf8'));
    const origStepAppSha35 = stBeforeAmend35.step_file_baselines['1']['src/app.js'].sha256;
    const origCplanAppSha35 = stBeforeAmend35.cplan_file_baselines['1']['src/app.js'].sha256;
    assert.ok(origStepAppSha35 && origCplanAppSha35, 'Original pre-amend baseline hashes must be recorded');

    // Mutate BOTH planned src/app.js and newly discovered src/extra.js BEFORE calling planning_amend_step
    fs.writeFileSync(appPath35, 'function compute35(x) { return x + 2; }\nmodule.exports = { compute35 };\n', 'utf8');
    fs.writeFileSync(extraPath35, 'function helper35() { return 99; }\nmodule.exports = { helper35 };\n', 'utf8');
    const postEditAppSha35 = crypto35.createHash('sha256').update(fs.readFileSync(appPath35)).digest('hex').substring(0, 16);
    assert.notStrictEqual(postEditAppSha35, origStepAppSha35, 'Pre-amend edit must change src/app.js hash');

    const amend35 = srv35.handleToolCall('planning_amend_step', {
      step_number: 1,
      add_target_files: ['src/extra.js', 'SRC/APP.JS'],
      reason: 'Include extra helper discovered after editing src/app.js',
      workspace_path: tmpWs35
    });
    assert.ok(!amend35.isError, `Gate 35 amend failed: ${amend35.content[0].text}`);

    const stAfterAmend35 = JSON.parse(fs.readFileSync(stateFile35, 'utf8'));
    assert.strictEqual(
      stAfterAmend35.step_file_baselines['1']['src/app.js'].sha256,
      origStepAppSha35,
      'handleAmendStep must preserve original step_file_baselines sha256 for already-edited src/app.js'
    );
    assert.strictEqual(
      stAfterAmend35.cplan_file_baselines['1']['src/app.js'].sha256,
      origCplanAppSha35,
      'handleAmendStep must preserve original cplan_file_baselines sha256 for already-edited src/app.js'
    );
    assert.strictEqual(
      Object.prototype.hasOwnProperty.call(stAfterAmend35.step_file_baselines['1'], 'SRC/APP.JS'),
      false,
      'handleAmendStep must not inject duplicate case-variant baseline key for already-tracked file'
    );
    assert.strictEqual(
      stAfterAmend35.step_file_baselines['1']['src/extra.js'] && stAfterAmend35.step_file_baselines['1']['src/extra.js'].existed,
      true,
      'handleAmendStep must record baseline for newly added src/extra.js'
    );
    assert.strictEqual(
      stAfterAmend35.cplan_file_baselines['1']['src/extra.js'] && stAfterAmend35.cplan_file_baselines['1']['src/extra.js'].existed,
      true,
      'handleAmendStep must record cplan baseline for newly added src/extra.js'
    );

    // Completing Step 1 without further edits must succeed (no false-positive BLOCKED_BY_GHOST_EDIT_GATE)
    const done35 = srv35.handleToolCall('planning_step_complete', {
      step_number: 1,
      step_summary: 'Completed step 1 after pre-amend edit and bounded scope addition',
      auto_verify: true,
      verify_cmd: 'node -c src/app.js',
      bypass_model_gate: true,
      workspace_path: tmpWs35
    });
    assert.ok(!done35.isError, `Gate 35 step_complete must not falsely trigger BLOCKED_BY_GHOST_EDIT_GATE: ${done35.content[0].text}`);

    const g35Elapsed = Date.now() - g35Start;
    results.push({ name: g35Name, status: 'PASSED', elapsed: g35Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g35Name}... PASSED [OK] (${g35Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g35Elapsed = Date.now() - g35Start;
    results.push({ name: g35Name, status: 'FAILED', elapsed: g35Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g35Name}... FAILED [ERR] (${g35Elapsed}ms): ${err.message}`);
  } finally {
    try { if (fs.existsSync(tmpWs35)) fs.rmSync(tmpWs35, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(stateFile35)) fs.unlinkSync(stateFile35); } catch (cleanupErr) { void cleanupErr; }
    try { if (manifestFile35 && fs.existsSync(manifestFile35)) fs.unlinkSync(manifestFile35); } catch (cleanupErr) { void cleanupErr; }
    try { srv35.clearWorkspaceBackups(tmpWs35); } catch (cleanupErr) { void cleanupErr; }
  }
  }

  // Gate 36 (Async): RFC-003 v3.11.0 Zero-Nit Gate, Wave Queue/Ledger, Adaptive 96KB/Neon Remediation, Shift-Left, Companion Scope, Natural Fix, Shell-Safe Verify, Inline Blockers & Self-Heal
  if (shouldRunGate('1.36')) {
  total++;
  const g36Name = '1.36 RFC-003 v3.11.0 Zero-Nit, Wave Queue/Ledger, 96KB Routing, Shift-Left, Companion Scope, Natural Fix, Shell-Safe Verify & Self-Heal';
  const g36Start = Date.now();
  const os36 = require('node:os');
  const crypto36 = require('node:crypto');
  const srv36 = require(SERVER_PATH);
  const tmpWs36 = fs.mkdtempSync(path.join(os36.tmpdir(), 'pg_v3110_g36_'));
  const home36 = process.env.USERPROFILE || process.env.HOME || '';
  const wsHash36 = crypto36.createHash('sha256').update(tmpWs36.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const stateFile36 = path.join(getIsolatedPgHome(home36), 'workspaces', `workspace-${wsHash36}.json`);
  const manifestFile36 = srv36.getSprintManifestPath(tmpWs36);
  const runnerDir36 = srv36.getWorkspaceRunnerDir(tmpWs36);
  const waveDir36 = srv36.getWaveManifestDir(tmpWs36);
  try {
    // 36a. Companion bundle siblings, sizing exclusion, scope fence, and multi-step final-only freshness
    const sibs36 = srv36.resolveCompanionBundleSiblings('scripts/gridOrigin.js');
    assert.ok(sibs36.includes('scripts/grid-mini.js') && sibs36.includes('scripts/grid.min.js'), `Origin file must resolve companion -mini and .min siblings (got: ${sibs36.join(', ')})`);
    assert.strictEqual(srv36.CROSS_MODEL_HANDOFF_BYTES, 96 * 1024, 'CROSS_MODEL_HANDOFF_BYTES must equal 96 KB');

    fs.mkdirSync(path.join(tmpWs36, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmpWs36, 'ui'), { recursive: true });
    const wSrc = path.join(tmpWs36, 'src', 'widget.js');
    const wMin = path.join(tmpWs36, 'src', 'widget.min.js');
    const wMini = path.join(tmpWs36, 'src', 'widget-mini.js');
    const bSrc = path.join(tmpWs36, 'src', 'b.js');
    const cSrc = path.join(tmpWs36, 'src', 'c.js');
    const uiJs = path.join(tmpWs36, 'ui', 'panel.js');
    fs.writeFileSync(wSrc, 'const widget = 1;\n', 'utf8');
    fs.writeFileSync(wMin, 'const widget=1;\n', 'utf8');
    fs.writeFileSync(wMini, 'const widget=1;\n', 'utf8');
    fs.writeFileSync(bSrc, 'const b = 1;\n', 'utf8');
    fs.writeFileSync(cSrc, 'const c = 1;\n', 'utf8');
    fs.writeFileSync(uiJs, 'const panel = 1;\n', 'utf8');

    // 36b. Anchored natural fix regex positive & negative cases
    const qfNatOkTx = path.join(tmpWs36, 't_nat_ok.jsonl');
    fs.writeFileSync(qfNatOkTx, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '@[Quote] fix' }) + '\n', 'utf8');
    assert.strictEqual(srv36.verifyQuickFixOperatorIntent(qfNatOkTx).matchedIntent, 'natural_fix_imperative', 'Anchored @[Quote] fix must unlock natural_fix_imperative');
    const qfNatOk2Tx = path.join(tmpWs36, 't_nat_ok2.jsonl');
    fs.writeFileSync(qfNatOk2Tx, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'fix this' }) + '\n', 'utf8');
    assert.strictEqual(srv36.verifyQuickFixOperatorIntent(qfNatOk2Tx).matchedIntent, 'natural_fix_imperative', 'Anchored fix this must unlock natural_fix_imperative');
    for (const badPrompt of ['How should we fix this?', 'We might fix this later in Wave 2.', 'cplan fix this']) {
      const qfBadTx = path.join(tmpWs36, 't_nat_bad.jsonl');
      fs.writeFileSync(qfBadTx, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: badPrompt }) + '\n', 'utf8');
      assert.strictEqual(srv36.verifyQuickFixOperatorIntent(qfBadTx).ok, false, `Conversational/question/cplan prompt must be rejected: "${badPrompt}"`);
    }

    // 36c. normalizeVerifyCmdForShell on win32 & preLoadDiskTargets slice dedup
    assert.strictEqual(
      srv36.normalizeVerifyCmdForShell('& "C:\\Program Files\\MSBuild.exe" App.sln', 'win32'),
      '"C:\\Program Files\\MSBuild.exe" App.sln',
      'Bare & "..." invocation without PS cmdlets must unwrap cleanly on win32'
    );
    const singleQuotePs36 = srv36.normalizeVerifyCmdForShell("& 'C:\\Program Files\\nodejs\\node.exe' -v", 'win32');
    assert.ok(
      /^pwsh -NoProfile -EncodedCommand [A-Za-z0-9+/=]+$/.test(singleQuotePs36),
      `Single-quoted & '...' invocation must wrap via -EncodedCommand (got: ${singleQuotePs36})`
    );
    const psCmd36 = '$env:FOO="1"; node -e "console.log(1 && 2)"';
    const psEnc36 = srv36.normalizeVerifyCmdForShell(psCmd36, 'win32');
    assert.ok(
      /^pwsh -NoProfile -EncodedCommand [A-Za-z0-9+/=]+$/.test(psEnc36),
      `PowerShell env/cmdlet syntax must wrap cleanly via -EncodedCommand on win32 (got: ${psEnc36})`
    );
    assert.strictEqual(
      Buffer.from(psEnc36.replace(/^pwsh -NoProfile -EncodedCommand\s+/, ''), 'base64').toString('utf16le'),
      psCmd36,
      '-EncodedCommand payload must round-trip UTF-16LE base64 cleanly'
    );
    if (process.platform === 'win32') {
      assert.strictEqual(cp.execSync(psEnc36, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(), '2', 'Wrapped PS command with quoted && must execute cleanly');
    }
    const nodeDollarCmd36 = 'node -e "const $x = 1; console.log($x)"';
    assert.strictEqual(
      srv36.normalizeVerifyCmdForShell(nodeDollarCmd36, 'win32'),
      nodeDollarCmd36,
      'Non-PS $identifier inside node -e must stay unwrapped on win32'
    );
    const sliceHashes36 = new Set();
    const opsSlice36 = ['[ANCHOR: src/widget.js | "const widget = 1;"]'];
    const slice1 = srv36.preLoadDiskTargets(opsSlice36, tmpWs36, 'hydrogen', { sentSliceHashes: sliceHashes36 });
    const slice2 = srv36.preLoadDiskTargets(opsSlice36, tmpWs36, 'hydrogen', { sentSliceHashes: sliceHashes36 });
    assert.ok(slice1.includes('[TARGET_SLICE: src/widget.js'), 'First preLoadDiskTargets call must emit [TARGET_SLICE:');
    assert.ok(slice2.includes('[SLICE_CACHED: src/widget.js'), 'Second unchanged preLoadDiskTargets call must emit [SLICE_CACHED:');

    // 36d. CREATE->WRITE lossless OP alias, no silent [GROUNDING: VERIFIED] auto-stamp, and inline auto_ccplan blockers + smoke warning
    const neonTx36 = path.join(tmpWs36, 't_neon_36.jsonl');
    writeAgedTxSync(neonTx36, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).\ncplan' }) + '\n' + JSON.stringify({ type: 'GENERIC', content: 'N'.repeat(75 * 1024) }) + '\n', 'utf8');
    const ungroundedPlanPath = path.join(tmpWs36, 'ungrounded_create.md');
    fs.writeFileSync(ungroundedPlanPath, [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
      '[BLIND_SPOTS: BS_01: test grounding without auto-stamp]',
      '[STEP_1 | MODEL: HYDROGEN_XHIGH | TITLE: Create module]',
      '[OP_1.1: CREATE src/new_mod.js | SPEC: create module]',
      '[VERIFY_1: node -v]',
      '[COMPLETE_1: auto_verify: true | verify_tree_change: true]'
    ].join('\n'), 'utf8');
    const ungroundedRes = srv36.handleToolCall('planning_cplan', {
      feature: 'Ungrounded Create Test',
      plan_path: ungroundedPlanPath,
      require_grounding: true,
      transcript_path: neonTx36,
      workspace_path: tmpWs36
    });
    assert.ok(ungroundedRes.isError && ungroundedRes.content[0].text.includes('BLOCKED_BY_GROUNDING_GATE'), 'Disk-first plan missing [GROUNDING: VERIFIED] must remain blocked (never auto-stamped)');
    assert.ok(!fs.readFileSync(ungroundedPlanPath, 'utf8').includes('[GROUNDING: VERIFIED'), 'Disk plan must not be silently auto-stamped');

    const blockerPlanPath = path.join(tmpWs36, 'inline_blocker_plan.md');
    fs.writeFileSync(blockerPlanPath, [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
      '[GROUNDING: VERIFIED]',
      '[BLIND_SPOTS: BS_01: inline blockers]',
      '[STEP_1 | MODEL: HYDROGEN_XHIGH | TITLE: Blocker step]',
      '[OP_1.1: CREATE src/new_mod.js | SPEC: create module]',
      '[VERIFY_1: node -v]',
      '[COMPLETE_1: auto_verify: true | verify_tree_change: true]',
      '[STEP_2 | MODEL: HYDROGEN_XHIGH | TITLE: Spec line ref outside OP span triggers inline auto_ccplan blocker]',
      '[OP_2.1: EDIT ui/panel.js #L1-L2 | ANCHOR: "const panel = 1;" | SPEC: update panel (at lines 10-20)]',
      '[VERIFY_2: node --check ui/panel.js]',
      '[COMPLETE_2: auto_verify: true | verify_tree_change: true]'
    ].join('\n'), 'utf8');
    const inlineBlockerCplan = srv36.handleToolCall('planning_cplan', {
      feature: 'Inline Blocker & CREATE Alias Test',
      plan_path: blockerPlanPath,
      transcript_path: neonTx36,
      workspace_path: tmpWs36
    });
    assert.ok(!inlineBlockerCplan.isError, `Expected auto_ccplan FAIL summary with inline blockers (got: ${inlineBlockerCplan.content[0].text})`);
    assert.ok(inlineBlockerCplan.content[0].text.includes('[BLOCKER_1:'), `auto_ccplan failures must inline [BLOCKER_1: (got: ${inlineBlockerCplan.content[0].text})`);
    assert.ok(!inlineBlockerCplan.content[0].text.includes('[HANDOFF_DIRECTIVE:'), `75 KB transcript must NOT trigger 96 KB cross-model [HANDOFF_DIRECTIVE: (got: ${inlineBlockerCplan.content[0].text})`);

    // 36e. Wave Queue registration, companion sizing (3 non-companion + 2 companions = 3), multi-step freshness & shift-left checks
    const validWave1Plan = path.join(tmpWs36, 'wave1_valid.md');
    fs.writeFileSync(validWave1Plan, [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
      '[WAVE_PROGRAM: W1=ACTIVE(Widget Core) | W2=PENDING(UI Polish)]',
      '[GROUNDING: VERIFIED]',
      '[BLIND_SPOTS: BS_01: companion sizing and multi-step freshness]',
      '[STEP_1 | MODEL: HYDROGEN_XHIGH | TITLE: Edit widget + companions + b + c]',
      '[OP_1.1: EDIT src/widget.js #L1-L2 | ANCHOR: "const widget = 1;" | SPEC: edit widget]',
      '[OP_1.2: EDIT src/widget.min.js #L1-L2 | ANCHOR: "const widget=1;" | SPEC: edit min]',
      '[OP_1.3: EDIT src/widget-mini.js #L1-L2 | ANCHOR: "const widget=1;" | SPEC: edit mini]',
      '[OP_1.4: EDIT src/b.js #L1-L2 | ANCHOR: "const b = 1;" | SPEC: edit b]',
      '[OP_1.5: EDIT src/c.js #L1-L2 | ANCHOR: "const c = 1;" | SPEC: edit c]',
      '[VERIFY_1: node --check src/widget.js]',
      '[COMPLETE_1: auto_verify: true | verify_tree_change: true]',
      '[STEP_2 | MODEL: HYDROGEN_XHIGH | TITLE: Final widget and UI edit]',
      '[OP_2.1: EDIT src/widget.js #L1-L2 | ANCHOR: "const widget = 1;" | SPEC: final widget]',
      '[OP_2.2: EDIT ui/panel.js #L1-L2 | ANCHOR: "const panel = 1;" | SPEC: edit panel]',
      '[VERIFY_2: node --check src/widget.js]',
      '[COMPLETE_2: auto_verify: true | verify_tree_change: true]'
    ].join('\n'), 'utf8');
    const cplanW1 = srv36.handleToolCall('planning_cplan', {
      feature: 'Wave 1 Widget Core',
      plan_path: validWave1Plan,
      transcript_path: neonTx36,
      workspace_path: tmpWs36
    });
    assert.ok(!cplanW1.isError && cplanW1.content[0].text.includes('CCPLAN_PASSED'), `Wave 1 companion-bundle plan must pass <=3 sizing and promote to CCPLAN_PASSED (got: ${cplanW1.content[0].text})`);
    assert.ok(cplanW1.content[0].text.includes('[WAVE_QUEUE: active=W1'), 'planning_cplan must surface [WAVE_QUEUE:');
    assert.ok(cplanW1.content[0].text.includes('SMOKE_PROBE_ADVISORY'), 'JS target without behavioural final verify must emit SMOKE_PROBE_ADVISORY warning');

    const hydroTx36 = path.join(tmpWs36, 't_hydro_36.jsonl');
    writeAgedTxSync(hydroTx36, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh).\nsprint' }) + '\n', 'utf8');
    const unlockW1 = srv36.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: hydroTx36,
      workspace_path: tmpWs36
    });
    assert.ok(!unlockW1.isError, `Wave 1 sprint unlock failed: ${unlockW1.content[0].text}`);

    // Unclosed EXECUTING step banner
    const statusMid = srv36.handleToolCall('planning_get_status', { workspace_path: tmpWs36 });
    assert.ok(statusMid.content[0].text.includes('[UNCLOSED_EXECUTING_STEPS:'), 'planning_get_status must flag [UNCLOSED_EXECUTING_STEPS: while Stage 2 step is open');

    // Step 1 edits widget.js (newer than widget.min.js) + b.js + c.js, WITHOUT updating widget.min.js: MUST pass Step 1 because Step 2 also touches widget.js
    const oldTimeSec = (Date.now() - 10000) / 1000;
    fs.utimesSync(wMin, oldTimeSec, oldTimeSec);
    fs.utimesSync(wMini, oldTimeSec, oldTimeSec);
    fs.writeFileSync(wSrc, 'const widget = 2;\n', 'utf8');
    fs.writeFileSync(bSrc, 'const b = 2;\n', 'utf8');
    fs.writeFileSync(cSrc, 'const c = 2;\n', 'utf8');
    const doneW1S1 = srv36.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Updated widget.js, b.js, c.js in Step 1',
      auto_verify: true,
      transcript_path: hydroTx36,
      workspace_path: tmpWs36
    });
    assert.ok(!doneW1S1.isError, `Step 1 must NOT fail stale bundle check while Step 2 still targets widget.js (got: ${doneW1S1.content[0].text})`);

    // Step 2: test Shift-Left jQuery ban, em-dash, and final-step stale bundle
    fs.writeFileSync(wSrc, 'const widget = 3;\n', 'utf8');
    fs.writeFileSync(uiJs, "const el = $('#bad');\n", 'utf8');
    const failJquery = srv36.handleToolCall('planning_step_complete', {
      step: 2,
      step_summary: 'Step 2 jQuery check',
      transcript_path: hydroTx36,
      workspace_path: tmpWs36
    });
    assert.ok(failJquery.isError && failJquery.content[0].text.includes('BLOCKED_BY_SHIFT_LEFT_QUALITY_GATE'), 'jQuery usage must trigger BLOCKED_BY_SHIFT_LEFT_QUALITY_GATE');

    fs.writeFileSync(uiJs, 'const el = document.querySelector("#ok"); // bad \u2014 dash\n', 'utf8');
    const failEmdash36 = srv36.handleToolCall('planning_step_complete', {
      step: 2,
      step_summary: 'Step 2 em-dash check',
      transcript_path: hydroTx36,
      workspace_path: tmpWs36
    });
    assert.ok(failEmdash36.isError && failEmdash36.content[0].text.includes('BLOCKED_BY_SHIFT_LEFT_QUALITY_GATE'), 'Code em-dash must trigger BLOCKED_BY_SHIFT_LEFT_QUALITY_GATE');

    fs.writeFileSync(uiJs, 'const el = document.querySelector("#ok");\n', 'utf8');
    const failStaleMin36 = srv36.handleToolCall('planning_step_complete', {
      step: 2,
      step_summary: 'Step 2 stale bundle check',
      transcript_path: hydroTx36,
      workspace_path: tmpWs36
    });
    assert.ok(failStaleMin36.isError && failStaleMin36.content[0].text.includes('BLOCKED_BY_STALE_MINIFIED_BUNDLE'), 'Final step must block stale companion .min.*/-mini.* bundle');

    // Refresh companion bundles + verify Strike #1 recoverable self-heal vs Strike #2 relock
    fs.writeFileSync(wMin, 'const widget=3;\n', 'utf8');
    fs.writeFileSync(wMini, 'const widget=3;\n', 'utf8');

    const failRec1 = srv36.handleToolCall('planning_step_fail', {
      step_number: 2,
      failure_reason: 'Recoverable diagnostic check',
      recoverable: true,
      transcript_path: hydroTx36,
      workspace_path: tmpWs36
    });
    assert.ok(!failRec1.isError && failRec1.content[0].text.includes('SELF_HEAL_RETRY'), `Strike #1 recoverable:true must keep STAGE_2_EXECUTION unlocked with SELF_HEAL_RETRY (got: ${failRec1.content[0].text})`);
    const stateAfterRec1 = JSON.parse(fs.readFileSync(stateFile36, 'utf8'));
    assert.strictEqual(stateAfterRec1.stage, 'STAGE_2_EXECUTION', 'Strike #1 recoverable:true must preserve STAGE_2_EXECUTION');
    assert.strictEqual(stateAfterRec1.workflow_phase, 'SELF_HEAL_RETRY', 'Strike #1 recoverable:true must set workflow_phase SELF_HEAL_RETRY');

    const failRec2 = srv36.handleToolCall('planning_step_fail', {
      step_number: 2,
      failure_reason: 'Second strike hard relock',
      recoverable: true,
      transcript_path: hydroTx36,
      workspace_path: tmpWs36
    });
    assert.ok(failRec2.isError, 'Strike #2 must return isError: true and hard-relock even if recoverable:true');
    const stateAfterRec2 = JSON.parse(fs.readFileSync(stateFile36, 'utf8'));
    assert.strictEqual(stateAfterRec2.stage, 'STAGE_1_DISCUSSION', 'Strike #2 must hard-relock to STAGE_1_DISCUSSION');

    // Re-unlock escalated Step 2 on Gemini 4 Neon (High) and complete cleanly -> wave manifest archived as EXECUTED_UNAUDITED
    const neonEscTx36 = path.join(tmpWs36, 't_neon_esc_36.jsonl');
    writeAgedTxSync(neonEscTx36, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).\nsprint' }) + '\n', 'utf8');
    const reUnlockW1S2 = srv36.handleToolCall('planning_approve_execution', { developer_confirmation: 'sprint', transcript_path: neonEscTx36, workspace_path: tmpWs36 });
    assert.ok(!reUnlockW1S2.isError, `Re-unlock of 2-strike escalated Step 2 on Neon (High) failed: ${reUnlockW1S2.content[0].text}`);
    const doneW1S2 = srv36.handleToolCall('planning_step_complete', {
      step: 2,
      step_summary: 'Completed Wave 1 Step 2 with fresh bundles',
      auto_verify: true,
      transcript_path: neonEscTx36,
      workspace_path: tmpWs36
    });
    assert.ok(!doneW1S2.isError && doneW1S2.content[0].text.includes('EXECUTED_UNAUDITED'), `100% completion must archive wave as EXECUTED_UNAUDITED (got: ${doneW1S2.content[0].text})`);
    assert.strictEqual(JSON.parse(fs.readFileSync(manifestFile36, 'utf8')).wave_num, 1, 'Primary sprint manifest must persist wave_num before archival');

    // 36f. Zero-Nit P0/P1/P2 defect logging, pass>=3 escalation, <=3-step Neon remediation auto-routing, and PASS archive + WAVE_NEXT + RUNNERS
    const xpFail1 = srv36.handleToolCall('planning_get_status', {
      mark_xplan_verdict: 'FAIL',
      defects_observed: ['P2 minor naming nit in widget.js'],
      workspace_path: tmpWs36
    });
    assert.ok(!xpFail1.isError && xpFail1.content[0].text.includes('P2:1'), `xplan FAIL must preserve P2 nit in defect ledger (got: ${xpFail1.content[0].text})`);
    const xpFail2 = srv36.handleToolCall('planning_get_status', { mark_xplan_verdict: 'FAIL', workspace_path: tmpWs36 });
    assert.ok(!xpFail2.content[0].text.includes('[REMEDIATION_LOOP_ESCALATION:'), 'Pass 2 must not trigger pass>=3 escalation yet');
    const xpFail3 = srv36.handleToolCall('planning_get_status', { mark_xplan_verdict: 'FAIL', workspace_path: tmpWs36 });
    assert.ok(xpFail3.content[0].text.includes('[REMEDIATION_LOOP_ESCALATION:'), 'Pass 3 must emit [REMEDIATION_LOOP_ESCALATION:');

    // 4-file (2-step) NEON_HIGH remediation must remain blocked without explicit nplan while prior profile is HYDROGEN
    const plainCplanTx36 = path.join(tmpWs36, 't_plain_cplan_36.jsonl');
    writeAgedTxSync(plainCplanTx36, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).\ncplan' }) + '\n', 'utf8');
    const bigNeonPlan36 = path.join(tmpWs36, 'rem_neon_big_36.md');
    fs.writeFileSync(bigNeonPlan36, [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: NEON_HIGH]',
      '[GROUNDING: VERIFIED]',
      '[BLIND_SPOTS: BS_01: oversized neon remediation]',
      '[STEP_1 | MODEL: NEON_HIGH | TITLE: Edit 2 files]',
      '[OP_1.1: EDIT src/widget.js #L1-L2 | ANCHOR: "const widget = 3;" | SPEC: e1]',
      '[OP_1.2: EDIT src/b.js #L1-L2 | ANCHOR: "const b = 2;" | SPEC: e2]',
      '[VERIFY_1: node --check src/widget.js]',
      '[COMPLETE_1: auto_verify: true | verify_tree_change: true]',
      '[STEP_2 | MODEL: NEON_HIGH | TITLE: Edit 2 more files]',
      '[OP_2.1: EDIT src/c.js #L1-L2 | ANCHOR: "const c = 2;" | SPEC: e3]',
      '[OP_2.2: EDIT ui/panel.js #L1-L2 | ANCHOR: "const el" | SPEC: e4]',
      '[VERIFY_2: node --check src/c.js]',
      '[COMPLETE_2: auto_verify: true | verify_tree_change: true]'
    ].join('\n'), 'utf8');
    const bigNeonBlocked = srv36.handleToolCall('planning_cplan', {
      feature: 'Oversized Neon Remediation',
      plan_path: bigNeonPlan36,
      xplan_remediation: true,
      transcript_path: plainCplanTx36,
      workspace_path: tmpWs36
    });
    assert.ok(bigNeonBlocked.isError && bigNeonBlocked.content[0].text.includes('BLOCKED_BY_UNAUTHORISED_NEON_PROFILE'), `4-file Neon remediation without nplan must remain blocked (got: ${bigNeonBlocked.content[0].text})`);

    // 3-file relative OP paths + bare basename step titles + .md prose must deduplicate and auto-permit NEON_HIGH
    const remNeonDedupPlan36 = path.join(tmpWs36, 'rem_neon_dedup_36.md');
    fs.writeFileSync(remNeonDedupPlan36, [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: NEON_HIGH]',
      '[GROUNDING: VERIFIED]',
      '[BLIND_SPOTS: BS_01: relative OP vs basename step title dedup]',
      '[STEP_1 | MODEL: NEON_HIGH | TITLE: Fix widget.js and notes.md ref]',
      '[OP_1.1: EDIT src/widget.js #L1-L2 | ANCHOR: "const widget = 3;" | SPEC: r1]',
      '[VERIFY_1: node --check src/widget.js]',
      '[COMPLETE_1: auto_verify: true | verify_tree_change: true]',
      '[STEP_2 | MODEL: NEON_HIGH | TITLE: Fix b.js]',
      '[OP_2.1: EDIT src/b.js #L1-L2 | ANCHOR: "const b = 2;" | SPEC: r2]',
      '[VERIFY_2: node --check src/b.js]',
      '[COMPLETE_2: auto_verify: true | verify_tree_change: true]',
      '[STEP_3 | MODEL: NEON_HIGH | TITLE: Fix c.js]',
      '[OP_3.1: EDIT src/c.js #L1-L2 | ANCHOR: "const c = 2;" | SPEC: r3]',
      '[VERIFY_3: node --check src/c.js]',
      '[COMPLETE_3: auto_verify: true | verify_tree_change: true]'
    ].join('\n'), 'utf8');
    const dedupNeonRem = srv36.handleToolCall('planning_cplan', {
      feature: '3-File Dedup Neon Remediation',
      plan_path: remNeonDedupPlan36,
      xplan_remediation: true,
      steps: ['Step 1: Fix widget.js and notes.md', 'Step 2: Fix b.js', 'Step 3: Fix c.js'],
      transcript_path: plainCplanTx36,
      workspace_path: tmpWs36
    });
    assert.ok(!dedupNeonRem.isError && dedupNeonRem.content[0].text.includes('CCPLAN_PASSED'), `3-file relative-path remediation with basename step titles must deduplicate and auto-permit NEON_HIGH (got: ${dedupNeonRem.content[0].text})`);

    // Small <=3-step/<=3-file NEON_HIGH xplan remediation auto-permits without nplan after prior HYDROGEN sprint + { waves: [...] } object wave_queue parity
    const remNeonPlan36 = path.join(tmpWs36, 'rem_neon_36.md');
    fs.writeFileSync(remNeonPlan36, [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: NEON_HIGH]',
      '[GROUNDING: VERIFIED]',
      '[BLIND_SPOTS: BS_01: small neon remediation]',
      '[STEP_1 | MODEL: NEON_HIGH | TITLE: Fix P2 nit in widget.js]',
      '[OP_1.1: EDIT src/widget.js #L1-L2 | ANCHOR: "const widget = 3;" | SPEC: rename]',
      '[VERIFY_1: node --check src/widget.js]',
      '[COMPLETE_1: auto_verify: true | verify_tree_change: true]'
    ].join('\n'), 'utf8');
    const autoNeonRem = srv36.handleToolCall('planning_cplan', {
      feature: 'Small Neon Remediation',
      plan_path: remNeonPlan36,
      xplan_remediation: true,
      wave_queue: {
        waves: [
          { wave_num: 1, label: 'Wave 1 Widget Core', status: 'ACTIVE' },
          { wave_num: 2, label: 'UI Polish', status: 'PENDING' }
        ]
      },
      transcript_path: plainCplanTx36,
      workspace_path: tmpWs36
    });
    assert.ok(!autoNeonRem.isError && autoNeonRem.content[0].text.includes('CCPLAN_PASSED'), `Small <=3-step/<=3-file NEON_HIGH remediation must auto-permit after Hydrogen sprint (got: ${autoNeonRem.content[0].text})`);
    assert.ok(autoNeonRem.content[0].text.includes('[WAVE_QUEUE: active=W1') && autoNeonRem.content[0].text.includes('UI Polish'), 'planning_cplan wave_queue must accept { waves: [...] } object specs');

    // Create a runner and mark xplan PASS -> surfaces [WAVE_NEXT: W2 | PENDING] and [RUNNERS: smoke.js]
    fs.mkdirSync(runnerDir36, { recursive: true });
    fs.writeFileSync(path.join(runnerDir36, 'smoke.js'), 'console.log("ok");\n', 'utf8');
    const xpPass36 = srv36.handleToolCall('planning_get_status', {
      mark_xplan_verdict: 'PASS',
      force: true,
      wave_num: 1,
      workspace_path: tmpWs36
    });
    const xpPassTxt = xpPass36.content[0].text;
    assert.ok(!xpPass36.isError && xpPassTxt.includes('[WAVE_NEXT: W2 | PENDING'), `xplan PASS must surface [WAVE_NEXT: W2 | PENDING (got: ${xpPassTxt})`);
    assert.ok(xpPassTxt.includes('[RUNNERS: smoke.js]'), `xplan PASS must surface [RUNNERS: smoke.js] (got: ${xpPassTxt})`);
    assert.strictEqual(srv36.listWaveManifests(tmpWs36).length, 1, 'Wave 1 manifest must be archived under manifests/waves/<wsHash>');

    // 36g. Default planning_step_fail without recoverable:true hard-relocks on Strike #1
    assert.ok(!srv36.handleToolCall('planning_cplan', { feature: 'Default Relock Check', plan_path: remNeonPlan36, xplan_remediation: true, transcript_path: plainCplanTx36, workspace_path: tmpWs36 }).isError);
    assert.ok(!srv36.handleToolCall('planning_approve_execution', { developer_confirmation: 'sprint', transcript_path: plainCplanTx36, workspace_path: tmpWs36 }).isError);
    const defaultFail36 = srv36.handleToolCall('planning_step_fail', {
      step_number: 1,
      failure_reason: 'Default non-recoverable failure',
      transcript_path: plainCplanTx36,
      workspace_path: tmpWs36
    });
    assert.ok(defaultFail36.isError && defaultFail36.content[0].text.includes('GATE LOCKED'), 'Default planning_step_fail without recoverable:true must still hard-relock');
    assert.strictEqual(JSON.parse(fs.readFileSync(stateFile36, 'utf8')).stage, 'STAGE_1_DISCUSSION', 'Default Strike #1 must hard-relock to STAGE_1_DISCUSSION');

    // QUICK_FIX_FAST_PATH completion must NOT overwrite wave_program or wave-1.json PASS archive
    const qfUnlock36 = srv36.handleToolCall('planning_approve_execution', {
      fast_path: 'quick_fix',
      target_files: ['src/widget.js'],
      action_summary: 'Quick fix spacing nit',
      transcript_path: qfNatOkTx,
      workspace_path: tmpWs36
    });
    assert.ok(!qfUnlock36.isError, `Quick-fix unlock failed: ${qfUnlock36.content[0].text}`);
    fs.writeFileSync(wSrc, 'const widget = 4;\n', 'utf8');
    fs.writeFileSync(wMin, 'const widget=4;\n', 'utf8');
    fs.writeFileSync(wMini, 'const widget=4;\n', 'utf8');
    const qfDone36 = srv36.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Quick fix widget spacing',
      modified_files: ['src/widget.js'],
      transcript_path: qfNatOkTx,
      workspace_path: tmpWs36
    });
    assert.ok(!qfDone36.isError, `Quick-fix completion failed: ${qfDone36.content[0].text}`);
    const wavesAfterQf = srv36.listWaveManifests(tmpWs36);
    assert.strictEqual(wavesAfterQf.length, 1, 'QUICK_FIX_FAST_PATH must not create or overwrite extra wave manifests');
    assert.strictEqual(wavesAfterQf[0].xplan_verdict, 'PASS', 'QUICK_FIX_FAST_PATH must not overwrite XPLAN_PASSED wave-1.json');
    assert.strictEqual(JSON.parse(fs.readFileSync(stateFile36, 'utf8')).wave_program.active_wave, 2, 'QUICK_FIX_FAST_PATH must not clobber active_wave');

    // validateSweepDirectiveStrict shorthand aliases must stay in parity with parseSweepDirective
    const swpAliasOk = srv36.validateSweepDirectiveStrict('path=src/widget.js | regex=widget | max=2 | min=0 | ext=js', tmpWs36, 1);
    assert.strictEqual(swpAliasOk.ok, true, `validateSweepDirectiveStrict must accept regex/max/min/ext aliases (got: ${swpAliasOk.errors.join('; ')})`);
    assert.strictEqual(swpAliasOk.parsed.expectMax, 2, 'max alias must populate expectMax');
    assert.strictEqual(swpAliasOk.parsed.expectMin, 0, 'min alias must populate expectMin');
    const swpMatchBadBounds = srv36.validateSweepDirectiveStrict('path=src/widget.js | match=widget | min=3 | max=1', tmpWs36, 1);
    assert.strictEqual(swpMatchBadBounds.ok, false, 'validateSweepDirectiveStrict must reject contradictory min > max with match alias');

    // preserve_progress:true re-anchor must keep prior sprint_manifest.json steps & mutated_files across new plan_nonce,
    // and archiveWaveManifest must union mutated_files across distinct plan_nonce passes of the same wave_num
    const presPlan36 = path.join(tmpWs36, 'preserve_w2_36.md');
    fs.writeFileSync(presPlan36, [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN]',
      '[META: WAVE := 2]',
      '[GROUNDING: VERIFIED]',
      '[BLIND_SPOTS: BS_01: preserve_progress manifest continuity across re-anchor]',
      '[STEP_1 | MODEL: HYDROGEN_XHIGH | TITLE: Update b.js]',
      '[OP_1.1: EDIT src/b.js #L1-L2 | ANCHOR: "const b = 2;" | SPEC: bump b]',
      '[VERIFY_1: node --check src/b.js]',
      '[COMPLETE_1: auto_verify: true | verify_tree_change: true]',
      '[STEP_2 | MODEL: HYDROGEN_XHIGH | TITLE: Update c.js]',
      '[OP_2.1: EDIT src/c.js #L1-L2 | ANCHOR: "const c = 2;" | SPEC: bump c]',
      '[VERIFY_2: node --check src/c.js]',
      '[COMPLETE_2: auto_verify: true | verify_tree_change: true]'
    ].join('\n'), 'utf8');
    const cplanW2A = srv36.handleToolCall('planning_cplan', {
      feature: 'Wave 2 Preserve Test',
      plan_path: presPlan36,
      wave_num: 2,
      transcript_path: plainCplanTx36,
      workspace_path: tmpWs36
    });
    assert.ok(!cplanW2A.isError, `Initial Wave 2 cplan failed: ${cplanW2A.content[0].text}`);
    assert.ok(!srv36.handleToolCall('planning_approve_execution', { developer_confirmation: 'sprint', transcript_path: hydroTx36, workspace_path: tmpWs36 }).isError);
    fs.writeFileSync(bSrc, 'const b = 3;\n', 'utf8');
    const doneW2S1 = srv36.handleToolCall('planning_step_complete', {
      step: 1,
      step_summary: 'Completed Wave 2 Step 1',
      auto_verify: true,
      transcript_path: hydroTx36,
      workspace_path: tmpWs36
    });
    assert.ok(!doneW2S1.isError, `Wave 2 Step 1 failed: ${doneW2S1.content[0].text}`);
    const manBeforeReanchor = srv36.readSprintManifest(tmpWs36);
    assert.strictEqual(manBeforeReanchor.steps.length, 1, 'Manifest must contain Step 1 before preserve_progress re-anchor');
    assert.ok(manBeforeReanchor.mutated_files.includes('src/b.js'), 'Manifest must contain src/b.js before re-anchor');

    const cplanW2B = srv36.handleToolCall('planning_cplan', {
      feature: 'Wave 2 Preserve Test Refined',
      plan_path: presPlan36,
      wave_num: 2,
      preserve_progress: true,
      transcript_path: plainCplanTx36,
      workspace_path: tmpWs36
    });
    assert.ok(!cplanW2B.isError, `preserve_progress:true cplan failed: ${cplanW2B.content[0].text}`);
    const manAfterReanchor = srv36.readSprintManifest(tmpWs36);
    assert.notStrictEqual(manAfterReanchor.plan_nonce, manBeforeReanchor.plan_nonce, 'preserve_progress re-anchor must update sprint_manifest plan_nonce');
    assert.strictEqual(manAfterReanchor.steps.length, 1, 'preserve_progress:true must preserve prior manifest steps');
    assert.ok(manAfterReanchor.mutated_files.includes('src/b.js'), 'preserve_progress:true must preserve prior manifest mutated_files');

    assert.ok(!srv36.handleToolCall('planning_approve_execution', { developer_confirmation: 'sprint', transcript_path: hydroTx36, workspace_path: tmpWs36 }).isError);
    fs.writeFileSync(cSrc, 'const c = 3;\n', 'utf8');
    const doneW2S2 = srv36.handleToolCall('planning_step_complete', {
      step: 2,
      step_summary: 'Completed Wave 2 Step 2 after re-anchor',
      auto_verify: true,
      transcript_path: hydroTx36,
      workspace_path: tmpWs36
    });
    assert.ok(!doneW2S2.isError, `Wave 2 Step 2 after re-anchor failed: ${doneW2S2.content[0].text}`);
    const manAfterW2S2 = srv36.readSprintManifest(tmpWs36);
    assert.strictEqual(manAfterW2S2.steps.length, 2, 'Step 2 completion after preserve_progress re-anchor must retain Step 1 + Step 2');
    assert.ok(manAfterW2S2.mutated_files.includes('src/b.js') && manAfterW2S2.mutated_files.includes('src/c.js'), 'Manifest mutated_files must retain src/b.js and add src/c.js');

    srv36.archiveWaveManifest(tmpWs36, {
      wave_num: 2,
      plan_nonce: 'nonce_w2_rem_pass2',
      mutated_files: ['SRC\\b.js', 'src/widget.js']
    });
    const wave2Archived = srv36.listWaveManifests(tmpWs36).find(w => w.wave_num === 2);
    assert.ok(wave2Archived, 'Wave 2 manifest must exist after multi-pass archive');
    assert.strictEqual(wave2Archived.plan_nonce, 'nonce_w2_rem_pass2', 'Multi-pass wave archive must update plan_nonce');
    assert.deepStrictEqual(
      wave2Archived.mutated_files.slice().sort(),
      ['src/b.js', 'src/c.js', 'src/widget.js'],
      `Multi-pass wave archive must forward-slash normalise and union mutated_files across distinct plan_nonce passes (got: ${JSON.stringify(wave2Archived.mutated_files)})`
    );

    const g36Elapsed = Date.now() - g36Start;
    results.push({ name: g36Name, status: 'PASSED', elapsed: g36Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g36Name}... PASSED [OK] (${g36Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g36Elapsed = Date.now() - g36Start;
    results.push({ name: g36Name, status: 'FAILED', elapsed: g36Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g36Name}... FAILED [ERR] (${g36Elapsed}ms): ${err.message}`);
  } finally {
    try { if (fs.existsSync(tmpWs36)) fs.rmSync(tmpWs36, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(stateFile36)) fs.unlinkSync(stateFile36); } catch (cleanupErr) { void cleanupErr; }
    try { if (manifestFile36 && fs.existsSync(manifestFile36)) fs.unlinkSync(manifestFile36); } catch (cleanupErr) { void cleanupErr; }
    try { if (runnerDir36 && fs.existsSync(runnerDir36)) fs.rmSync(runnerDir36, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { if (waveDir36 && fs.existsSync(waveDir36)) fs.rmSync(waveDir36, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { srv36.clearWorkspaceBackups(tmpWs36); } catch (cleanupErr) { void cleanupErr; }
  }
  }

  // Gate 37 (Async): RFC-003 v4.0.0 SQLite Plan Engine (plans.db + plan_view.md + VACUUM), planning_get_step, Turn-0 Halt, Auto-Companion & Preflight Gates
  if (shouldRunGate('1.37')) {
  total++;
  const g37Name = '1.37 RFC-003 v4.0.0 SQLite Plan Engine, planning_get_step, Turn-0 Halt, Auto-Companion Scope & Full-File Preflight Gates';
  const g37Start = Date.now();
  const os37 = require('node:os');
  const crypto37 = require('node:crypto');
  const srv37 = require(SERVER_PATH);
  const pgVerifier37 = require(path.join(__dirname, 'pg_verifier.js'));
  const pgCompiler37 = require(path.join(__dirname, 'pg_compiler.js'));
  const pgDb37 = require(path.join(__dirname, 'pg_db.js'));
  const tmpWs37 = fs.mkdtempSync(path.join(os37.tmpdir(), 'pg_v400_g37_'));
  const home37 = process.env.USERPROFILE || process.env.HOME || '';
  const wsHash37 = crypto37.createHash('sha256').update(tmpWs37.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const stateFile37 = path.join(getIsolatedPgHome(home37), 'workspaces', `workspace-${wsHash37}.json`);
  const manifestFile37 = srv37.getSprintManifestPath(tmpWs37);
  const waveDir37 = srv37.getWaveManifestDir(tmpWs37);
  const prevPlansDbEnv = process.env.PLANNING_GUARD_PLANS_DB;
  const prevDefectsEnv37 = process.env.PLANNING_GUARD_DEFECT_LEDGER;
  const tmpStateDir37 = fs.mkdtempSync(path.join(os37.tmpdir(), 'pg_v400_g37_state_'));
  const tmpPlansDb37 = path.join(tmpStateDir37, 'plans_g37.db');
  try {
    process.env.PLANNING_GUARD_PLANS_DB = tmpPlansDb37;
    process.env.PLANNING_GUARD_DEFECT_LEDGER = path.join(tmpStateDir37, 'defect_ledger_37.jsonl');

    // 37a. WAL + PRAGMA foreign_keys = ON + Relational tables + FK CASCADE / SET NULL
    const db37 = srv37.openPlansDb(tmpPlansDb37);
    assert.ok(db37, 'openPlansDb must initialise built-in node:sqlite database');
    const jMode = db37.prepare('PRAGMA journal_mode').get();
    assert.strictEqual(String(jMode && jMode.journal_mode).toLowerCase(), 'wal', 'plans.db must use WAL journal_mode');
    const fkMode = db37.prepare('PRAGMA foreign_keys').get();
    assert.strictEqual(Number(fkMode && fkMode.foreign_keys), 1, 'plans.db must enable PRAGMA foreign_keys = ON');
    pgDb37.closePlansDb(db37);

    // 37b. Turn-0 wrong-model halt in planning_cplan & planning_get_status & BS_03 synthetic guard
    const cleanTarget37 = path.join(tmpWs37, 'mcps', 'demo-pkg', 'mod.js');
    fs.mkdirSync(path.dirname(cleanTarget37), { recursive: true });
    fs.writeFileSync(cleanTarget37, 'const x = 1;\nmodule.exports = { x };\n', 'utf8');
    fs.writeFileSync(path.join(tmpWs37, 'mcps', 'demo-pkg', 'checksums.json'), '{"mod.js":"abc"}\n', 'utf8');

    const txHydro37 = path.join(tmpWs37, 'tx_hydro37.jsonl');
    writeAgedTxSync(txHydro37, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh).' }) + '\n', 'utf8');
    const txNeon37 = path.join(tmpWs37, 'tx_neon37.jsonl');
    writeAgedTxSync(txNeon37, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).\ncplan' }) + '\n', 'utf8');

    const plan37Path = path.join(tmpWs37, 'plan37.md');
    const plan37Text = [
      '[GROUNDING: VERIFIED]',
      '[ANIR_PLAN v4.2 | VER: 4.2 | PROFILE: HYDROGEN | WAVE: W1 | MODULE: demo-pkg]',
      '[BLIND_SPOTS: BS_01: test SQLite + companion scope]',
      '[STEP_1 | MODEL: HYDROGEN_XHIGH | FILES: 1 | TITLE: Update demo-pkg mod.js]',
      '[OP_1.1: EDIT mcps/demo-pkg/mod.js #L1-L2 | ANCHOR: "const x = 1;" | SPEC: bump x to 2]',
      '[CMD_1: node -e "console.log(\'refreshStandaloneChecksums mcps/demo-pkg/checksums.json\')"]',
      '[HYGIENE_1: file=mcps/demo-pkg/mod.js | BOM=0 | !EMDASH]',
      '[VERIFY_1: node --check mcps/demo-pkg/mod.js]',
      '[COMPLETE_1: auto_verify=true]'
    ].join('\n');
    fs.writeFileSync(plan37Path, plan37Text, 'utf8');

    const turn0CplanBlock = srv37.handleToolCall('planning_cplan', {
      feature: 'Turn0 Halt Check',
      plan_path: plan37Path,
      transcript_path: txHydro37,
      workspace_path: tmpWs37
    });
    assert.ok(turn0CplanBlock.isError && turn0CplanBlock.content[0].text.includes('TURN0_WRONG_MODEL_HALT'), `Hydrogen on planning_cplan must emit TURN0_WRONG_MODEL_HALT (got: ${turn0CplanBlock.content[0].text})`);

    const planView37Path = path.join(tmpWs37, 'plan_view.md');
    const cplan37NoView = srv37.handleToolCall('planning_cplan', {
      feature: 'Gate 37 SQLite Plan',
      plan_path: plan37Path,
      transcript_path: txNeon37,
      workspace_path: tmpWs37
    });
    assert.ok(!cplan37NoView.isError && cplan37NoView.content[0].text.includes('[SQLITE_PLAN: SYNCED'), `Valid planning_cplan must emit [SQLITE_PLAN: SYNCED (got: ${cplan37NoView.content[0].text})`);
    assert.ok(cplan37NoView.content[0].text.includes('VIEW=none'), `Default planning_cplan without render_view must emit VIEW=none (got: ${cplan37NoView.content[0].text})`);
    assert.strictEqual(fs.existsSync(planView37Path), false, 'Default planning_cplan must NOT render plan_view.md unless render_view:true');
    assert.strictEqual(fs.existsSync(path.join(tmpStateDir37, 'ir_plans')), false, 'Default planning_cplan must never create ir_plans/ disk directory');

    const cplan37Ok = srv37.handleToolCall('planning_cplan', {
      feature: 'Gate 37 SQLite Plan',
      plan_path: plan37Path,
      render_view: true,
      transcript_path: txNeon37,
      workspace_path: tmpWs37
    });
    assert.ok(!cplan37Ok.isError && cplan37Ok.content[0].text.includes('[SQLITE_PLAN: SYNCED'), `Valid planning_cplan must emit [SQLITE_PLAN: SYNCED (got: ${cplan37Ok.content[0].text})`);
    assert.ok(cplan37Ok.content[0].text.includes('VIEW=plan_view.md'), 'cplan with render_view:true must render plan_view.md sibling');

    // Verify rendered plan_view.md is pure ASCII, zero BOM, zero U+2014 em-dash
    assert.ok(fs.existsSync(planView37Path), 'plan_view.md sibling must exist on disk when render_view:true');
    const viewBuf37 = fs.readFileSync(planView37Path);
    assert.ok(!(viewBuf37.length >= 3 && viewBuf37[0] === 0xEF && viewBuf37[1] === 0xBB && viewBuf37[2] === 0xBF), 'plan_view.md must have zero UTF-8 BOM');
    const viewTxt37 = viewBuf37.toString('utf8');
    assert.strictEqual(viewTxt37.includes('\u2014'), false, 'plan_view.md must contain zero U+2014 em-dashes');
    assert.strictEqual(/[^\x09\x0A\x0D\x20-\x7E]/.test(viewTxt37), false, 'plan_view.md must be pure 7-bit ASCII');

    // Turn-0 halt on planning_get_status(verify_blueprint: true) with Hydrogen transcript vs BS_03 synthetic test without transcript
    const turn0VerifyBlock = srv37.handleToolCall('planning_get_status', {
      verify_blueprint: true,
      transcript_path: txHydro37,
      workspace_path: tmpWs37
    });
    assert.ok(turn0VerifyBlock.isError && turn0VerifyBlock.content[0].text.includes('TURN0_WRONG_MODEL_HALT'), 'verify_blueprint on Hydrogen must emit TURN0_WRONG_MODEL_HALT');
    const bs03NoTxOk = srv37.handleToolCall('planning_get_status', {
      verify_blueprint: true,
      workspace_path: tmpWs37
    });
    assert.ok(!bs03NoTxOk.isError && bs03NoTxOk.content[0].text.includes('[VERIFY_BLUEPRINT | STATUS: PASS'), `BS_03: synthetic test without transcript must pass verify_blueprint (got: ${bs03NoTxOk.content[0].text})`);

    // 37c. planning_get_step ~400B micro-payload & SQL FK defect linking
    const logDef37 = srv37.handleToolCall('planning_get_status', {
      log_defect: '[P1] Regression in mcps/demo-pkg/mod.js',
      workspace_path: tmpWs37
    });
    assert.ok(!logDef37.isError, 'log_defect must succeed');
    const openDefs37 = srv37.listOpenDefects({ workspaceRoot: tmpWs37 });
    assert.strictEqual(openDefs37.length, 1, 'Expected 1 open defect');
    assert.strictEqual(srv37.countOpenDefectsInSqlite(tmpWs37), 1, 'SQLite must mirror 1 open defect');
    const linkRes37 = pgDb37.linkDefectToOp(tmpWs37, openDefs37[0].id, 'OP_1.1');
    assert.ok(linkRes37.ok && linkRes37.linked, `linkDefectToOp must link defect to OP_1.1 (got: ${JSON.stringify(linkRes37)})`);

    const stepMicroRes = srv37.handleToolCall('planning_get_step', {
      step_number: 1,
      workspace_path: tmpWs37
    });
    assert.ok(!stepMicroRes.isError && stepMicroRes.content[0].text.includes('[STEP_MICRO S1'), `planning_get_step must return [STEP_MICRO S1 (got: ${stepMicroRes.content[0].text})`);
    assert.ok(stepMicroRes.content[0].text.includes('mcps/demo-pkg/checksums.json'), 'planning_get_step must include auto-companion checksums.json');
    assert.ok(stepMicroRes.content[0].text.includes(openDefs37[0].id), 'planning_get_step must surface linked open defect ID');
    assert.ok(Buffer.byteLength(stepMicroRes.content[0].text, 'utf8') < 1024, 'planning_get_step micro-payload must stay compact (<1KB)');

    // 37d. checksums.json auto-companion scope fence & <=3 code file cap exclusion
    assert.deepStrictEqual(srv37.resolvePackageCompanionFiles('mcps/planning-guard/pg_db.js'), ['mcps/planning-guard/checksums.json']);
    assert.deepStrictEqual(srv37.resolvePackageCompanionFiles('mcps/planning-guard/checksums.json'), []);
    const capPlanText = [
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: 3 files plus checksums]',
      '[OP_1.1: EDIT mcps/demo-pkg/a.js #L1-L2 | ANCHOR: "a" | SPEC: a]',
      '[OP_1.2: EDIT mcps/demo-pkg/b.js #L1-L2 | ANCHOR: "b" | SPEC: b]',
      '[OP_1.3: EDIT mcps/demo-pkg/c.js #L1-L2 | ANCHOR: "c" | SPEC: c]',
      '[OP_1.4: EDIT mcps/demo-pkg/checksums.json #L1-L2 | ANCHOR: "a" | SPEC: checksums]'
    ].join('\n');
    const dryCap37 = pgCompiler37.simulateFplanDryRun(capPlanText, tmpWs37, 'hydrogen');
    assert.strictEqual(dryCap37.errors.some(e => e.includes('BLOCKED_BY_STEP_SIZING_GATE')), false, `checksums.json companion must be excluded from <=3 file cap (got: ${dryCap37.errors.join('; ')})`);

    const startSnap37 = {
      mode: 'fs',
      scanRoot: tmpWs37.replace(/\\/g, '/').toLowerCase(),
      files: {
        [path.resolve(cleanTarget37).replace(/\\/g, '/').toLowerCase()]: 'h1',
        [path.resolve(tmpWs37, 'mcps', 'demo-pkg', 'checksums.json').replace(/\\/g, '/').toLowerCase()]: 'c1'
      }
    };
    fs.writeFileSync(cleanTarget37, 'const x = 2;\nmodule.exports = { x };\n', 'utf8');
    fs.writeFileSync(path.join(tmpWs37, 'mcps', 'demo-pkg', 'checksums.json'), '{"mod.js":"def"}\n', 'utf8');
    const prevSnapStatus = srv37.snapshotWorkspaceCodeStatus(tmpWs37);
    assert.ok(prevSnapStatus.mode === 'fs');
    const fenceOk37 = srv37.checkStepScopeBoundaryFence(
      tmpWs37,
      1,
      startSnap37,
      ['[OP_1.1: EDIT mcps/demo-pkg/mod.js]'],
      [],
      {},
      null,
      [{ id: '1', cmd: 'node -e "refreshStandaloneChecksums(\'mcps/demo-pkg/checksums.json\')"' }]
    );
    assert.strictEqual(fenceOk37.ok, true, `checkStepScopeBoundaryFence must allow package checksums.json companion (offenders: ${fenceOk37.offenders.join(', ')})`);

    // 37e. Full-file ccplan !BOM/!EMDASH preflight (even without [HYGIENE_k]), [CMD_k] firewall, manifest parity & open-defect closure
    const bomFile37 = path.join(tmpWs37, 'has_bom.js');
    fs.writeFileSync(bomFile37, '\uFEFFconst a = 1;\nconst b = 2;\n', 'utf8');
    const emFile37 = path.join(tmpWs37, 'has_em.js');
    fs.writeFileSync(emFile37, 'const a = 1;\n// comment \u2014 dash\n', 'utf8');
    const sqlExempt37 = path.join(tmpWs37, 'encrypted.sql');
    fs.writeFileSync(sqlExempt37, '\uFEFFSELECT 1; -- \u2014\n', 'utf8');

    const hygOmittedRes = pgVerifier37.checkTargetFileHygienePreflight([
      '[STEP_1 | TITLE: Missing HYGIENE_1]',
      '[OP_1.1: EDIT has_bom.js #L2-L2 | ANCHOR: "const b = 2;" | SPEC: edit line 2]',
      '[OP_1.2: EDIT has_em.js #L1-L1 | ANCHOR: "const a = 1;" | SPEC: edit line 1]',
      '[OP_1.3: EDIT encrypted.sql #L1-L1 | ANCHOR: "SELECT 1;" | SPEC: sql]'
    ].join('\n'), tmpWs37);
    assert.strictEqual(hygOmittedRes.ok, false, 'Full-file preflight must flag pre-existing BOM and U+2014 even when [HYGIENE_1] is omitted');
    assert.strictEqual(hygOmittedRes.issues.some(i => i.includes('encrypted.sql')), false, '.sql files must be excluded from implicit full-file hygiene preflight');

    const exemptRes37 = pgVerifier37.checkTargetFileHygienePreflight([
      '[HYGIENE_EXEMPT: has_bom.js, has_em.js]',
      '[STEP_1 | TITLE: Exempt]',
      '[OP_1.1: EDIT has_bom.js #L2-L2 | ANCHOR: "const b = 2;" | SPEC: edit]'
    ].join('\n'), tmpWs37);
    assert.strictEqual(exemptRes37.ok, true, `[HYGIENE_EXEMPT] must exempt listed files (got: ${exemptRes37.issues.join('; ')})`);

    const cmdFirewallRes = pgVerifier37.verifyBlueprintDeterministic([
      '[STEP_1 | TITLE: Unsafe CMD and parity]',
      '[OP_1.1: WRITE mcps/planning-guard/pg_extra.js | SPEC: new module]',
      '[CMD_1: node -e "read(\'private/secret.txt\')" > stray.txt]'
    ].join('\n'), tmpWs37);
    assert.strictEqual(cmdFirewallRes.ok, false);
    assert.ok(cmdFirewallRes.blockers.some(b => b.includes('CMD_FIREWALL_BLOCKED')), `Unsafe CMD must trigger CMD_FIREWALL_BLOCKED (got: ${cmdFirewallRes.blockers.join('; ')})`);
    assert.ok(cmdFirewallRes.blockers.some(b => b.includes('MANIFEST_PARITY_MISSING')), `WRITE mcps/planning-guard/pg_*.js without server.js/install.js must trigger MANIFEST_PARITY_MISSING (got: ${cmdFirewallRes.blockers.join('; ')})`);

    const unaddressedDefRes = pgVerifier37.verifyBlueprintDeterministic([
      '[STEP_1 | TITLE: Ignore open defect]',
      '[OP_1.1: EDIT mcps/demo-pkg/mod.js #L1-L2 | ANCHOR: "const x = 1;" | SPEC: edit]'
    ].join('\n'), tmpWs37, {
      openDefects: [{ id: 'DEF-99999999', status: 'OPEN', file: 'missing_bug.js', summary: 'Fix missing_bug.js crash' }]
    });
    assert.strictEqual(unaddressedDefRes.ok, false);
    assert.ok(unaddressedDefRes.blockers.some(b => b.includes('BLOCKED_BY_UNADDRESSED_OPEN_DEFECTS')), `Unaddressed open defect must block blueprint (got: ${unaddressedDefRes.blockers.join('; ')})`);

    const deleteDefRes = pgVerifier37.verifyBlueprintDeterministic([
      '[STEP_1 | TITLE: Remove stray file to close defect]',
      '[OP_1.1: DELETE stray_bug.js | SPEC: Remove stray_bug.js]'
    ].join('\n'), tmpWs37, {
      openDefects: [{ id: 'DEF-1703e1dc', status: 'OPEN', file: 'stray_bug.js', summary: 'Remove stray_bug.js debris' }]
    });
    assert.ok(!deleteDefRes.blockers.some(b => b.includes('BLOCKED_BY_UNADDRESSED_OPEN_DEFECTS')), `DELETE op must close file-scoped open defect (got: ${deleteDefRes.blockers.join('; ')})`);

    const cmdDefRes = pgVerifier37.verifyBlueprintDeterministic([
      '[STEP_1 | TITLE: Purge stray file via CMD]',
      '[CMD_1.1: node -e "console.log(\'stray_bug.js\')"]'
    ].join('\n'), tmpWs37, {
      openDefects: [{ id: 'DEF-1703e1dc', status: 'OPEN', file: 'stray_bug.js', summary: 'Remove stray_bug.js debris' }]
    });
    assert.ok(!cmdDefRes.blockers.some(b => b.includes('BLOCKED_BY_UNADDRESSED_OPEN_DEFECTS')), `CMD directive targeting defect file must close open defect (got: ${cmdDefRes.blockers.join('; ')})`);

    const cmdDoubleSlashDefRes = pgVerifier37.verifyBlueprintDeterministic([
      '[STEP_1 | TITLE: Purge nested stray file via Windows escaped CMD]',
      '[CMD_1.1: node -e "console.log(\'mcps\\\\planning-guard\\\\stray_bug.js\')"]'
    ].join('\n'), tmpWs37, {
      openDefects: [{ id: 'DEF-ac3c2739', status: 'OPEN', file: 'mcps/planning-guard/stray_bug.js', summary: 'Remove mcps/planning-guard/stray_bug.js debris' }]
    });
    assert.ok(!cmdDoubleSlashDefRes.blockers.some(b => b.includes('BLOCKED_BY_UNADDRESSED_OPEN_DEFECTS')), `CMD directive with JS-escaped double backslashes must close open defect (got: ${cmdDoubleSlashDefRes.blockers.join('; ')})`);

    const winCompWs = path.join(tmpWs37, 'win_comp_ws');
    fs.mkdirSync(path.join(winCompWs, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(winCompWs, 'mcps', 'win-pkg'), { recursive: true });
    const winHelperPath = path.join(winCompWs, 'scripts', 'helper.js');
    const winChecksumsPath = path.join(winCompWs, 'mcps', 'win-pkg', 'checksums.json');
    fs.writeFileSync(winHelperPath, 'const x = 1;\n', 'utf8');
    fs.writeFileSync(winChecksumsPath, '{"a.js":"111"}\n', 'utf8');
    const winPlanText = [
      '[ANIR_PLAN v4.2 | VER: 4.2 | PROFILE: HYDROGEN | WAVE: W1 | MODULE: win-pkg]',
      '[STEP_1 | MODEL: HYDROGEN_XHIGH | FILES: 1 | TITLE: Windows backslash companion test]',
      '[OP_1.1: EDIT scripts/helper.js #L1-L2 | ANCHOR: "const x = 1;" | SPEC: edit]',
      '[CMD_1: node -e "refreshStandaloneChecksums(\'mcps\\\\win-pkg\\\\checksums.json\')"]',
      '[VERIFY_1: node --check scripts/helper.js]'
    ].join('\n');
    const winSync = pgDb37.syncPlanToSqlite(winCompWs, {
      feature: 'Win Companion Check',
      planText: winPlanText,
      waveNum: 1
    }, { dbPath: tmpPlansDb37, viewPath: path.join(tmpStateDir37, 'win_plan_view.md') });
    assert.strictEqual(winSync.ok, true, 'syncPlanToSqlite must succeed for Windows backslash CMD companion');
    const winMicro = pgDb37.getStepMicroPayload(winCompWs, 1, { dbPath: tmpPlansDb37 });
    assert.ok(winMicro && Array.isArray(winMicro.companions) && winMicro.companions.includes('mcps/win-pkg/checksums.json'), `collectCompanionsForStep must parse Windows backslash mcps paths via CMD_CHECKSUMS (got: ${JSON.stringify(winMicro && winMicro.companions)})`);
    const winFenceStartSnap = {
      mode: 'fs',
      scanRoot: winCompWs.replace(/\\/g, '/').toLowerCase(),
      files: {
        [path.resolve(winHelperPath).replace(/\\/g, '/').toLowerCase()]: 'h0',
        [path.resolve(winChecksumsPath).replace(/\\/g, '/').toLowerCase()]: 'c0'
      }
    };
    const winFenceDoubleRes = srv37.checkStepScopeBoundaryFence(
      winCompWs,
      1,
      winFenceStartSnap,
      ['[OP_1.1: EDIT scripts/helper.js]'],
      [],
      {},
      null,
      [{ id: '1', cmd: 'node -e "fs.writeFileSync(\'mcps\\\\win-pkg\\\\checksums.json\', \'{}\')"' }]
    );
    assert.strictEqual(winFenceDoubleRes.ok, true, `checkStepScopeBoundaryFence must allow mcps/win-pkg/checksums.json via JS-escaped double backslashes (offenders: ${winFenceDoubleRes.offenders.join(', ')})`);
    const winFenceSingleRes = srv37.checkStepScopeBoundaryFence(
      winCompWs,
      1,
      winFenceStartSnap,
      ['[OP_1.1: EDIT scripts/helper.js]'],
      [],
      {},
      null,
      [{ id: '1', cmd: 'node scripts\\sync.js (mcps\\win-pkg\\checksums.json)' }]
    );
    assert.strictEqual(winFenceSingleRes.ok, true, `checkStepScopeBoundaryFence must allow mcps/win-pkg/checksums.json via Windows single backslashes (offenders: ${winFenceSingleRes.offenders.join(', ')})`);
    pgDb37.cleanupCompletedJob(winCompWs, { dbPath: tmpPlansDb37 });

    assert.strictEqual(fs.existsSync(path.join(__dirname, 'plan_view.md')), false, 'verify.js must never leave unversioned mcps/planning-guard/plan_view.md');

    // 37f. Unlock -> Mutate target + companion checksums.json -> Step Complete -> Final-wave xplan PASS triggers cleanupCompletedJob + VACUUM
    const unlock37 = srv37.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: txHydro37,
      workspace_path: tmpWs37
    });
    assert.ok(!unlock37.isError && unlock37.content[0].text.includes('[STEP_MICRO S1'), `Unlock must embed Step 1 micro-payload (got: ${unlock37.content[0].text})`);

    fs.writeFileSync(cleanTarget37, 'const x = 3;\nmodule.exports = { x };\n', 'utf8');
    fs.writeFileSync(path.join(tmpWs37, 'mcps', 'demo-pkg', 'checksums.json'), '{"mod.js":"ghi"}\n', 'utf8');
    const done37 = srv37.handleToolCall('planning_step_complete', {
      step_number: 1,
      step_summary: 'Updated demo-pkg mod.js and companion checksums.json',
      auto_verify: true,
      transcript_path: txHydro37,
      workspace_path: tmpWs37
    });
    assert.ok(!done37.isError, `Step 1 completion must pass companion scope fence (got: ${done37.content[0].text})`);

    const pass37 = srv37.handleToolCall('planning_get_status', {
      mark_xplan_verdict: 'PASS',
      transcript_path: txNeon37,
      workspace_path: tmpWs37
    });
    assert.ok(!pass37.isError && /\[SQLITE_CLEANUP: PURGED(?:_AND_VACUUMED)? \| WAL_TRUNCATED=true/.test(pass37.content[0].text), `Final-wave xplan PASS must purge SQLite cleanly (got: ${pass37.content[0].text})`);
    assert.strictEqual(srv37.countOpenDefectsInSqlite(tmpWs37), 0, 'SQLite must have 0 open defects after xplan PASS');
    const verifyCleanDb = srv37.openPlansDb(tmpPlansDb37);
    const remainingProgs = verifyCleanDb.prepare('SELECT COUNT(*) AS cnt FROM programs').get();
    const remainingSteps = verifyCleanDb.prepare('SELECT COUNT(*) AS cnt FROM steps').get();
    const remainingOps = verifyCleanDb.prepare('SELECT COUNT(*) AS cnt FROM ops').get();
    pgDb37.closePlansDb(verifyCleanDb);
    assert.strictEqual(Number(remainingProgs.cnt), 0, 'cleanupCompletedJob must delete completed workspace job rows from programs');
    assert.strictEqual(Number(remainingSteps.cnt), 0, 'FK CASCADE must remove completed steps rows');
    assert.strictEqual(Number(remainingOps.cnt), 0, 'FK CASCADE must remove completed ops rows');

    const g37Elapsed = Date.now() - g37Start;
    results.push({ name: g37Name, status: 'PASSED', elapsed: g37Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g37Name}... PASSED [OK] (${g37Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g37Elapsed = Date.now() - g37Start;
    results.push({ name: g37Name, status: 'FAILED', elapsed: g37Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g37Name}... FAILED [ERR] (${g37Elapsed}ms): ${err.message}`);
  } finally {
    if (prevPlansDbEnv === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDbEnv;
    if (prevDefectsEnv37 === undefined) delete process.env.PLANNING_GUARD_DEFECT_LEDGER;
    else process.env.PLANNING_GUARD_DEFECT_LEDGER = prevDefectsEnv37;
    try { if (fs.existsSync(tmpWs37)) fs.rmSync(tmpWs37, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(tmpStateDir37)) fs.rmSync(tmpStateDir37, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(stateFile37)) fs.unlinkSync(stateFile37); } catch (cleanupErr) { void cleanupErr; }
    try { if (manifestFile37 && fs.existsSync(manifestFile37)) fs.unlinkSync(manifestFile37); } catch (cleanupErr) { void cleanupErr; }
    try { if (waveDir37 && fs.existsSync(waveDir37)) fs.rmSync(waveDir37, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { srv37.clearWorkspaceBackups(tmpWs37); } catch (cleanupErr) { void cleanupErr; }
  }
  }

  // Gate 38 (Async): RFC-003 Wave 1 SQLite Core Weaponisation (v2 STRICT, Triggers, Stale-Slice SHA Guard, Snapshots, Collision Audit, Slice Cache, WAL Pool)
  if (shouldRunGate('1.38')) {
  total++;
  const g38Name = '1.38 RFC-003 Wave 1 SQLite Core Weaponisation (v2 STRICT, Triggers, SHA Guard, Snapshots, Audit & WAL Pool)';
  const g38Start = Date.now();
  const os38 = require('node:os');
  const crypto38 = require('node:crypto');
  const { DatabaseSync: SqliteSync38 } = require('node:sqlite');
  const srv38 = require(SERVER_PATH);
  const pgCompiler38 = require(path.join(__dirname, 'pg_compiler.js'));
  const pgDb38 = require(path.join(__dirname, 'pg_db.js'));
  const tmpWs38 = fs.mkdtempSync(path.join(os38.tmpdir(), 'pg_v400_g38_'));
  const home38 = process.env.USERPROFILE || process.env.HOME || '';
  const wsHash38 = crypto38.createHash('sha256').update(tmpWs38.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const stateFile38 = path.join(getIsolatedPgHome(home38), 'workspaces', `workspace-${wsHash38}.json`);
  const manifestFile38 = srv38.getSprintManifestPath(tmpWs38);
  const waveDir38 = srv38.getWaveManifestDir(tmpWs38);
  const prevPlansDbEnv38 = process.env.PLANNING_GUARD_PLANS_DB;
  const prevDefectsEnv38 = process.env.PLANNING_GUARD_DEFECT_LEDGER;
  const tmpStateDir38 = fs.mkdtempSync(path.join(os38.tmpdir(), 'pg_v400_g38_state_'));
  const tmpPlansDb38 = path.join(tmpStateDir38, 'plans_g38.db');
  try {
    process.env.PLANNING_GUARD_PLANS_DB = tmpPlansDb38;
    process.env.PLANNING_GUARD_DEFECT_LEDGER = path.join(tmpStateDir38, 'defect_ledger_38.jsonl');

    // (a) PRAGMA user_version=2 on fresh DB + live migration from simulated v0 DB
    const freshDb38 = pgDb38.openPlansDb(tmpPlansDb38);
    assert.ok(freshDb38, 'Fresh v3 plans.db must open');
    const verFresh38 = freshDb38.prepare('PRAGMA user_version').get();
    assert.strictEqual(Number(verFresh38 && verFresh38.user_version), pgDb38.PLANS_DB_SCHEMA_VERSION, `Fresh plans.db must set PRAGMA user_version=${pgDb38.PLANS_DB_SCHEMA_VERSION}`);

    // (b) STRICT & CHECK constraint rejection
    assert.throws(() => {
      freshDb38.prepare("INSERT INTO programs (program_id, workspace_hash, workspace_root, feature, executor_profile, created_at, updated_at) VALUES ('p_bad', 'h_bad', 'w_bad', 'feat', 'invalid_prof', '2026-01-01', '2026-01-01')").run();
    }, /CHECK constraint/i, 'CHECK constraint must reject invalid executor_profile');
    assert.throws(() => {
      freshDb38.prepare("INSERT INTO programs (program_id, workspace_hash, workspace_root, feature, active_wave, created_at, updated_at) VALUES ('p_strict', 'h_strict', 'w_strict', 'feat', 'not_an_int', '2026-01-01', '2026-01-01')").run();
    }, /cannot store TEXT value in INTEGER column/i, 'STRICT table must reject TEXT value in INTEGER column');
    pgDb38.closePlansDb(freshDb38);

    // Simulated v0 DB migration
    const v0DbPath38 = path.join(tmpStateDir38, 'legacy_v0.db');
    const rawV0 = new SqliteSync38(v0DbPath38);
    rawV0.exec(`
      CREATE TABLE programs (program_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL UNIQUE, workspace_root TEXT NOT NULL, feature TEXT NOT NULL, plan_path TEXT, plan_view_path TEXT, plan_nonce TEXT, plan_version TEXT DEFAULT '4.2', executor_profile TEXT DEFAULT 'hydrogen', working_tree_hash TEXT, workflow_phase TEXT DEFAULT 'PLAN_LOCKED', active_wave INTEGER DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE waves (wave_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, wave_num INTEGER NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING', remediation_pass_count INTEGER NOT NULL DEFAULT 0, plan_path TEXT, plan_nonce TEXT, conversation_id TEXT, updated_at TEXT NOT NULL);
      CREATE TABLE steps (step_id TEXT PRIMARY KEY, wave_id TEXT NOT NULL, program_id TEXT NOT NULL, step_num INTEGER NOT NULL, title TEXT NOT NULL, model_tier TEXT NOT NULL DEFAULT 'HYDROGEN_HIGH', status TEXT NOT NULL DEFAULT 'PENDING', verify_cmd TEXT, fast_verify_cmd TEXT, contract_text TEXT, assert_text TEXT, probe_text TEXT, hygiene_text TEXT, sweep_text TEXT, complete_flags_json TEXT, summary TEXT, completed_at TEXT);
      CREATE TABLE ops (op_id TEXT PRIMARY KEY, step_id TEXT NOT NULL, program_id TEXT NOT NULL, op_code TEXT NOT NULL, verb TEXT NOT NULL, target_file TEXT NOT NULL, start_line INTEGER, end_line INTEGER, anchor_text TEXT, spec_text TEXT, status TEXT NOT NULL DEFAULT 'PENDING');
      CREATE TABLE step_companions (companion_id TEXT PRIMARY KEY, step_id TEXT NOT NULL, program_id TEXT NOT NULL, companion_file TEXT NOT NULL, companion_kind TEXT NOT NULL DEFAULT 'AUTO', source_file TEXT);
      CREATE TABLE defects (defect_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, workspace_hash TEXT NOT NULL, severity TEXT NOT NULL DEFAULT 'P1', status TEXT NOT NULL DEFAULT 'OPEN', wave_num INTEGER, step_num INTEGER, target_file TEXT, summary TEXT NOT NULL, source TEXT DEFAULT 'planning-guard', remediation_op_id TEXT, resolution TEXT, created_at TEXT NOT NULL, resolved_at TEXT);
      CREATE TABLE receipts (receipt_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, step_id TEXT, step_num INTEGER NOT NULL, status TEXT NOT NULL, command TEXT, passed_count INTEGER DEFAULT 0, failed_count INTEGER DEFAULT 0, working_tree_hash TEXT, receipt_sig TEXT, created_at TEXT NOT NULL);
      INSERT INTO programs (program_id, workspace_hash, workspace_root, feature, created_at, updated_at) VALUES ('PRG-v0', 'v0hash', '/tmp/v0', 'Legacy V0', '2026-01-01', '2026-01-01');
      PRAGMA user_version = 0;
    `);
    rawV0.close();
    const migratedDb38 = pgDb38.openPlansDb(v0DbPath38);
    assert.strictEqual(Number(migratedDb38.prepare('PRAGMA user_version').get().user_version), pgDb38.PLANS_DB_SCHEMA_VERSION, `Migrated v0 DB must upgrade to user_version=${pgDb38.PLANS_DB_SCHEMA_VERSION}`);
    const stepCols38 = migratedDb38.prepare('PRAGMA table_info(steps)').all().map(c => c.name);
    const opCols38 = migratedDb38.prepare('PRAGMA table_info(ops)').all().map(c => c.name);
    assert.ok(stepCols38.includes('require_receipt') && stepCols38.includes('tree_hash_after'), 'Migrated v0 DB must gain steps.require_receipt and steps.tree_hash_after');
    assert.ok(opCols38.includes('expected_sha256') && opCols38.includes('patch_blob_hash'), 'Migrated v0 DB must gain ops.expected_sha256 and ops.patch_blob_hash');
    const v0Survived = migratedDb38.prepare("SELECT feature FROM programs WHERE program_id = 'PRG-v0'").get();
    assert.strictEqual(v0Survived && v0Survived.feature, 'Legacy V0', 'Migrated v0 DB must preserve existing rows');
    pgDb38.closePlansDb(migratedDb38);

    // (c) Kernel triggers: trg_step_require_receipt, trg_wave_zero_nit_xplan, trg_receipts_immutable
    const trigFile38 = path.join(tmpWs38, 'src', 'trig.js');
    fs.mkdirSync(path.dirname(trigFile38), { recursive: true });
    fs.writeFileSync(trigFile38, 'const v = 1;\n', 'utf8');
    const trigPlan38 = [
      '[ANIR_PLAN v4.2 | VER: 4.2 | PROFILE: HYDROGEN | WAVE: W1]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Kernel trigger check]',
      '[OP_1.1: EDIT src/trig.js #L1-L1 | ANCHOR: "const v = 1;" | SPEC: bump v | SHA:abcdef123456]',
      '[CONTRACT_1: preserve exact export contract]',
      '[ASSERT_1: assert v === 2]',
      '[HYGIENE_1: file=src/trig.js | BOM=0 | !EMDASH | !NONASCII]',
      '[VERIFY_1: node -c src/trig.js]',
      '[COMPLETE_1: auto_verify: true | require_verified_receipt: true]'
    ].join('\n');
    const syncTrig38 = pgDb38.syncPlanToSqlite(tmpWs38, {
      feature: 'Kernel Triggers',
      planText: trigPlan38,
      waveNum: 1
    }, { dbPath: tmpPlansDb38, viewPath: path.join(tmpStateDir38, 'trig_view.md') });
    assert.strictEqual(syncTrig38.ok, true, 'syncPlanToSqlite must succeed for trigger test');

    assert.throws(() => {
      pgDb38.markStepStatusInSqlite(tmpWs38, 1, 'COMPLETED', { summary: 'No receipt' }, { dbPath: tmpPlansDb38 });
    }, /ERR_KERNEL_RECEIPT_REQUIRED/, 'trg_step_require_receipt must block COMPLETED without VERIFIED_PASS receipt');

    const recOk38 = pgDb38.recordReceiptInSqlite(tmpWs38, {
      step_num: 1,
      status: 'VERIFIED_PASS',
      command: 'node -c src/trig.js',
      passed_count: 1,
      failed_count: 0,
      working_tree_hash: 'tree38a',
      receipt_sig: 'sig38a'
    }, { dbPath: tmpPlansDb38 });
    assert.strictEqual(recOk38.ok, true, 'recordReceiptInSqlite must succeed');

    const stepDone38 = pgDb38.markStepStatusInSqlite(tmpWs38, 1, 'COMPLETED', {
      summary: 'Receipt recorded first',
      tree_hash_after: 'tree38a'
    }, { dbPath: tmpPlansDb38 });
    assert.strictEqual(stepDone38.updated, 1, 'markStepStatusInSqlite must succeed after VERIFIED_PASS receipt');

    const immutDb38 = pgDb38.openPlansDb(tmpPlansDb38);
    assert.throws(() => {
      immutDb38.prepare("UPDATE receipts SET status = 'FAIL' WHERE receipt_id = ?").run(recOk38.receiptId);
    }, /ERR_KERNEL_RECEIPTS_IMMUTABLE/, 'trg_receipts_immutable must block UPDATE on receipts');
    assert.throws(() => {
      immutDb38.prepare('DELETE FROM receipts WHERE receipt_id = ?').run(recOk38.receiptId);
    }, /ERR_KERNEL_RECEIPTS_IMMUTABLE/, 'trg_receipts_no_delete must block direct DELETE on receipts');
    pgDb38.closePlansDb(immutDb38);

    pgDb38.syncDefectsToSqlite(tmpWs38, [{ id: 'DEF-38000001', severity: 'P1', wave_num: 1, summary: 'Open defect blocks xplan' }], { dbPath: tmpPlansDb38 });
    assert.throws(() => {
      pgDb38.markWaveStatusInSqlite(tmpWs38, 1, 'XPLAN_PASSED', { dbPath: tmpPlansDb38 });
    }, /ERR_KERNEL_OPEN_DEFECTS/, 'trg_wave_zero_nit_xplan must block XPLAN_PASSED while OPEN defects exist');
    pgDb38.syncDefectsToSqlite(tmpWs38, [], { resolveId: 'DEF-38000001', resolution: 'FIXED', dbPath: tmpPlansDb38 });
    const wavePass38 = pgDb38.markWaveStatusInSqlite(tmpWs38, 1, 'XPLAN_PASSED', { dbPath: tmpPlansDb38 });
    assert.strictEqual(wavePass38.updated, 1, 'markWaveStatusInSqlite must succeed after defects resolved');

    // (d) ERR_STALE_SLICE_SHA atomic abort on drifted disk slice
    const shaA38 = path.join(tmpWs38, 'src', 'sha_a.js');
    const shaB38 = path.join(tmpWs38, 'src', 'sha_b.js');
    fs.writeFileSync(shaA38, 'const a = 1;\nmodule.exports = { a };\n', 'utf8');
    fs.writeFileSync(shaB38, 'const b = 1;\nmodule.exports = { b };\n', 'utf8');
    const shaPlanText38 = [
      '[ANIR_PLAN v4.2 | VER: 4.2 | PROFILE: HYDROGEN]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Multi-patch SHA guard]',
      '[OP_1.1: EDIT src/sha_a.js #L1-L1 | ANCHOR: "const a = 1;" | SPEC: bump a]',
      'TARGET_START: `const a = 1;`',
      'TARGET_END: `const a = 1;`',
      '<<<REPLACE',
      'const a = 2;',
      'REPLACE>>>',
      '[OP_1.2: EDIT src/sha_b.js #L1-L1 | ANCHOR: "const b = 1;" | SPEC: bump b]',
      'TARGET_START: `const b = 1;`',
      'TARGET_END: `const b = 1;`',
      '<<<REPLACE',
      'const b = 2;',
      'REPLACE>>>'
    ].join('\n');
    const compSha38 = pgCompiler38.compilePlanToAnir(shaPlanText38, tmpWs38, new Set(), { profile: 'hydrogen' });
    assert.strictEqual((compSha38.anchorErrors || []).length, 0, `compilePlanToAnir must succeed (got: ${(compSha38.anchorErrors || []).join('; ')})`);
    assert.strictEqual(compSha38.patches.length, 2, 'Expected 2 compiled patches');
    assert.ok(/^[a-f0-9]{12}$/.test(compSha38.patches[0].expectedSha256), 'Compiled patch must attach 12-char expectedSha256');
    // Drift file B on disk after compile
    fs.writeFileSync(shaB38, 'const b = 999;\nmodule.exports = { b };\n', 'utf8');
    const applyDrift38 = pgCompiler38.applyCompiledPatches(compSha38.patches, tmpWs38, 1);
    assert.strictEqual(applyDrift38.ok, false, 'Drifted slice must fail applyCompiledPatches');
    assert.ok(String(applyDrift38.error).includes('ERR_STALE_SLICE_SHA'), `Expected ERR_STALE_SLICE_SHA (got: ${applyDrift38.error})`);
    assert.strictEqual(fs.readFileSync(shaA38, 'utf8'), 'const a = 1;\nmodule.exports = { a };\n', 'Atomic abort must leave file A completely unmutated on disk');

    // (e) captureStepSnapshotsToSqlite + restoreStepSnapshotsFromSqlite restores exact CRLF/BOM bytes & unlinks newly created files across DB reopen
    const bomCrlfPath38 = path.join(tmpWs38, 'src', 'crlf_bom.js');
    const createdTempPath38 = path.join(tmpWs38, 'src', 'created_by_step.js');
    const origBytes38 = Buffer.from('\uFEFFconst lineOne = 1;\r\nconst lineTwo = 2;\r\n', 'utf8');
    fs.writeFileSync(bomCrlfPath38, origBytes38);
    if (fs.existsSync(createdTempPath38)) fs.unlinkSync(createdTempPath38);
    const capRes38 = pgDb38.captureStepSnapshotsToSqlite(tmpWs38, 2, ['src/crlf_bom.js', 'src/created_by_step.js'], { dbPath: tmpPlansDb38 });
    assert.strictEqual(capRes38.ok, true, 'captureStepSnapshotsToSqlite must succeed');
    assert.strictEqual(capRes38.existedCount, 1, 'Expected 1 existing snapshot');
    assert.strictEqual(capRes38.missingCount, 1, 'Expected 1 missing pre-create snapshot');
    // Mutate existing file (strip BOM & CRLF) and create new file
    fs.writeFileSync(bomCrlfPath38, 'const lineOne = 99;\nconst lineTwo = 100;\n', 'utf8');
    fs.writeFileSync(createdTempPath38, 'module.exports = { temp: true };\n', 'utf8');
    const rbRes38 = pgDb38.restoreStepSnapshotsFromSqlite(tmpWs38, 2, { dbPath: tmpPlansDb38 });
    assert.strictEqual(rbRes38.ok && rbRes38.hasSnapshots, true, 'restoreStepSnapshotsFromSqlite must restore from SQLite across DB reopen');
    assert.strictEqual(Buffer.compare(fs.readFileSync(bomCrlfPath38), origBytes38), 0, 'Restored bytes must match original BOM+CRLF Buffer bit-for-bit');
    assert.strictEqual(fs.existsSync(createdTempPath38), false, 'Pre-snapshot missing file must be unlinked on rollback');

    // (f) auditPlanCollisionsInSqlite catches line overlap & >3 file-cap breaches
    const collPlan38 = [
      '[ANIR_PLAN v4.2 | VER: 4.2 | PROFILE: HYDROGEN | WAVE: W1]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Overlapping lines and >3 files]',
      '[OP_1.1: EDIT src/sha_a.js #L10-L25 | ANCHOR: "a" | SPEC: first]',
      '[OP_1.2: EDIT src/sha_a.js #L20-L35 | ANCHOR: "a" | SPEC: overlap]',
      '[OP_1.3: EDIT src/f2.js #L1-L2 | ANCHOR: "f2" | SPEC: f2]',
      '[OP_1.4: EDIT src/f3.js #L1-L2 | ANCHOR: "f3" | SPEC: f3]',
      '[OP_1.5: EDIT src/f4.js #L1-L2 | ANCHOR: "f4" | SPEC: f4]'
    ].join('\n');
    pgDb38.syncPlanToSqlite(tmpWs38, { feature: 'Collision Audit', planText: collPlan38, waveNum: 1 }, { dbPath: tmpPlansDb38, viewPath: path.join(tmpStateDir38, 'coll_view.md') });
    const auditFail38 = pgDb38.auditPlanCollisionsInSqlite(tmpWs38, { dbPath: tmpPlansDb38 });
    assert.strictEqual(auditFail38.ok, false, 'auditPlanCollisionsInSqlite must detect overlap and >3 file-cap breach');
    assert.ok(auditFail38.overlaps.length >= 1, `Expected >=1 line overlap (got ${auditFail38.overlaps.length})`);
    assert.ok(auditFail38.fileCapBreaches.length >= 1, `Expected >=1 file-cap breach (got ${auditFail38.fileCapBreaches.length})`);

    // (g) Untruncated micro-payload sections + persistent slice_cache across DB reopen
    const microPlan38 = [
      '[ANIR_PLAN v4.2 | VER: 4.2 | PROFILE: HYDROGEN | WAVE: W1]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Micro and slice cache check]',
      '[OP_1.1: EDIT src/sha_a.js #L1-L2 | ANCHOR: "const a = 1;" | SPEC: edit a | SHA:112233445566]',
      '[CONTRACT_1: Keep sha_a contract intact with zero side effects]',
      '[ASSERT_1: file=src/sha_a.js | contains=module.exports]',
      '[HYGIENE_1: file=src/sha_a.js | BOM=0 | !EMDASH | !NONASCII]',
      '[VERIFY_1: node -c src/sha_a.js]'
    ].join('\n');
    pgDb38.syncPlanToSqlite(tmpWs38, {
      feature: 'Micro and Cache',
      planText: microPlan38,
      waveNum: 1,
      compiled_patches: compSha38.patches
    }, { dbPath: tmpPlansDb38, viewPath: path.join(tmpStateDir38, 'micro_view.md') });
    const micro38 = pgDb38.getStepMicroPayload(tmpWs38, 1, { dbPath: tmpPlansDb38 });
    assert.ok(micro38.anirText.includes('[CONTRACT: Keep sha_a contract intact with zero side effects]'), 'Micro-payload must emit untruncated CONTRACT');
    assert.ok(micro38.anirText.includes('[ASSERT: file=src/sha_a.js | contains=module.exports]'), 'Micro-payload must emit untruncated ASSERT');
    assert.ok(micro38.anirText.includes('[HYGIENE: file=src/sha_a.js | BOM=0 | !EMDASH | !NONASCII]'), 'Micro-payload must emit untruncated HYGIENE');
    assert.ok(micro38.anirText.includes('[SHA_GUARDS: OP_1.1:src/sha_a.js=112233445566]'), 'Micro-payload must emit SHA_GUARDS');

    const adapter38 = {
      has: (k) => pgDb38.hasSliceInCache(tmpWs38, k, { dbPath: tmpPlansDb38 }),
      add: (m) => pgDb38.recordSliceInCache(tmpWs38, m, { dbPath: tmpPlansDb38 })
    };
    const firstLoad38 = pgCompiler38.preLoadDiskTargets(
      ['[ANCHOR: src/sha_a.js | "const a = 1;"]'],
      tmpWs38,
      'hydrogen',
      { sliceCacheAdapter: adapter38 }
    );
    assert.ok(firstLoad38.includes('[TARGET_SLICE: src/sha_a.js'), 'First preLoadDiskTargets must emit full TARGET_SLICE');
    // Second call with fresh in-memory state (no sentSliceHashes Set) relies purely on reopened SQLite slice_cache
    const secondLoad38 = pgCompiler38.preLoadDiskTargets(
      ['[ANCHOR: src/sha_a.js | "const a = 1;"]'],
      tmpWs38,
      'hydrogen',
      { sliceCacheAdapter: adapter38 }
    );
    assert.ok(secondLoad38.includes('[SLICE_CACHED: src/sha_a.js'), 'Persistent SQLite slice_cache must emit SLICE_CACHED across DB reopen');

    pgDb38.cleanupCompletedJob(tmpWs38, { dbPath: tmpPlansDb38 });

    // (h) closeAllPlansDbs releases pooled WAL handles cleanly with zero Windows EBUSY
    const pooledDir38 = fs.mkdtempSync(path.join(os38.tmpdir(), 'pg_v400_g38_pool_'));
    const pooledDbPath38 = path.join(pooledDir38, 'pooled_g38.db');
    const pooledDbA = pgDb38.openPlansDb({ dbPath: pooledDbPath38, pooled: true });
    const pooledDbB = pgDb38.openPlansDb({ dbPath: pooledDbPath38, pooled: true });
    assert.strictEqual(pooledDbA, pooledDbB, 'Pooled openPlansDb must reuse identical handle');
    pgDb38.closePlansDb(pooledDbA);
    const closedCnt38 = pgDb38.closeAllPlansDbs();
    assert.ok(closedCnt38 >= 1, `closeAllPlansDbs must close pooled handles (closed=${closedCnt38})`);
    fs.rmSync(pooledDir38, { recursive: true, force: true });
    assert.strictEqual(fs.existsSync(pooledDir38), false, 'Pooled directory must unlink cleanly without Windows EBUSY after closeAllPlansDbs');

    // (i) DEF-e5f40c48 + BS_01: Pre-remediation v2 self-heal migration + cross-wave op_snapshots isolation
    const legacyV2Path38 = path.join(tmpStateDir38, 'legacy_v2_pre_rem.db');
    const rawV2Pre = new SqliteSync38(legacyV2Path38);
    rawV2Pre.exec(`
      CREATE TABLE programs (program_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL UNIQUE, workspace_root TEXT NOT NULL, feature TEXT NOT NULL, plan_path TEXT, plan_view_path TEXT, plan_nonce TEXT, plan_version TEXT DEFAULT '4.2', executor_profile TEXT DEFAULT 'hydrogen', working_tree_hash TEXT, workflow_phase TEXT DEFAULT 'PLAN_LOCKED', active_wave INTEGER DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
      CREATE TABLE waves (wave_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, wave_num INTEGER NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING', remediation_pass_count INTEGER NOT NULL DEFAULT 0, plan_path TEXT, plan_nonce TEXT, conversation_id TEXT, updated_at TEXT NOT NULL, UNIQUE(program_id, wave_num)) STRICT;
      CREATE TABLE steps (step_id TEXT PRIMARY KEY, wave_id TEXT NOT NULL, program_id TEXT NOT NULL, step_num INTEGER NOT NULL, title TEXT NOT NULL, model_tier TEXT NOT NULL DEFAULT 'HYDROGEN_HIGH', status TEXT NOT NULL DEFAULT 'PENDING', require_receipt INTEGER NOT NULL DEFAULT 0, tree_hash_after TEXT, verify_cmd TEXT, fast_verify_cmd TEXT, contract_text TEXT, assert_text TEXT, probe_text TEXT, hygiene_text TEXT, sweep_text TEXT, complete_flags_json TEXT, summary TEXT, completed_at TEXT, UNIQUE(wave_id, step_num)) STRICT;
      CREATE TABLE receipts (receipt_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, step_id TEXT, step_num INTEGER NOT NULL, status TEXT NOT NULL, command TEXT, passed_count INTEGER DEFAULT 0, failed_count INTEGER DEFAULT 0, working_tree_hash TEXT, receipt_sig TEXT, created_at TEXT NOT NULL) STRICT;
      CREATE TABLE ir_blobs (blob_hash TEXT PRIMARY KEY, encoding TEXT NOT NULL DEFAULT 'zlib', raw_bytes INTEGER NOT NULL, payload BLOB NOT NULL, created_at TEXT NOT NULL) STRICT;
      CREATE TABLE op_snapshots (snapshot_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, step_id TEXT, step_num INTEGER NOT NULL, target_file TEXT NOT NULL, existed INTEGER NOT NULL DEFAULT 1, content_sha256 TEXT, blob_hash TEXT REFERENCES ir_blobs(blob_hash) ON DELETE SET NULL, captured_at TEXT NOT NULL, UNIQUE(program_id, step_num, target_file)) STRICT;
      INSERT INTO programs (program_id, workspace_hash, workspace_root, feature, created_at, updated_at) VALUES ('PRG-v2pre', 'v2prehash', '/tmp/v2pre', 'Pre-Rem V2', '2026-01-01', '2026-01-01');
      INSERT INTO ir_blobs (blob_hash, encoding, raw_bytes, payload, created_at) VALUES ('abc', 'raw', 3, X'616263', '2026-01-01');
      INSERT INTO op_snapshots (snapshot_id, program_id, step_id, step_num, target_file, existed, content_sha256, blob_hash, captured_at) VALUES ('SNP-pre1', 'PRG-v2pre', NULL, 1, 'src/pre.js', 1, 'abc', 'abc', '2026-01-01');
      CREATE TRIGGER trg_step_require_receipt BEFORE UPDATE OF status ON steps FOR EACH ROW WHEN NEW.status = 'COMPLETED' AND OLD.require_receipt = 1 AND NOT EXISTS (SELECT 1 FROM receipts r WHERE (r.step_id = NEW.step_id OR r.step_num = NEW.step_num) AND r.program_id = NEW.program_id AND r.status = 'VERIFIED_PASS') BEGIN SELECT RAISE(ABORT, 'ERR_KERNEL_RECEIPT_REQUIRED'); END;
      PRAGMA user_version = 2;
    `);
    rawV2Pre.close();
    const healedV2Db = pgDb38.openPlansDb(legacyV2Path38);
    const healedSnapCols = healedV2Db.prepare('PRAGMA table_info(op_snapshots)').all().map(c => c.name);
    assert.ok(healedSnapCols.includes('wave_num'), 'Self-heal must migrate pre-remediation v2 op_snapshots to include wave_num');
    const healedSnapRow = healedV2Db.prepare("SELECT wave_num, target_file FROM op_snapshots WHERE snapshot_id = 'SNP-pre1'").get();
    assert.strictEqual(Number(healedSnapRow && healedSnapRow.wave_num), 1, 'Self-healed v2 snapshot row must default wave_num to 1');
    const healedTrigRow = healedV2Db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'trg_step_require_receipt'").get();
    assert.ok(healedTrigRow && healedTrigRow.sql.includes('r.step_id = NEW.step_id') && !healedTrigRow.sql.includes('r.step_num = NEW.step_num'), 'Self-heal must replace OR r.step_num bypass in trg_step_require_receipt');
    pgDb38.closePlansDb(healedV2Db);

    const isoPath38 = path.join(tmpWs38, 'src', 'iso_w.js');
    fs.writeFileSync(isoPath38, '// wave1-orig\n', 'utf8');
    const isoW1Plan = [
      '[ANIR_PLAN v4.2 | VER: 4.2 | PROFILE: HYDROGEN | WAVE: W1]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Wave 1 edit]',
      '[OP_1.1: EDIT src/iso_w.js #L1-L1 | ANCHOR: "// wave1-orig" | SPEC: w1 edit]',
      '[COMPLETE_1: auto_verify: true | require_verified_receipt: true]',
      '[VERIFY_1: node -c src/iso_w.js]'
    ].join('\n');
    pgDb38.syncPlanToSqlite(tmpWs38, { feature: 'DEF-e5f40c48 W1', planText: isoW1Plan, waveNum: 1 }, { dbPath: tmpPlansDb38, viewPath: path.join(tmpStateDir38, 'iso_w1_view.md') });
    pgDb38.captureStepSnapshotsToSqlite(tmpWs38, 1, ['src/iso_w.js'], { dbPath: tmpPlansDb38, waveNum: 1 });
    fs.writeFileSync(isoPath38, '// wave1-done\n', 'utf8');
    const isoW2Plan = [
      '[ANIR_PLAN v4.2 | VER: 4.2 | PROFILE: HYDROGEN | WAVE: W2]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Wave 2 edit]',
      '[OP_1.1: EDIT src/iso_w.js #L1-L1 | ANCHOR: "// wave1-done" | SPEC: w2 edit]',
      '[COMPLETE_1: auto_verify: true | require_verified_receipt: true]',
      '[VERIFY_1: node -c src/iso_w.js]'
    ].join('\n');
    pgDb38.syncPlanToSqlite(tmpWs38, { feature: 'DEF-e5f40c48 W2', planText: isoW2Plan, waveNum: 2 }, { dbPath: tmpPlansDb38, viewPath: path.join(tmpStateDir38, 'iso_w2_view.md') });
    pgDb38.captureStepSnapshotsToSqlite(tmpWs38, 1, ['src/iso_w.js'], { dbPath: tmpPlansDb38, waveNum: 2 });
    fs.writeFileSync(isoPath38, '// wave2-dirty\n', 'utf8');
    const isoRbW2 = pgDb38.restoreStepSnapshotsFromSqlite(tmpWs38, 1, { dbPath: tmpPlansDb38, waveNum: 2 });
    assert.strictEqual(isoRbW2.ok && isoRbW2.hasSnapshots, true, 'Wave 2 Step 1 rollback must find Wave 2 snapshot');
    assert.strictEqual(fs.readFileSync(isoPath38, 'utf8'), '// wave1-done\n', 'DEF-e5f40c48: Wave 2 Step 1 rollback must preserve Wave 1 edits');
    const snapVerifyDb = pgDb38.openPlansDb(tmpPlansDb38);
    const snapWaveRows = snapVerifyDb.prepare("SELECT wave_num FROM op_snapshots WHERE target_file = 'src/iso_w.js' ORDER BY wave_num ASC").all();
    pgDb38.closePlansDb(snapVerifyDb);
    assert.deepStrictEqual(snapWaveRows.map(r => Number(r.wave_num)), [1, 2], 'op_snapshots must retain distinct wave_num=1 and wave_num=2 rows');

    // (j) DEF-f61ab04d: Cross-wave and post-replan trg_step_require_receipt enforcement
    const recW1S1 = pgDb38.recordReceiptInSqlite(tmpWs38, {
      step_num: 1,
      status: 'VERIFIED_PASS',
      command: 'node -c src/iso_w.js',
      passed_count: 1,
      failed_count: 0,
      working_tree_hash: 'w1hash',
      receipt_sig: 'sig_w1_s1'
    }, { dbPath: tmpPlansDb38, waveNum: 1 });
    assert.strictEqual(recW1S1.ok, true);
    const w1Done = pgDb38.markStepStatusInSqlite(tmpWs38, 1, 'COMPLETED', { summary: 'W1 S1 pass' }, { dbPath: tmpPlansDb38, waveNum: 1 });
    assert.strictEqual(w1Done.updated, 1, 'Wave 1 Step 1 must complete with Wave 1 receipt');
    assert.throws(() => {
      pgDb38.markStepStatusInSqlite(tmpWs38, 1, 'COMPLETED', { summary: 'Cross-wave bypass' }, { dbPath: tmpPlansDb38, waveNum: 2 });
    }, /ERR_KERNEL_RECEIPT_REQUIRED/, 'DEF-f61ab04d: Wave 1 Step 1 receipt must NOT authorise Wave 2 Step 1 completion');
    pgDb38.recordReceiptInSqlite(tmpWs38, {
      step_num: 1,
      status: 'VERIFIED_PASS',
      command: 'node -c src/iso_w.js',
      passed_count: 1,
      failed_count: 0,
      working_tree_hash: 'w2hash',
      receipt_sig: 'sig_w2_s1'
    }, { dbPath: tmpPlansDb38, waveNum: 2 });
    const w2Done = pgDb38.markStepStatusInSqlite(tmpWs38, 1, 'COMPLETED', { summary: 'W2 S1 pass' }, { dbPath: tmpPlansDb38, waveNum: 2 });
    assert.strictEqual(w2Done.updated, 1);
    // Replan Wave 2: DELETE steps sets previous Wave 2 receipt step_id=NULL while keeping step_num=1
    pgDb38.syncPlanToSqlite(tmpWs38, { feature: 'DEF-f61ab04d W2 Replan', planText: isoW2Plan, waveNum: 2, workflow_phase: 'CCPLAN_PASSED' }, { dbPath: tmpPlansDb38, viewPath: path.join(tmpStateDir38, 'iso_w2_replan.md') });
    assert.throws(() => {
      pgDb38.markStepStatusInSqlite(tmpWs38, 1, 'COMPLETED', { summary: 'Post-replan stale receipt bypass' }, { dbPath: tmpPlansDb38, waveNum: 2 });
    }, /ERR_KERNEL_RECEIPT_REQUIRED/, 'DEF-f61ab04d: Post-replan orphaned step_num=1 receipt must NOT satisfy trg_step_require_receipt');

    // (k) DEF-089a78e2 & DEF-43a19936: Re-syncing XPLAN_PASSED wave with OPEN defect + xplan FAIL marks SQLite REMEDIATING
    pgDb38.cleanupCompletedJob(tmpWs38, { dbPath: tmpPlansDb38 });
    const remFile38 = path.join(tmpWs38, 'src', 'rem38.js');
    fs.writeFileSync(remFile38, 'const r = 1;\nmodule.exports = { r };\n', 'utf8');
    const txNeon38 = path.join(tmpWs38, 'tx_neon38.jsonl');
    const txHydro38 = path.join(tmpWs38, 'tx_hydro38.jsonl');
    writeAgedTxSync(txNeon38, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).\ncplan' }) + '\n', 'utf8');
    writeAgedTxSync(txHydro38, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh).' }) + '\n', 'utf8');
    const plan38Path = path.join(tmpWs38, 'plan38.md');
    const plan38Text = [
      '[GROUNDING: VERIFIED]',
      '[ANIR_PLAN v4.2 | VER: 4.2 | PROFILE: HYDROGEN | WAVE: W1]',
      '[WAVE_PROGRAM: W1: Remediate SQLite Core | W2: Follow-on Wave]',
      '[BLIND_SPOTS: BS_01: test xplan FAIL and XPLAN_PASSED re-sync]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1 | TITLE: Update rem38]',
      '[OP_1.1: EDIT src/rem38.js #L1-L2 | ANCHOR: "const r = 1;" | SPEC: fix DEF-b39b41cd cleanly | SHA:deadbeef1234]',
      '[HYGIENE_1: file=src/rem38.js | BOM=0 | !EMDASH | !NONASCII]',
      '[VERIFY_1: node -c src/rem38.js]',
      '[COMPLETE_1: auto_verify: true | require_verified_receipt: true]'
    ].join('\n');
    fs.writeFileSync(plan38Path, plan38Text, 'utf8');

    const cplan38A = srv38.handleToolCall('planning_cplan', {
      feature: 'Gate 38 Remediation Parity',
      plan_path: plan38Path,
      transcript_path: txNeon38,
      workspace_path: tmpWs38,
      conversation_id: 'conv-g38-a'
    });
    assert.ok(!cplan38A.isError && cplan38A.content[0].text.includes('[SQLITE_PLAN: SYNCED'), `cplan38A must succeed (got: ${cplan38A.content[0].text})`);
    const app38A = srv38.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: txHydro38,
      workspace_path: tmpWs38,
      conversation_id: 'conv-g38-a'
    });
    assert.ok(!app38A.isError && app38A.content[0].text.includes('[TARGET_SLICE: src/rem38.js'), `First approve must emit full TARGET_SLICE (got: ${app38A.content[0].text})`);
    fs.writeFileSync(remFile38, 'const r = 2;\nmodule.exports = { r };\n', 'utf8');
    const comp38A = srv38.handleToolCall('planning_step_complete', {
      step_number: 1,
      step_summary: 'Updated rem38',
      auto_verify: true,
      require_verified_receipt: true,
      verify_cmd: 'node -c src/rem38.js',
      transcript_path: txHydro38,
      workspace_path: tmpWs38
    });
    assert.ok(!comp38A.isError, `Step 1 complete must pass (got: ${comp38A.content[0].text})`);

    const xplanFail38 = srv38.handleToolCall('planning_get_status', {
      mark_xplan_verdict: 'FAIL',
      defects_observed: ['[P1] DEF-089a78e2 open defect in src/rem38.js'],
      transcript_path: txNeon38,
      workspace_path: tmpWs38
    });
    assert.ok(!xplanFail38.isError, 'xplan FAIL must succeed');
    const checkDb38k = pgDb38.openPlansDb(tmpPlansDb38);
    const waveRowAfterFail = checkDb38k.prepare('SELECT status, remediation_pass_count FROM waves WHERE wave_num = 1').get();
    pgDb38.closePlansDb(checkDb38k);
    assert.strictEqual(waveRowAfterFail && waveRowAfterFail.status, 'REMEDIATING', 'DEF-43a19936: xplan FAIL must mark SQLite waves.status = REMEDIATING');
    assert.ok(Number(waveRowAfterFail && waveRowAfterFail.remediation_pass_count) >= 1, 'DEF-43a19936: xplan FAIL must increment SQLite remediation_pass_count');

    const xplanPass38 = srv38.handleToolCall('planning_get_status', {
      mark_xplan_verdict: 'PASS',
      wave_num: 1,
      transcript_path: txNeon38,
      workspace_path: tmpWs38
    });
    assert.ok(!xplanPass38.isError && xplanPass38.content[0].text.includes('XPLAN_PASSED'), 'xplan PASS must succeed');

    // Explicitly verify DEF-089a78e2: even if SQLite wave is currently XPLAN_PASSED and an OPEN defect exists, syncPlanToSqlite must NOT fail trg_wave_zero_nit_xplan
    pgDb38.syncDefectsToSqlite(tmpWs38, [{ id: 'DEF-089a78e2', severity: 'P1', wave_num: 1, target_file: 'src/rem38.js', summary: 'Open defect during XPLAN_PASSED re-sync' }], { dbPath: tmpPlansDb38 });
    const resyncXplanPassed = pgDb38.syncPlanToSqlite(tmpWs38, {
      active_feature: 'DEF-089a78e2 Fresh Plan Sync',
      workflow_phase: 'CCPLAN_PASSED',
      plan_nonce: 'nonce-resync-38',
      plan: { plan_path: plan38Path, wave_num: 1, executor_profile: 'hydrogen', steps: ['[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Remediate]'] }
    }, { planText: plan38Text, dbPath: tmpPlansDb38, viewPath: path.join(tmpStateDir38, 'resync_view.md') });
    assert.strictEqual(resyncXplanPassed.ok, true, 'DEF-089a78e2: syncPlanToSqlite on previously XPLAN_PASSED wave with OPEN defect must succeed cleanly');
    const postResyncDb38 = pgDb38.openPlansDb(tmpPlansDb38);
    const waveRowPostResync = postResyncDb38.prepare('SELECT status FROM waves WHERE wave_num = 1').get();
    pgDb38.closePlansDb(postResyncDb38);
    assert.strictEqual(waveRowPostResync && waveRowPostResync.status, 'ACTIVE', 'DEF-089a78e2: syncPlanToSqlite must reset stale XPLAN_PASSED status to ACTIVE');

    // (l) DEF-06b5f9b4: slice_cache sessionScope isolates conversations/plans + syncPlanToSqlite/clearSliceCacheInSqlite invalidation
    const sliceKey38 = 'src/rem38.js:1:2:cafe0001';
    pgDb38.recordSliceInCache(tmpWs38, { sessionKey: sliceKey38, targetFile: 'src/rem38.js', startLine: 1, endLine: 2, sliceHash: 'cafe0001' }, { dbPath: tmpPlansDb38, sessionScope: 'conv-1:nonce-A' });
    assert.strictEqual(pgDb38.hasSliceInCache(tmpWs38, sliceKey38, { dbPath: tmpPlansDb38, sessionScope: 'conv-1:nonce-A' }), true, 'Matching sessionScope must hit slice_cache');
    assert.strictEqual(pgDb38.hasSliceInCache(tmpWs38, sliceKey38, { dbPath: tmpPlansDb38, sessionScope: 'conv-2:nonce-A' }), false, 'DEF-06b5f9b4: Different conversation must NOT hit slice_cache');
    assert.strictEqual(pgDb38.hasSliceInCache(tmpWs38, sliceKey38, { dbPath: tmpPlansDb38, sessionScope: 'conv-1:nonce-B' }), false, 'DEF-06b5f9b4: Different planNonce must NOT hit slice_cache');
    pgDb38.recordSliceInCache(tmpWs38, { sessionKey: sliceKey38, targetFile: 'src/rem38.js', startLine: 1, endLine: 2, sliceHash: 'cafe0001' }, { dbPath: tmpPlansDb38, sessionScope: 'conv-2:nonce-C' });
    pgDb38.clearSliceCacheInSqlite(tmpWs38, { dbPath: tmpPlansDb38, sessionScope: 'conv-1:nonce-A' });
    assert.strictEqual(pgDb38.hasSliceInCache(tmpWs38, sliceKey38, { dbPath: tmpPlansDb38, sessionScope: 'conv-1:nonce-A' }), false, 'clearSliceCacheInSqlite(sessionScope) must clear target scope');
    assert.strictEqual(pgDb38.hasSliceInCache(tmpWs38, sliceKey38, { dbPath: tmpPlansDb38, sessionScope: 'conv-2:nonce-C' }), true, 'clearSliceCacheInSqlite(sessionScope) must preserve other scopes');
    // Handler-level check: second planning_cplan clears cache and re-emits full TARGET_SLICE on approve_execution
    const plan38BText = plan38Text.replace('const r = 1;', 'const r = 2;');
    fs.writeFileSync(plan38Path, plan38BText, 'utf8');
    const cplan38B = srv38.handleToolCall('planning_cplan', {
      feature: 'Gate 38 Slice Cache Reset',
      plan_path: plan38Path,
      transcript_path: txNeon38,
      workspace_path: tmpWs38,
      conversation_id: 'conv-g38-a'
    });
    assert.ok(!cplan38B.isError, `cplan38B must succeed (got: ${cplan38B.content[0].text})`);
    assert.strictEqual(pgDb38.hasSliceInCache(tmpWs38, sliceKey38, { dbPath: tmpPlansDb38, sessionScope: 'conv-2:nonce-C' }), false, 'syncPlanToSqlite must delete stale slice_cache entries for programId');
    const app38B = srv38.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: txHydro38,
      workspace_path: tmpWs38,
      conversation_id: 'conv-g38-a'
    });
    assert.ok(!app38B.isError && app38B.content[0].text.includes('[TARGET_SLICE: src/rem38.js') && !app38B.content[0].text.includes('[SLICE_CACHED: src/rem38.js'), `DEF-06b5f9b4: Second cplan+approve must emit full TARGET_SLICE, not SLICE_CACHED (got: ${app38B.content[0].text})`);

    // (m) DEF-b39b41cd: parseOpMeta strips trailing '| SHA:<hex>' from specText
    const shaCleanDb38 = pgDb38.openPlansDb(tmpPlansDb38);
    const opRow38 = shaCleanDb38.prepare("SELECT spec_text, expected_sha256 FROM ops WHERE op_code = 'OP_1.1' LIMIT 1").get();
    pgDb38.closePlansDb(shaCleanDb38);
    assert.strictEqual(opRow38 && opRow38.expected_sha256, 'deadbeef1234', 'DEF-b39b41cd: expected_sha256 must parse deadbeef1234');
    assert.strictEqual(opRow38 && opRow38.spec_text, 'fix DEF-b39b41cd cleanly', `DEF-b39b41cd: spec_text must strip trailing SHA token (got: ${opRow38 && opRow38.spec_text})`);

    const g38Elapsed = Date.now() - g38Start;
    results.push({ name: g38Name, status: 'PASSED', elapsed: g38Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g38Name}... PASSED [OK] (${g38Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g38Elapsed = Date.now() - g38Start;
    results.push({ name: g38Name, status: 'FAILED', elapsed: g38Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g38Name}... FAILED [ERR] (${g38Elapsed}ms): ${err.message}`);
  } finally {
    try { pgDb38.closeAllPlansDbs(); } catch (closeErr) { void closeErr; }
    if (prevPlansDbEnv38 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDbEnv38;
    if (prevDefectsEnv38 === undefined) delete process.env.PLANNING_GUARD_DEFECT_LEDGER;
    else process.env.PLANNING_GUARD_DEFECT_LEDGER = prevDefectsEnv38;
    try { if (fs.existsSync(tmpWs38)) fs.rmSync(tmpWs38, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(tmpStateDir38)) fs.rmSync(tmpStateDir38, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(stateFile38)) fs.unlinkSync(stateFile38); } catch (cleanupErr) { void cleanupErr; }
    try { if (manifestFile38 && fs.existsSync(manifestFile38)) fs.unlinkSync(manifestFile38); } catch (cleanupErr) { void cleanupErr; }
    try { if (waveDir38 && fs.existsSync(waveDir38)) fs.rmSync(waveDir38, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { srv38.clearWorkspaceBackups(tmpWs38); } catch (cleanupErr) { void cleanupErr; }
  }
  }

  // Gate 39: RFC-003 Wave 2 ANIR-ISA v5.0 Plan VM, Step DAG, Single Source of Truth & FTS5 Defect Memory
  if (shouldRunGate('1.39')) {
  total++;
  const g39Name = '1.39 RFC-003 Wave 2 ANIR-ISA v5.0 Plan VM, Step DAG, Single Source of Truth & FTS5 Defect Memory';
  const g39Start = Date.now();
  const os39 = require('node:os');
  const cp39 = require('node:child_process');
  const crypto39 = require('node:crypto');
  const { DatabaseSync: SqliteSync39 } = require('node:sqlite');
  const srv39 = require(SERVER_PATH);
  const pgDb39 = require(path.join(__dirname, 'pg_db.js'));
  const pgCompiler39 = require(path.join(__dirname, 'pg_compiler.js'));
  const pgVerifier39 = require(path.join(__dirname, 'pg_verifier.js'));
  const sgServerPath39 = path.resolve(__dirname, '..', 'session-guard', 'server.js');
  const sgSrv39 = require(sgServerPath39);
  const tmpWs39 = fs.mkdtempSync(path.join(os39.tmpdir(), 'pg_v400_g39_'));
  const tmpStateDir39 = fs.mkdtempSync(path.join(os39.tmpdir(), 'pg_v400_g39_state_'));
  const tmpPlansDb39 = path.join(tmpStateDir39, 'plans_g39.db');
  const home39 = process.env.USERPROFILE || process.env.HOME || '';
  const wsHash39 = crypto39.createHash('sha256').update(tmpWs39.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const stateFile39 = path.join(getIsolatedPgHome(home39), 'workspaces', `workspace-${wsHash39}.json`);
  const manifestFile39 = srv39.getSprintManifestPath(tmpWs39);
  const waveDir39 = srv39.getWaveManifestDir(tmpWs39);
  const prevPlansDbEnv39 = process.env.PLANNING_GUARD_PLANS_DB;
  const prevDefectsEnv39 = process.env.PLANNING_GUARD_DEFECT_LEDGER;
  const prevSgDefEnv39 = process.env.SESSION_GUARD_DEFECT_LEDGER;
  const prevEncDbEnv39 = process.env.AGY_ENCYCLOPEDIA_DB;
  try {
    process.env.PLANNING_GUARD_PLANS_DB = tmpPlansDb39;
    process.env.PLANNING_GUARD_DEFECT_LEDGER = path.join(tmpStateDir39, 'defect_ledger_39.jsonl');

    // (a) v2-to-v3 live migration preserves rows and adds step_deps/workspace_state/defect_history/defect_history_fts/is_stale
    const v2DbPath39 = path.join(tmpStateDir39, 'legacy_v2_g39.db');
    const rawV2 = new SqliteSync39(v2DbPath39);
    rawV2.exec(`
      CREATE TABLE programs (program_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL UNIQUE, workspace_root TEXT NOT NULL, feature TEXT NOT NULL, plan_path TEXT, plan_view_path TEXT, plan_nonce TEXT, plan_version TEXT DEFAULT '4.2', executor_profile TEXT DEFAULT 'hydrogen', working_tree_hash TEXT, workflow_phase TEXT DEFAULT 'PLAN_LOCKED', active_wave INTEGER DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
      CREATE TABLE waves (wave_id TEXT PRIMARY KEY, program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE, wave_num INTEGER NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING', remediation_pass_count INTEGER NOT NULL DEFAULT 0, plan_path TEXT, plan_nonce TEXT, conversation_id TEXT, updated_at TEXT NOT NULL, UNIQUE(program_id, wave_num)) STRICT;
      CREATE TABLE steps (step_id TEXT PRIMARY KEY, wave_id TEXT NOT NULL REFERENCES waves(wave_id) ON DELETE CASCADE, program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE, step_num INTEGER NOT NULL, title TEXT NOT NULL, model_tier TEXT NOT NULL DEFAULT 'HYDROGEN_HIGH', status TEXT NOT NULL DEFAULT 'PENDING', require_receipt INTEGER NOT NULL DEFAULT 0, tree_hash_after TEXT, verify_cmd TEXT, fast_verify_cmd TEXT, contract_text TEXT, assert_text TEXT, probe_text TEXT, hygiene_text TEXT, sweep_text TEXT, complete_flags_json TEXT, summary TEXT, completed_at TEXT, UNIQUE(wave_id, step_num)) STRICT;
      CREATE TABLE ops (op_id TEXT PRIMARY KEY, step_id TEXT NOT NULL REFERENCES steps(step_id) ON DELETE CASCADE, program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE, op_code TEXT NOT NULL, verb TEXT NOT NULL, target_file TEXT NOT NULL, start_line INTEGER, end_line INTEGER, anchor_text TEXT, spec_text TEXT, expected_sha256 TEXT, patch_blob_hash TEXT, status TEXT NOT NULL DEFAULT 'PENDING') STRICT;
      CREATE TABLE step_companions (companion_id TEXT PRIMARY KEY, step_id TEXT NOT NULL REFERENCES steps(step_id) ON DELETE CASCADE, program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE, companion_file TEXT NOT NULL, companion_kind TEXT NOT NULL DEFAULT 'AUTO', source_file TEXT, UNIQUE(step_id, companion_file)) STRICT;
      CREATE TABLE defects (defect_id TEXT PRIMARY KEY, program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE, workspace_hash TEXT NOT NULL, severity TEXT NOT NULL DEFAULT 'P1', status TEXT NOT NULL DEFAULT 'OPEN', wave_num INTEGER, step_num INTEGER, target_file TEXT, summary TEXT NOT NULL, source TEXT DEFAULT 'planning-guard', remediation_op_id TEXT, resolution TEXT, created_at TEXT NOT NULL, resolved_at TEXT) STRICT;
      CREATE TABLE receipts (receipt_id TEXT PRIMARY KEY, program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE, step_id TEXT, step_num INTEGER NOT NULL, status TEXT NOT NULL, command TEXT, passed_count INTEGER DEFAULT 0, failed_count INTEGER DEFAULT 0, working_tree_hash TEXT, receipt_sig TEXT, created_at TEXT NOT NULL) STRICT;
      CREATE TABLE ir_blobs (blob_hash TEXT PRIMARY KEY, encoding TEXT NOT NULL DEFAULT 'zlib', raw_bytes INTEGER NOT NULL, payload BLOB NOT NULL, created_at TEXT NOT NULL) STRICT;
      CREATE TABLE op_snapshots (snapshot_id TEXT PRIMARY KEY, program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE, wave_num INTEGER NOT NULL DEFAULT 1, step_id TEXT REFERENCES steps(step_id) ON DELETE CASCADE, step_num INTEGER NOT NULL, target_file TEXT NOT NULL, existed INTEGER NOT NULL, content_sha256 TEXT, blob_hash TEXT, captured_at TEXT NOT NULL, UNIQUE(program_id, wave_num, step_num, target_file)) STRICT;
      CREATE TABLE slice_cache (cache_key TEXT PRIMARY KEY, program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE, session_key TEXT NOT NULL, target_file TEXT, start_line INTEGER, end_line INTEGER, slice_hash TEXT, sent_at TEXT NOT NULL) STRICT;
      INSERT INTO programs (program_id, workspace_hash, workspace_root, feature, created_at, updated_at) VALUES ('PRG-v2', 'v2hash', '/tmp/v2ws', 'Legacy V2 Program', '2026-01-01', '2026-01-01');
      INSERT INTO waves (wave_id, program_id, wave_num, label, status, updated_at) VALUES ('PRG-v2:W1', 'PRG-v2', 1, 'W1', 'ACTIVE', '2026-01-01');
      INSERT INTO steps (step_id, wave_id, program_id, step_num, title, status) VALUES ('PRG-v2:W1:S1', 'PRG-v2:W1', 'PRG-v2', 1, 'Preserved V2 Step', 'COMPLETED');
      PRAGMA user_version = 2;
    `);
    rawV2.close();

    const migratedDb39 = pgDb39.openPlansDb(v2DbPath39);
    assert.strictEqual(Number(migratedDb39.prepare('PRAGMA user_version').get().user_version), pgDb39.PLANS_DB_SCHEMA_VERSION, `v2 DB must migrate to user_version=${pgDb39.PLANS_DB_SCHEMA_VERSION}`);
    const stepCols39 = migratedDb39.prepare('PRAGMA table_info(steps)').all().map(c => c.name);
    assert.ok(stepCols39.includes('is_stale') && stepCols39.includes('stale_reason'), 'v2->v3 migration must add steps.is_stale and steps.stale_reason');
    const v3Tables39 = migratedDb39.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(t => t.name);
    for (const reqTbl of ['step_deps', 'workspace_state', 'defect_history', 'defect_history_fts']) {
      assert.ok(v3Tables39.includes(reqTbl), `v2->v3 migration must create ${reqTbl}`);
    }
    const v2StepRow = migratedDb39.prepare("SELECT title, is_stale FROM steps WHERE step_id = 'PRG-v2:W1:S1'").get();
    assert.strictEqual(v2StepRow && v2StepRow.title, 'Preserved V2 Step', 'v2->v3 migration must preserve existing steps rows');
    assert.strictEqual(Number(v2StepRow && v2StepRow.is_stale), 0, 'Migrated step default is_stale must be 0');
    pgDb39.closePlansDb(migratedDb39);

    // (b) Structured planning_cplan({ ir_ops, step_deps }) and [ISA_OP] VER 5.0 promote to CCPLAN_PASSED
    const srcDir39 = path.join(tmpWs39, 'src');
    fs.mkdirSync(srcDir39, { recursive: true });
    const fileA39 = path.join(srcDir39, 'a.js');
    const fileB39 = path.join(srcDir39, 'b.js');
    const fileC39 = path.join(srcDir39, 'c.js');
    const fileD39 = path.join(srcDir39, 'd.js');
    fs.writeFileSync(fileA39, 'function runA() {\n  return 1;\n}\nmodule.exports = { runA };\n', 'utf8');
    fs.writeFileSync(fileB39, 'function runB() {\n  return 2;\n}\nmodule.exports = { runB };\n', 'utf8');
    fs.writeFileSync(fileC39, 'function runC() {\n  return 3;\n}\nmodule.exports = { runC };\n', 'utf8');
    fs.writeFileSync(fileD39, 'function runD() {\n  return 4;\n}\nmodule.exports = { runD };\n', 'utf8');

    const txNeon39 = path.join(tmpWs39, 'tx_neon39.jsonl');
    writeAgedTxSync(txNeon39, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).\ncplan' }) + '\n', 'utf8');
    const txHydro39 = path.join(tmpWs39, 'tx_hydro39.jsonl');
    writeAgedTxSync(txHydro39, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh).' }) + '\n', 'utf8');

    const planDagPath39 = path.join(tmpWs39, 'plan_v5_dag.md');
    const cplanDag39 = srv39.handleToolCall('planning_cplan', {
      feature: 'Wave 2 ISA v5.0 DAG Test',
      plan_path: planDagPath39,
      ir_ops: [
        { seq: '1.1', step: 1, verb: 'EDIT', file: 'src/a.js', locator: '@sym:runA', lines: 'L1-L3', spec: 'Update runA' },
        { seq: '2.1', step: 2, verb: 'EDIT', file: 'src/b.js', locator: '@sym:runB', lines: 'L1-L3', spec: 'Update runB' },
        { seq: '3.1', step: 3, verb: 'EDIT', file: 'src/c.js', locator: '@sym:runC', lines: 'L1-L3', spec: 'Update runC' },
        { seq: '4.1', step: 4, verb: 'EDIT', file: 'src/b.js', locator: '@sym:runB', lines: 'L1-L3', spec: 'Second edit on b.js' }
      ],
      step_deps: { '2': [1], '3': [1], '4': [1] },
      transcript_path: txNeon39,
      workspace_path: tmpWs39
    });
    assert.ok(cplanDag39 && !cplanDag39.isError, `planning_cplan({ ir_ops, step_deps }) must succeed (got: ${cplanDag39 && cplanDag39.content && cplanDag39.content[0].text})`);
    const cplanText39 = cplanDag39.content[0].text;
    assert.ok(cplanText39.includes('CCPLAN_PASSED') && cplanText39.includes('ANIR_PLAN: v5.0'), `VER 5.0 ir_ops plan must promote to CCPLAN_PASSED (got: ${cplanText39})`);
    assert.ok(cplanText39.includes('[READY_STEPS: S1 | BATCHES: [S1]]'), `Initial ready steps must be S1 only (got: ${cplanText39})`);
    const compiledDiskMd39 = fs.readFileSync(planDagPath39, 'utf8');
    assert.ok(compiledDiskMd39.includes('[ANIR_PLAN | VER: 5.0') && compiledDiskMd39.includes('[ISA_OP|1.1|S1|EDIT|src/a.js|@sym:runA|L1-3|'), 'Compiled disk plan must emit canonical VER 5.0 [ISA_OP] opcodes');

    // (c) Cyclic step_deps rejected with BLOCKED_BY_STEP_DAG_CYCLE and detectStepCyclesInSqlite; acyclic DAG returns disjoint-file batchableGroups
    const cyclicMd39 = [
      '[ANIR_PLAN | VER: 5.0 | PROFILE: HYDROGEN | GROUNDING: VERIFIED]',
      '[BLIND_SPOTS: BS_01: Cycle test]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Step 1 | DEPS: S2]',
      '[ISA_OP|1.1|S1|EDIT|src/a.js|@sym:runA|L1-3|SPEC:Edit A]',
      '[VERIFY_1: node --check src/a.js]',
      '[STEP_2 | MODEL: HYDROGEN_HIGH | TITLE: Step 2 | DEPS: S1]',
      '[ISA_OP|2.1|S2|EDIT|src/b.js|@sym:runB|L1-3|SPEC:Edit B]',
      '[VERIFY_2: node --check src/b.js]'
    ].join('\n');
    const cycVer39 = pgVerifier39.verifyBlueprintDeterministic(cyclicMd39, tmpWs39);
    assert.strictEqual(cycVer39.ok, false, 'Cyclic step_deps must fail deterministic blueprint verifier');
    assert.ok(cycVer39.blockers.some(b => b.includes('BLOCKED_BY_STEP_DAG_CYCLE')), `Cyclic step_deps must emit BLOCKED_BY_STEP_DAG_CYCLE (got: ${cycVer39.blockers.join(' | ')})`);
    const cycPlanPath39 = path.join(tmpWs39, 'plan_cyclic.md');
    const cplanCyc39 = srv39.handleToolCall('planning_cplan', {
      feature: 'Cyclic Test',
      plan_path: cycPlanPath39,
      plan_content: cyclicMd39,
      transcript_path: txNeon39,
      workspace_path: tmpWs39
    });
    assert.ok(cplanCyc39 && !cplanCyc39.isError && cplanCyc39.content[0].text.includes('BLOCKED_BY_STEP_DAG_CYCLE'), 'Cyclic blueprint auto_ccplan must inline BLOCKED_BY_STEP_DAG_CYCLE blocker');
    assert.ok(cplanCyc39.content[0].text.includes('[STEP_DAG_CYCLE_BLOCKED:'), 'SQLite trg_step_deps_no_cycle must block cyclic edge during cplan sync');
    const dbCycCheck39 = pgDb39.detectStepCyclesInSqlite(tmpWs39, { dbPath: tmpPlansDb39 });
    assert.strictEqual(dbCycCheck39.hasCycle, false, 'SQLite step_deps must remain provably acyclic because trg_step_deps_no_cycle rejected cyclic edge');

    // Re-sync acyclic diamond plan and verify disjoint-file batchableGroups after S1 completes
    const cplanAcyc39 = srv39.handleToolCall('planning_cplan', {
      feature: 'Acyclic Batch Check',
      plan_path: planDagPath39,
      ir_ops: [
        { seq: '1.1', step: 1, verb: 'EDIT', file: 'src/a.js', locator: '@sym:runA', lines: 'L1-L3', spec: 'Update runA' },
        { seq: '2.1', step: 2, verb: 'EDIT', file: 'src/b.js', locator: '@sym:runB', lines: 'L1-L3', spec: 'Update runB' },
        { seq: '3.1', step: 3, verb: 'EDIT', file: 'src/c.js', locator: '@sym:runC', lines: 'L1-L3', spec: 'Update runC' },
        { seq: '4.1', step: 4, verb: 'EDIT', file: 'src/b.js', locator: '@sym:runB', lines: 'L1-L3', spec: 'Second edit on b.js' }
      ],
      step_deps: { '2': [1], '3': [1], '4': [1] },
      transcript_path: txNeon39,
      workspace_path: tmpWs39
    });
    assert.ok(cplanAcyc39 && !cplanAcyc39.isError && cplanAcyc39.content[0].text.includes('CCPLAN_PASSED'), 'Acyclic diamond cplan must pass');
    pgDb39.recordReceiptInSqlite(tmpWs39, {
      step_num: 1,
      status: 'VERIFIED_PASS',
      command: 'node --check src/a.js',
      passed_count: 1,
      failed_count: 0,
      working_tree_hash: 't39c',
      receipt_sig: 'sig39c'
    }, { dbPath: tmpPlansDb39 });
    pgDb39.markStepStatusInSqlite(tmpWs39, 1, 'COMPLETED', { summary: 'Done S1', tree_hash_after: 't39c' }, { dbPath: tmpPlansDb39 });
    const readyAfterS1 = pgDb39.getReadyStepsInSqlite(tmpWs39, { dbPath: tmpPlansDb39 });
    assert.deepStrictEqual(readyAfterS1.readyStepNums, [2, 3, 4], `After S1 completes, readyStepNums must be [2,3,4] (got: ${JSON.stringify(readyAfterS1.readyStepNums)})`);
    assert.strictEqual(readyAfterS1.batchableGroups.length, 2, `Disjoint-file grouping must yield 2 batches ([2,3] and [4], got: ${JSON.stringify(readyAfterS1.batchableGroups)})`);
    assert.deepStrictEqual(readyAfterS1.batchableGroups[0].steps, [2, 3], 'First batch must pair disjoint S2 (b.js) and S3 (c.js)');
    assert.deepStrictEqual(readyAfterS1.batchableGroups[1].steps, [4], 'Second batch must isolate S4 (colliding on b.js)');

    // (d) Rollback S1 transitively marks S2/S3 is_stale=1 with [DAG_BLAST_RADIUS]
    const rbPlanPath39 = path.join(tmpWs39, 'plan_rb_dag.md');
    const cplanRb39 = srv39.handleToolCall('planning_cplan', {
      feature: 'Rollback DAG Invalidation',
      plan_path: rbPlanPath39,
      ir_ops: [
        { seq: '1.1', step: 1, verb: 'EDIT', file: 'src/a.js', locator: '@sym:runA', lines: 'L1-L3', spec: 'Edit A' },
        { seq: '2.1', step: 2, verb: 'EDIT', file: 'src/b.js', locator: '@sym:runB', lines: 'L1-L3', spec: 'Edit B' },
        { seq: '3.1', step: 3, verb: 'EDIT', file: 'src/c.js', locator: '@sym:runC', lines: 'L1-L3', spec: 'Edit C' },
        { seq: '4.1', step: 4, verb: 'EDIT', file: 'src/d.js', locator: '@sym:runD', lines: 'L1-L3', spec: 'Edit D independent' }
      ],
      step_deps: { '2': [1], '3': [2] },
      transcript_path: txNeon39,
      workspace_path: tmpWs39
    });
    assert.ok(cplanRb39 && !cplanRb39.isError && cplanRb39.content[0].text.includes('CCPLAN_PASSED'), 'Rollback chain cplan must promote to CCPLAN_PASSED');
    const unlockRb39 = srv39.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: txHydro39,
      workspace_path: tmpWs39
    });
    assert.ok(unlockRb39 && !unlockRb39.isError, 'Sprint unlock must succeed for rollback test');

    fs.writeFileSync(fileA39, 'function runA() {\n  return 11;\n}\nmodule.exports = { runA };\n', 'utf8');
    const done1Rb = srv39.handleToolCall('planning_step_complete', { step_number: 1, step_summary: 'S1', auto_verify: true, transcript_path: txHydro39, workspace_path: tmpWs39 });
    assert.ok(done1Rb && !done1Rb.isError, `S1 complete failed: ${done1Rb && done1Rb.content[0].text}`);
    fs.writeFileSync(fileB39, 'function runB() {\n  return 22;\n}\nmodule.exports = { runB };\n', 'utf8');
    const done2Rb = srv39.handleToolCall('planning_step_complete', { step_number: 2, step_summary: 'S2', auto_verify: true, transcript_path: txHydro39, workspace_path: tmpWs39 });
    assert.ok(done2Rb && !done2Rb.isError, `S2 complete failed: ${done2Rb && done2Rb.content[0].text}`);
    fs.writeFileSync(fileC39, 'function runC() {\n  return 33;\n}\nmodule.exports = { runC };\n', 'utf8');
    const done3Rb = srv39.handleToolCall('planning_step_complete', { step_number: 3, step_summary: 'S3', auto_verify: true, transcript_path: txHydro39, workspace_path: tmpWs39 });
    assert.ok(done3Rb && !done3Rb.isError, `S3 complete failed: ${done3Rb && done3Rb.content[0].text}`);

    const rbRes39 = srv39.handleToolCall('planning_step_rollback', { step_number: 1, workspace_path: tmpWs39 });
    assert.ok(rbRes39 && !rbRes39.isError && rbRes39.content[0].text.includes('[DAG_BLAST_RADIUS:'), `Rollback S1 must emit [DAG_BLAST_RADIUS] (got: ${rbRes39 && rbRes39.content[0].text})`);
    const rbCheckDb39 = pgDb39.openPlansDb(tmpPlansDb39);
    const s2Row39 = rbCheckDb39.prepare('SELECT status, is_stale, stale_reason FROM steps WHERE step_num = 2').get();
    const s3Row39 = rbCheckDb39.prepare('SELECT status, is_stale, stale_reason FROM steps WHERE step_num = 3').get();
    const s4Row39 = rbCheckDb39.prepare('SELECT status, is_stale FROM steps WHERE step_num = 4').get();
    pgDb39.closePlansDb(rbCheckDb39);
    assert.strictEqual(s2Row39 && s2Row39.status, 'PENDING', 'S2 must reset to PENDING');
    assert.strictEqual(Number(s2Row39 && s2Row39.is_stale), 1, 'S2 must be marked is_stale=1');
    assert.strictEqual(s3Row39 && s3Row39.status, 'PENDING', 'S3 must transitively reset to PENDING');
    assert.strictEqual(Number(s3Row39 && s3Row39.is_stale), 1, 'S3 must be transitively marked is_stale=1');
    assert.strictEqual(Number(s4Row39 && s4Row39.is_stale), 0, 'Independent S4 must remain is_stale=0');
    const getStep2Res39 = srv39.handleToolCall('planning_get_step', { step_number: 2, workspace_path: tmpWs39 });
    assert.ok(getStep2Res39 && !getStep2Res39.isError && getStep2Res39.content[0].text.includes('[DEPS: S1]') && getStep2Res39.content[0].text.includes('[STALE: YES') && getStep2Res39.content[0].text.includes('[READY_STEPS:'), `handleGetStep must project [DEPS], [STALE], and [READY_STEPS] (got: ${getStep2Res39 && getStep2Res39.content[0].text})`);

    // (e) cleanupCompletedJob archives defects into defect_history_fts before purging programs (COUNT=0) + VACUUM so next cplan emits [HISTORICAL_RISK] and [CONTRACT_ENRICHMENT]
    pgDb39.syncDefectsToSqlite(tmpWs39, [{
      id: 'DEF-39hist01',
      severity: 'P0',
      target_file: 'src/a.js',
      summary: 'WAL checkpoint deadlock in runA module',
      status: 'RESOLVED',
      resolution: 'FIXED'
    }], { dbPath: tmpPlansDb39 });
    const cleanRes39 = pgDb39.cleanupCompletedJob(tmpWs39, { dbPath: tmpPlansDb39, forceVacuum: true });
    assert.strictEqual(cleanRes39.ok && cleanRes39.vacuumed, true, 'cleanupCompletedJob must vacuum DB cleanly');
    const postVacDb39 = pgDb39.openPlansDb(tmpPlansDb39);
    const progCnt39 = postVacDb39.prepare('SELECT COUNT(*) AS cnt FROM programs').get();
    const histCnt39 = postVacDb39.prepare("SELECT COUNT(*) AS cnt FROM defect_history WHERE defect_id = 'DEF-39hist01'").get();
    pgDb39.closePlansDb(postVacDb39);
    assert.strictEqual(Number(progCnt39.cnt), 0, 'cleanupCompletedJob must purge programs table (COUNT=0)');
    assert.strictEqual(Number(histCnt39.cnt), 1, 'defect_history must retain archived defects across cleanupCompletedJob + VACUUM');

    const tmpEncDb39 = path.join(tmpStateDir39, 'enc_g39.db');
    const encDbRaw = new SqliteSync39(tmpEncDb39);
    encDbRaw.exec(`
      CREATE TABLE encyclopedia_entries (entry_id TEXT PRIMARY KEY, canonical_topic_key TEXT NOT NULL, source_origin TEXT NOT NULL, source_ref TEXT DEFAULT '', domain_tags TEXT NOT NULL DEFAULT '', title TEXT NOT NULL, zoom0_gist TEXT NOT NULL, zoom1_anir TEXT NOT NULL, zoom2_body TEXT NOT NULL, trust_tier TEXT NOT NULL DEFAULT 'STACK_REFERENCE', visibility_scope TEXT NOT NULL DEFAULT 'INTERNAL_ONLY', lifecycle_status TEXT NOT NULL DEFAULT 'ACTIVE', superseded_by TEXT DEFAULT '', version_pin TEXT DEFAULT '', content_sha256 TEXT NOT NULL, hit_count INTEGER NOT NULL DEFAULT 0, last_hit_at TEXT DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE VIRTUAL TABLE encyclopedia_fts USING fts5(entry_id UNINDEXED, canonical_topic_key, domain_tags, title, zoom1_anir, zoom2_body, tokenize='porter unicode61');
      INSERT INTO encyclopedia_entries VALUES ('ENC-3901', 'sqlite::wal-checkpoint-contract', 'verified', '', 'sqlite wal runA', 'SQLite WAL Checkpoint Contract', 'Always close readers before VACUUM', '[CONTRACT: close WAL readers]', 'Detailed body', 'SOVEREIGN_PROVEN', 'INTERNAL_ONLY', 'ACTIVE', '', '', 'sha3901', 0, '', '2026-01-01', '2026-01-01');
      INSERT INTO encyclopedia_fts VALUES ('ENC-3901', 'sqlite::wal-checkpoint-contract', 'sqlite wal runA', 'SQLite WAL Checkpoint Contract', '[CONTRACT: close WAL readers]', 'Detailed body');
    `);
    encDbRaw.close();
    process.env.AGY_ENCYCLOPEDIA_DB = tmpEncDb39;

    const cplanHist39 = srv39.handleToolCall('planning_cplan', {
      feature: 'Historical Risk Followup runA',
      plan_path: path.join(tmpWs39, 'plan_hist39.md'),
      ir_ops: [
        { seq: '1.1', step: 1, verb: 'EDIT', file: 'src/a.js', locator: '@sym:runA', lines: 'L1-L3', spec: 'Refactor runA WAL checkpoint' }
      ],
      transcript_path: txNeon39,
      workspace_path: tmpWs39
    });
    assert.ok(cplanHist39 && !cplanHist39.isError, 'Follow-up cplan must succeed');
    const histOut39 = cplanHist39.content[0].text;
    assert.ok(histOut39.includes('[HISTORICAL_RISK:') && histOut39.includes('DEF-39hist01'), `Follow-up cplan must surface archived [HISTORICAL_RISK] from FTS5 memory (got: ${histOut39})`);
    assert.ok(histOut39.includes('[CONTRACT_ENRICHMENT:') && histOut39.includes('sqlite::wal-checkpoint-contract'), `Follow-up cplan must emit [CONTRACT_ENRICHMENT] via cross-MCP ATTACH DATABASE (got: ${histOut39})`);

    // (f) SQLite workspace_state + session-guard readOnly WAL parity
    const futureTs39 = new Date(Date.now() + 60000).toISOString();
    pgDb39.saveWorkspaceStateToSqlite(tmpWs39, {
      workspace_root: tmpWs39,
      stage: 'AWAITING_APPROVAL',
      workflow_phase: 'CCPLAN_PASSED',
      active_feature: 'SQLITE_SSOT_PARITY_39',
      plan_nonce: 'nonce39ssot',
      next_step: 2,
      updated_at: futureTs39
    }, { dbPath: tmpPlansDb39 });
    const sgSqlState39 = sgSrv39.readPlanningStateFromSqlite(tmpWs39);
    assert.ok(sgSqlState39 && sgSqlState39.state && sgSqlState39.state.active_feature === 'SQLITE_SSOT_PARITY_39', 'session-guard readPlanningStateFromSqlite must read SQLite workspace_state');
    const sgLoaded39 = sgSrv39.loadPlanningGuardWorkspaceState(tmpWs39);
    assert.strictEqual(sgLoaded39 && sgLoaded39.active_feature, 'SQLITE_SSOT_PARITY_39', 'loadPlanningGuardWorkspaceState must prefer fresher SQLite updated_at over older workspace-*.json');

    pgDb39.syncDefectsToSqlite(tmpWs39, [{
      id: 'DEF-39sgopen',
      severity: 'P0',
      target_file: 'src/a.js',
      summary: 'Open SQLite defect read by session-guard WAL',
      status: 'OPEN'
    }], { dbPath: tmpPlansDb39 });
    delete process.env.SESSION_GUARD_DEFECT_LEDGER;
    const sgDefects39 = sgSrv39.readOpenPlanningDefects(tmpWs39);
    assert.ok(Array.isArray(sgDefects39) && sgDefects39.some(d => d.id === 'DEF-39sgopen'), `session-guard readOpenPlanningDefects must read OPEN defects from plans.db in readOnly WAL mode (got: ${JSON.stringify(sgDefects39)})`);

    // (g) 112 server.js exports, 13 tools, zero ExperimentalWarning
    assert.strictEqual(srv39.TOOLS.length, 13, `Expected 13 MCP tools, got ${srv39.TOOLS.length}`);
    assert.strictEqual(Object.keys(srv39).length, 112, `Expected 112 server.js exports, got ${Object.keys(srv39).length}`);
    const sgVerProc = cp39.spawnSync(process.execPath, [sgServerPath39, '--version'], { encoding: 'utf8', windowsHide: true });
    assert.strictEqual(sgVerProc.status, 0, 'session-guard --version must exit 0');
    assert.strictEqual(String(sgVerProc.stderr || '').trim(), '', `session-guard --version must emit zero ExperimentalWarning (got stderr: ${sgVerProc.stderr})`);

    // (h) Wave 2 remediation regression assertions (DEF-448644f8, DEF-bc627781, DEF-2fa59e58, DEF-ea88e8ab)
    // (1) DEF-448644f8: compileIrOpsToAnirPlan cmdByStep emits 1-based [CMD_k.1: ...] with no NaN
    const cmdIrPlan39 = pgCompiler39.compileIrOpsToAnirPlan({
      ir_ops: [
        { seq: '1.1', step: 1, verb: 'EDIT', file: 'src/normalize.js', locator: '@sym:initialize', lines: 'L1-L5', spec: 'Update initialize helper' }
      ],
      cmdByStep: { 1: ['node --check src/normalize.js', 'node tests/smoke.js'] }
    }, 'Wave 2 Cmd Index Check', { workspace: tmpWs39 });
    assert.ok(
      cmdIrPlan39.includes('[CMD_1.1: node --check src/normalize.js]') && cmdIrPlan39.includes('[CMD_1.2: node tests/smoke.js]'),
      `compileIrOpsToAnirPlan must emit 1-based [CMD_1.1] and [CMD_1.2] indices (got: ${cmdIrPlan39})`
    );
    assert.ok(!cmdIrPlan39.includes('CMD_1.NaN'), 'compileIrOpsToAnirPlan must never emit CMD_k.NaN');

    // (2) DEF-bc627781: normalisePlanBritishEnglish preserves [ISA_OP|...] and [OP_...] paths and @sym locators verbatim
    const amSample39 = [
      'Ensure color behavior artifact is fixed.',
      '[ISA_OP|1.1|S1|EDIT|src/normalize.js|@sym:initialize|L1-5|SPEC:Normalize color behavior]',
      '[OP_1.1: EDIT src/normalize.js #L1-L5 | ANCHOR: "@sym:initialize" | SPEC: Keep behavior]',
      '[VERIFY_1: node --check src/normalize.js]'
    ].join('\n');
    const gbNorm39 = pgCompiler39.normalisePlanBritishEnglish(amSample39);
    assert.ok(gbNorm39.includes('colour behaviour artefact'), `Prose outside directives must normalise to British English (got: ${gbNorm39})`);
    assert.ok(gbNorm39.includes('[ISA_OP|1.1|S1|EDIT|src/normalize.js|@sym:initialize|L1-5|SPEC:Normalize color behavior]'), `normalisePlanBritishEnglish must keep [ISA_OP|...] verbatim (got: ${gbNorm39})`);
    assert.ok(gbNorm39.includes('[OP_1.1: EDIT src/normalize.js #L1-L5 | ANCHOR: "@sym:initialize" | SPEC: Keep behavior]'), `normalisePlanBritishEnglish must keep [OP_k.m: ...] verbatim (got: ${gbNorm39})`);
    assert.ok(gbNorm39.includes('[VERIFY_1: node --check src/normalize.js]'), `normalisePlanBritishEnglish must keep [VERIFY_1: ...] verbatim (got: ${gbNorm39})`);

    // (3) DEF-2fa59e58: verifyBlueprintDeterministic normalises tuple/object edge lists and validates !steps.has(sNum)
    const g39EdgeListPlan = [
      '[ANIR_PLAN | VER: 5.0 | PROFILE: HYDROGEN | GROUNDING: VERIFIED]',
      '[BLIND_SPOTS: BS_01: Edge-list DAG verification]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Step 1]',
      '[ISA_OP|1.1|S1|EDIT|src/a.js|@sym:runA|L1-3|SPEC:Edit A]',
      '[VERIFY_1: node --check src/a.js]',
      '[STEP_2 | MODEL: HYDROGEN_HIGH | TITLE: Step 2]',
      '[ISA_OP|2.1|S2|EDIT|src/b.js|@sym:runB|L1-3|SPEC:Edit B]',
      '[VERIFY_2: node --check src/b.js]',
      '[STEP_3 | MODEL: HYDROGEN_HIGH | TITLE: Step 3]',
      '[ISA_OP|3.1|S3|EDIT|src/c.js|@sym:runC|L1-3|SPEC:Edit C]',
      '[VERIFY_3: node --check src/c.js]'
    ].join('\n');
    const g39RemediatedEdgeList = [[2, 1], [3, 2]];
    const validTupleVer39 = pgVerifier39.verifyBlueprintDeterministic(g39EdgeListPlan, tmpWs39, { stepDeps: g39RemediatedEdgeList });
    assert.strictEqual(validTupleVer39.ok, true, `Valid acyclic tuple edge list must pass verifier (blockers: ${validTupleVer39.blockers.join(' | ')})`);
    const cycObjVer39 = pgVerifier39.verifyBlueprintDeterministic(g39EdgeListPlan, tmpWs39, {
      stepDeps: [{ step: 2, depends_on: 1 }, { step: 1, depends_on: 2 }]
    });
    assert.strictEqual(cycObjVer39.ok, false, 'Cyclic object edge list must fail verifier');
    assert.ok(cycObjVer39.blockers.some(b => b.includes('BLOCKED_BY_STEP_DAG_CYCLE')), `Cyclic object edge list must emit BLOCKED_BY_STEP_DAG_CYCLE (got: ${cycObjVer39.blockers.join(' | ')})`);
    const badSrcVer39 = pgVerifier39.verifyBlueprintDeterministic(g39EdgeListPlan, tmpWs39, {
      stepDeps: { '99': [1] }
    });
    assert.strictEqual(badSrcVer39.ok, false, 'Non-existent source step key {"99":[1]} must fail verifier');
    assert.ok(badSrcVer39.blockers.some(b => b.includes('BLOCKED_BY_STEP_DAG_CYCLE')), `Non-existent source step key must emit BLOCKED_BY_STEP_DAG_CYCLE (got: ${badSrcVer39.blockers.join(' | ')})`);

    // (4) DEF-ea88e8ab: handleStepRollback synchronises state.executed_steps after DAG invalidation and refreshes sibling plan_view.md
    const tmpWs39H = path.join(tmpWs39, 'rb_parity_ws');
    const wsHash39H = crypto39.createHash('sha256').update(tmpWs39H.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
    const stateFile39H = path.join(getIsolatedPgHome(home39), 'workspaces', `workspace-${wsHash39H}.json`);
    const manifestFile39H = srv39.getSprintManifestPath(tmpWs39H);
    const waveDir39H = srv39.getWaveManifestDir(tmpWs39H);
    try {
      const srcDir39H = path.join(tmpWs39H, 'src');
      fs.mkdirSync(srcDir39H, { recursive: true });
      const fileA39H = path.join(srcDir39H, 'a.js');
      const fileB39H = path.join(srcDir39H, 'b.js');
      fs.writeFileSync(fileA39H, 'function runA() {\n  return 1;\n}\nmodule.exports = { runA };\n', 'utf8');
      fs.writeFileSync(fileB39H, 'function runB() {\n  return 2;\n}\nmodule.exports = { runB };\n', 'utf8');
      const rbPlan39H = path.join(tmpWs39H, 'plan_rb_parity.md');
      const rbView39H = path.join(tmpWs39H, 'plan_view.md');
      const cplanRb39H = srv39.handleToolCall('planning_cplan', {
        feature: 'Rollback Executed Steps And View Parity',
        plan_path: rbPlan39H,
        render_view: true,
        ir_ops: [
          { seq: '1.1', step: 1, verb: 'EDIT', file: 'src/a.js', locator: '@sym:runA', lines: 'L1-L3', spec: 'Edit A' },
          { seq: '2.1', step: 2, verb: 'EDIT', file: 'src/b.js', locator: '@sym:runB', lines: 'L1-L3', spec: 'Edit B' }
        ],
        step_deps: [[1, 2]],
        transcript_path: txNeon39,
        workspace_path: tmpWs39H
      });
      assert.ok(cplanRb39H && !cplanRb39H.isError && cplanRb39H.content[0].text.includes('CCPLAN_PASSED'), 'Tuple edge-list rollback parity cplan must promote to CCPLAN_PASSED');
      const unlockRb39H = srv39.handleToolCall('planning_approve_execution', {
        developer_confirmation: 'sprint',
        transcript_path: txHydro39,
        workspace_path: tmpWs39H
      });
      assert.ok(unlockRb39H && !unlockRb39H.isError, 'Sprint unlock must succeed for rollback parity test');
      fs.writeFileSync(fileA39H, 'function runA() {\n  return 101;\n}\nmodule.exports = { runA };\n', 'utf8');
      const done1H = srv39.handleToolCall('planning_step_complete', { step_number: 1, step_summary: 'S1 parity', auto_verify: true, transcript_path: txHydro39, workspace_path: tmpWs39H });
      assert.ok(done1H && !done1H.isError, `S1 parity complete failed: ${done1H && done1H.content[0].text}`);
      fs.writeFileSync(fileB39H, 'function runB() {\n  return 202;\n}\nmodule.exports = { runB };\n', 'utf8');
      const done2H = srv39.handleToolCall('planning_step_complete', { step_number: 2, step_summary: 'S2 parity', auto_verify: true, transcript_path: txHydro39, workspace_path: tmpWs39H });
      assert.ok(done2H && !done2H.isError, `S2 parity complete failed: ${done2H && done2H.content[0].text}`);
      const rb2ResH = srv39.handleToolCall('planning_step_rollback', { step_number: 2, workspace_path: tmpWs39H });
      assert.ok(rb2ResH && !rb2ResH.isError && rb2ResH.content[0].text.includes('[DAG_BLAST_RADIUS:'), `Rollback S2 must emit [DAG_BLAST_RADIUS] for downstream S1 (got: ${rb2ResH && rb2ResH.content[0].text})`);
      const stateAfterRbH = JSON.parse(fs.readFileSync(stateFile39H, 'utf8'));
      assert.strictEqual((stateAfterRbH.completed_steps || []).length, 0, 'DAG invalidation of S1 must empty completed_steps');
      assert.strictEqual(stateAfterRbH.executed_steps, 0, `handleStepRollback must synchronise state.executed_steps with completed_steps.length (got: ${stateAfterRbH.executed_steps})`);
      assert.ok(fs.existsSync(rbView39H), 'Sibling plan_view.md must exist after rollback');
      const viewTextH = fs.readFileSync(rbView39H, 'utf8');
      assert.ok(viewTextH.includes('PENDING [STALE:'), `handleStepRollback must refresh sibling plan_view.md with STALE status (got: ${viewTextH})`);
    } finally {
      try { if (fs.existsSync(stateFile39H)) fs.unlinkSync(stateFile39H); } catch (cleanErr) { void cleanErr; }
      try { if (manifestFile39H && fs.existsSync(manifestFile39H)) fs.unlinkSync(manifestFile39H); } catch (cleanErr) { void cleanErr; }
      try { if (waveDir39H && fs.existsSync(waveDir39H)) fs.rmSync(waveDir39H, { recursive: true, force: true }); } catch (cleanErr) { void cleanErr; }
      try { srv39.clearWorkspaceBackups(tmpWs39H); } catch (cleanErr) { void cleanErr; }
    }

    const g39Elapsed = Date.now() - g39Start;
    results.push({ name: g39Name, status: 'PASSED', elapsed: g39Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g39Name}... PASSED [OK] (${g39Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g39Elapsed = Date.now() - g39Start;
    results.push({ name: g39Name, status: 'FAILED', elapsed: g39Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g39Name}... FAILED [ERR] (${g39Elapsed}ms): ${err.message}`);
  } finally {
    try { pgDb39.closeAllPlansDbs(); } catch (closeErr) { void closeErr; }
    if (prevPlansDbEnv39 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDbEnv39;
    if (prevDefectsEnv39 === undefined) delete process.env.PLANNING_GUARD_DEFECT_LEDGER;
    else process.env.PLANNING_GUARD_DEFECT_LEDGER = prevDefectsEnv39;
    if (prevSgDefEnv39 === undefined) delete process.env.SESSION_GUARD_DEFECT_LEDGER;
    else process.env.SESSION_GUARD_DEFECT_LEDGER = prevSgDefEnv39;
    if (prevEncDbEnv39 === undefined) delete process.env.AGY_ENCYCLOPEDIA_DB;
    else process.env.AGY_ENCYCLOPEDIA_DB = prevEncDbEnv39;
    try { if (fs.existsSync(tmpWs39)) fs.rmSync(tmpWs39, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(tmpStateDir39)) fs.rmSync(tmpStateDir39, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(stateFile39)) fs.unlinkSync(stateFile39); } catch (cleanupErr) { void cleanupErr; }
    try { if (manifestFile39 && fs.existsSync(manifestFile39)) fs.unlinkSync(manifestFile39); } catch (cleanupErr) { void cleanupErr; }
    try { if (waveDir39 && fs.existsSync(waveDir39)) fs.rmSync(waveDir39, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { srv39.clearWorkspaceBackups(tmpWs39); } catch (cleanupErr) { void cleanupErr; }
  }
  }

  // Gate 40 (Async): RFC-003 v5.3.0 Schema v4 Engine, External-Content FTS5, Statement Cache, SQLite-Primary Fast-Path, Hotspots & Job Metrics
  if (shouldRunGate('1.40')) {
  total++;
  const g40Start = Date.now();
  const g40Name = '1.40 RFC-003 v5.3.0 Schema v4 Engine, External-Content FTS5, Statement Cache, SQLite-Primary Fast-Path, Hotspots & Job Metrics';
  const os40 = require('node:os');
  const crypto40 = require('node:crypto');
  const { DatabaseSync: SqliteSync40 } = require('node:sqlite');
  const tmpWs40 = fs.mkdtempSync(path.join(os40.tmpdir(), 'pg_v510_g40_'));
  const tmpWs40Sql = path.join(tmpWs40, 'sqlite_only_ws');
  fs.mkdirSync(tmpWs40Sql, { recursive: true });
  const tmpStateDir40 = fs.mkdtempSync(path.join(os40.tmpdir(), 'pg_v510_state40_'));
  const tmpPlansDb40 = path.join(tmpStateDir40, 'plans_g40.db');
  const srv40 = require(SERVER_PATH);
  const pgDb40 = require(path.join(__dirname, 'pg_db.js'));
  const pgState40 = require(path.join(__dirname, 'pg_state.js'));
  const prevPlansDbEnv40 = process.env.PLANNING_GUARD_PLANS_DB;
  const prevDefectsEnv40 = process.env.PLANNING_GUARD_DEFECT_LEDGER;
  const prevSgDefEnv40 = process.env.SESSION_GUARD_DEFECT_LEDGER;
  const prevSqliteOnlyEnv40 = process.env.PLANNING_GUARD_SQLITE_ONLY;
  const wsHash40 = crypto40.createHash('sha256').update(tmpWs40.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const wsHash40Sql = crypto40.createHash('sha256').update(tmpWs40Sql.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home40 = os40.homedir();
  const stateFile40 = path.join(getIsolatedPgHome(home40), 'workspaces', `workspace-${wsHash40}.json`);
  const stateFile40Sql = path.join(getIsolatedPgHome(home40), 'workspaces', `workspace-${wsHash40Sql}.json`);
  const manifestFile40 = srv40.getSprintManifestPath(tmpWs40);
  const manifestFile40Sql = srv40.getSprintManifestPath(tmpWs40Sql);
  const waveDir40 = srv40.getWaveManifestDir(tmpWs40);
  const waveDir40Sql = srv40.getWaveManifestDir(tmpWs40Sql);
  try {
    process.env.PLANNING_GUARD_PLANS_DB = tmpPlansDb40;
    process.env.PLANNING_GUARD_DEFECT_LEDGER = path.join(tmpStateDir40, 'defect_ledger_40.jsonl');
    process.env.SESSION_GUARD_DEFECT_LEDGER = path.join(tmpStateDir40, 'sg_defects_40.jsonl');
    delete process.env.PLANNING_GUARD_SQLITE_ONLY;

    // (a) v1 (user_version=0) 7-table DB auto-migration via ensurePlansDbMigrated() + v3 defect_history row preservation
    const v1DbPath40 = path.join(tmpStateDir40, 'legacy_v1_g40.db');
    const rawV1 = new SqliteSync40(v1DbPath40);
    rawV1.exec(`
      CREATE TABLE programs (program_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL UNIQUE, workspace_root TEXT NOT NULL, feature TEXT NOT NULL, plan_path TEXT, plan_view_path TEXT, plan_nonce TEXT, plan_version TEXT DEFAULT '4.2', executor_profile TEXT DEFAULT 'hydrogen', working_tree_hash TEXT, workflow_phase TEXT DEFAULT 'PLAN_LOCKED', active_wave INTEGER DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE waves (wave_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, wave_num INTEGER NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING', remediation_pass_count INTEGER NOT NULL DEFAULT 0, plan_path TEXT, plan_nonce TEXT, conversation_id TEXT, updated_at TEXT NOT NULL);
      CREATE TABLE steps (step_id TEXT PRIMARY KEY, wave_id TEXT NOT NULL, program_id TEXT NOT NULL, step_num INTEGER NOT NULL, title TEXT NOT NULL, model_tier TEXT NOT NULL DEFAULT 'HYDROGEN_HIGH', status TEXT NOT NULL DEFAULT 'PENDING', verify_cmd TEXT, fast_verify_cmd TEXT, contract_text TEXT, assert_text TEXT, probe_text TEXT, hygiene_text TEXT, sweep_text TEXT, complete_flags_json TEXT, summary TEXT, completed_at TEXT);
      CREATE TABLE ops (op_id TEXT PRIMARY KEY, step_id TEXT NOT NULL, program_id TEXT NOT NULL, op_code TEXT NOT NULL, verb TEXT NOT NULL, target_file TEXT NOT NULL, start_line INTEGER, end_line INTEGER, anchor_text TEXT, spec_text TEXT, status TEXT NOT NULL DEFAULT 'PENDING');
      CREATE TABLE step_companions (companion_id TEXT PRIMARY KEY, step_id TEXT NOT NULL, program_id TEXT NOT NULL, companion_file TEXT NOT NULL, companion_kind TEXT NOT NULL DEFAULT 'AUTO', source_file TEXT);
      CREATE TABLE defects (defect_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, workspace_hash TEXT NOT NULL, severity TEXT NOT NULL DEFAULT 'P1', status TEXT NOT NULL DEFAULT 'OPEN', wave_num INTEGER, step_num INTEGER, target_file TEXT, summary TEXT NOT NULL, source TEXT DEFAULT 'planning-guard', remediation_op_id TEXT, resolution TEXT, created_at TEXT NOT NULL, resolved_at TEXT);
      CREATE TABLE receipts (receipt_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, step_id TEXT, step_num INTEGER NOT NULL, status TEXT NOT NULL, command TEXT, passed_count INTEGER DEFAULT 0, failed_count INTEGER DEFAULT 0, working_tree_hash TEXT, receipt_sig TEXT, created_at TEXT NOT NULL);
      INSERT INTO programs (program_id, workspace_hash, workspace_root, feature, created_at, updated_at) VALUES ('PRG-v1g40', 'v1g40hash', '/tmp/v1g40', 'Legacy V1 Preserved', '2026-01-01', '2026-01-01');
      PRAGMA user_version = 0;
    `);
    rawV1.close();

    const migV1Res = pgDb40.ensurePlansDbMigrated(v1DbPath40);
    assert.ok(migV1Res && migV1Res.ok && migV1Res.migrated && migV1Res.userVersion === pgDb40.PLANS_DB_SCHEMA_VERSION, `v1 DB must migrate to user_version=${pgDb40.PLANS_DB_SCHEMA_VERSION} (got: ${JSON.stringify(migV1Res)})`);
    const migV1Idem = pgDb40.ensurePlansDbMigrated(v1DbPath40);
    assert.ok(migV1Idem && migV1Idem.ok && migV1Idem.migrated === false && migV1Idem.alreadyCurrent === true, 'Second ensurePlansDbMigrated call must be an idempotent no-op');
    const v1VerifyDb = pgDb40.openPlansDb({ dbPath: v1DbPath40, readonly: true });
    assert.strictEqual(Number(v1VerifyDb.prepare('PRAGMA user_version').get().user_version), pgDb40.PLANS_DB_SCHEMA_VERSION, `Migrated v1 DB must report user_version=${pgDb40.PLANS_DB_SCHEMA_VERSION}`);
    const v1Prog = v1VerifyDb.prepare("SELECT feature FROM programs WHERE program_id = 'PRG-v1g40'").get();
    assert.strictEqual(v1Prog && v1Prog.feature, 'Legacy V1 Preserved', 'v1->v4 migration must preserve existing rows');
    const v4Tables = v1VerifyDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(t => t.name);
    for (const reqTbl of ['job_metrics', 'file_risk_stats', 'defect_history', 'defect_history_fts']) {
      assert.ok(v4Tables.includes(reqTbl), `v4 migration must create ${reqTbl}`);
    }
    pgDb40.closePlansDb(v1VerifyDb);

    // (b) External-content defect_history_fts migration + atomic INSERT/UPDATE/DELETE trigger sync + recall
    const v3MigPath40 = path.join(tmpStateDir40, 'legacy_v3_g40.db');
    const v3Db = pgDb40.openPlansDb(v3MigPath40);
    pgDb40.closePlansDb(v3Db);
    const rawV3Alter = new SqliteSync40(v3MigPath40);
    rawV3Alter.exec(`
      DROP TRIGGER IF EXISTS trg_defect_history_ai;
      DROP TRIGGER IF EXISTS trg_defect_history_ad;
      DROP TRIGGER IF EXISTS trg_defect_history_au;
      DROP TABLE IF EXISTS defect_history_fts;
      DROP TABLE IF EXISTS defect_history;
      CREATE TABLE defect_history (defect_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, workspace_root TEXT, severity TEXT NOT NULL DEFAULT 'P1', status TEXT NOT NULL DEFAULT 'OPEN', wave_num INTEGER, step_num INTEGER, target_file TEXT, summary TEXT NOT NULL, source TEXT DEFAULT 'planning-guard', resolution TEXT, created_at TEXT NOT NULL, resolved_at TEXT, archived_at TEXT NOT NULL) STRICT;
      INSERT INTO defect_history VALUES ('DEF-V3-MIG1', 'h3mig', '/tmp/v3mig', 'P0', 'RESOLVED', 1, 1, 'src/cache.js', 'Legacy v3 FTS5 deadlock token', 'test', 'Fixed lock', '2026-01-01', '2026-01-02', '2026-01-02');
      PRAGMA user_version = 3;
    `);
    rawV3Alter.close();

    const migV3Res = pgDb40.ensurePlansDbMigrated(v3MigPath40);
    assert.ok(migV3Res && migV3Res.ok && migV3Res.migrated && migV3Res.userVersion === pgDb40.PLANS_DB_SCHEMA_VERSION, `v3 DB must auto-migrate to v${pgDb40.PLANS_DB_SCHEMA_VERSION}`);
    const v3CheckDb = pgDb40.openPlansDb({ dbPath: v3MigPath40, readonly: true });
    const v3PreservedRow = v3CheckDb.prepare("SELECT id, defect_id FROM defect_history WHERE defect_id = 'DEF-V3-MIG1'").get();
    assert.ok(v3PreservedRow && Number(v3PreservedRow.id) >= 1 && v3PreservedRow.defect_id === 'DEF-V3-MIG1', 'v3->v4 migration must preserve DEF-V3-MIG1 with integer id PK');
    const v3FtsRecall = pgDb40.queryHistoricalDefectMemory('/tmp/v3mig', { query: 'deadlock', db: v3CheckDb, includeAllWorkspaces: true });
    assert.ok(v3FtsRecall && v3FtsRecall.hits.some(h => h.defect_id === 'DEF-V3-MIG1'), 'v3->v4 external-content FTS5 rebuild must recall migrated DEF-V3-MIG1');
    pgDb40.closePlansDb(v3CheckDb);
    const ftsDb40 = pgDb40.openPlansDb(tmpPlansDb40);
    const ftsSchemaRow = ftsDb40.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'defect_history_fts'").get();
    assert.ok(ftsSchemaRow && /content\s*=\s*['"]?defect_history['"]?/i.test(ftsSchemaRow.sql) && /content_rowid\s*=\s*['"]?id['"]?/i.test(ftsSchemaRow.sql), `defect_history_fts must be external-content rowid backed (got: ${ftsSchemaRow && ftsSchemaRow.sql})`);
    const ftsTrgs = ftsDb40.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_defect_history_%'").all().map(r => r.name);
    assert.ok(ftsTrgs.includes('trg_defect_history_ai') && ftsTrgs.includes('trg_defect_history_au') && ftsTrgs.includes('trg_defect_history_ad'), 'v4 must install ai/au/ad triggers on defect_history');

    const ftsWsHash = crypto40.createHash('sha256').update(tmpWs40.replace(/\\/g, '/').toLowerCase()).digest('hex').slice(0, 16);
    pgDb40.upsertDefectHistoryEntry(ftsDb40, ftsWsHash, {
      defect_id: 'DEF-G40-FTS1',
      workspace_root: tmpWs40,
      severity: 'P0',
      status: 'OPEN',
      target_file: 'src/hot.js',
      summary: 'XenonOverflow glitch in parser',
      resolution: 'Pending'
    }, '2026-12-06T00:00:00Z');
    const hitIns = pgDb40.queryHistoricalDefectMemory(tmpWs40, { query: 'XenonOverflow', db: ftsDb40 });
    assert.strictEqual(hitIns.hits.length, 1, 'External-content AFTER INSERT trigger must index defect_history_fts');

    pgDb40.upsertDefectHistoryEntry(ftsDb40, ftsWsHash, {
      defect_id: 'DEF-G40-FTS1',
      workspace_root: tmpWs40,
      severity: 'P0',
      status: 'RESOLVED',
      target_file: 'src/hot.js',
      summary: 'ZirconTimeout resolved in parser',
      resolution: 'Patched pool'
    }, '2026-12-06T00:01:00Z');
    const hitOldTerm = pgDb40.queryHistoricalDefectMemory(tmpWs40, { query: 'XenonOverflow', db: ftsDb40 });
    const hitNewTerm = pgDb40.queryHistoricalDefectMemory(tmpWs40, { query: 'ZirconTimeout', db: ftsDb40 });
    assert.strictEqual(hitOldTerm.hits.length, 0, 'AFTER UPDATE trigger must remove stale FTS5 tokens');
    assert.strictEqual(hitNewTerm.hits.length, 1, 'AFTER UPDATE trigger must index updated FTS5 tokens');

    ftsDb40.prepare("DELETE FROM defect_history WHERE defect_id = 'DEF-G40-FTS1'").run();
    const hitAfterDel = pgDb40.queryHistoricalDefectMemory(tmpWs40, { query: 'ZirconTimeout', db: ftsDb40 });
    assert.strictEqual(hitAfterDel.hits.length, 0, 'AFTER DELETE trigger must remove deleted row from defect_history_fts');

    // (c) Prepared-statement cache reuse & close cleanup
    const cacheStateTest = { stage: 'STAGE_1_DISCUSSION', workflow_phase: 'DISCUSSION', active_feature: 'StmtCacheTest', updated_at: new Date().toISOString() };
    pgDb40.saveWorkspaceStateToSqlite(tmpWs40, cacheStateTest, { db: ftsDb40 });
    cacheStateTest.active_feature = 'StmtCacheTest2';
    pgDb40.saveWorkspaceStateToSqlite(tmpWs40, cacheStateTest, { db: ftsDb40 });
    const loadedCacheState = pgDb40.loadWorkspaceStateFromSqlite(tmpWs40, { db: ftsDb40 });
    assert.strictEqual(loadedCacheState.found && loadedCacheState.state.active_feature, 'StmtCacheTest2', 'Repeated cached prepared statements must update and read cleanly');
    assert.strictEqual(pgDb40.closePlansDb(ftsDb40), true, 'closePlansDb must cleanly release non-pooled DB handle and cached statements');

    // (d) SQLite-primary fast-path (PLANNING_GUARD_SQLITE_ONLY=1) skips workspace JSON write & hydrates from SQLite
    const hotDir40 = path.join(tmpWs40Sql, 'src');
    fs.mkdirSync(hotDir40, { recursive: true });
    const sqlOnlyFile40 = path.join(hotDir40, 'only.js');
    fs.writeFileSync(sqlOnlyFile40, 'function onlyFn() {\n  return 1;\n}\nmodule.exports = { onlyFn };\n', 'utf8');
    const txNeon40 = path.join(tmpWs40, 'tx_neon40.jsonl');
    writeAgedTxSync(txNeon40, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).\ncplan' }) + '\n', 'utf8');
    const txHydro40 = path.join(tmpWs40, 'tx_hydro40.jsonl');
    writeAgedTxSync(txHydro40, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh).' }) + '\n', 'utf8');

    process.env.PLANNING_GUARD_SQLITE_ONLY = '1';
    if (fs.existsSync(stateFile40Sql)) fs.unlinkSync(stateFile40Sql);
    pgState40.workspaceCache.clear();
    const sqlOnlyPlan40 = path.join(tmpWs40Sql, 'plan_sql_only.md');
    const cplanSqlOnly = srv40.handleToolCall('planning_cplan', {
      feature: 'SQLite Primary Hydration Test',
      plan_path: sqlOnlyPlan40,
      wave_queue: '[WAVE_PROGRAM: W1=ACTIVE(SqlOnly Wave 1) | W2=PENDING(SqlOnly Wave 2)]',
      ir_ops: [{ seq: '1.1', step: 1, verb: 'EDIT', file: 'src/only.js', locator: '@sym:onlyFn', lines: 'L1-L3', spec: 'Update onlyFn' }],
      transcript_path: txNeon40,
      workspace_path: tmpWs40Sql
    });
    assert.ok(cplanSqlOnly && !cplanSqlOnly.isError, `SQLite-only cplan must succeed (got: ${cplanSqlOnly && cplanSqlOnly.content[0].text})`);
    assert.strictEqual(fs.existsSync(stateFile40Sql), false, 'PLANNING_GUARD_SQLITE_ONLY=1 must skip workspace-<hash>.json write');
    const irMetaCheckDb = pgDb40.openPlansDb({ dbPath: tmpPlansDb40, readonly: true });
    const irProgRow = irMetaCheckDb.prepare('SELECT working_tree_hash FROM programs WHERE workspace_hash = ?').get(wsHash40Sql);
    const irWavesRows = irMetaCheckDb.prepare('SELECT wave_num FROM waves WHERE program_id = ? ORDER BY wave_num').all(`PRG-${wsHash40Sql}`);
    pgDb40.closePlansDb(irMetaCheckDb);
    assert.ok(irProgRow && irProgRow.working_tree_hash, 'Direct ir_ops ingest must persist programs.working_tree_hash');
    assert.strictEqual(irWavesRows.length, 2, 'Direct ir_ops ingest must persist all wave_program waves into SQLite');
    pgState40.workspaceCache.clear();
    const statusHydrated = srv40.handleToolCall('planning_get_status', { workspace_path: tmpWs40Sql });
    assert.ok(statusHydrated && !statusHydrated.isError && statusHydrated.content[0].text.includes('SQLite Primary Hydration Test'), `Cold cache get_status must hydrate from SQLite when workspace JSON is absent (got: ${statusHydrated && statusHydrated.content[0].text})`);
    assert.strictEqual(fs.existsSync(stateFile40Sql), false, 'SQLite hydration read must not create workspace JSON file');

    // Corrupted JSON self-heals from SQLite; throwing SQLite hydrator preserves valid JSON without .corrupt.bak
    fs.mkdirSync(path.dirname(stateFile40Sql), { recursive: true });
    fs.writeFileSync(stateFile40Sql, '{corrupt json', 'utf8');
    pgState40.workspaceCache.clear();
    const healedEntry = pgState40.getWorkspaceEntry(tmpWs40Sql);
    assert.strictEqual(healedEntry && healedEntry.state && healedEntry.state.active_feature, 'SQLite Primary Hydration Test', 'Corrupted workspace JSON must still self-heal from SQLite');
    assert.strictEqual(fs.existsSync(`${stateFile40Sql}.corrupt.bak`), true, 'Corrupted JSON must be archived to .corrupt.bak');
    try { fs.unlinkSync(`${stateFile40Sql}.corrupt.bak`); } catch (_) {}

    fs.writeFileSync(stateFile40Sql, JSON.stringify({ stage: 'STAGE_1_DISCUSSION', workflow_phase: 'DISCUSSION', active_feature: 'ValidJsonPreserved', updated_at: new Date().toISOString() }), 'utf8');
    pgState40.workspaceCache.clear();
    pgState40.registerSqliteStateLoader(() => { throw new Error('Simulated SQLite hydrator failure'); });
    try {
      const preservedEntry = pgState40.getWorkspaceEntry(tmpWs40Sql);
      assert.strictEqual(preservedEntry && preservedEntry.state && preservedEntry.state.active_feature, 'ValidJsonPreserved', 'SQLite hydrator error must not wipe valid workspace JSON');
      assert.strictEqual(fs.existsSync(`${stateFile40Sql}.corrupt.bak`), false, 'SQLite hydrator error must not falsely create .corrupt.bak');
    } finally {
      pgState40.registerSqliteStateLoader(pgDb40.loadWorkspaceStateFromSqlite);
    }
    try { fs.unlinkSync(stateFile40Sql); } catch (_) {}
    pgState40.workspaceCache.clear();
    delete process.env.PLANNING_GUARD_SQLITE_ONLY;

    // Batched steps_completed file_risk_stats aggregation across multiple steps
    fs.writeFileSync(path.join(hotDir40, 'batch_a.js'), 'function batchA() {\n  return 1;\n}\nmodule.exports = { batchA };\n', 'utf8');
    fs.writeFileSync(path.join(hotDir40, 'batch_b.js'), 'function batchB() {\n  return 2;\n}\nmodule.exports = { batchB };\n', 'utf8');
    const batchCplan = srv40.handleToolCall('planning_cplan', {
      feature: 'Batched Risk Aggregation Check',
      ir_ops: [
        { seq: '1.1', step: 1, verb: 'EDIT', file: 'src/batch_a.js', locator: '@sym:batchA', lines: 'L1-L3', spec: 'Update batchA' },
        { seq: '2.1', step: 2, verb: 'EDIT', file: 'src/batch_b.js', locator: '@sym:batchB', lines: 'L1-L3', spec: 'Update batchB' }
      ],
      transcript_path: txNeon40,
      workspace_path: tmpWs40Sql
    });
    assert.ok(batchCplan && !batchCplan.isError, 'Batched risk cplan must succeed');
    const batchUnlock = srv40.handleToolCall('planning_approve_execution', { developer_confirmation: 'sprint', transcript_path: txHydro40, workspace_path: tmpWs40Sql });
    assert.ok(batchUnlock && !batchUnlock.isError, 'Batched risk unlock must succeed');
    fs.writeFileSync(path.join(hotDir40, 'batch_a.js'), 'function batchA() {\n  return 11;\n}\nmodule.exports = { batchA };\n', 'utf8');
    fs.writeFileSync(path.join(hotDir40, 'batch_b.js'), 'function batchB() {\n  return 22;\n}\nmodule.exports = { batchB };\n', 'utf8');
    const batchDone = srv40.handleToolCall('planning_step_complete', { steps_completed: [1, 2], step_summary: 'Completed batched steps 1 and 2', auto_verify: true, skip_delta_check: true, verify_tree_change: false, transcript_path: txHydro40, workspace_path: tmpWs40Sql });
    assert.ok(batchDone && !batchDone.isError, `Batched step_complete must succeed (got: ${batchDone && batchDone.content[0].text})`);
    const batchRiskDb = pgDb40.openPlansDb({ dbPath: tmpPlansDb40, readonly: true });
    const batchRiskRows = batchRiskDb.prepare("SELECT target_file, touch_count FROM file_risk_stats WHERE workspace_hash = ? AND target_file IN ('src/batch_a.js', 'src/batch_b.js')").all(wsHash40Sql);
    pgDb40.closePlansDb(batchRiskDb);
    assert.strictEqual(batchRiskRows.length, 2, `Batched steps_completed must record file_risk_stats for both steps (got: ${JSON.stringify(batchRiskRows)})`);

    const cplanSchemaTool40 = (srv40.TOOLS || []).find(t => t.name === 'planning_cplan');
    assert.ok(cplanSchemaTool40 && cplanSchemaTool40.inputSchema && Array.isArray(cplanSchemaTool40.inputSchema.required) && cplanSchemaTool40.inputSchema.required.includes('feature') && !cplanSchemaTool40.inputSchema.required.includes('plan_path'), 'planning_cplan inputSchema.required must require feature and allow omitting plan_path for ir_ops');

    // (e) file_risk_stats touch/retry/rollback/defect tracking + [HOTSPOT: ...] banner in handleCplan
    const srcDir40 = path.join(tmpWs40, 'src');
    fs.mkdirSync(srcDir40, { recursive: true });
    const hotFile40 = path.join(srcDir40, 'hot.js');
    fs.writeFileSync(hotFile40, 'function hotFn() {\n  return 1;\n}\nmodule.exports = { hotFn };\n', 'utf8');
    const planHot40 = path.join(tmpWs40, 'plan_hot40.md');
    const cplanHot1 = srv40.handleToolCall('planning_cplan', {
      feature: 'Hotspot Risk Tracking Run 1',
      plan_path: planHot40,
      ir_ops: [{ seq: '1.1', step: 1, verb: 'EDIT', file: 'src/hot.js', locator: '@sym:hotFn', lines: 'L1-L3', spec: 'Refactor hotFn' }],
      transcript_path: txNeon40,
      workspace_path: tmpWs40
    });
    assert.ok(cplanHot1 && !cplanHot1.isError, 'First hotspot cplan must succeed');
    const unlHot1 = srv40.handleToolCall('planning_approve_execution', { developer_confirmation: 'sprint', transcript_path: txHydro40, workspace_path: tmpWs40 });
    assert.ok(unlHot1 && !unlHot1.isError, 'Hotspot unlock 1 must succeed');
    const failHot1 = srv40.handleToolCall('planning_step_fail', { step_number: 1, failure_reason: 'Syntax regression', recoverable: true, transcript_path: txHydro40, workspace_path: tmpWs40 });
    assert.ok(failHot1 && !failHot1.isError, 'Recoverable step fail must record retry');
    fs.writeFileSync(hotFile40, 'function hotFn() {\n  return 2;\n}\nmodule.exports = { hotFn };\n', 'utf8');
    const doneHot1 = srv40.handleToolCall('planning_step_complete', { step_number: 1, step_summary: 'Updated hotFn with observed defect', auto_verify: true, defects_observed: ['P0: Memory leak in hotFn'], transcript_path: txHydro40, workspace_path: tmpWs40 });
    assert.ok(doneHot1 && !doneHot1.isError, `Hotspot step complete must succeed (got: ${doneHot1 && doneHot1.content[0].text})`);
    const rbHot1 = srv40.handleToolCall('planning_step_rollback', { step_number: 1, workspace_path: tmpWs40 });
    assert.ok(rbHot1 && !rbHot1.isError, 'Hotspot rollback must succeed');

    const riskCheckDb = pgDb40.openPlansDb({ dbPath: tmpPlansDb40, readonly: true });
    const riskRow = riskCheckDb.prepare("SELECT * FROM file_risk_stats WHERE target_file = 'src/hot.js'").get();
    pgDb40.closePlansDb(riskCheckDb);
    assert.ok(riskRow && riskRow.touch_count >= 1 && riskRow.retry_count >= 1 && riskRow.rollback_count >= 1 && riskRow.defect_count >= 1, `file_risk_stats must record touch/retry/rollback/defect counts (got: ${JSON.stringify(riskRow)})`);

    // (f) & (g) Direct ir_ops ingest with omitted plan_path + British English normalisation + [HOTSPOT: ...] + xplan PASS job_metrics + threshold VACUUM
    const cplanHot2 = srv40.handleToolCall('planning_cplan', {
      feature: 'Direct IR Ops Color Optimization',
      ir_ops: [{ seq: '1.1', step: 1, verb: 'EDIT', file: 'src/hot.js', locator: '@sym:hotFn', lines: 'L1-L3', spec: 'Normalize color behavior in hotFn' }],
      transcript_path: txNeon40,
      workspace_path: tmpWs40
    });
    assert.ok(cplanHot2 && !cplanHot2.isError, `Direct ir_ops cplan without plan_path must succeed (got: ${cplanHot2 && cplanHot2.content[0].text})`);
    const hotBannerText = cplanHot2.content[0].text;
    assert.ok(hotBannerText.includes('[HOTSPOT:') && hotBannerText.includes('src/hot.js'), `handleCplan must surface [HOTSPOT: ...] for src/hot.js (got: ${hotBannerText})`);
    const wsStateAfterIr = pgState40.getWorkspaceEntry(tmpWs40).state;
    const derivedPlanFile = wsStateAfterIr && wsStateAfterIr.plan && wsStateAfterIr.plan.plan_path;
    assert.strictEqual(derivedPlanFile, 'sqlite://plans.db', `Omitted plan_path with ir_ops must store sqlite://plans.db with zero disk .md writes (got: ${derivedPlanFile})`);
    assert.strictEqual(fs.existsSync(path.join(path.dirname(tmpPlansDb40), 'ir_plans')), false, 'Omitted plan_path with ir_ops must NOT create ir_plans directory on disk');
    const irNormDb = pgDb40.openPlansDb({ dbPath: tmpPlansDb40, readonly: true });
    const irNormOpRow = irNormDb.prepare('SELECT spec_text FROM ops WHERE target_file = ? ORDER BY rowid DESC LIMIT 1').get('src/hot.js');
    pgDb40.closePlansDb(irNormDb);
    assert.ok(irNormOpRow && irNormOpRow.spec_text.includes('colour') && irNormOpRow.spec_text.includes('behaviour'), `Direct ir_ops compilation must normalise British English in SQLite (got: ${irNormOpRow && irNormOpRow.spec_text})`);

    const unlHot2 = srv40.handleToolCall('planning_approve_execution', { developer_confirmation: 'sprint', transcript_path: txHydro40, workspace_path: tmpWs40 });
    assert.ok(unlHot2 && !unlHot2.isError, 'Second unlock must succeed');
    const failHot2 = srv40.handleToolCall('planning_step_fail', { step_number: 1, failure_reason: 'Initial attempt retry check', recoverable: true, transcript_path: txHydro40, workspace_path: tmpWs40 });
    assert.ok(failHot2 && !failHot2.isError, 'Recoverable step fail in cplanHot2 must succeed');
    fs.writeFileSync(hotFile40, 'function hotFn() {\n  return 3;\n}\nmodule.exports = { hotFn };\n', 'utf8');
    const doneHot2 = srv40.handleToolCall('planning_step_complete', { step_number: 1, step_summary: 'Completed optimised hotFn', auto_verify: true, transcript_path: txHydro40, workspace_path: tmpWs40 });
    assert.ok(doneHot2 && !doneHot2.isError, `Second step complete must succeed (got: ${doneHot2 && doneHot2.content[0].text})`);

    const xplanPass40 = srv40.handleToolCall('planning_get_status', { mark_xplan_verdict: 'PASS', transcript_path: txNeon40, workspace_path: tmpWs40 });
    assert.ok(xplanPass40 && !xplanPass40.isError, `xplan PASS must succeed (got: ${xplanPass40 && xplanPass40.content[0].text})`);
    const passText40 = xplanPass40.content[0].text;
    assert.ok(passText40.includes('METRICS_SAVED=true') && passText40.includes('VACUUM=false'), `[SQLITE_CLEANUP] must report METRICS_SAVED=true and gated VACUUM=false below 16 freelist pages (got: ${passText40})`);
    const jmRes40 = pgDb40.queryJobMetricsInSqlite(tmpWs40, { dbPath: tmpPlansDb40 });
    assert.ok(jmRes40 && jmRes40.ok && jmRes40.metrics.length >= 1, 'job_metrics must persist permanent telemetry after cleanupCompletedJob');
    assert.strictEqual(jmRes40.metrics[0].steps_total, 1, 'job_metrics steps_total must match');
    assert.strictEqual(jmRes40.metrics[0].first_pass_steps, 0, 'Prior failure (previous_failures) must exclude step 1 from first_pass_steps');
    assert.strictEqual(jmRes40.metrics[0].retry_count, 1, 'job_metrics retry_count must record 1 retry');

    const forceVacRes40 = pgDb40.cleanupCompletedJob(tmpWs40Sql, {
      dbPath: tmpPlansDb40,
      forceVacuum: true,
      metricsPayload: { feature: 'Forced Vacuum Check', steps_total: 3, first_pass_steps: 2, retry_count: 1 }
    });
    assert.strictEqual(forceVacRes40.ok && forceVacRes40.vacuumed && forceVacRes40.metricsSaved, true, 'cleanupCompletedJob with forceVacuum=true must run VACUUM and save metrics');
    assert.strictEqual(Object.keys(srv40).length, 112, 'server.js must preserve exact 112 exports');

    assert.strictEqual(fs.existsSync(path.join(path.dirname(tmpPlansDb40), 'plan_view.md')), false, 'Default ir_ops cplan without render_view must not write plan_view.md');
    const g40Elapsed = Date.now() - g40Start;
    results.push({ name: g40Name, status: 'PASSED', elapsed: g40Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g40Name}... PASSED [OK] (${g40Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g40Elapsed = Date.now() - g40Start;
    results.push({ name: g40Name, status: 'FAILED', elapsed: g40Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g40Name}... FAILED [ERR] (${g40Elapsed}ms): ${err.message}`);
  } finally {
    try { pgDb40.closeAllPlansDbs(); } catch (closeErr) { void closeErr; }
    if (prevPlansDbEnv40 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDbEnv40;
    if (prevDefectsEnv40 === undefined) delete process.env.PLANNING_GUARD_DEFECT_LEDGER;
    else process.env.PLANNING_GUARD_DEFECT_LEDGER = prevDefectsEnv40;
    if (prevSgDefEnv40 === undefined) delete process.env.SESSION_GUARD_DEFECT_LEDGER;
    else process.env.SESSION_GUARD_DEFECT_LEDGER = prevSgDefEnv40;
    if (prevSqliteOnlyEnv40 === undefined) delete process.env.PLANNING_GUARD_SQLITE_ONLY;
    else process.env.PLANNING_GUARD_SQLITE_ONLY = prevSqliteOnlyEnv40;
    try { if (fs.existsSync(tmpWs40)) fs.rmSync(tmpWs40, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(tmpStateDir40)) fs.rmSync(tmpStateDir40, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(stateFile40)) fs.unlinkSync(stateFile40); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(stateFile40Sql)) fs.unlinkSync(stateFile40Sql); } catch (cleanupErr) { void cleanupErr; }
    try { if (manifestFile40 && fs.existsSync(manifestFile40)) fs.unlinkSync(manifestFile40); } catch (cleanupErr) { void cleanupErr; }
    try { if (manifestFile40Sql && fs.existsSync(manifestFile40Sql)) fs.unlinkSync(manifestFile40Sql); } catch (cleanupErr) { void cleanupErr; }
    try { if (waveDir40 && fs.existsSync(waveDir40)) fs.rmSync(waveDir40, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { if (waveDir40Sql && fs.existsSync(waveDir40Sql)) fs.rmSync(waveDir40Sql, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { srv40.clearWorkspaceBackups(tmpWs40); } catch (cleanupErr) { void cleanupErr; }
    try { srv40.clearWorkspaceBackups(tmpWs40Sql); } catch (cleanupErr) { void cleanupErr; }
  }
  }

  // Gate 41: RFC-003 v5.3.0 Wave 2 Named Plan Archives, Auto-Compression, Module Invariants, UI Baselines, Precision Browser Plans & Lazy planning_archive Tool
  if (shouldRunGate('1.41')) {
  const g41Name = '1.41 RFC-003 v5.3.0 Wave 2: Named Plan Archives, Auto-Compression, Module Invariants, UI Baselines, Precision Browser Plans & Lazy planning_archive Tool';
  total++;
  const g41Start = Date.now();
  const os41 = require('node:os');
  const crypto41 = require('node:crypto');
  const prevPlansDbEnv41 = process.env.PLANNING_GUARD_PLANS_DB;
  const prevDefectsEnv41 = process.env.PLANNING_GUARD_DEFECT_LEDGER;
  const tmpWs41 = fs.mkdtempSync(path.join(os41.tmpdir(), 'pg_gate41_ws_'));
  const tmpStateDir41 = fs.mkdtempSync(path.join(os41.tmpdir(), 'pg_gate41_state_'));
  const tmpPlansDb41 = path.join(tmpStateDir41, 'plans_gate41.db');
  const tmpWave1Db41 = path.join(tmpStateDir41, 'plans_wave1_legacy.db');
  const tmpDefects41 = path.join(tmpStateDir41, 'defects_gate41.jsonl');
  const srv41 = require(SERVER_PATH);
  const pgDb41 = require(path.join(__dirname, 'pg_db.js'));
  const wsHash41 = crypto41.createHash('sha256').update(tmpWs41.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const stateFile41 = path.join(getIsolatedPgHome(os41.homedir()), 'workspaces', `workspace-${wsHash41}.json`);
  const manifestFile41 = srv41.getSprintManifestPath(tmpWs41);
  const waveDir41 = srv41.getWaveManifestDir(tmpWs41);
  try {
    pgDb41.closeAllPlansDbs();

    // 1. Wave-1 v4 DB auto-upgrade via ensurePlansDbMigrated()
    const DatabaseSync41 = pgDb41.getDatabaseSync();
    assert.ok(DatabaseSync41, 'node:sqlite DatabaseSync must be available for Gate 41');
    const seedDb41 = pgDb41.openPlansDb(tmpWave1Db41);
    seedDb41.exec('DROP TABLE IF EXISTS plan_archives; DROP TABLE IF EXISTS module_invariants; DROP TABLE IF EXISTS ui_baselines; PRAGMA user_version = 4;');
    pgDb41.closePlansDb(seedDb41);
    const migRes41 = pgDb41.ensurePlansDbMigrated(tmpWave1Db41);
    assert.strictEqual(migRes41.ok && migRes41.migrated, true, `Wave-1 v4 DB missing Wave 2 tables must trigger migration: ${JSON.stringify(migRes41)}`);
    assert.notStrictEqual(migRes41.alreadyCurrent, true, 'Wave-1 v4 DB must not return alreadyCurrent=true before Wave 2 tables exist');
    const verifyMigDb = new DatabaseSync41(tmpWave1Db41, { readOnly: true });
    const w2TblCnt = verifyMigDb.prepare("SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name IN ('plan_archives', 'module_invariants', 'ui_baselines')").get();
    verifyMigDb.close();
    assert.strictEqual(Number(w2TblCnt && w2TblCnt.cnt), 3, 'All 3 Wave 2 tables must exist after ensurePlansDbMigrated()');
    const migRes41Second = pgDb41.ensurePlansDbMigrated(tmpWave1Db41);
    assert.strictEqual(migRes41Second.ok && migRes41Second.alreadyCurrent && !migRes41Second.migrated, true, 'Second ensurePlansDbMigrated() call must return alreadyCurrent=true');

    // 2. Setup isolated Gate 41 workspace + plans.db
    process.env.PLANNING_GUARD_PLANS_DB = tmpPlansDb41;
    process.env.PLANNING_GUARD_DEFECT_LEDGER = tmpDefects41;
    fs.mkdirSync(path.join(tmpWs41, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpWs41, 'src', 'diary_grid.js'), 'function renderDiary() {\n  return "v1";\n}\nmodule.exports = { renderDiary };\n', 'utf8');

    const paddingBlock = Array.from({ length: 45 }, (_, i) => `PadSpec_${i + 1}:zlib_payload_threshold_check`).join(' | ');
    const planPath41A = path.join(tmpWs41, 'plan_a.md');
    const planContent41A = [
      '[ANIR_PLAN | VER: 4.2 | PROFILE: HYDROGEN]',
      `[META: FEATURE := Initial Superseded Blueprint | WORKSPACE := ${tmpWs41.replace(/\\/g, '/')} | VCS := NONE]`,
      `[BLIND_SPOTS: BS_01: Ensure superseded plan is archived safely | ${paddingBlock}]`,
      '[STEP_1 | MODEL: HYDROGEN_HIGH | DEPS: NONE | TITLE: Update diary grid initial draft]',
      '[OP_1.1: EDIT src/diary_grid.js #L1-L4 | ANCHOR: "function renderDiary() {" | SPEC: Draft update]',
      '[NO_COLLISION_1: file="src/diary_grid.js" | token="renderDiaryDraft"]',
      '[CONTRACT_1: Pure ASCII]',
      '[PROBE_1: node --check src/diary_grid.js]',
      '[HYGIENE_1: file="src/diary_grid.js" BOM=0 !EMDASH !NONASCII]',
      '[SWEEP_1: path="src/diary_grid.js" | pattern="jQuery" | expect=0]',
      '[ASSERT_1: file="src/diary_grid.js" | contains="renderDiary"]',
      '[VERIFY_1: node --check src/diary_grid.js]',
      '[COMPLETE_1: auto_verify: true | verify_tree_change: true]'
    ].join('\n');
    fs.writeFileSync(planPath41A, planContent41A, 'utf8');

    const cplan41A = srv41.handleToolCall('planning_cplan', {
      feature: 'Initial Superseded Blueprint',
      plan_path: planPath41A,
      bypass_model_gate: true,
      workspace_path: tmpWs41
    });
    assert.ok(!cplan41A.isError, `Initial cplan failed: ${cplan41A.content[0].text}`);

    // 3. Second cplan supersedes unfinished plan A -> auto-archives SUPERSEDED (30d rolling)
    const planPath41B = path.join(tmpWs41, 'plan_b.md');
    const planContent41B = [
      '[ANIR_PLAN | VER: 4.2 | PROFILE: HYDROGEN]',
      `[META: FEATURE := LibDiary Grid Wave 1 | WORKSPACE := ${tmpWs41.replace(/\\/g, '/')} | VCS := NONE]`,
      `[BLIND_SPOTS: BS_01: Verify auto-archive on final-wave XPLAN_PASSED with zlib compression | ${paddingBlock}]`,
      '[STEP_1 | MODEL: HYDROGEN_HIGH | DEPS: NONE | TITLE: Upgrade renderDiary to v2]',
      '[OP_1.1: EDIT src/diary_grid.js #L1-L4 | ANCHOR: "function renderDiary() {" | SPEC: Return v2]',
      '[NO_COLLISION_1: file="src/diary_grid.js" | token="renderDiaryV2"]',
      '[CONTRACT_1: Pure ASCII]',
      '[PROBE_1: node --check src/diary_grid.js]',
      '[HYGIENE_1: file="src/diary_grid.js" BOM=0 !EMDASH !NONASCII]',
      '[SWEEP_1: path="src/diary_grid.js" | pattern="jQuery" | expect=0]',
      '[ASSERT_1: file="src/diary_grid.js" | contains="v2"]',
      '[VERIFY_1: node --check src/diary_grid.js]',
      '[COMPLETE_1: auto_verify: true | verify_tree_change: true]'
    ].join('\n');
    fs.writeFileSync(planPath41B, planContent41B, 'utf8');

    const cplan41B = srv41.handleToolCall('planning_cplan', {
      feature: 'LibDiary Grid Wave 1',
      plan_path: planPath41B,
      bypass_model_gate: true,
      workspace_path: tmpWs41
    });
    assert.ok(!cplan41B.isError, `Second cplan failed: ${cplan41B.content[0].text}`);
    assert.ok(cplan41B.content[0].text.includes('[ARCHIVE_SUPERSEDED:'), `Second cplan must emit [ARCHIVE_SUPERSEDED]: ${cplan41B.content[0].text}`);
    assert.ok(cplan41B.content[0].text.includes('RETENTION=rolling(30d)'), `Superseded archive must default to 30d rolling retention: ${cplan41B.content[0].text}`);

    // 4. Execute step 1 and mark XPLAN_PASSED -> auto-archive with zlib + consequence-aware NEXT_STEP_GUIDE
    const unlock41 = srv41.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      bypass_model_gate: true,
      workspace_path: tmpWs41
    });
    assert.ok(!unlock41.isError, `Unlock failed: ${unlock41.content[0].text}`);
    fs.writeFileSync(path.join(tmpWs41, 'src', 'diary_grid.js'), 'function renderDiary() {\n  return "v2";\n}\nmodule.exports = { renderDiary };\n', 'utf8');
    const done41 = srv41.handleToolCall('planning_step_complete', {
      step_number: 1,
      step_summary: 'Upgraded renderDiary to v2',
      auto_verify: true,
      verify_cmd: 'node --check src/diary_grid.js',
      verify_tree_change: true,
      workspace_path: tmpWs41
    });
    assert.ok(!done41.isError, `Step 1 complete failed: ${done41.content[0].text}`);

    const xplan41 = srv41.handleToolCall('planning_get_status', {
      mark_xplan_verdict: 'PASS',
      workspace_path: tmpWs41
    });
    assert.ok(!xplan41.isError, `XPLAN_PASSED failed: ${xplan41.content[0].text}`);
    const xplanTxt41 = xplan41.content[0].text;
    assert.ok(xplanTxt41.includes('[PLAN_ARCHIVED:'), `XPLAN_PASSED must emit [PLAN_ARCHIVED]: ${xplanTxt41}`);
    assert.ok(xplanTxt41.includes('CODEC=zlib'), `Archive >2048B must compress with zlib: ${xplanTxt41}`);
    assert.ok(xplanTxt41.includes('[ARCHIVE_RETENTION:') && xplanTxt41.includes('[NEXT_CONSEQUENCE:'), `NEXT_STEP_GUIDE must include consequence-aware archive lines: ${xplanTxt41}`);

    const arcIdMatch41 = xplanTxt41.match(/\[PLAN_ARCHIVED:\s*(ARC-[A-Za-z0-9_-]+)/);
    assert.ok(arcIdMatch41, `Could not parse archive_id from: ${xplanTxt41}`);
    const xplanArcId = arcIdMatch41[1];

    const getRes41 = srv41.handleToolCall('planning_archive', {
      action: 'get',
      archive_id: xplanArcId,
      workspace_path: tmpWs41
    });
    assert.ok(!getRes41.isError && getRes41.content[0].text.includes('[ARCHIVE_VERIFIED: SHA256=') && getRes41.content[0].text.includes('CODEC=zlib'), `planning_archive(get) failed: ${getRes41.content[0].text}`);

    // 5. Retroactive pin to LibDiary + automatic Brotli upgrade at >=5 jobs
    const pinRes41 = srv41.handleToolCall('planning_archive', {
      action: 'pin',
      archive_id: xplanArcId,
      collection: 'LibDiary',
      workspace_path: tmpWs41
    });
    assert.ok(!pinRes41.isError && pinRes41.content[0].text.includes('collection `LibDiary`') && pinRes41.content[0].text.includes('retention=permanent'), `pin failed: ${pinRes41.content[0].text}`);

    let fifthArcId = '';
    for (let j = 2; j <= 5; j++) {
      const addRes = pgDb41.archiveActivePlanInSqlite(tmpWs41, {
        dbPath: tmpPlansDb41,
        status: 'XPLAN_PASSED',
        collectionName: 'LibDiary',
        feature: `LibDiary Wave ${j} Feature`,
        waveNum: j,
        planContent: `# Wave ${j}\n${paddingBlock}`,
        stateSnapshot: {
          feature: `LibDiary Wave ${j} Feature`,
          collection: 'LibDiary',
          steps: [`Step 1 for Wave ${j}`],
          completed_steps: [1],
          target_files: [`src/diary_wave_${j}.js`]
        }
      });
      assert.strictEqual(addRes.ok && addRes.archived, true, `Wave ${j} archive failed`);
      if (j === 5) fifthArcId = addRes.archiveId;
    }

    const listLib41 = pgDb41.listPlanArchivesInSqlite(tmpWs41, { dbPath: tmpPlansDb41, collection: 'LibDiary', readonly: true });
    assert.strictEqual(listLib41.archives.length, 5, `Expected 5 LibDiary archives, got ${listLib41.archives.length}`);
    assert.ok(listLib41.archives.every(a => a.compression_codec === 'brotli' && a.retention_mode === 'permanent' && a.expires_at === null), `All 5 LibDiary archives must auto-upgrade to brotli with permanent retention: ${JSON.stringify(listLib41.archives.map(a => ({ id: a.archive_id, codec: a.compression_codec, ret: a.retention_mode })))}`);

    // 6. Verified Markdown export + path traversal rejection
    const exportPath41 = path.join(tmpWs41, 'exports', 'libdiary_export.md');
    const expRes41 = srv41.handleToolCall('planning_archive', {
      action: 'export',
      collection: 'LibDiary',
      out_path: exportPath41,
      workspace_path: tmpWs41
    });
    assert.ok(!expRes41.isError && expRes41.content[0].text.includes('ARCHIVE_EXPORTED'), `Export failed: ${expRes41.content[0].text}`);
    assert.ok(fs.existsSync(exportPath41), 'Exported Markdown file must exist');
    const exportedMd41 = fs.readFileSync(exportPath41, 'utf8');
    assert.ok(exportedMd41.includes('LibDiary Wave 5 Feature') && exportedMd41.includes('Verified SHA-256'), 'Exported Markdown must include verified archive content');

    const badExpRes41 = srv41.handleToolCall('planning_archive', {
      action: 'export',
      collection: 'LibDiary',
      out_path: path.resolve(tmpWs41, '..', 'outside_traversal_blocked.md'),
      workspace_path: tmpWs41
    });
    assert.ok(badExpRes41.isError && badExpRes41.content[0].text.includes('PATH_TRAVERSAL_BLOCKED'), `Out-of-bounds export must fail closed: ${badExpRes41.content[0].text}`);

    // 7. 1-byte tamper -> CHECKSUM_MISMATCH
    const tamperDb41 = new DatabaseSync41(tmpPlansDb41);
    const origBlobRow = tamperDb41.prepare('SELECT payload_blob FROM plan_archives WHERE archive_id = ?').get(fifthArcId);
    const tamperedBuf = Buffer.from(origBlobRow.payload_blob);
    tamperedBuf[Math.floor(tamperedBuf.length / 2)] ^= 0xFF;
    tamperDb41.prepare('UPDATE plan_archives SET payload_blob = ? WHERE archive_id = ?').run(tamperedBuf, fifthArcId);
    tamperDb41.close();

    const tamperGet41 = srv41.handleToolCall('planning_archive', {
      action: 'get',
      archive_id: fifthArcId,
      workspace_path: tmpWs41
    });
    assert.ok(tamperGet41.isError && tamperGet41.content[0].text.includes('CHECKSUM_MISMATCH'), `1-byte tamper must trigger CHECKSUM_MISMATCH: ${tamperGet41.content[0].text}`);

    // 8. Two-step delete (dry-run vs confirm: true) + rolling TTL preserving permanent pinned rows
    const delDry41 = srv41.handleToolCall('planning_archive', {
      action: 'delete',
      archive_id: fifthArcId,
      workspace_path: tmpWs41
    });
    assert.ok(!delDry41.isError && delDry41.content[0].text.includes('DRY_RUN_PREVIEW'), `Delete without confirm must return dry-run preview: ${delDry41.content[0].text}`);
    assert.strictEqual(pgDb41.listPlanArchivesInSqlite(tmpWs41, { dbPath: tmpPlansDb41, collection: 'LibDiary', readonly: true }).archives.length, 5, 'Dry-run delete must remove 0 rows');

    const delConfirm41 = srv41.handleToolCall('planning_archive', {
      action: 'delete',
      archive_id: fifthArcId,
      confirm: true,
      workspace_path: tmpWs41
    });
    assert.ok(!delConfirm41.isError && delConfirm41.content[0].text.includes('ARCHIVE DELETED'), `Confirmed delete failed: ${delConfirm41.content[0].text}`);
    assert.strictEqual(pgDb41.listPlanArchivesInSqlite(tmpWs41, { dbPath: tmpPlansDb41, collection: 'LibDiary', readonly: true }).archives.length, 4, 'Confirmed delete must remove 1 row');

    const ttlDb41 = new DatabaseSync41(tmpPlansDb41);
    const pastIso = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    ttlDb41.prepare("UPDATE plan_archives SET expires_at = ? WHERE retention_mode = 'rolling'").run(pastIso);
    ttlDb41.close();
    const purgeRes41 = pgDb41.purgeExpiredRollingArchives(tmpWs41, { dbPath: tmpPlansDb41 });
    assert.ok(purgeRes41.ok && purgeRes41.purged >= 1, `Expected expired rolling archive purge >= 1, got ${JSON.stringify(purgeRes41)}`);
    assert.strictEqual(pgDb41.listPlanArchivesInSqlite(tmpWs41, { dbPath: tmpPlansDb41, collection: 'LibDiary', readonly: true }).archives.length, 4, 'Rolling TTL purge must NEVER delete permanent pinned LibDiary rows');

    // 9. module_invariants CRUD + cplan auto-attach
    const invSave41 = srv41.handleToolCall('planning_archive', {
      action: 'invariant',
      sub_action: 'save',
      collection: 'LibDiary',
      target_pattern: '*diary*',
      rule_text: 'Never drop audit timestamps in LibDiary tables',
      severity: 'P0',
      workspace_path: tmpWs41
    });
    assert.ok(!invSave41.isError && invSave41.content[0].text.includes('MODULE_INVARIANT_SAVED'), `Invariant save failed: ${invSave41.content[0].text}`);
    const invIdMatch41 = invSave41.content[0].text.match(/`(INV-[A-Za-z0-9_-]+)`/);
    assert.ok(invIdMatch41, `Could not parse invariant_id: ${invSave41.content[0].text}`);

    const cplan41C = srv41.handleToolCall('planning_cplan', {
      feature: 'LibDiary Wave 6 Polish',
      collection: 'LibDiary',
      plan_path: planPath41B,
      bypass_model_gate: true,
      workspace_path: tmpWs41
    });
    assert.ok(!cplan41C.isError, `Collection cplan failed: ${cplan41C.content[0].text}`);
    assert.ok(cplan41C.content[0].text.includes('[MODULE_INVARIANTS:') && cplan41C.content[0].text.includes('Never drop audit timestamps'), `cplan must auto-attach matching [MODULE_INVARIANTS]: ${cplan41C.content[0].text}`);
    assert.ok(cplan41C.content[0].text.includes('[COLLECTION_CONTEXT: LibDiary'), `cplan must auto-attach [COLLECTION_CONTEXT]: ${cplan41C.content[0].text}`);

    const invDel41 = srv41.handleToolCall('planning_archive', {
      action: 'invariant',
      sub_action: 'delete',
      invariant_id: invIdMatch41[1],
      workspace_path: tmpWs41
    });
    assert.ok(!invDel41.isError && invDel41.content[0].text.includes('MODULE_INVARIANT_DELETED'), `Invariant delete failed: ${invDel41.content[0].text}`);

    // 10. ui_baselines save & whitespace/Tabulator regression diff
    const baseSave41 = srv41.handleToolCall('planning_archive', {
      action: 'baseline',
      sub_action: 'save',
      collection: 'LibDiary',
      route_or_modal: '/diary/grid',
      viewport: '1920x1080',
      geometry: {
        whitespace_ratio: 0.24,
        horizontal_overflow_px: 0,
        clipped_elements: 0,
        dialog_clipped: false,
        tabulator_headers: 6,
        tabulator_rows: 25,
        tabulator_misaligned_cols: 0
      },
      workspace_path: tmpWs41
    });
    assert.ok(!baseSave41.isError && baseSave41.content[0].text.includes('UI_BASELINE_SAVED'), `Baseline save failed: ${baseSave41.content[0].text}`);

    const baseDiffOk41 = srv41.handleToolCall('planning_archive', {
      action: 'baseline',
      sub_action: 'diff',
      collection: 'LibDiary',
      route_or_modal: '/diary/grid',
      viewport: '1920x1080',
      geometry: {
        whitespace_ratio: 0.28,
        horizontal_overflow_px: 0,
        clipped_elements: 0,
        dialog_clipped: false,
        tabulator_headers: 6,
        tabulator_rows: 25,
        tabulator_misaligned_cols: 0
      },
      workspace_path: tmpWs41
    });
    assert.ok(!baseDiffOk41.isError && baseDiffOk41.content[0].text.includes('[UI_BASELINE_PASS:'), `Clean UI baseline diff must pass: ${baseDiffOk41.content[0].text}`);

    const baseDiffFail41 = srv41.handleToolCall('planning_archive', {
      action: 'baseline',
      sub_action: 'diff',
      collection: 'LibDiary',
      route_or_modal: '/diary/grid',
      viewport: '1920x1080',
      geometry: {
        whitespace_ratio: 0.41,
        horizontal_overflow_px: 18,
        clipped_elements: 2,
        dialog_clipped: true,
        tabulator_headers: 5,
        tabulator_rows: 0,
        tabulator_misaligned_cols: 2
      },
      workspace_path: tmpWs41
    });
    const diffFailTxt = baseDiffFail41.content[0].text;
    assert.ok(
      diffFailTxt.includes('[UI_BASELINE_REGRESSION:') &&
      diffFailTxt.includes('WHITESPACE_JUMP') &&
      diffFailTxt.includes('HORIZONTAL_OVERFLOW') &&
      diffFailTxt.includes('DIALOG_CLIPPED') &&
      diffFailTxt.includes('TABULATOR_COLUMN_MISALIGNMENT') &&
      diffFailTxt.includes('TABULATOR_EMPTY_ROWS'),
      `UI baseline regression diff missed expected codes: ${diffFailTxt}`
    );

    // 11. browser_plan Part 1/Part 2 + help + metrics + 13 tools (lazy) + 112 exports
    const bpRes41 = srv41.handleToolCall('planning_archive', {
      action: 'browser_plan',
      collection: 'LibDiary',
      workspace_path: tmpWs41
    });
    const bpTxt = bpRes41.content[0].text;
    assert.ok(!bpRes41.isError, `browser_plan failed: ${bpTxt}`);
    assert.ok(
      bpTxt.includes('Part 1: Complete Job / Collection Coverage Matrix') &&
      bpTxt.includes('LATEST_WAVE') &&
      bpTxt.includes('PRIOR_WAVE') &&
      bpTxt.includes('Part 2: Adversarial Dialog, Tabulator & Whitespace DOM Audit Rubric') &&
      bpTxt.includes('1920x1080') &&
      bpTxt.includes('1366x768') &&
      bpTxt.includes('tabulator_misaligned_cols'),
      `browser_plan missing required Part 1 / Part 2 markers:\n${bpTxt}`
    );

    const helpRes41 = srv41.handleToolCall('planning_archive', { action: 'help', workspace_path: tmpWs41 });
    assert.ok(!helpRes41.isError && helpRes41.content[0].text.includes('Retention Consequence') && helpRes41.content[0].text.includes('confirm: true'), 'planning_archive(help) missing guidance');

    const metRes41 = srv41.handleToolCall('planning_archive', { action: 'metrics', workspace_path: tmpWs41 });
    assert.ok(
      !metRes41.isError &&
      metRes41.content[0].text.includes('[ARCHIVE_METRICS:') &&
      metRes41.content[0].text.includes('[JOB_METRICS: JOBS=1 | FIRST_PASS=100%'),
      `planning_archive(metrics) must report real camelCase job metrics (JOBS=1 | FIRST_PASS=100%): ${metRes41.content[0].text}`
    );

    // 12. Wave 2 remediation regression checks (DEF-5dbd09ee, DEF-39530a62, DEF-f4efa729, DEF-f1a71b0d)
    const tmpWave1RoDb41 = path.join(tmpStateDir41, 'plans_wave1_ro.db');
    const seedRoDb41 = pgDb41.openPlansDb(tmpWave1RoDb41);
    seedRoDb41.exec('DROP TABLE IF EXISTS plan_archives; DROP TABLE IF EXISTS module_invariants; DROP TABLE IF EXISTS ui_baselines; PRAGMA user_version = 4;');
    pgDb41.closePlansDb(seedRoDb41);
    const roArc41 = pgDb41.listPlanArchivesInSqlite(tmpWs41, { dbPath: tmpWave1RoDb41, readonly: true });
    assert.strictEqual(roArc41.ok && roArc41.archives.length === 0, true, `Read-only listPlanArchivesInSqlite must not throw on Wave-1 DB: ${JSON.stringify(roArc41)}`);
    const roInv41 = pgDb41.queryMatchingInvariantsInSqlite(tmpWs41, { targetFiles: ['src/diary_grid.js'] }, { dbPath: tmpWave1RoDb41 });
    assert.strictEqual(roInv41.ok && roInv41.invariants.length === 0, true, `Read-only queryMatchingInvariantsInSqlite must not throw on Wave-1 DB: ${JSON.stringify(roInv41)}`);

    const snapObjWs41 = path.join(tmpWs41, 'snap_fallback_ws');
    const snapObjRes41 = pgDb41.archiveActivePlanInSqlite(snapObjWs41, {
      dbPath: tmpPlansDb41,
      status: 'SUPERSEDED',
      retentionMode: 'rolling',
      ttlDays: 30,
      collectionName: 'SupersededSnap',
      feature: 'Snapshot Fallback Object Steps',
      stateSnapshot: {
        feature: 'Snapshot Fallback Object Steps',
        collection: 'SupersededSnap',
        steps: ['Step 1 obj completed'],
        completed_steps: [{ step: 1, status: 'COMPLETED' }],
        target_files: ['src/snap_fallback.js']
      }
    });
    assert.strictEqual(snapObjRes41.ok && snapObjRes41.archived, true, 'Snapshot fallback archive failed');
    const snapObjGet41 = pgDb41.getPlanArchiveInSqlite(snapObjWs41, snapObjRes41.archiveId, { dbPath: tmpPlansDb41 });
    assert.strictEqual(snapObjGet41.ok && snapObjGet41.archive.steps_completed === 1, true, 'Object completed_steps entry must normalise to steps_completed=1');

    const supCollRes41 = pgDb41.archiveActivePlanInSqlite(tmpWs41, {
      dbPath: tmpPlansDb41,
      status: 'SUPERSEDED',
      retentionMode: 'rolling',
      ttlDays: 30,
      collectionName: 'SupersededColl',
      feature: 'Superseded Collection Draft',
      stateSnapshot: {
        feature: 'Superseded Collection Draft',
        collection: 'SupersededColl',
        steps: ['Step 1'],
        completed_steps: [],
        target_files: ['src/superseded.js']
      }
    });
    assert.strictEqual(supCollRes41.ok && supCollRes41.archived, true, 'Rolling SUPERSEDED collection archive failed');
    const listAll41 = srv41.handleToolCall('planning_archive', { action: 'list', workspace_path: tmpWs41 });
    const listAllTxt = listAll41.content[0].text;
    assert.ok(
      !listAll41.isError &&
      listAllTxt.includes('collection=SupersededColl rolling (') &&
      !listAllTxt.includes('collection=SupersededColl (permanent)') &&
      !/- \*\*Pinned Collections\*\*:[^\n]*SupersededColl/.test(listAllTxt),
      `Rolling SUPERSEDED collection archive must not be labelled permanent or pinned:\n${listAllTxt}`
    );

    const scopedInv41 = pgDb41.saveModuleInvariantInSqlite(tmpWs41, {
      collection: 'LibDiary',
      target_pattern: '*diary**',
      rule_text: 'Scoped LibDiary wildcard rule',
      severity: 'P1'
    }, { dbPath: tmpPlansDb41 });
    assert.strictEqual(scopedInv41.ok, true, 'Scoped invariant save failed');
    const crossCollInv41 = pgDb41.queryMatchingInvariantsInSqlite(tmpWs41, {
      collection: 'OtherApp',
      targetFiles: ['src/diary_grid.js'],
      feature: 'OtherApp Diary'
    }, { dbPath: tmpPlansDb41 });
    assert.strictEqual(crossCollInv41.invariants.length, 0, 'Collection-scoped invariant must NOT leak into OtherApp');
    const nonMatchPatInv41 = pgDb41.queryMatchingInvariantsInSqlite(tmpWs41, {
      collection: 'LibDiary',
      targetFiles: ['src/unrelated.js'],
      feature: 'Generic Util'
    }, { dbPath: tmpPlansDb41 });
    assert.strictEqual(nonMatchPatInv41.invariants.length, 0, 'Same-collection invariant must NOT match unrelated target_pattern');
    const matchScopedInv41 = pgDb41.queryMatchingInvariantsInSqlite(tmpWs41, {
      collection: 'LibDiary',
      targetFiles: ['src/diary_grid.js'],
      feature: 'Generic'
    }, { dbPath: tmpPlansDb41 });
    assert.strictEqual(matchScopedInv41.invariants.length, 1, 'Same-collection invariant must match collapsed wildcard target_pattern');

    const brotliFifthRes41 = pgDb41.archiveActivePlanInSqlite(tmpWs41, {
      dbPath: tmpPlansDb41,
      status: 'XPLAN_PASSED',
      collectionName: 'LibDiary',
      feature: 'LibDiary Wave 6 Brotli Byte Parity',
      waveNum: 6,
      planContent: `# Wave 6\n${paddingBlock}`,
      stateSnapshot: {
        feature: 'LibDiary Wave 6 Brotli Byte Parity',
        collection: 'LibDiary',
        steps: ['Step 1 for Wave 6'],
        completed_steps: [1],
        target_files: ['src/diary_wave_6.js']
      }
    });
    assert.strictEqual(brotliFifthRes41.ok && brotliFifthRes41.codec === 'brotli', true, `Expected brotli upgrade on 5th LibDiary archive: ${JSON.stringify(brotliFifthRes41)}`);
    const brotliCheckDb41 = new DatabaseSync41(tmpPlansDb41, { readOnly: true });
    const brotliRow41 = brotliCheckDb41.prepare('SELECT compression_codec, stored_bytes FROM plan_archives WHERE archive_id = ?').get(brotliFifthRes41.archiveId);
    brotliCheckDb41.close();
    assert.strictEqual(brotliFifthRes41.storedBytes, Number(brotliRow41.stored_bytes), `archiveActivePlanInSqlite storedBytes (${brotliFifthRes41.storedBytes}) must equal post-Brotli SQLite stored_bytes (${brotliRow41.stored_bytes})`);

    const archiveToolDef = srv41.TOOLS.find(t => t.name === 'planning_archive');
    assert.ok(archiveToolDef && !(archiveToolDef._meta && archiveToolDef._meta['antigravity/alwaysLoad']), 'planning_archive must be lazy-loaded (no alwaysLoad)');
    assert.strictEqual(srv41.TOOLS.length, 13, `Expected 13 tools in server.js, got ${srv41.TOOLS.length}`);
    assert.strictEqual(Object.keys(srv41).length, 112, `Expected exact 112 server.js exports, got ${Object.keys(srv41).length}`);

    const g41Elapsed = Date.now() - g41Start;
    results.push({ name: g41Name, status: 'PASSED', elapsed: g41Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g41Name}... PASSED [OK] (${g41Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g41Elapsed = Date.now() - g41Start;
    results.push({ name: g41Name, status: 'FAILED', elapsed: g41Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g41Name}... FAILED [ERR] (${g41Elapsed}ms): ${err.message}`);
  } finally {
    try { pgDb41.closeAllPlansDbs(); } catch (closeErr) { void closeErr; }
    if (prevPlansDbEnv41 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDbEnv41;
    if (prevDefectsEnv41 === undefined) delete process.env.PLANNING_GUARD_DEFECT_LEDGER;
    else process.env.PLANNING_GUARD_DEFECT_LEDGER = prevDefectsEnv41;
    try { if (fs.existsSync(tmpWs41)) fs.rmSync(tmpWs41, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(tmpStateDir41)) fs.rmSync(tmpStateDir41, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(stateFile41)) fs.unlinkSync(stateFile41); } catch (cleanupErr) { void cleanupErr; }
    try { if (manifestFile41 && fs.existsSync(manifestFile41)) fs.unlinkSync(manifestFile41); } catch (cleanupErr) { void cleanupErr; }
    try { if (waveDir41 && fs.existsSync(waveDir41)) fs.rmSync(waveDir41, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { srv41.clearWorkspaceBackups(tmpWs41); } catch (cleanupErr) { void cleanupErr; }
  }
  }

  // Gate 42: RFC-003 v5.3.0 Wave 3 - Persistent SQLite File-Hash Cache, Cold-Start Hydration, Invalidation & Release Parity
  if (shouldRunGate('1.42')) {
  total++;
  const g42Start = Date.now();
  const g42Name = '1.42 RFC-003 v5.3.0 Wave 3: Persistent SQLite File-Hash Cache, Cold-Start Hydration, Invalidation & Release Parity';
  const srv42 = require(SERVER_PATH);
  const pgState42 = require(path.join(__dirname, 'pg_state.js'));
  const pgDb42 = require(path.join(__dirname, 'pg_db.js'));
  const prevPlansDbEnv42 = process.env.PLANNING_GUARD_PLANS_DB;
  const tmpBase42 = fs.mkdtempSync(path.join(os.tmpdir(), 'pg_gate42_'));
  const tmpWs42 = path.join(tmpBase42, 'ws');
  const tmpPlansDb42 = path.join(tmpBase42, 'plans.db');
  const tmpPreW3Db42 = path.join(tmpBase42, 'pre_w3_plans.db');
  try {
    // 1. Zero spurious plans.db creation when absent
    process.env.PLANNING_GUARD_PLANS_DB = tmpPlansDb42;
    const absentLoad42 = pgDb42.loadFileHashCacheForWorkspaceInSqlite(tmpWs42, { dbPath: tmpPlansDb42 });
    assert.strictEqual(absentLoad42.ok && !absentLoad42.available && absentLoad42.entries.length === 0, true, 'Missing plans.db must return available=false without error');
    const absentUpsert42 = pgDb42.upsertCachedFileHashesInSqlite(
      tmpWs42,
      [{ filePath: path.join(tmpWs42, 'src', 'ghost.js'), size: 12, mtimeMs: 1000, digest: '0011223344556677' }],
      { dbPath: tmpPlansDb42 }
    );
    assert.strictEqual(absentUpsert42.ok && !absentUpsert42.available && absentUpsert42.upserted === 0, true, 'Upsert without createIfMissing must skip missing plans.db');
    const absentInv42 = pgDb42.invalidateFileHashCacheInSqlite(tmpWs42, { dbPath: tmpPlansDb42 });
    assert.strictEqual(absentInv42.ok && !absentInv42.available && absentInv42.deleted === 0, true, 'Invalidate must skip missing plans.db');
    assert.strictEqual(fs.existsSync(tmpPlansDb42), false, 'File-hash cache helpers must never create plans.db spuriously when absent');

    // 2. Pre-Wave-3 v4 database upgrade via ensurePlansDbMigrated (keeping user_version = 4)
    const preDb42 = pgDb42.openPlansDb(tmpPreW3Db42);
    assert.ok(preDb42, 'Failed to create temporary pre-Wave-3 v4 database');
    preDb42.exec('DROP TABLE IF EXISTS file_hash_cache; PRAGMA user_version = 4;');
    pgDb42.closePlansDb(preDb42);
    const migRes42 = pgDb42.ensurePlansDbMigrated(tmpPreW3Db42);
    assert.strictEqual(migRes42.ok && migRes42.migrated && migRes42.userVersion === pgDb42.PLANS_DB_SCHEMA_VERSION, true, `Expected pre-Wave-3 migration with userVersion=${pgDb42.PLANS_DB_SCHEMA_VERSION}: ${JSON.stringify(migRes42)}`);
    const migCheck42 = pgDb42.ensurePlansDbMigrated(tmpPreW3Db42);
    assert.strictEqual(migCheck42.ok && migCheck42.alreadyCurrent && !migCheck42.migrated && migCheck42.userVersion === pgDb42.PLANS_DB_SCHEMA_VERSION, true, 'Second ensurePlansDbMigrated call must report alreadyCurrent=true');
    const DatabaseSync42 = pgDb42.getDatabaseSync();
    const roPreCheck42 = new DatabaseSync42(tmpPreW3Db42, { readOnly: true });
    const fhcRow42 = roPreCheck42.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'file_hash_cache'").get();
    const verRow42 = roPreCheck42.prepare('PRAGMA user_version').get();
    roPreCheck42.close();
    assert.ok(fhcRow42 && fhcRow42.name === 'file_hash_cache', 'ensurePlansDbMigrated must recreate file_hash_cache table');
    assert.strictEqual(Number(verRow42 && verRow42.user_version), pgDb42.PLANS_DB_SCHEMA_VERSION, `PLANS_DB_SCHEMA_VERSION must match ${pgDb42.PLANS_DB_SCHEMA_VERSION}`);

    // 3. Cold-start hydration across cache clear + DB reopen, plus getSanitisedTreeHash & LRU prune
    const seedMig42 = pgDb42.ensurePlansDbMigrated(tmpPlansDb42);
    assert.strictEqual(seedMig42.ok && seedMig42.userVersion === pgDb42.PLANS_DB_SCHEMA_VERSION, true, 'Failed to initialise isolated Gate 42 plans.db');
    fs.mkdirSync(path.join(tmpWs42, '.svn'), { recursive: true });
    fs.mkdirSync(path.join(tmpWs42, 'src'), { recursive: true });
    const sampleFile42 = path.join(tmpWs42, 'src', 'cached_sample.js');
    fs.writeFileSync(sampleFile42, 'function cachedHashSample() { return 42; }\nmodule.exports = { cachedHashSample };\n', 'utf8');
    pgState42.invalidateTreeHashCache(tmpWs42);
    const vcsStatus42 = { root: tmpWs42, isSvn: true, rawStatus: 'M       src/cached_sample.js\n' };
    const hashFirst42 = pgState42.getSanitisedTreeHash(tmpWs42, [], vcsStatus42);
    assert.ok(hashFirst42 && hashFirst42 !== 'untracked', `Expected valid sanitised tree hash, got ${hashFirst42}`);
    assert.strictEqual(pgState42.fileSha256Cache.has(path.resolve(sampleFile42)), true, 'fileSha256Cache must store computed file digest');

    const loadedFirst42 = pgDb42.loadFileHashCacheForWorkspaceInSqlite(tmpWs42, { dbPath: tmpPlansDb42 });
    assert.strictEqual(loadedFirst42.ok && loadedFirst42.available && loadedFirst42.entries.length === 1, true, `Expected 1 persisted file_hash_cache row, got ${JSON.stringify(loadedFirst42)}`);
    const persistedDigest42 = loadedFirst42.entries[0].digest;
    assert.strictEqual(persistedDigest42, pgState42.fileSha256Cache.get(path.resolve(sampleFile42)).digest, 'Persisted SQLite digest must match memory digest');

    // Simulate cold start: clear memory maps and close DB pool, then verify hydration restores identical tree hash & cache entry
    pgState42.fileSha256Cache.clear();
    pgState42.treeHashCache.clear();
    pgDb42.closeAllPlansDbs();
    const hashHydrated42 = pgState42.getSanitisedTreeHash(tmpWs42, [], vcsStatus42);
    assert.strictEqual(hashHydrated42, hashFirst42, 'Cold-start hydrated tree hash must equal initial tree hash');
    assert.strictEqual(pgState42.fileSha256Cache.has(path.resolve(sampleFile42)), true, 'Cold-start hydration must repopulate fileSha256Cache');
    assert.strictEqual(pgState42.fileSha256Cache.get(path.resolve(sampleFile42)).digest, persistedDigest42, 'Hydrated fileSha256Cache digest must match SQLite row');

    // LRU cap pruning check
    const lruBatch42 = Array.from({ length: 5 }, (_, idx) => ({
      filePath: path.join(tmpWs42, 'src', `lru_${idx}.js`),
      size: 100 + idx,
      mtimeMs: 2000 + idx,
      digest: `000000000000000${idx}`,
      updatedAt: new Date(Date.now() + idx * 1000).toISOString()
    }));
    const lruWs42 = path.join(tmpBase42, 'ws_lru');
    const lruRes42 = pgDb42.upsertCachedFileHashesInSqlite(lruWs42, lruBatch42, { dbPath: tmpPlansDb42, maxRows: 3 });
    assert.strictEqual(lruRes42.ok && lruRes42.upserted === 5 && lruRes42.pruned === 2, true, `Expected LRU prune of 2 rows when maxRows=3: ${JSON.stringify(lruRes42)}`);
    const lruLoaded42 = pgDb42.loadFileHashCacheForWorkspaceInSqlite(lruWs42, { dbPath: tmpPlansDb42 });
    assert.strictEqual(lruLoaded42.entries.length, 3, 'LRU prune must retain exact maxRows entries');

    // 4. invalidateTreeHashCache clears both in-memory cache and SQLite rows
    pgState42.invalidateTreeHashCache(tmpWs42);
    assert.strictEqual(pgState42.fileSha256Cache.has(path.resolve(sampleFile42)), false, 'invalidateTreeHashCache must purge memory fileSha256Cache');
    const afterInv42 = pgDb42.loadFileHashCacheForWorkspaceInSqlite(tmpWs42, { dbPath: tmpPlansDb42 });
    assert.strictEqual(afterInv42.ok && afterInv42.entries.length === 0, true, 'invalidateTreeHashCache must purge SQLite file_hash_cache rows');

    // 5. v5.3.0 release parity (metadata, 13 tools, 112 exports)
    const pkg42 = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    assert.strictEqual(pkg42.version, '5.3.0', `Expected package.json version 5.3.0, got ${pkg42.version}`);
    assert.strictEqual(srv42.SERVER_VERSION, '5.3.0', 'server.js SERVER_VERSION must be 5.3.0');
    assert.strictEqual(pgState42.SERVER_VERSION, '5.3.0', 'pg_state.js SERVER_VERSION must be 5.3.0');
    assert.strictEqual(pgDb42.PLANS_DB_SCHEMA_VERSION, 6, 'PLANS_DB_SCHEMA_VERSION must be 6');
    assert.strictEqual(srv42.TOOLS.length, 13, `Expected 13 tools, got ${srv42.TOOLS.length}`);
    assert.strictEqual(Object.keys(srv42).length, 112, `Expected 112 exports, got ${Object.keys(srv42).length}`);

    const g42Elapsed = Date.now() - g42Start;
    results.push({ name: g42Name, status: 'PASSED', elapsed: g42Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g42Name}... PASSED [OK] (${g42Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g42Elapsed = Date.now() - g42Start;
    results.push({ name: g42Name, status: 'FAILED', elapsed: g42Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g42Name}... FAILED [ERR] (${g42Elapsed}ms): ${err.message}`);
  } finally {
    try { pgDb42.closeAllPlansDbs(); } catch (closeErr) { void closeErr; }
    if (prevPlansDbEnv42 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDbEnv42;
    try { pgState42.invalidateTreeHashCache(tmpWs42); } catch (invErr) { void invErr; }
    try { if (fs.existsSync(tmpBase42)) fs.rmSync(tmpBase42, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
  }
  }

  // Gate 43: RFC-003 v5.3.0 Full Fleet SQLite-Only Default, Trigger Tamper Sentry, Receipt Cascade & SQLite HMAC
  if (shouldRunGate('1.43')) {
  total++;
  const g43Start = Date.now();
  const g43Name = '1.43 RFC-003 v5.3.0 SQLite-Only Default, Trigger Tamper Sentry, Receipts Cascade & SQLite HMAC';
  const srv43 = require(SERVER_PATH);
  const pgState43 = require(path.join(__dirname, 'pg_state.js'));
  const pgDb43 = require(path.join(__dirname, 'pg_db.js'));
  const pgDefects43 = require(path.join(__dirname, 'pg_defects.js'));
  const prevPlansDbEnv43 = process.env.PLANNING_GUARD_PLANS_DB;
  const prevSqliteOnlyEnv43 = process.env.PLANNING_GUARD_SQLITE_ONLY;
  const prevLegacyMirrorEnv43 = process.env.PLANNING_GUARD_LEGACY_JSON_MIRROR;
  const prevDefectsEnv43 = process.env.PLANNING_GUARD_DEFECT_LEDGER;
  const tmpBase43 = fs.mkdtempSync(path.join(os.tmpdir(), 'pg_gate43_'));
  const tmpLegacyDb43 = path.join(tmpBase43, 'legacy_trigger.db');
  const tmpPlansDb43 = path.join(tmpBase43, 'plans43.db');
  const tmpWs43 = path.join(tmpBase43, 'ws_pure');
  const tmpWs43Mirror = path.join(tmpBase43, 'ws_mirror');
  const origActiveStatusExists43 = Boolean(srv43.ACTIVE_STATUS_FILE && fs.existsSync(srv43.ACTIVE_STATUS_FILE));
  const origActiveStatusBuf43 = origActiveStatusExists43 ? fs.readFileSync(srv43.ACTIVE_STATUS_FILE) : null;
  const origDefectLedgerExists43 = Boolean(pgState43.DEFECT_LEDGER_FILE && fs.existsSync(pgState43.DEFECT_LEDGER_FILE));
  const origDefectLedgerBuf43 = origDefectLedgerExists43 ? fs.readFileSync(pgState43.DEFECT_LEDGER_FILE) : null;
  const origReceiptsExists43 = Boolean(srv43.RECEIPTS_FILE && fs.existsSync(srv43.RECEIPTS_FILE));
  const origReceiptsBuf43 = origReceiptsExists43 ? fs.readFileSync(srv43.RECEIPTS_FILE) : null;
  const pureStateFile43 = pgState43.resolveWorkspaceStateFile(tmpWs43).filePath;
  const pureManifestFile43 = srv43.getSprintManifestPath(tmpWs43);
  const pureWaveDir43 = srv43.getWaveManifestDir(tmpWs43);
  const mirrorStateFile43 = pgState43.resolveWorkspaceStateFile(tmpWs43Mirror).filePath;
  const mirrorManifestFile43 = srv43.getSprintManifestPath(tmpWs43Mirror);
  const mirrorWaveDir43 = srv43.getWaveManifestDir(tmpWs43Mirror);
  try {
    pgDb43.closeAllPlansDbs();
    delete process.env.PLANNING_GUARD_DEFECT_LEDGER;
    delete process.env.PLANNING_GUARD_LEGACY_JSON_MIRROR;
    process.env.PLANNING_GUARD_SQLITE_ONLY = '1';

    // (a) Legacy trg_receipts_step_immutable auto-upgrade + direct UPDATE block + DELETE FROM steps cascade
    const legDb43 = pgDb43.openPlansDb(tmpLegacyDb43);
    assert.ok(legDb43, 'Failed to open legacy Gate 43 DB');
    legDb43.exec(`
      DROP TRIGGER IF EXISTS trg_receipts_step_immutable;
      CREATE TRIGGER trg_receipts_step_immutable
      BEFORE UPDATE OF step_id ON receipts
      WHEN NEW.step_id IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'ERR_KERNEL_RECEIPTS_IMMUTABLE: receipts table is append-only');
      END;
      DROP TABLE IF EXISTS sprint_manifests;
      DROP TABLE IF EXISTS wave_manifests;
      PRAGMA user_version = 4;
    `);
    pgDb43.closePlansDb(legDb43);
    const upg43 = pgDb43.ensurePlansDbMigrated(tmpLegacyDb43);
    assert.strictEqual(upg43.ok && upg43.migrated && upg43.userVersion === pgDb43.PLANS_DB_SCHEMA_VERSION, true, `Expected legacy DB upgrade: ${JSON.stringify(upg43)}`);
    const upgSecond43 = pgDb43.ensurePlansDbMigrated(tmpLegacyDb43);
    assert.strictEqual(upgSecond43.ok && upgSecond43.alreadyCurrent && !upgSecond43.migrated, true, 'Second migration check must report alreadyCurrent=true');

    const cascWs43 = path.join(tmpBase43, 'ws_cascade');
    fs.mkdirSync(path.join(cascWs43, 'src'), { recursive: true });
    fs.writeFileSync(path.join(cascWs43, 'src', 'casc.js'), 'function c() { return 1; }\nmodule.exports = { c };\n', 'utf8');
    pgDb43.syncPlanToSqlite(cascWs43, {
      active_feature: 'Cascade Check',
      plan: {
        steps: ['[STEP_1 | TITLE: Cascade step]'],
        anir_ops_by_step: { 1: ['[OP_1.1: EDIT src/casc.js #L1-L2 | ANCHOR: "function c" | SPEC: test]'] }
      }
    }, { dbPath: tmpLegacyDb43, viewPath: path.join(tmpBase43, 'casc_view.md') });
    const cascRcp43 = pgDb43.recordReceiptInSqlite(cascWs43, {
      step_num: 1,
      status: 'VERIFIED_PASS',
      command: 'node --check src/casc.js',
      passed_count: 1,
      failed_count: 0,
      working_tree_hash: 'tree43c',
      receipt_sig: 'sig43c'
    }, { dbPath: tmpLegacyDb43 });
    assert.strictEqual(cascRcp43.ok, true, 'recordReceiptInSqlite must succeed for cascade check');
    const cascDb43 = pgDb43.openPlansDb(tmpLegacyDb43);
    assert.throws(() => {
      cascDb43.prepare('UPDATE receipts SET step_id = NULL WHERE receipt_id = ?').run(cascRcp43.receiptId);
    }, /ERR_KERNEL_RECEIPTS_IMMUTABLE/, 'Hardened trg_receipts_step_immutable must block direct UPDATE receipts SET step_id=NULL while step exists');
    const rcpBeforeDel43 = cascDb43.prepare('SELECT step_id FROM receipts WHERE receipt_id = ?').get(cascRcp43.receiptId);
    assert.ok(rcpBeforeDel43 && rcpBeforeDel43.step_id, 'Receipt step_id must initially reference step');
    assert.doesNotThrow(() => {
      cascDb43.prepare('DELETE FROM steps WHERE step_id = ?').run(rcpBeforeDel43.step_id);
    }, 'DELETE FROM steps must succeed via ON DELETE SET NULL cascade without trigger abort');
    const rcpAfterDel43 = cascDb43.prepare('SELECT step_id FROM receipts WHERE receipt_id = ?').get(cascRcp43.receiptId);
    assert.strictEqual(rcpAfterDel43 && rcpAfterDel43.step_id, null, 'ON DELETE SET NULL must null out receipts.step_id when parent step is deleted');
    pgDb43.closePlansDb(cascDb43);

    // (b) + (d part 1): Pure SQLite-only lifecycle with ZERO legacy JSON/JSONL writes + trigger tamper sentry
    process.env.PLANNING_GUARD_PLANS_DB = tmpPlansDb43;
    fs.mkdirSync(path.join(tmpWs43, 'src'), { recursive: true });
    const pureFile43 = path.join(tmpWs43, 'src', 'pure_mod.js');
    fs.writeFileSync(pureFile43, 'function pureMod() {\n  return 1;\n}\nmodule.exports = { pureMod };\n', 'utf8');
    const purePlan43 = path.join(tmpWs43, 'plan_pure.md');
    fs.writeFileSync(purePlan43, [
      '[ANIR_PLAN | VER: 4.2 | PROFILE: HYDROGEN]',
      `[META: FEATURE := SQLite Pure Hardening | WORKSPACE := ${tmpWs43.replace(/\\/g, '/')} | VCS := NONE]`,
      '[BLIND_SPOTS: BS_01: Pure SQLite mode writes zero legacy JSON files]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Update pure_mod.js]',
      '[OP_1.1: EDIT src/pure_mod.js #L1-L4 | ANCHOR: "function pureMod() {" | SPEC: Return 2]',
      '[VERIFY_1: node --check src/pure_mod.js]',
      '[COMPLETE_1: auto_verify: true | verify_tree_change: true]'
    ].join('\n'), 'utf8');

    const cplan43 = srv43.handleToolCall('planning_cplan', {
      feature: 'SQLite Pure Hardening',
      plan_path: purePlan43,
      bypass_model_gate: true,
      workspace_path: tmpWs43
    });
    assert.ok(!cplan43.isError && cplan43.content[0].text.includes('CCPLAN_PASSED'), `Pure SQLite cplan failed: ${cplan43 && cplan43.content[0].text}`);

    const approve43 = srv43.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      bypass_model_gate: true,
      workspace_path: tmpWs43
    });
    assert.ok(!approve43.isError, `Pure SQLite approve failed: ${approve43 && approve43.content[0].text}`);

    // Drop trg_receipts_immutable and verify every mutating handler blocks with BLOCKED_BY_KERNEL_TRIGGER_TAMPERED
    const DatabaseSync43 = pgDb43.getDatabaseSync();
    const tamperConn43 = new DatabaseSync43(tmpPlansDb43);
    tamperConn43.exec('DROP TRIGGER trg_receipts_immutable;');
    tamperConn43.close();

    const tamperCheck43 = pgDb43.verifyKernelTriggersIntact({ dbPath: tmpPlansDb43 });
    assert.strictEqual(tamperCheck43.ok === false && tamperCheck43.code === 'BLOCKED_BY_KERNEL_TRIGGER_TAMPERED', true, `Expected tamper check failure: ${JSON.stringify(tamperCheck43)}`);
    assert.ok(tamperCheck43.missing.includes('trg_receipts_immutable'), 'Tamper check must list dropped trg_receipts_immutable');

    const cplanTampered43 = srv43.handleToolCall('planning_cplan', { feature: 'Tampered Cplan', plan_path: purePlan43, bypass_model_gate: true, workspace_path: tmpWs43 });
    assert.ok(cplanTampered43.isError && cplanTampered43.content[0].text.includes('BLOCKED_BY_KERNEL_TRIGGER_TAMPERED'), 'planning_cplan must block on tampered trigger');
    const appTampered43 = srv43.handleToolCall('planning_approve_execution', { developer_confirmation: 'sprint', bypass_model_gate: true, workspace_path: tmpWs43 });
    assert.ok(appTampered43.isError && appTampered43.content[0].text.includes('BLOCKED_BY_KERNEL_TRIGGER_TAMPERED'), 'planning_approve_execution must block on tampered trigger');
    const stepTampered43 = srv43.handleToolCall('planning_step_complete', { step_number: 1, step_summary: 'Tampered step', skip_delta_check: true, workspace_path: tmpWs43 });
    assert.ok(stepTampered43.isError && stepTampered43.content[0].text.includes('BLOCKED_BY_KERNEL_TRIGGER_TAMPERED'), 'planning_step_complete must block on tampered trigger');
    const xplanTampered43 = srv43.handleToolCall('planning_get_status', { mark_xplan_verdict: 'PASS', workspace_path: tmpWs43 });
    assert.ok(xplanTampered43.isError && xplanTampered43.content[0].text.includes('BLOCKED_BY_KERNEL_TRIGGER_TAMPERED'), 'mark_xplan_verdict must block on tampered trigger');

    // Restore triggers directly via ensurePlansDbMigrated (at user_version=4) and verify normal execution resumes
    pgDb43.closeAllPlansDbs();
    const healedMig43 = pgDb43.ensurePlansDbMigrated(tmpPlansDb43);
    assert.strictEqual(healedMig43.ok && healedMig43.migrated, true, 'ensurePlansDbMigrated must restore dropped kernel trigger without user_version reset');
    assert.strictEqual(pgDb43.verifyKernelTriggersIntact({ dbPath: tmpPlansDb43 }).intact, true, 'verifyKernelTriggersIntact must pass after restore');

    // Adversarial check (DEF-75b6c670): dropping trg_receipts_no_delete blocks mutations and ensurePlansDbMigrated restores all 5 triggers
    const tamperNoDelConn43 = new DatabaseSync43(tmpPlansDb43);
    tamperNoDelConn43.exec('DROP TRIGGER trg_receipts_no_delete;');
    tamperNoDelConn43.close();
    const noDelCheck43 = pgDb43.verifyKernelTriggersIntact({ dbPath: tmpPlansDb43 });
    assert.strictEqual(noDelCheck43.ok === false && noDelCheck43.intact === false && noDelCheck43.missing.includes('trg_receipts_no_delete'), true, `Expected trg_receipts_no_delete tamper detection: ${JSON.stringify(noDelCheck43)}`);
    const xplanNoDelBlock43 = srv43.handleToolCall('planning_get_status', { mark_xplan_verdict: 'PASS', workspace_path: tmpWs43 });
    assert.ok(xplanNoDelBlock43.isError && xplanNoDelBlock43.content[0].text.includes('BLOCKED_BY_KERNEL_TRIGGER_TAMPERED'), 'mark_xplan_verdict must block when trg_receipts_no_delete is dropped');
    const healedNoDel43 = pgDb43.ensurePlansDbMigrated(tmpPlansDb43);
    assert.strictEqual(healedNoDel43.ok && healedNoDel43.migrated, true, 'ensurePlansDbMigrated must restore dropped trg_receipts_no_delete');
    assert.strictEqual(pgDb43.verifyKernelTriggersIntact({ dbPath: tmpPlansDb43 }).intact, true, 'All 5 kernel triggers must be intact after ensurePlansDbMigrated');

    // Also verify dropping trg_receipts_step_immutable is NOT silently auto-healed before mark_xplan_verdict
    const tamperStepConn43 = new DatabaseSync43(tmpPlansDb43);
    tamperStepConn43.exec('DROP TRIGGER trg_receipts_step_immutable;');
    tamperStepConn43.close();
    const xplanStepTrigBlock43 = srv43.handleToolCall('planning_get_status', { mark_xplan_verdict: 'PASS', workspace_path: tmpWs43 });
    assert.ok(xplanStepTrigBlock43.isError && xplanStepTrigBlock43.content[0].text.includes('BLOCKED_BY_KERNEL_TRIGGER_TAMPERED'), 'mark_xplan_verdict must block when trg_receipts_step_immutable is dropped');
    // Calling planning_get_status without mark_xplan_verdict heals triggers cleanly
    const statusHeal43 = srv43.handleToolCall('planning_get_status', { workspace_path: tmpWs43 });
    assert.ok(!statusHeal43.isError, 'planning_get_status must heal and succeed');
    assert.strictEqual(pgDb43.verifyKernelTriggersIntact({ dbPath: tmpPlansDb43 }).intact, true, 'planning_get_status must restore trg_receipts_step_immutable');

    // Adversarial check (DEF-e522e944): SYNTAX_ONLY SQLite receipt loaded via getLatestReceiptFromSqlite returns exit_code=0 and passes verifySqliteReceiptHmac
    const synWs43 = path.join(tmpBase43, 'ws_syntax_only');
    fs.mkdirSync(synWs43, { recursive: true });
    const synWsKey43 = path.resolve(synWs43).replace(/\\/g, '/').toLowerCase();
    const synTs43 = new Date(Date.now() + 1500).toISOString();
    const synSig43 = pgState43.computeReceiptSignature(synWsKey43, 'tree_syn43', 'SYNTAX_ONLY', 0, 1, 0, 'node --check ok.js', [], synTs43);
    const synIns43 = pgDb43.recordReceiptInSqlite(synWs43, {
      step_num: 1,
      status: 'SYNTAX_ONLY',
      command: 'node --check ok.js',
      passed_count: 1,
      failed_count: 0,
      working_tree_hash: 'tree_syn43',
      receipt_sig: synSig43,
      timestamp: synTs43
    }, { dbPath: tmpPlansDb43 });
    assert.strictEqual(synIns43.ok, true, 'SYNTAX_ONLY SQLite receipt insert must succeed');
    const synLoaded43 = pgDb43.getLatestReceiptFromSqlite(synWs43, { dbPath: tmpPlansDb43 });
    assert.ok(synLoaded43 && synLoaded43.status === 'SYNTAX_ONLY' && synLoaded43.exit_code === 0, `SYNTAX_ONLY receipt must load with exit_code=0, got: ${JSON.stringify(synLoaded43)}`);
    assert.strictEqual(pgDb43.verifySqliteReceiptHmac(synWsKey43, synLoaded43, { workspaceRoot: synWs43 }), true, 'SYNTAX_ONLY SQLite receipt must pass verifySqliteReceiptHmac');

    // (c) Forged raw SQLite receipt row returns BLOCKED_BY_FORGED_RECEIPT_SIGNATURE
    fs.writeFileSync(pureFile43, 'function pureMod() {\n  return 2;\n}\nmodule.exports = { pureMod };\n', 'utf8');
    pgState43.invalidateTreeHashCache(tmpWs43);
    const forgedTs43 = new Date(Date.now() + 2000).toISOString();
    const forgedRcp43 = pgDb43.recordReceiptInSqlite(tmpWs43, {
      step_num: 1,
      status: 'VERIFIED_PASS',
      command: 'node --check src/pure_mod.js',
      passed_count: 5,
      failed_count: 0,
      working_tree_hash: pgState43.getSanitisedTreeHash(tmpWs43),
      receipt_sig: 'f'.repeat(64),
      timestamp: forgedTs43
    }, { dbPath: tmpPlansDb43 });
    assert.strictEqual(forgedRcp43.ok, true, 'Raw SQLite forged receipt insert must succeed for test setup');
    const forgedStep43 = srv43.handleToolCall('planning_step_complete', {
      step_number: 1,
      step_summary: 'Completed step 1 with 5/5 gates passing',
      auto_verify: false,
      require_verified_receipt: true,
      workspace_path: tmpWs43
    });
    assert.ok(forgedStep43.isError && forgedStep43.content[0].text.includes('BLOCKED_BY_FORGED_RECEIPT_SIGNATURE'), `Forged SQLite receipt row must fail with BLOCKED_BY_FORGED_RECEIPT_SIGNATURE, got: ${forgedStep43 && forgedStep43.content[0].text}`);

    // Now run authentic auto_verify step completion + defect logging + xplan PASS in SQLite-only mode
    const done43 = srv43.handleToolCall('planning_step_complete', {
      step_number: 1,
      step_summary: 'Completed pure SQLite step 1',
      auto_verify: true,
      workspace_path: tmpWs43
    });
    assert.ok(!done43.isError, `Pure SQLite step_complete failed: ${done43 && done43.content[0].text}`);

    const logDef43 = srv43.handleToolCall('planning_get_status', {
      log_defect: '[P1] SQLite-only test defect',
      workspace_path: tmpWs43
    });
    assert.ok(!logDef43.isError, 'log_defect in SQLite-only mode must succeed');
    assert.strictEqual(pgDb43.listOpenDefectsFromSqlite({ workspaceRoot: tmpWs43, dbPath: tmpPlansDb43 }).length, 1, 'Defect must exist in plans.db.defects');
    const xplanPass43 = srv43.handleToolCall('planning_get_status', {
      mark_xplan_verdict: 'PASS',
      wave_num: 1,
      workspace_path: tmpWs43
    });
    assert.ok(!xplanPass43.isError && xplanPass43.content[0].text.includes('XPLAN_PASSED'), `Pure SQLite xplan PASS failed: ${xplanPass43 && xplanPass43.content[0].text}`);
    assert.strictEqual(pgDb43.listOpenDefectsFromSqlite({ workspaceRoot: tmpWs43, dbPath: tmpPlansDb43 }).length, 0, 'xplan PASS must resolve SQLite defects');

    // Verify SQLite manifests exist while ZERO legacy JSON/JSONL files were created
    assert.strictEqual(Boolean(pgDb43.readSprintManifestFromSqlite(tmpWs43, { dbPath: tmpPlansDb43 }).found), true, 'sprint_manifests row must exist in SQLite');
    assert.strictEqual(pgDb43.listWaveManifestsFromSqlite(tmpWs43, { dbPath: tmpPlansDb43 }).manifests.length, 1, 'wave_manifests row must exist in SQLite');
    assert.strictEqual(fs.existsSync(pureStateFile43), false, 'SQLite-only mode must NOT write workspace-*.json');
    assert.strictEqual(fs.existsSync(pureManifestFile43), false, 'SQLite-only mode must NOT write sprint_manifest JSON');
    assert.strictEqual(fs.existsSync(pureWaveDir43), false, 'SQLite-only mode must NOT write wave-*.json directory');
    if (origActiveStatusExists43 && srv43.ACTIVE_STATUS_FILE) {
      assert.strictEqual(Buffer.compare(origActiveStatusBuf43, fs.readFileSync(srv43.ACTIVE_STATUS_FILE)), 0, 'SQLite-only mode must NOT write active_status.json');
    }
    if (origDefectLedgerExists43 && pgState43.DEFECT_LEDGER_FILE) {
      assert.strictEqual(Buffer.compare(origDefectLedgerBuf43, fs.readFileSync(pgState43.DEFECT_LEDGER_FILE)), 0, 'SQLite-only mode must NOT write defect_ledger.jsonl');
    }
    if (srv43.RECEIPTS_FILE && fs.existsSync(srv43.RECEIPTS_FILE)) {
      const rStore43 = JSON.parse(fs.readFileSync(srv43.RECEIPTS_FILE, 'utf8')) || {};
      const pureKey43 = tmpWs43.toLowerCase().replace(/\\/g, '/');
      assert.strictEqual(Boolean(rStore43[pureKey43]), false, 'SQLite-only mode auto_verify must NOT write execution_receipts.json entry');
    }

    // (d part 2): PLANNING_GUARD_LEGACY_JSON_MIRROR=1 restores JSON mirrors
    process.env.PLANNING_GUARD_LEGACY_JSON_MIRROR = '1';
    assert.strictEqual(pgState43.isSqliteOnlyMode(), false, 'PLANNING_GUARD_LEGACY_JSON_MIRROR=1 must disable SQLite-only mode');
    fs.mkdirSync(path.join(tmpWs43Mirror, 'src'), { recursive: true });
    const mirrorFile43 = path.join(tmpWs43Mirror, 'src', 'mirror_mod.js');
    fs.writeFileSync(mirrorFile43, 'function mirrorMod() {\n  return 1;\n}\nmodule.exports = { mirrorMod };\n', 'utf8');
    const mirrorPlan43 = path.join(tmpWs43Mirror, 'plan_mirror.md');
    fs.writeFileSync(mirrorPlan43, [
      '[ANIR_PLAN | VER: 4.2 | PROFILE: HYDROGEN]',
      `[META: FEATURE := Legacy Mirror Parity | WORKSPACE := ${tmpWs43Mirror.replace(/\\/g, '/')} | VCS := NONE]`,
      '[BLIND_SPOTS: BS_01: Legacy mirror opt-out writes JSON mirrors]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Update mirror_mod.js]',
      '[OP_1.1: EDIT src/mirror_mod.js #L1-L4 | ANCHOR: "function mirrorMod() {" | SPEC: Return 2]',
      '[VERIFY_1: node --check src/mirror_mod.js]',
      '[COMPLETE_1: auto_verify: true | verify_tree_change: true]'
    ].join('\n'), 'utf8');
    assert.ok(!srv43.handleToolCall('planning_cplan', { feature: 'Legacy Mirror Parity', plan_path: mirrorPlan43, bypass_model_gate: true, workspace_path: tmpWs43Mirror }).isError);
    assert.ok(!srv43.handleToolCall('planning_approve_execution', { developer_confirmation: 'sprint', bypass_model_gate: true, workspace_path: tmpWs43Mirror }).isError);
    fs.writeFileSync(mirrorFile43, 'function mirrorMod() {\n  return 2;\n}\nmodule.exports = { mirrorMod };\n', 'utf8');
    assert.ok(!srv43.handleToolCall('planning_step_complete', { step_number: 1, step_summary: 'Mirror step 1', auto_verify: true, workspace_path: tmpWs43Mirror }).isError);
    assert.ok(!srv43.handleToolCall('planning_get_status', { mark_xplan_verdict: 'PASS', wave_num: 1, workspace_path: tmpWs43Mirror }).isError);

    assert.strictEqual(fs.existsSync(mirrorStateFile43), true, 'PLANNING_GUARD_LEGACY_JSON_MIRROR=1 must write workspace-*.json');
    assert.strictEqual(fs.existsSync(mirrorManifestFile43), true, 'PLANNING_GUARD_LEGACY_JSON_MIRROR=1 must write sprint_manifest JSON');
    assert.strictEqual(fs.existsSync(path.join(mirrorWaveDir43, 'wave-1.json')), true, 'PLANNING_GUARD_LEGACY_JSON_MIRROR=1 must write wave-1.json');
    if (srv43.RECEIPTS_FILE) {
      assert.strictEqual(fs.existsSync(srv43.RECEIPTS_FILE), true, 'PLANNING_GUARD_LEGACY_JSON_MIRROR=1 must write execution_receipts.json');
      const rStoreM43 = JSON.parse(fs.readFileSync(srv43.RECEIPTS_FILE, 'utf8')) || {};
      const mirrorKey43 = tmpWs43Mirror.toLowerCase().replace(/\\/g, '/');
      assert.ok(rStoreM43[mirrorKey43] && rStoreM43[mirrorKey43].receipt_sig, 'Mirror auto_verify must persist receipt in execution_receipts.json');
    }

    const g43Elapsed = Date.now() - g43Start;
    results.push({ name: g43Name, status: 'PASSED', elapsed: g43Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g43Name}... PASSED [OK] (${g43Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g43Elapsed = Date.now() - g43Start;
    results.push({ name: g43Name, status: 'FAILED', elapsed: g43Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g43Name}... FAILED [ERR] (${g43Elapsed}ms): ${err.message}`);
  } finally {
    try { pgDb43.closeAllPlansDbs(); } catch (closeErr) { void closeErr; }
    if (prevPlansDbEnv43 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDbEnv43;
    if (prevSqliteOnlyEnv43 === undefined) delete process.env.PLANNING_GUARD_SQLITE_ONLY;
    else process.env.PLANNING_GUARD_SQLITE_ONLY = prevSqliteOnlyEnv43;
    if (prevLegacyMirrorEnv43 === undefined) delete process.env.PLANNING_GUARD_LEGACY_JSON_MIRROR;
    else process.env.PLANNING_GUARD_LEGACY_JSON_MIRROR = prevLegacyMirrorEnv43;
    if (prevDefectsEnv43 === undefined) delete process.env.PLANNING_GUARD_DEFECT_LEDGER;
    else process.env.PLANNING_GUARD_DEFECT_LEDGER = prevDefectsEnv43;
    try {
      if (srv43.ACTIVE_STATUS_FILE) {
        if (origActiveStatusExists43 && origActiveStatusBuf43 !== null) fs.writeFileSync(srv43.ACTIVE_STATUS_FILE, origActiveStatusBuf43);
        else if (!origActiveStatusExists43 && fs.existsSync(srv43.ACTIVE_STATUS_FILE)) fs.unlinkSync(srv43.ACTIVE_STATUS_FILE);
      }
    } catch (restoreErr) { void restoreErr; }
    try {
      if (pgState43.DEFECT_LEDGER_FILE) {
        if (origDefectLedgerExists43 && origDefectLedgerBuf43 !== null) fs.writeFileSync(pgState43.DEFECT_LEDGER_FILE, origDefectLedgerBuf43);
        else if (!origDefectLedgerExists43 && fs.existsSync(pgState43.DEFECT_LEDGER_FILE)) fs.unlinkSync(pgState43.DEFECT_LEDGER_FILE);
      }
    } catch (restoreErr) { void restoreErr; }
    try {
      if (srv43.RECEIPTS_FILE) {
        if (origReceiptsExists43 && origReceiptsBuf43 !== null) fs.writeFileSync(srv43.RECEIPTS_FILE, origReceiptsBuf43);
        else if (!origReceiptsExists43 && fs.existsSync(srv43.RECEIPTS_FILE)) fs.unlinkSync(srv43.RECEIPTS_FILE);
      }
    } catch (restoreErr) { void restoreErr; }
    try { pgState43.workspaceCache.delete(pureStateFile43); } catch (cacheErr) { void cacheErr; }
    try { pgState43.workspaceCache.delete(mirrorStateFile43); } catch (cacheErr) { void cacheErr; }
    try { pgState43.invalidateTreeHashCache(tmpWs43); } catch (invErr) { void invErr; }
    try { pgState43.invalidateTreeHashCache(tmpWs43Mirror); } catch (invErr) { void invErr; }
    try { if (fs.existsSync(pureStateFile43)) fs.unlinkSync(pureStateFile43); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(pureManifestFile43)) fs.unlinkSync(pureManifestFile43); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(pureWaveDir43)) fs.rmSync(pureWaveDir43, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(mirrorStateFile43)) fs.unlinkSync(mirrorStateFile43); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(mirrorManifestFile43)) fs.unlinkSync(mirrorManifestFile43); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(mirrorWaveDir43)) fs.rmSync(mirrorWaveDir43, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    try { srv43.clearWorkspaceBackups(tmpWs43); } catch (cleanupErr) { void cleanupErr; }
    try { srv43.clearWorkspaceBackups(tmpWs43Mirror); } catch (cleanupErr) { void cleanupErr; }
    try { if (fs.existsSync(tmpBase43)) fs.rmSync(tmpBase43, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
  }
  }

  // Gate 44: 1.44 RFC-003 v5.3.0 SQLite Kernel v5 (WITHOUT ROWID, GENERATED HUD, DAG Triggers, Audit Chain, Two-Phase Rollback & Step Risk)
  if (shouldRunGate('1.44')) {
  total++;
  const g44Start = Date.now();
  const g44Name = '1.44 RFC-003 v5.3.0 SQLite Kernel v5 (WITHOUT ROWID, GENERATED HUD, DAG Triggers, Audit Chain, Crash-Safe Rollback & Step Risk)';
  const srv44 = require(SERVER_PATH);
  const pgState44 = require(path.join(__dirname, 'pg_state.js'));
  const pgDb44 = require(path.join(__dirname, 'pg_db.js'));
  const prevPlansDbEnv44 = process.env.PLANNING_GUARD_PLANS_DB;
  const prevSqliteOnlyEnv44 = process.env.PLANNING_GUARD_SQLITE_ONLY;
  const prevLegacyMirrorEnv44 = process.env.PLANNING_GUARD_LEGACY_JSON_MIRROR;
  const tmpBase44 = fs.mkdtempSync(path.join(os.tmpdir(), 'pg_gate44_'));
  const tmpV4MigDb44 = path.join(tmpBase44, 'v4_to_v5.db');
  const tmpPlansDb44 = path.join(tmpBase44, 'plans44.db');
  const tmpWs44 = path.join(tmpBase44, 'ws44');
  const tmpWs44Rb = path.join(tmpBase44, 'ws44_rb');
  const tmpWs44Risk = path.join(tmpBase44, 'ws44_risk');
  try {
    pgDb44.closeAllPlansDbs();
    delete process.env.PLANNING_GUARD_LEGACY_JSON_MIRROR;
    process.env.PLANNING_GUARD_SQLITE_ONLY = '1';
    process.env.PLANNING_GUARD_PLANS_DB = tmpPlansDb44;
    const DatabaseSync44 = pgDb44.getDatabaseSync();
    const zlib44 = require('node:zlib');
    const crypto44 = require('node:crypto');

    // (a) v4->v5 migration across 5 WITHOUT ROWID tables + GENERATED HUD + 3 partial indexes + mmap_size/optimize
    const v4SeedDb = new DatabaseSync44(tmpV4MigDb44);
    const seedWsNorm = path.resolve(tmpWs44).replace(/\\/g, '/');
    const seedWsHash = crypto44.createHash('sha256').update(seedWsNorm.toLowerCase()).digest('hex').slice(0, 16);
    const seedBlobRaw = Buffer.from('console.log("v4 preserved");\n', 'utf8');
    const seedBlobSha = crypto44.createHash('sha256').update(seedBlobRaw).digest('hex');
    const seedBlobZlib = zlib44.deflateSync(seedBlobRaw);
    v4SeedDb.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE programs (program_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL UNIQUE, workspace_root TEXT NOT NULL, feature TEXT NOT NULL, plan_path TEXT, plan_view_path TEXT, plan_nonce TEXT, plan_version TEXT DEFAULT '4.2', executor_profile TEXT DEFAULT 'hydrogen', working_tree_hash TEXT, workflow_phase TEXT DEFAULT 'PLAN_LOCKED', active_wave INTEGER DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
      CREATE TABLE waves (wave_id TEXT PRIMARY KEY, program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE, wave_num INTEGER NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING', remediation_pass_count INTEGER NOT NULL DEFAULT 0, plan_path TEXT, plan_nonce TEXT, conversation_id TEXT, updated_at TEXT NOT NULL) STRICT;
      CREATE TABLE steps (step_id TEXT PRIMARY KEY, wave_id TEXT NOT NULL REFERENCES waves(wave_id) ON DELETE CASCADE, program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE, step_num INTEGER NOT NULL, title TEXT NOT NULL, model_tier TEXT NOT NULL DEFAULT 'HYDROGEN_HIGH', status TEXT NOT NULL DEFAULT 'PENDING', require_receipt INTEGER NOT NULL DEFAULT 0, tree_hash_after TEXT, verify_cmd TEXT, fast_verify_cmd TEXT, contract_text TEXT, assert_text TEXT, probe_text TEXT, hygiene_text TEXT, sweep_text TEXT, complete_flags_json TEXT, is_stale INTEGER NOT NULL DEFAULT 0, stale_reason TEXT, summary TEXT, completed_at TEXT) STRICT;
      CREATE TABLE ops (op_id TEXT PRIMARY KEY, step_id TEXT NOT NULL REFERENCES steps(step_id) ON DELETE CASCADE, program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE, op_code TEXT NOT NULL, verb TEXT NOT NULL, target_file TEXT NOT NULL, start_line INTEGER, end_line INTEGER, anchor_text TEXT, spec_text TEXT, expected_sha256 TEXT, patch_blob_hash TEXT, status TEXT NOT NULL DEFAULT 'PENDING') STRICT;
      CREATE TABLE step_companions (companion_id TEXT PRIMARY KEY, step_id TEXT NOT NULL REFERENCES steps(step_id) ON DELETE CASCADE, program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE, companion_file TEXT NOT NULL, companion_kind TEXT NOT NULL DEFAULT 'AUTO', source_file TEXT) STRICT;
      CREATE TABLE defects (defect_id TEXT PRIMARY KEY, program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE, workspace_hash TEXT NOT NULL, severity TEXT NOT NULL DEFAULT 'P1', status TEXT NOT NULL DEFAULT 'OPEN', wave_num INTEGER, step_num INTEGER, target_file TEXT, summary TEXT NOT NULL, source TEXT DEFAULT 'planning-guard', remediation_op_id TEXT, resolution TEXT, created_at TEXT NOT NULL, resolved_at TEXT) STRICT;
      CREATE TABLE receipts (receipt_id TEXT PRIMARY KEY, program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE, step_id TEXT REFERENCES steps(step_id) ON DELETE SET NULL, step_num INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('VERIFIED_PASS', 'VERIFIED_FAIL', 'PASS', 'FAIL', 'FAILED', 'SYNTAX_ONLY', 'PARTIAL', 'SKIPPED', 'ERROR')), command TEXT, passed_count INTEGER DEFAULT 0, failed_count INTEGER DEFAULT 0, working_tree_hash TEXT, receipt_sig TEXT, created_at TEXT NOT NULL) STRICT;
      CREATE TABLE ir_blobs (blob_hash TEXT PRIMARY KEY, encoding TEXT NOT NULL DEFAULT 'zlib', raw_bytes INTEGER NOT NULL, payload BLOB NOT NULL, created_at TEXT NOT NULL) STRICT;
      CREATE TABLE op_snapshots (snapshot_id TEXT PRIMARY KEY, program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE, wave_num INTEGER NOT NULL DEFAULT 1, step_id TEXT REFERENCES steps(step_id) ON DELETE CASCADE, step_num INTEGER NOT NULL, target_file TEXT NOT NULL, existed INTEGER NOT NULL, content_sha256 TEXT, blob_hash TEXT REFERENCES ir_blobs(blob_hash) ON DELETE SET NULL, captured_at TEXT NOT NULL) STRICT;
      CREATE TABLE slice_cache (cache_key TEXT PRIMARY KEY, program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE, session_key TEXT NOT NULL, target_file TEXT, start_line INTEGER, end_line INTEGER, slice_hash TEXT, sent_at TEXT NOT NULL) STRICT;
      CREATE TABLE step_deps (step_id TEXT NOT NULL REFERENCES steps(step_id) ON DELETE CASCADE, depends_on_step_id TEXT NOT NULL REFERENCES steps(step_id) ON DELETE CASCADE, PRIMARY KEY (step_id, depends_on_step_id)) STRICT;
      CREATE TABLE workspace_state (workspace_hash TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, stage TEXT NOT NULL DEFAULT 'STAGE_1_DISCUSSION', workflow_phase TEXT NOT NULL DEFAULT 'DISCUSSION', active_feature TEXT, plan_nonce TEXT, next_step INTEGER, next_step_model TEXT, execution_mode TEXT, working_tree_hash TEXT, state_json TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
      CREATE TABLE file_hash_cache (file_path TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, size_bytes INTEGER NOT NULL, mtime_ms REAL NOT NULL, sha256_16 TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
      CREATE TABLE sprint_manifests (workspace_hash TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, feature TEXT, plan_nonce TEXT, manifest_json TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
      CREATE TABLE wave_manifests (workspace_hash TEXT NOT NULL, wave_num INTEGER NOT NULL, workspace_root TEXT NOT NULL, plan_nonce TEXT, xplan_verdict TEXT, manifest_json TEXT NOT NULL, archived_at TEXT NOT NULL, PRIMARY KEY (workspace_hash, wave_num)) STRICT;
      CREATE TABLE plan_archives (archive_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, workspace_root TEXT NOT NULL, collection_name TEXT, feature TEXT NOT NULL, wave_num INTEGER NOT NULL DEFAULT 1, total_waves INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL, retention_mode TEXT NOT NULL DEFAULT 'rolling', ttl_days INTEGER, expires_at TEXT, executor_profile TEXT DEFAULT 'hydrogen', steps_total INTEGER NOT NULL DEFAULT 0, steps_completed INTEGER NOT NULL DEFAULT 0, defects_caught INTEGER NOT NULL DEFAULT 0, defects_resolved INTEGER NOT NULL DEFAULT 0, coverage_json TEXT NOT NULL, compression_codec TEXT NOT NULL DEFAULT 'raw', raw_bytes INTEGER NOT NULL DEFAULT 0, stored_bytes INTEGER NOT NULL DEFAULT 0, payload_sha256 TEXT NOT NULL, payload_blob BLOB NOT NULL, plan_path TEXT, archived_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
      CREATE TABLE module_invariants (invariant_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, workspace_root TEXT NOT NULL, collection_name TEXT, target_pattern TEXT NOT NULL, rule_text TEXT NOT NULL, severity TEXT NOT NULL DEFAULT 'P1', active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
      CREATE TABLE ui_baselines (baseline_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, workspace_root TEXT NOT NULL, collection_name TEXT NOT NULL DEFAULT 'default', route_or_modal TEXT NOT NULL, viewport TEXT NOT NULL, geometry_json TEXT NOT NULL, recorded_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
      INSERT INTO programs VALUES ('PRG-${seedWsHash}', '${seedWsHash}', '${seedWsNorm}', 'V4 Migrated Feature', NULL, NULL, 'v4nonce', '4.2', 'hydrogen', 't44', 'PLAN_LOCKED', 1, '2026-12-01', '2026-12-01');
      INSERT INTO waves VALUES ('PRG-${seedWsHash}:W1', 'PRG-${seedWsHash}', 1, 'Wave 1', 'ACTIVE', 0, NULL, 'v4nonce', NULL, '2026-12-01');
      INSERT INTO steps VALUES ('PRG-${seedWsHash}:W1:S1', 'PRG-${seedWsHash}:W1', 'PRG-${seedWsHash}', 1, 'Seed Step', 'HYDROGEN_HIGH', 'PENDING', 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, NULL, NULL, NULL);
    `);
    v4SeedDb.prepare('INSERT INTO ir_blobs VALUES (?, ?, ?, ?, ?)').run(seedBlobSha, 'zlib', seedBlobRaw.length, seedBlobZlib, '2026-12-01');
    v4SeedDb.prepare('INSERT INTO op_snapshots VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run('SNP-v4-1', `PRG-${seedWsHash}`, 1, `PRG-${seedWsHash}:W1:S1`, 1, 'src/v4.js', 1, seedBlobSha, seedBlobSha, '2026-12-01');
    v4SeedDb.prepare('INSERT INTO file_hash_cache VALUES (?, ?, ?, ?, ?, ?)').run('src/v4.js', seedWsHash, 29, 1000, 'abcd1234abcd1234', '2026-12-01');
    v4SeedDb.prepare('INSERT INTO workspace_state VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
      seedWsHash, seedWsNorm, 'STAGE_2_EXECUTION', 'EXECUTING', 'V4 Preserved HUD', 'v4nonce', 2, 'HYDROGEN_XHIGH', 'BATCH_EXECUTION', 't44',
      JSON.stringify({ stage: 'STAGE_2_EXECUTION', workflow_phase: 'EXECUTING', active_feature: 'V4 Preserved HUD', plan_nonce: 'v4nonce', next_step: 2 }),
      '2026-12-01'
    );
    v4SeedDb.prepare('INSERT INTO sprint_manifests VALUES (?, ?, ?, ?, ?, ?)').run(seedWsHash, seedWsNorm, 'V4 Preserved', 'v4nonce', '{"ok":true}', '2026-12-01');
    v4SeedDb.prepare('INSERT INTO wave_manifests VALUES (?, ?, ?, ?, ?, ?, ?)').run(seedWsHash, 1, seedWsNorm, 'v4nonce', 'PASS', '{"wave":1}', '2026-12-01');
    v4SeedDb.exec('PRAGMA user_version = 4;');
    v4SeedDb.close();

    const v5MigRes = pgDb44.ensurePlansDbMigrated(tmpV4MigDb44);
    assert.strictEqual(v5MigRes.ok && v5MigRes.migrated && v5MigRes.userVersion === pgDb44.PLANS_DB_SCHEMA_VERSION, true, `v4->latest migration must upgrade to v${pgDb44.PLANS_DB_SCHEMA_VERSION}: ${JSON.stringify(v5MigRes)}`);
    const v5IdemRes = pgDb44.ensurePlansDbMigrated(tmpV4MigDb44);
    assert.strictEqual(v5IdemRes.ok && !v5IdemRes.migrated && v5IdemRes.alreadyCurrent, true, 'Second v5 migration call must be idempotent no-op');

    const v5Ro = pgDb44.openPlansDb({ dbPath: tmpV4MigDb44, readonly: true });
    assert.strictEqual(Number(v5Ro.prepare('PRAGMA mmap_size').get().mmap_size), 67108864, 'RO openPlansDb must apply mmap_size=67108864');
    for (const woTbl of ['file_hash_cache', 'workspace_state', 'ir_blobs', 'sprint_manifests', 'wave_manifests']) {
      const ddl = v5Ro.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(woTbl);
      assert.ok(ddl && /\bSTRICT\b/i.test(ddl.sql) && /\bWITHOUT\s+ROWID\b/i.test(ddl.sql), `${woTbl} must be rebuilt as STRICT, WITHOUT ROWID`);
    }
    const wsXinfo = v5Ro.prepare('PRAGMA table_xinfo(workspace_state)').all();
    for (const vCol of ['stage', 'workflow_phase', 'active_feature', 'plan_nonce', 'next_step', 'total_steps', 'completed_steps_count']) {
      const cMeta = wsXinfo.find(c => c.name === vCol);
      assert.ok(cMeta && Number(cMeta.hidden) === 2, `workspace_state.${vCol} must be GENERATED VIRTUAL (hidden=2)`);
    }
    const hudLoaded = pgDb44.loadWorkspaceHudFromSqlite(tmpWs44, { db: v5Ro });
    assert.ok(hudLoaded && hudLoaded.found && hudLoaded.source === 'sqlite_hud', 'loadWorkspaceHudFromSqlite must read GENERATED HUD');
    assert.strictEqual(hudLoaded.hud.active_feature, 'V4 Preserved HUD');
    assert.strictEqual(hudLoaded.hud.next_step, 2);
    assert.strictEqual(hudLoaded.hud.total_steps, 0, 'Empty V4 HUD must project total_steps=0');
    assert.strictEqual(hudLoaded.hud.completed_steps_count, 0, 'Empty V4 HUD must project completed_steps_count=0');
    assert.strictEqual(v5Ro.prepare('SELECT COUNT(*) AS cnt FROM ir_blobs').get().cnt, 1, 'v4->v5 must preserve ir_blobs rows');
    assert.strictEqual(v5Ro.prepare('SELECT COUNT(*) AS cnt FROM file_hash_cache').get().cnt, 1, 'v4->v5 must preserve file_hash_cache rows');
    assert.strictEqual(v5Ro.prepare('SELECT COUNT(*) AS cnt FROM sprint_manifests').get().cnt, 1, 'v4->v5 must preserve sprint_manifests rows');
    assert.strictEqual(v5Ro.prepare('SELECT COUNT(*) AS cnt FROM wave_manifests').get().cnt, 1, 'v4->v5 must preserve wave_manifests rows');
    const idxNames44 = v5Ro.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map(r => r.name);
    for (const reqIdx of ['idx_defects_open_only', 'idx_steps_active_only', 'idx_archives_expiring', 'idx_workspace_state_hud']) {
      assert.ok(idxNames44.includes(reqIdx), `v5 migration must create index ${reqIdx}`);
    }
    pgDb44.closePlansDb(v5Ro);

    const v5Rw = pgDb44.openPlansDb(tmpV4MigDb44);
    assert.strictEqual(Number(v5Rw.prepare('PRAGMA mmap_size').get().mmap_size), 67108864, 'RW openPlansDb must apply mmap_size=67108864');
    // Type-guard test: invalid/real next_step in JSON must coerce cleanly to NULL without STRICT error
    // and FAILED entries in completed_steps must be excluded from completed_steps_count VIRTUAL HUD column
    pgDb44.saveWorkspaceStateToSqlite(tmpWs44, {
      stage: null,
      workflow_phase: null,
      active_feature: 99,
      next_step: 1.5,
      plan: { steps: ['S1', 'S2', 'S3'] },
      completed_steps: [
        { step: 1, status: 'COMPLETED' },
        { step: 2, status: 'FAILED' }
      ]
    }, { db: v5Rw });
    const guardedHud = pgDb44.loadWorkspaceHudFromSqlite(tmpWs44, { db: v5Rw });
    assert.strictEqual(guardedHud.hud.stage, 'STAGE_1_DISCUSSION', 'Type-guarded stage fallback must default cleanly');
    assert.strictEqual(guardedHud.hud.next_step, null, 'Non-integer next_step must type-guard to NULL');
    assert.strictEqual(guardedHud.hud.total_steps, 3, 'GENERATED VIRTUAL total_steps must project 3');
    assert.strictEqual(guardedHud.hud.completed_steps_count, 1, 'GENERATED VIRTUAL completed_steps_count must exclude FAILED step entries and project 1');
    assert.strictEqual(pgDb44.closePlansDb(v5Rw), true, 'closePlansDb with PRAGMA optimize must succeed cleanly');

    // (a2) purgeSyntheticTestWorkspacesInSqlite on isolated temp DB (real workspace + audit_chain preserved, WAL truncated)
    const tmpPurgeDb44 = path.join(tmpBase44, 'purge44.db');
    fs.mkdirSync(tmpWs44, { recursive: true });
    const purgeSeedDb = pgDb44.openPlansDb(tmpPurgeDb44);
    const journalLimitRow44 = purgeSeedDb.prepare('PRAGMA journal_size_limit').get();
    assert.strictEqual(Number(journalLimitRow44 && journalLimitRow44.journal_size_limit), 2097152, 'openPlansDb must enforce PRAGMA journal_size_limit = 2097152 (2 MB)');
    const realNorm44 = path.resolve(tmpWs44).replace(/\\/g, '/');
    const realHash44 = crypto44.createHash('sha256').update(realNorm44.toLowerCase()).digest('hex').slice(0, 16);
    pgDb44.saveWorkspaceStateToSqlite(tmpWs44, { stage: 'STAGE_2_EXECUTION', workflow_phase: 'EXECUTING', active_feature: 'Real Kept Feature', next_step: 1, plan: { steps: ['S1'] } }, { db: purgeSeedDb });
    pgDb44.appendAuditChainEventInSqlite(tmpWs44, { eventType: 'REAL_EVENT', actor: 'verify44', payload: { keep: true } }, { db: purgeSeedDb });
    const synthTmpBase44 = /(?:^|\/)(?:temp|tmp)$/i.test(os.tmpdir().replace(/\\/g, '/'))
      ? os.tmpdir()
      : path.join(os.tmpdir(), 'Temp');
    const toPosix44 = (p) => p.replace(/\\/g, '/');
    const synthTargets44 = [
      toPosix44(path.join(tmpBase44, 'StressRepo', 'BurstBenchmark')),
      toPosix44(path.join(tmpBase44, 'SimulatedProjects', 'AlphaRepo')),
      toPosix44(path.join(synthTmpBase44, 'rfc003-hardened-ws-44')),
      toPosix44(path.join(synthTmpBase44, '__mock_planning_guard_test_client_ws__')),
      toPosix44(path.join(synthTmpBase44, 'test_compaction_44')),
      toPosix44(path.join(synthTmpBase44, 'agy-audit-44', 'ws')),
      toPosix44(path.join(tmpBase44, 'SyntheticWorkspaces', 'ProjectAlpha'))
    ];
    for (let si = 0; si < synthTargets44.length; si++) {
      const sRoot = toPosix44(path.resolve(synthTargets44[si]));
      const sHash = crypto44.createHash('sha256').update(sRoot.toLowerCase()).digest('hex').slice(0, 16);
      const sPid = `PRG-${sHash}`;
      pgDb44.saveWorkspaceStateToSqlite(sRoot, { stage: 'STAGE_1_DISCUSSION', workflow_phase: 'DISCUSSION', active_feature: `Synth ${si}` }, { db: purgeSeedDb });
      purgeSeedDb.prepare('INSERT INTO programs VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?, NULL, ?, 1, ?, ?)').run(sPid, sHash, sRoot, `Synth ${si}`, '4.2', 'hydrogen', 'DISCUSSION', '2026-12-01', '2026-12-01');
      purgeSeedDb.prepare('INSERT INTO plan_archives VALUES (?, ?, ?, NULL, ?, 1, 1, ?, ?, 30, ?, ?, 1, 1, 0, 0, ?, ?, 2, 2, ?, ?, NULL, ?, ?)').run(`ARC-${sHash}`, sHash, sRoot, `Synth ${si}`, 'XPLAN_PASSED', 'rolling', '2027-01-01', 'hydrogen', '{}', 'raw', 'abcd', Buffer.from('{}'), '2026-12-01', '2026-12-01');
      purgeSeedDb.prepare('INSERT INTO sprint_manifests VALUES (?, ?, ?, NULL, ?, ?)').run(sHash, sRoot, `Synth ${si}`, '{}', '2026-12-01');
      purgeSeedDb.prepare('INSERT INTO wave_manifests VALUES (?, 1, ?, NULL, ?, ?, ?)').run(sHash, sRoot, 'PASS', '{}', '2026-12-01');
      purgeSeedDb.prepare('INSERT INTO file_hash_cache VALUES (?, ?, 10, 1000, ?, ?)').run(`src/s${si}.js`, sHash, '1234567890abcdef', '2026-12-01');
      purgeSeedDb.prepare('INSERT INTO file_risk_stats VALUES (?, ?, 1, 0, 0, 0, NULL, ?)').run(sHash, `src/s${si}.js`, '2026-12-01');
      purgeSeedDb.prepare('INSERT INTO job_metrics VALUES (?, ?, ?, ?, ?, 1, ?, 1, 1, 0, 0, 0, 0, 0, 0, 5, ?)').run(`MET-${sHash}`, sHash, sRoot, sPid, `Synth ${si}`, 'hydrogen', '2026-12-01');
      purgeSeedDb.prepare("INSERT INTO plan_drafts (workspace_hash, workspace_root, draft_id, feature, wave_num, executor_profile, steps_json, ir_ops_json, chunk_count, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 'hydrogen', '[\"S1\"]', '[]', 1, '2026-12-01', '2026-12-01')").run(sHash, sRoot, `DRF-${sHash}`, `Synth ${si}`);
      purgeSeedDb.prepare("INSERT INTO workspace_defaults (workspace_hash, workspace_root, default_verify_timeout_ms, default_executor_profile, updated_at) VALUES (?, ?, 60000, 'hydrogen', '2026-12-01')").run(sHash, sRoot);
      purgeSeedDb.prepare("INSERT INTO defect_history (defect_id, workspace_hash, workspace_root, severity, status, wave_num, step_num, target_file, summary, source, resolution, created_at, resolved_at, archived_at) VALUES (?, ?, ?, 'P1', 'RESOLVED', 1, 1, ?, ?, 'verify44', 'fixed', '2026-12-01', '2026-12-01', '2026-12-01')").run(`DEF-${sHash}`, sHash, sRoot, `src/s${si}.js`, `synthdefecttoken${si}`);
      purgeSeedDb.prepare("INSERT INTO verify_timings (workspace_hash, cmd_hash, cmd_preview, duration_ms, exit_code, recorded_at) VALUES (?, ?, 'node verify.js', 120, 0, '2026-12-01')").run(sHash, `CMD-${sHash}`);
      purgeSeedDb.prepare("INSERT INTO module_invariants (invariant_id, workspace_hash, workspace_root, collection_name, target_pattern, rule_text, severity, active, created_at, updated_at) VALUES (?, ?, ?, 'default', 'src/*.js', 'No eval', 'P1', 1, '2026-12-01', '2026-12-01')").run(`INV-${sHash}`, sHash, sRoot);
      purgeSeedDb.prepare("INSERT INTO ui_baselines (baseline_id, workspace_hash, workspace_root, collection_name, route_or_modal, viewport, geometry_json, recorded_at, updated_at) VALUES (?, ?, ?, 'default', '/home', '1440x900', '{}', '2026-12-01', '2026-12-01')").run(`UIB-${sHash}`, sHash, sRoot);
      pgDb44.appendAuditChainEventInSqlite(sRoot, { eventType: 'SYNTH_AUDIT', actor: 'verify44', payload: { sRoot } }, { db: purgeSeedDb });
    }
    pgDb44.closePlansDb(purgeSeedDb);
    const purgeRes44 = pgDb44.purgeSyntheticTestWorkspacesInSqlite({ dbPath: tmpPurgeDb44 });
    assert.strictEqual(purgeRes44.ok && purgeRes44.purgedWorkspaces === synthTargets44.length, true, `purgeSyntheticTestWorkspacesInSqlite must purge all ${synthTargets44.length} synthetic workspaces: ${JSON.stringify(purgeRes44)}`);
    assert.strictEqual(purgeRes44.walTruncated && purgeRes44.vacuumed, true, 'purgeSyntheticTestWorkspacesInSqlite must truncate WAL and VACUUM');
    const postPurgeDb44 = pgDb44.openPlansDb({ dbPath: tmpPurgeDb44, readonly: true });
    assert.strictEqual(postPurgeDb44.prepare('SELECT COUNT(*) AS cnt FROM workspace_state').get().cnt, 1, 'Only real workspace must remain in workspace_state');
    assert.strictEqual(postPurgeDb44.prepare('SELECT workspace_hash FROM workspace_state').get().workspace_hash, realHash44, 'Real workspace_hash must remain intact');
    for (const purgedTbl of ['programs', 'plan_archives', 'sprint_manifests', 'wave_manifests', 'file_hash_cache', 'file_risk_stats', 'job_metrics', 'plan_drafts', 'workspace_defaults', 'defect_history', 'verify_timings', 'module_invariants', 'ui_baselines']) {
      assert.strictEqual(postPurgeDb44.prepare(`SELECT COUNT(*) AS cnt FROM ${purgedTbl}`).get().cnt, 0, `Synthetic rows in ${purgedTbl} must be purged`);
    }
    assert.strictEqual(postPurgeDb44.prepare("SELECT COUNT(*) AS cnt FROM defect_history_fts WHERE defect_history_fts MATCH 'synthdefecttoken0'").get().cnt, 0, 'defect_history_fts must stay in sync after synthetic purge');
    assert.strictEqual(postPurgeDb44.prepare('SELECT COUNT(*) AS cnt FROM audit_chain').get().cnt, 1 + synthTargets44.length, 'audit_chain must remain untouched by purge');
    assert.strictEqual(pgDb44.verifyKernelTriggersIntact({ db: postPurgeDb44 }).intact, true, 'All kernel triggers must remain intact after purge');
    pgDb44.closePlansDb(postPurgeDb44);
    const walPath44 = `${tmpPurgeDb44}-wal`;
    assert.ok(!fs.existsSync(walPath44) || fs.statSync(walPath44).size === 0, 'WAL file must be truncated to 0 bytes after purge');

    // (a3) cleanupCompletedJob automatic maintenance: plan_drafts delete, per-workspace retention caps + FTS sync, and co-located synthetic purge
    const autoWs44 = path.join(tmpBase44, 'ws44_auto_maint');
    fs.mkdirSync(autoWs44, { recursive: true });
    const autoNorm44 = path.resolve(autoWs44).replace(/\\/g, '/');
    const autoHash44 = crypto44.createHash('sha256').update(autoNorm44.toLowerCase()).digest('hex').slice(0, 16);
    const autoPid44 = `PRG-${autoHash44}`;
    const autoSynthWs44 = toPosix44(path.join(synthTmpBase44, 'agy-audit-auto', 'ws'));
    const autoSynthHash44 = crypto44.createHash('sha256').update(autoSynthWs44.toLowerCase()).digest('hex').slice(0, 16);
    const autoSeedDb = pgDb44.openPlansDb(tmpPurgeDb44);
    autoSeedDb.prepare("INSERT INTO workspace_defaults (workspace_hash, workspace_root, default_verify_timeout_ms, default_executor_profile, updated_at) VALUES (?, ?, 60000, 'hydrogen', '2026-12-01')").run(realHash44, realNorm44);
    autoSeedDb.prepare("INSERT INTO defect_history (defect_id, workspace_hash, workspace_root, severity, status, wave_num, step_num, target_file, summary, source, resolution, created_at, resolved_at, archived_at) VALUES ('DEF-REAL-KEEP', ?, ?, 'P1', 'RESOLVED', 1, 1, 'src/real.js', 'realkeptdefecttoken', 'verify44', 'kept', '2026-12-01', '2026-12-01', '2026-12-01')").run(realHash44, realNorm44);
    autoSeedDb.prepare('INSERT INTO programs VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?, ?, NULL, ?, 1, ?, ?)').run(autoPid44, autoHash44, autoNorm44, 'Auto Maint Feature', '5.0', 'hydrogen', 'EXECUTING', '2026-12-01', '2026-12-01');
    autoSeedDb.prepare("INSERT INTO plan_drafts (workspace_hash, workspace_root, draft_id, feature, wave_num, executor_profile, steps_json, ir_ops_json, chunk_count, created_at, updated_at) VALUES (?, ?, ?, 'Auto Maint Feature', 1, 'hydrogen', '[\"S1\"]', '[]', 1, '2026-12-01', '2026-12-01')").run(autoHash44, autoNorm44, `DRF-${autoHash44}`);
    const dhTokens44 = ['oldprunealpha', 'oldprunebeta', 'oldprunegamma', 'newprunedelta', 'newpruneepsilon'];
    for (let i = 0; i < dhTokens44.length; i++) {
      const ts = `2026-12-0${i + 1}T00:00:00.000Z`;
      autoSeedDb.prepare("INSERT INTO defect_history (defect_id, workspace_hash, workspace_root, severity, status, wave_num, step_num, target_file, summary, source, resolution, created_at, resolved_at, archived_at) VALUES (?, ?, ?, 'P1', 'RESOLVED', 1, 1, ?, ?, 'verify44', 'fixed', ?, ?, ?)").run(`DEF-AUTO-${i + 1}`, autoHash44, autoNorm44, `src/d${i + 1}.js`, dhTokens44[i], ts, ts, ts);
    }
    for (let i = 1; i <= 4; i++) {
      const ts = `2026-12-0${i}T00:00:00.000Z`;
      autoSeedDb.prepare('INSERT INTO job_metrics VALUES (?, ?, ?, ?, ?, 1, ?, 1, 1, 0, 0, 0, 0, 0, 0, 5, ?)').run(`MET-AUTO-${i}`, autoHash44, autoNorm44, autoPid44, `Auto ${i}`, 'hydrogen', ts);
      autoSeedDb.prepare('INSERT INTO wave_manifests VALUES (?, ?, ?, NULL, ?, ?, ?)').run(autoHash44, i, autoNorm44, 'PASS', '{}', ts);
    }
    for (let i = 1; i <= 5; i++) {
      const ts = `2026-12-0${i}T00:00:00.000Z`;
      autoSeedDb.prepare('INSERT INTO file_risk_stats VALUES (?, ?, ?, 0, 0, 0, NULL, ?)').run(autoHash44, `src/f${i}.js`, i, ts);
    }
    pgDb44.saveWorkspaceStateToSqlite(autoSynthWs44, { stage: 'STAGE_1_DISCUSSION', workflow_phase: 'DISCUSSION', active_feature: 'Auto Synth' }, { db: autoSeedDb });
    autoSeedDb.prepare("INSERT INTO plan_drafts (workspace_hash, workspace_root, draft_id, feature, wave_num, executor_profile, steps_json, ir_ops_json, chunk_count, created_at, updated_at) VALUES (?, ?, ?, 'Auto Synth', 1, 'hydrogen', '[\"S1\"]', '[]', 1, '2026-12-01', '2026-12-01')").run(autoSynthHash44, autoSynthWs44, `DRF-${autoSynthHash44}`);
    autoSeedDb.prepare("INSERT INTO defect_history (defect_id, workspace_hash, workspace_root, severity, status, wave_num, step_num, target_file, summary, source, resolution, created_at, resolved_at, archived_at) VALUES (?, ?, ?, 'P1', 'RESOLVED', 1, 1, 'src/synth.js', 'autosynthtokenclean', 'verify44', 'fixed', '2026-12-01', '2026-12-01', '2026-12-01')").run(`DEF-${autoSynthHash44}`, autoSynthHash44, autoSynthWs44);
    autoSeedDb.prepare("INSERT INTO verify_timings (workspace_hash, cmd_hash, cmd_preview, duration_ms, exit_code, recorded_at) VALUES (?, ?, 'node verify.js', 90, 0, '2026-12-01')").run(autoSynthHash44, `CMD-${autoSynthHash44}`);
    pgDb44.closePlansDb(autoSeedDb);

    const autoCleanRes44 = pgDb44.cleanupCompletedJob(autoWs44, {
      dbPath: tmpPurgeDb44,
      maxDefectHistory: 2,
      maxJobMetrics: 2,
      maxWaveManifests: 2,
      maxFileRiskStats: 2
    });
    assert.strictEqual(autoCleanRes44.ok && !autoCleanRes44.skipped, true, `cleanupCompletedJob auto maintenance must succeed: ${JSON.stringify(autoCleanRes44)}`);
    assert.strictEqual(autoCleanRes44.syntheticPurgedWorkspaces, 1, `cleanupCompletedJob must purge co-located synthetic workspace: ${JSON.stringify(autoCleanRes44)}`);
    assert.strictEqual(autoCleanRes44.prunedHistoryRows, 11, `cleanupCompletedJob must prune 11 excess history/telemetry rows across capped tables: ${JSON.stringify(autoCleanRes44)}`);

    const postAutoDb44 = pgDb44.openPlansDb({ dbPath: tmpPurgeDb44, readonly: true });
    assert.strictEqual(postAutoDb44.prepare('SELECT COUNT(*) AS cnt FROM plan_drafts WHERE workspace_hash = ?').get(autoHash44).cnt, 0, 'Finished workspace plan_drafts row must be deleted by cleanupCompletedJob');
    const keptAutoDh = postAutoDb44.prepare('SELECT defect_id FROM defect_history WHERE workspace_hash = ? ORDER BY archived_at ASC, id ASC').all(autoHash44).map(r => r.defect_id);
    assert.deepStrictEqual(keptAutoDh, ['DEF-AUTO-4', 'DEF-AUTO-5'], 'defect_history cap must keep only the 2 newest rows');
    for (const prunedTok of ['oldprunealpha', 'oldprunebeta', 'oldprunegamma', 'autosynthtokenclean']) {
      assert.strictEqual(postAutoDb44.prepare('SELECT COUNT(*) AS cnt FROM defect_history_fts WHERE defect_history_fts MATCH ?').get(prunedTok).cnt, 0, `defect_history_fts must remove pruned token ${prunedTok}`);
    }
    for (const keptTok of ['newprunedelta', 'newpruneepsilon', 'realkeptdefecttoken']) {
      assert.strictEqual(postAutoDb44.prepare('SELECT COUNT(*) AS cnt FROM defect_history_fts WHERE defect_history_fts MATCH ?').get(keptTok).cnt, 1, `defect_history_fts must retain kept token ${keptTok}`);
    }
    assert.strictEqual(postAutoDb44.prepare('SELECT COUNT(*) AS cnt FROM job_metrics WHERE workspace_hash = ?').get(autoHash44).cnt, 2, 'job_metrics cap must keep only 2 rows');
    const keptWaves44 = postAutoDb44.prepare('SELECT wave_num FROM wave_manifests WHERE workspace_hash = ? ORDER BY wave_num ASC').all(autoHash44).map(r => r.wave_num);
    assert.deepStrictEqual(keptWaves44, [3, 4], 'wave_manifests cap must keep only waves 3 and 4');
    const keptRiskFiles44 = postAutoDb44.prepare('SELECT target_file FROM file_risk_stats WHERE workspace_hash = ? ORDER BY target_file ASC').all(autoHash44).map(r => r.target_file);
    assert.deepStrictEqual(keptRiskFiles44, ['src/f4.js', 'src/f5.js'], 'file_risk_stats cap must keep only src/f4.js and src/f5.js');
    for (const tbl of ['workspace_state', 'plan_drafts', 'programs', 'defect_history', 'verify_timings']) {
      assert.strictEqual(postAutoDb44.prepare(`SELECT COUNT(*) AS cnt FROM ${tbl} WHERE workspace_hash = ?`).get(autoSynthHash44).cnt, 0, `Co-located synthetic workspace in ${tbl} must be purged`);
    }
    assert.strictEqual(postAutoDb44.prepare('SELECT COUNT(*) AS cnt FROM workspace_state WHERE workspace_hash = ?').get(realHash44).cnt, 1, 'realHash44 workspace_state must remain intact');
    assert.strictEqual(postAutoDb44.prepare('SELECT COUNT(*) AS cnt FROM workspace_defaults WHERE workspace_hash = ?').get(realHash44).cnt, 1, 'realHash44 workspace_defaults must remain intact');
    assert.strictEqual(postAutoDb44.prepare('SELECT COUNT(*) AS cnt FROM defect_history WHERE workspace_hash = ?').get(realHash44).cnt, 1, 'realHash44 defect_history must remain intact');
    assert.strictEqual(postAutoDb44.prepare('SELECT COUNT(*) AS cnt FROM audit_chain WHERE workspace_hash = ?').get(realHash44).cnt, 1, 'realHash44 audit_chain must remain intact');
    pgDb44.closePlansDb(postAutoDb44);

    // (b) INSERT & UPDATE cycle triggers + stale-prereq rejection + getDagScheduleInSqlite
    const dagDb = pgDb44.openPlansDb(tmpPlansDb44);
    const dagWs = path.join(tmpBase44, 'ws44_dag');
    fs.mkdirSync(path.join(dagWs, 'src'), { recursive: true });
    for (const fn of ['a.js', 'b.js', 'c.js', 'd.js']) {
      fs.writeFileSync(path.join(dagWs, 'src', fn), `module.exports = '${fn}';\n`, 'utf8');
    }
    const dagSync = pgDb44.ingestIrOpsToSqlite(dagWs, {
      feature: 'DAG Schedule Diamond',
      steps: ['[STEP_1 | TITLE: Root]', '[STEP_2 | TITLE: Left]', '[STEP_3 | TITLE: Right]', '[STEP_4 | TITLE: Join]'],
      irOps: [
        { seq: '1.1', step: 1, verb: 'EDIT', file: 'src/a.js', spec: 'S1' },
        { seq: '2.1', step: 2, verb: 'EDIT', file: 'src/b.js', spec: 'S2' },
        { seq: '3.1', step: 3, verb: 'EDIT', file: 'src/c.js', spec: 'S3' },
        { seq: '4.1', step: 4, verb: 'EDIT', file: 'src/d.js', spec: 'S4' }
      ],
      stepDeps: { '2': [1], '3': [1], '4': [2, 3] }
    }, { db: dagDb, viewPath: path.join(tmpBase44, 'dag_view.md') });
    assert.strictEqual(dagSync.ok && dagSync.depCount === 4, true, 'Diamond DAG sync must succeed');

    const sched = pgDb44.getDagScheduleInSqlite(dagWs, { db: dagDb });
    assert.strictEqual(sched.criticalPathDepth, 3, `Expected criticalPathDepth=3, got ${sched.criticalPathDepth}`);
    assert.deepStrictEqual(sched.batches.map(b => b.stepNums), [[1], [2, 3], [4]], 'Expected batches [[1],[2,3],[4]]');

    const dagPid = dagSync.programId;
    const s1Id = `${dagPid}:W1:S1`;
    const s2Id = `${dagPid}:W1:S2`;
    const s4Id = `${dagPid}:W1:S4`;
    assert.throws(() => {
      dagDb.prepare('INSERT INTO step_deps (step_id, depends_on_step_id) VALUES (?, ?)').run(s1Id, s4Id);
    }, /ERR_KERNEL_DAG_CYCLE/, 'trg_step_deps_no_cycle must block cyclic INSERT');
    assert.throws(() => {
      dagDb.prepare('UPDATE step_deps SET depends_on_step_id = ? WHERE step_id = ? AND depends_on_step_id = ?').run(s4Id, s2Id, s1Id);
    }, /ERR_KERNEL_DAG_CYCLE/, 'trg_step_deps_no_update_cycle must block cyclic UPDATE');
    assert.throws(() => {
      dagDb.prepare("UPDATE steps SET status = 'COMPLETED' WHERE step_id = ?").run(s2Id);
    }, /ERR_KERNEL_UNSATISFIED_DEP/, 'trg_step_deps_satisfied must block COMPLETED while prereq PENDING');
    dagDb.prepare("UPDATE steps SET status = 'COMPLETED', is_stale = 1 WHERE step_id = ?").run(s1Id);
    assert.throws(() => {
      dagDb.prepare("UPDATE steps SET status = 'COMPLETED' WHERE step_id = ?").run(s2Id);
    }, /ERR_KERNEL_UNSATISFIED_DEP/, 'trg_step_deps_satisfied must block COMPLETED while prereq is_stale=1');
    assert.strictEqual(pgDb44.verifyKernelTriggersIntact({ db: dagDb }).intact, true, 'All 10 Schema v5 kernel triggers must validate intact');
    pgDb44.closePlansDb(dagDb);

    // (c) audit_chain immutability + BLOCKED_BY_AUDIT_CHAIN_TAMPERED after DROP TRIGGER + planning_get_status(verify_audit_chain:true)
    fs.mkdirSync(path.join(tmpWs44Rb, 'src'), { recursive: true });
    const rbA = path.join(tmpWs44Rb, 'src', 'a.js');
    const rbB = path.join(tmpWs44Rb, 'src', 'b.js');
    fs.writeFileSync(rbA, 'function a() { return 1; }\nmodule.exports = { a };\n', 'utf8');
    fs.writeFileSync(rbB, 'function b() { return 1; }\nmodule.exports = { b };\n', 'utf8');
    const rbPlanPath = path.join(tmpWs44Rb, 'plan_rb44.md');
    fs.writeFileSync(rbPlanPath, [
      '[ANIR_PLAN | VER: 5.0 | PROFILE: HYDROGEN | GROUNDING: VERIFIED]',
      `[META: FEATURE := Audit & Rollback Test | WORKSPACE := ${tmpWs44Rb.replace(/\\/g, '/')} | VCS := NONE]`,
      '[BLIND_SPOTS: BS_01: Audit and two-phase rollback test]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Edit a.js]',
      '[ISA_OP|1.1|S1|EDIT|src/a.js|@sym:a|L1-L2|SPEC:Return 2]',
      '[VERIFY_1: node --check src/a.js]',
      '[STEP_2 | MODEL: HYDROGEN_HIGH | TITLE: Edit b.js | DEPS: S1]',
      '[ISA_OP|2.1|S2|EDIT|src/b.js|@sym:b|L1-L2|SPEC:Return 2]',
      '[VERIFY_2: node --check src/b.js]'
    ].join('\n'), 'utf8');

    assert.ok(!srv44.handleToolCall('planning_cplan', { feature: 'Audit & Rollback Test', plan_path: rbPlanPath, bypass_model_gate: true, workspace_path: tmpWs44Rb }).isError);
    assert.ok(!srv44.handleToolCall('planning_approve_execution', { developer_confirmation: 'sprint', bypass_model_gate: true, workspace_path: tmpWs44Rb }).isError);

    // Verify ZERO disk .bak files written in SQLite-only mode
    const bakDir44 = pgState44.getStepBackupDir(tmpWs44Rb, 1);
    assert.strictEqual(Boolean(bakDir44 && fs.existsSync(bakDir44)), false, 'SQLite-only mode must write zero disk .bak backup directories');

    fs.writeFileSync(rbA, 'function a() { return 2; }\nmodule.exports = { a };\n', 'utf8');
    assert.ok(!srv44.handleToolCall('planning_step_complete', { step_number: 1, step_summary: 'S1 done', auto_verify: true, bypass_model_gate: true, workspace_path: tmpWs44Rb }).isError);
    fs.writeFileSync(rbB, 'function b() { return 2; }\nmodule.exports = { b };\n', 'utf8');
    assert.ok(!srv44.handleToolCall('planning_step_complete', { step_number: 2, step_summary: 'S2 done', auto_verify: true, bypass_model_gate: true, workspace_path: tmpWs44Rb }).isError);

    const rbWsNorm44 = path.resolve(tmpWs44Rb).replace(/\\/g, '/').toLowerCase();
    const waveCheckDb44 = pgDb44.openPlansDb({ dbPath: tmpPlansDb44, readonly: true });
    const w1AfterDone44 = waveCheckDb44.prepare("SELECT w.status FROM waves w JOIN programs p ON p.program_id = w.program_id WHERE LOWER(REPLACE(p.workspace_root, '\\', '/')) = ? AND w.wave_num = 1").get(rbWsNorm44);
    assert.strictEqual(w1AfterDone44 && w1AfterDone44.status, 'EXECUTED_UNAUDITED', '100% step completion must sync waves.status to EXECUTED_UNAUDITED in SQLite');
    pgDb44.closePlansDb(waveCheckDb44);

    const tmpWs44Reg = path.join(tmpBase44, 'ws44_reg');
    fs.mkdirSync(tmpWs44Reg, { recursive: true });
    const regWsNorm44 = path.resolve(tmpWs44Reg).replace(/\\/g, '/').toLowerCase();
    const regWaves44 = srv44.handleToolCall('planning_get_status', {
      register_waves: [
        { wave_num: 1, label: 'Registered Live Wave 1', status: 'ACTIVE' },
        { wave_num: 2, label: 'Registered Live Wave 2', status: 'PENDING' }
      ],
      workspace_path: tmpWs44Reg
    });
    assert.ok(!regWaves44.isError, `register_waves must succeed cleanly: ${regWaves44 && regWaves44.content && regWaves44.content[0] && regWaves44.content[0].text}`);
    const waveRegDb44 = pgDb44.openPlansDb({ dbPath: tmpPlansDb44, readonly: true });
    const regRows44 = waveRegDb44.prepare("SELECT w.wave_num, w.label, w.status FROM waves w JOIN programs p ON p.program_id = w.program_id WHERE LOWER(REPLACE(p.workspace_root, '\\', '/')) = ? ORDER BY w.wave_num ASC").all(regWsNorm44);
    assert.strictEqual(regRows44.length, 2, `register_waves must persist all wave rows into SQLite immediately (got ${regRows44.length})`);
    assert.strictEqual(regRows44[1].label, 'Registered Live Wave 2', 'SQLite waves table must contain newly registered Wave 2 label');
    assert.strictEqual(regRows44[1].status, 'PENDING', 'SQLite waves table must contain newly registered Wave 2 status');
    pgDb44.closePlansDb(waveRegDb44);

    const statusAcOk = srv44.handleToolCall('planning_get_status', { verify_audit_chain: true, workspace_path: tmpWs44Rb });
    assert.ok(!statusAcOk.isError && statusAcOk.content[0].text.includes('AUDIT_CHAIN_VERIFIED'), `verify_audit_chain must pass: ${statusAcOk && statusAcOk.content[0].text}`);

    // (d) Two-phase SHA-256 rollbackToStepInSqlite + orphan blob GC before VACUUM
    const rawTamperBlobDb = new DatabaseSync44(tmpPlansDb44);
    const s2SnapRow = rawTamperBlobDb.prepare("SELECT blob_hash FROM op_snapshots WHERE step_num = 2 AND target_file = 'src/b.js' ORDER BY captured_at DESC LIMIT 1").get();
    assert.ok(s2SnapRow && s2SnapRow.blob_hash, 'S2 snapshot must exist in op_snapshots');
    const badZlib = zlib44.deflateSync(Buffer.from('corrupt payload', 'utf8'));
    rawTamperBlobDb.prepare('UPDATE ir_blobs SET payload = ? WHERE blob_hash = ?').run(badZlib, s2SnapRow.blob_hash);
    rawTamperBlobDb.close();

    const failRb = srv44.handleToolCall('planning_step_rollback', { step_number: 1, workspace_path: tmpWs44Rb });
    assert.ok(failRb.isError && failRb.content[0].text.includes('BLOCKED_BY_ROLLBACK_INTEGRITY_FAILED'), `Corrupt blob must fail closed: ${failRb && failRb.content[0].text}`);
    assert.ok(fs.readFileSync(rbA, 'utf8').includes('return 2'), 'Two-phase integrity failure must NOT partially overwrite S1 disk file');
    assert.ok(fs.readFileSync(rbB, 'utf8').includes('return 2'), 'Two-phase integrity failure must NOT partially overwrite S2 disk file');

    // Restore valid S2 blob, then corrupt S1 blob to verify S2-valid + S1-corrupt multi-step two-phase atomicity
    const fixBlobDb = new DatabaseSync44(tmpPlansDb44);
    const validB = Buffer.from('function b() { return 1; }\nmodule.exports = { b };\n', 'utf8');
    fixBlobDb.prepare('UPDATE ir_blobs SET payload = ? WHERE blob_hash = ?').run(zlib44.deflateSync(validB), s2SnapRow.blob_hash);
    const s1SnapRow = fixBlobDb.prepare("SELECT blob_hash FROM op_snapshots WHERE step_num = 1 AND target_file = 'src/a.js' ORDER BY captured_at DESC LIMIT 1").get();
    assert.ok(s1SnapRow && s1SnapRow.blob_hash, 'S1 snapshot must exist in op_snapshots');
    fixBlobDb.prepare('UPDATE ir_blobs SET payload = ? WHERE blob_hash = ?').run(badZlib, s1SnapRow.blob_hash);
    fixBlobDb.close();

    const failRbS1 = srv44.handleToolCall('planning_step_rollback', { step_number: 1, workspace_path: tmpWs44Rb });
    assert.ok(failRbS1.isError && failRbS1.content[0].text.includes('BLOCKED_BY_ROLLBACK_INTEGRITY_FAILED'), `S2-valid + S1-corrupt rollback must fail closed: ${failRbS1 && failRbS1.content[0].text}`);
    assert.ok(fs.readFileSync(rbA, 'utf8').includes('return 2'), 'S2-valid + S1-corrupt failure must NOT overwrite src/a.js');
    assert.ok(fs.readFileSync(rbB, 'utf8').includes('return 2'), 'S2-valid + S1-corrupt failure must NOT partially overwrite src/b.js');

    // Restore valid S1 blob, verify null-safe waveNum/stepNum coercion, and run real atomic multi-step rollback to Step 1
    const fixS1Db = new DatabaseSync44(tmpPlansDb44);
    const validA = Buffer.from('function a() { return 1; }\nmodule.exports = { a };\n', 'utf8');
    fixS1Db.prepare('UPDATE ir_blobs SET payload = ? WHERE blob_hash = ?').run(zlib44.deflateSync(validA), s1SnapRow.blob_hash);
    fixS1Db.prepare("INSERT OR IGNORE INTO ir_blobs VALUES ('orphan_deadbeef_44', 'raw', 4, ?, '2026-12-01')").run(Buffer.from('test'));
    fixS1Db.close();

    const nullAcRes = pgDb44.appendAuditChainEventInSqlite(tmpWs44Rb, {
      eventType: 'NULL_COERCION_CHECK',
      waveNum: null,
      stepNum: null,
      payload: { ok: true }
    }, { dbPath: tmpPlansDb44 });
    assert.ok(nullAcRes && nullAcRes.ok, 'appendAuditChainEventInSqlite must succeed with explicit waveNum:null and stepNum:null');
    const verifyNullAc = pgDb44.verifyAuditChainInSqlite(tmpWs44Rb, { dbPath: tmpPlansDb44 });
    assert.ok(verifyNullAc && verifyNullAc.ok && verifyNullAc.intact === true, `audit_chain must remain intact after null waveNum/stepNum append: ${JSON.stringify(verifyNullAc)}`);
    const dagNullWave = pgDb44.getDagScheduleInSqlite(tmpWs44Rb, { waveNum: null, dbPath: tmpPlansDb44 });
    assert.ok(dagNullWave && dagNullWave.ok && Array.isArray(dagNullWave.steps) && dagNullWave.steps.length >= 2, `getDagScheduleInSqlite(waveNum:null) must resolve activeWave: ${JSON.stringify(dagNullWave)}`);

    const okRb = srv44.handleToolCall('planning_step_rollback', { step_number: 1, workspace_path: tmpWs44Rb });
    assert.ok(!okRb.isError && okRb.content[0].text.includes('[DAG_BLAST_RADIUS:'), `Valid rollback must succeed with DAG invalidation: ${okRb && okRb.content[0].text}`);
    assert.ok(fs.readFileSync(rbA, 'utf8').includes('return 1'), 'Rollback S1 must restore src/a.js');
    assert.ok(fs.readFileSync(rbB, 'utf8').includes('return 1'), 'Multi-step rollback must restore src/b.js');

    // Re-complete S1+S2 and verify xplan PASS cleanup deletes orphan ir_blobs & preserves audit_chain
    assert.ok(!srv44.handleToolCall('planning_approve_execution', { developer_confirmation: 'sprint', bypass_model_gate: true, workspace_path: tmpWs44Rb }).isError);
    fs.writeFileSync(rbA, 'function a() { return 3; }\nmodule.exports = { a };\n', 'utf8');
    assert.ok(!srv44.handleToolCall('planning_step_complete', { step_number: 1, step_summary: 'S1 redo', auto_verify: true, bypass_model_gate: true, workspace_path: tmpWs44Rb }).isError);
    fs.writeFileSync(rbB, 'function b() { return 3; }\nmodule.exports = { b };\n', 'utf8');
    assert.ok(!srv44.handleToolCall('planning_step_complete', { step_number: 2, step_summary: 'S2 redo', auto_verify: true, bypass_model_gate: true, workspace_path: tmpWs44Rb }).isError);
    const xplanOk44 = srv44.handleToolCall('planning_get_status', { mark_xplan_verdict: 'PASS', wave_num: 1, workspace_path: tmpWs44Rb });
    assert.ok(!xplanOk44.isError && xplanOk44.content[0].text.includes('GC_BLOBS='), `cleanupCompletedJob must surface GC_BLOBS: ${xplanOk44 && xplanOk44.content[0].text}`);

    const postCleanDb = new DatabaseSync44(tmpPlansDb44);
    assert.strictEqual(postCleanDb.prepare('SELECT COUNT(*) AS cnt FROM ir_blobs').get().cnt, 0, 'Orphan ir_blobs must be purged before VACUUM');
    const acCountAfterClean = postCleanDb.prepare('SELECT COUNT(*) AS cnt FROM audit_chain').get().cnt;
    assert.ok(acCountAfterClean >= 5, `audit_chain must survive cleanupCompletedJob (count=${acCountAfterClean})`);

    assert.throws(() => {
      postCleanDb.exec("UPDATE audit_chain SET event_type = 'FORGED'");
    }, /ERR_KERNEL_AUDIT_IMMUTABLE/, 'trg_audit_chain_no_update must block UPDATE');
    assert.throws(() => {
      postCleanDb.exec('DELETE FROM audit_chain');
    }, /ERR_KERNEL_AUDIT_IMMUTABLE/, 'trg_audit_chain_no_delete must block DELETE');

    // Simulate rogue tamper after DROP TRIGGER
    postCleanDb.exec("DROP TRIGGER trg_audit_chain_no_update; UPDATE audit_chain SET payload_json = '{\"tampered\":true}' WHERE seq = 1;");
    postCleanDb.close();

    const statusAcFail = srv44.handleToolCall('planning_get_status', { verify_audit_chain: true, workspace_path: tmpWs44Rb });
    assert.ok(statusAcFail.isError && statusAcFail.content[0].text.includes('BLOCKED_BY_AUDIT_CHAIN_TAMPERED'), 'verify_audit_chain must detect tampered chain');
    const cplanTamperAc = srv44.handleToolCall('planning_cplan', { feature: 'Blocked', plan_path: rbPlanPath, bypass_model_gate: true, workspace_path: tmpWs44Rb });
    assert.ok(cplanTamperAc.isError && cplanTamperAc.content[0].text.includes('BLOCKED_BY_AUDIT_CHAIN_TAMPERED'), 'Mutating handlers must fail closed with BLOCKED_BY_AUDIT_CHAIN_TAMPERED');
    const rbTamperAc = srv44.handleToolCall('planning_step_rollback', { step_number: 1, workspace_path: tmpWs44Rb });
    assert.ok(rbTamperAc.isError && rbTamperAc.content[0].text.includes('BLOCKED_BY_AUDIT_CHAIN_TAMPERED'), `planning_step_rollback must fail closed with BLOCKED_BY_AUDIT_CHAIN_TAMPERED: ${rbTamperAc && rbTamperAc.content[0].text}`);

    // (e) [STEP_RISK] injection + scarred-file HYDROGEN_XHIGH auto-escalation
    const riskDb44 = path.join(tmpBase44, 'plans44_risk.db');
    process.env.PLANNING_GUARD_PLANS_DB = riskDb44;
    fs.mkdirSync(path.join(tmpWs44Risk, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpWs44Risk, 'src', 'scarred.js'), 'exports.x = 1;\n', 'utf8');
    fs.writeFileSync(path.join(tmpWs44Risk, 'src', 'clean.js'), 'exports.y = 1;\n', 'utf8');
    pgDb44.ensurePlansDbMigrated(riskDb44);
    pgDb44.recordFileRiskEventInSqlite(tmpWs44Risk, [
      { eventType: 'rollback', targetFile: 'src/scarred.js' },
      { eventType: 'defect', severity: 'P0', targetFile: 'src/scarred.js' }
    ], { dbPath: riskDb44 });
    const riskPlanPath = path.join(tmpWs44Risk, 'plan_risk44.md');
    fs.writeFileSync(riskPlanPath, [
      '[ANIR_PLAN | VER: 5.0 | PROFILE: HYDROGEN | GROUNDING: VERIFIED]',
      `[META: FEATURE := Risk Escalation Test | WORKSPACE := ${tmpWs44Risk.replace(/\\/g, '/')} | VCS := NONE]`,
      '[BLIND_SPOTS: BS_01: Scarred file escalation check]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Touch scarred]',
      '[ISA_OP|1.1|S1|EDIT|src/scarred.js|@sym:x|L1-L1|SPEC:Update x]',
      '[VERIFY_1: node --check src/scarred.js]',
      '[STEP_2 | MODEL: HYDROGEN_HIGH | TITLE: Touch clean]',
      '[ISA_OP|2.1|S2|EDIT|src/clean.js|@sym:y|L1-L1|SPEC:Update y]',
      '[VERIFY_2: node --check src/clean.js]'
    ].join('\n'), 'utf8');
    const cplanRisk = srv44.handleToolCall('planning_cplan', { feature: 'Risk Escalation Test', plan_path: riskPlanPath, bypass_model_gate: true, workspace_path: tmpWs44Risk });
    assert.ok(!cplanRisk.isError && cplanRisk.content[0].text.includes('[RISK_AUTO_ESCALATION: S1->HYDROGEN_XHIGH'), `Scarred file must auto-escalate S1 to HYDROGEN_XHIGH: ${cplanRisk && cplanRisk.content[0].text}`);
    const riskState = pgState44.getWorkspaceEntry(tmpWs44Risk).state;
    assert.strictEqual(riskState.next_step_model, 'HYDROGEN_XHIGH', 'next_step_model must auto-escalate to HYDROGEN_XHIGH');
    const micro1 = pgDb44.getStepMicroPayload(tmpWs44Risk, 1, { dbPath: riskDb44 });
    const micro2 = pgDb44.getStepMicroPayload(tmpWs44Risk, 2, { dbPath: riskDb44 });
    assert.ok(micro1 && micro1.modelTier === 'HYDROGEN_XHIGH' && micro1.anirText.includes('[STEP_RISK:'), `getStepMicroPayload S1 must inject [STEP_RISK] and HYDROGEN_XHIGH: ${micro1 && micro1.anirText}`);
    assert.ok(micro2 && micro2.modelTier === 'HYDROGEN_HIGH' && !micro2.anirText.includes('[STEP_RISK:'), 'Unscarred S2 must stay HYDROGEN_HIGH with no [STEP_RISK]');

    // (f) Warm 50-call planning_get_status latency < 1.0ms & resetStalenessCache immediate-detection
    const pgDefects44 = require(path.join(__dirname, 'pg_defects.js'));
    const warmSeed44 = srv44.handleToolCall('planning_get_status', { workspace_path: tmpWs44Risk });
    assert.ok(!warmSeed44.isError, 'Warmup planning_get_status must succeed');
    const tWarmStart44 = process.hrtime.bigint();
    for (let wi = 0; wi < 50; wi++) {
      const wRes44 = srv44.handleToolCall('planning_get_status', { workspace_path: tmpWs44Risk });
      assert.ok(!wRes44.isError, `Warm planning_get_status call ${wi} failed`);
    }
    const warmAvgMs44 = Number(process.hrtime.bigint() - tWarmStart44) / 1e6 / 50;
    assert.ok(warmAvgMs44 < 1.0, `Expected warm 50-call planning_get_status avg < 1.0ms, got ${warmAvgMs44.toFixed(3)}ms`);

    const staleDir44 = path.join(tmpBase44, 'stale_ttl_44');
    fs.mkdirSync(staleDir44, { recursive: true });
    const staleMod44 = path.join(staleDir44, 'server.js');
    fs.writeFileSync(staleMod44, '// boot v1\n', 'utf8');
    const s1Clean44 = pgDefects44.checkMcpProcessStaleness(['server.js'], staleDir44);
    assert.strictEqual(s1Clean44.stale, false, 'Initial staleness check must be clean');
    fs.writeFileSync(staleMod44, '// modified v2\n', 'utf8');
    const futureStale44 = Date.now() / 1000 + 2;
    fs.utimesSync(staleMod44, futureStale44, futureStale44);
    const s2Cached44 = pgDefects44.checkMcpProcessStaleness(['server.js'], staleDir44);
    assert.strictEqual(s2Cached44.stale, false, '1000ms TTL cache must suppress immediate disk stat within TTL window');
    pgDefects44.resetStalenessCache();
    const s3Immediate44 = pgDefects44.checkMcpProcessStaleness(['server.js'], staleDir44);
    assert.strictEqual(s3Immediate44.stale, true, 'resetStalenessCache must invalidate TTL cache for immediate drift detection');
    assert.ok(s3Immediate44.driftedFiles.includes('server.js'), 'Immediate drift detection after resetStalenessCache must include server.js');

    const g44Elapsed = Date.now() - g44Start;
    results.push({ name: g44Name, status: 'PASSED', elapsed: g44Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g44Name}... PASSED [OK] (${g44Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g44Elapsed = Date.now() - g44Start;
    results.push({ name: g44Name, status: 'FAILED', elapsed: g44Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g44Name}... FAILED [ERR] (${g44Elapsed}ms): ${err.message}`);
  } finally {
    try { pgDb44.closeAllPlansDbs(); } catch (closeErr) { void closeErr; }
    if (prevPlansDbEnv44 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDbEnv44;
    if (prevSqliteOnlyEnv44 === undefined) delete process.env.PLANNING_GUARD_SQLITE_ONLY;
    else process.env.PLANNING_GUARD_SQLITE_ONLY = prevSqliteOnlyEnv44;
    if (prevLegacyMirrorEnv44 === undefined) delete process.env.PLANNING_GUARD_LEGACY_JSON_MIRROR;
    else process.env.PLANNING_GUARD_LEGACY_JSON_MIRROR = prevLegacyMirrorEnv44;
    for (const cleanWs of [tmpWs44, tmpWs44Rb, tmpWs44Risk]) {
      try { pgState44.invalidateTreeHashCache(cleanWs); } catch (invErr) { void invErr; }
      try { srv44.clearWorkspaceBackups(cleanWs); } catch (bkErr) { void bkErr; }
      try { pgState44.workspaceCache.delete(pgState44.resolveWorkspaceStateFile(cleanWs).filePath); } catch (cacheErr) { void cacheErr; }
    }
    try { if (fs.existsSync(tmpBase44)) fs.rmSync(tmpBase44, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
  }
  }

  // Gate 45: 1.45 Pure SQLite-Native Chunked Planning, Zero-Disk-.md Default, Dry-Run Anchor Validator, Workspace Defaults & Adaptive Verify Timeout
  if (shouldRunGate('1.45')) {
  total++;
  const g45Start = Date.now();
  const g45Name = '1.45 Pure SQLite-Native Chunked Planning, Zero-Disk-.md Default, Dry-Run Anchor Validator, Workspace Defaults & Adaptive Verify Timeout';
  const srv45 = require(SERVER_PATH);
  const pgState45 = require(path.join(__dirname, 'pg_state.js'));
  const pgDb45 = require(path.join(__dirname, 'pg_db.js'));
  const pgComp45 = require(path.join(__dirname, 'pg_compiler.js'));
  const crypto45 = require('node:crypto');
  const os45 = require('node:os');
  const prevPlansDbEnv45 = process.env.PLANNING_GUARD_PLANS_DB;
  const prevSqliteOnlyEnv45 = process.env.PLANNING_GUARD_SQLITE_ONLY;
  const prevLegacyMirrorEnv45 = process.env.PLANNING_GUARD_LEGACY_JSON_MIRROR;
  const tmpBase45 = fs.mkdtempSync(path.join(os45.tmpdir(), 'pg_gate45_'));
  const tmpPlansDb45 = path.join(tmpBase45, 'plans45.db');
  const tmpWs45 = path.join(tmpBase45, 'ws45');
  const home45 = process.env.USERPROFILE || process.env.HOME || '';
  const wsHash45 = crypto45.createHash('sha256').update(tmpWs45.toLowerCase().replace(/\\/g, '/')).digest('hex').slice(0, 16);
  const stateFile45 = path.join(getIsolatedPgHome(home45), 'workspaces', `workspace-${wsHash45}.json`);
  const manifestFile45 = srv45.getSprintManifestPath(tmpWs45);
  const waveDir45 = srv45.getWaveManifestDir(tmpWs45);
  try {
    pgDb45.closeAllPlansDbs();
    delete process.env.PLANNING_GUARD_LEGACY_JSON_MIRROR;
    process.env.PLANNING_GUARD_SQLITE_ONLY = '1';
    process.env.PLANNING_GUARD_PLANS_DB = tmpPlansDb45;

    fs.mkdirSync(path.join(tmpWs45, 'src'), { recursive: true });
    const fileAlpha45 = path.join(tmpWs45, 'src', 'alpha.js');
    const fileBeta45 = path.join(tmpWs45, 'src', 'beta.js');
    fs.writeFileSync(fileAlpha45, 'function alphaFn() {\n  return 1;\n}\nmodule.exports = { alphaFn };\n', 'utf8');
    fs.writeFileSync(fileBeta45, 'function betaFn() {\n  return 2;\n}\nmodule.exports = { betaFn };\n', 'utf8');

    const txNeon45 = path.join(tmpWs45, 'tx_neon45.jsonl');
    const txHydro45 = path.join(tmpWs45, 'tx_hydro45.jsonl');
    writeAgedTxSync(txNeon45, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Model Selection: Gemini 4 Neon (High)\ncplan' }) + '\n', 'utf8');
    writeAgedTxSync(txHydro45, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Model Selection: Gemini 4 Hydrogen (XHigh)\nsprint' }) + '\n', 'utf8');

    // (1) Pure SQLite chunked draft_start -> draft_append -> patch_step -> draft_commit with structured steps/blind_spots/workspace_defaults
    const pipeCh = String.fromCharCode(124);
    const dStart45 = srv45.handleToolCall('planning_cplan', {
      feature: 'Chunked SQLite Color Optimization',
      mode: 'draft_start',
      workspace_defaults: {
        hygiene: `BOM=0 ${pipeCh} !EMDASH ${pipeCh} !NONASCII`,
        sweep: `scope=src/alpha.js ${pipeCh} pattern=legacy_token ${pipeCh} expect=0`,
        verify_timeout_ms: 90000
      },
      blind_spots: ['BS_01: Zero disk md files', 'BS_02: Dry-run validates anchors in memory'],
      steps: [
        { step: 1, model: 'HYDROGEN_HIGH', title: 'Update alphaFn', contract: 'alphaFn returns 10', verify: 'node --check src/alpha.js' }
      ],
      ir_ops: [
        { seq: '1.1', step: 1, verb: 'EDIT', file: 'src/alpha.js', locator: '@sym:missingAnchor', spec: 'Update alphaFn behavior' }
      ],
      transcript_path: txNeon45,
      workspace_path: tmpWs45
    });
    assert.ok(!dStart45.isError && dStart45.content[0].text.includes('SQLITE_DRAFT: DRAFT_START'), `draft_start must stage in SQLite (got: ${dStart45.content[0].text})`);
    assert.strictEqual(pgState45.getWorkspaceEntry(tmpWs45).state.stage, 'STAGE_1_DISCUSSION', 'draft_start must keep workspace in STAGE_1_DISCUSSION');

    const dAppend45 = srv45.handleToolCall('planning_cplan', {
      feature: 'Chunked SQLite Color Optimization',
      mode: 'draft_append',
      steps: [
        { step: 2, model: 'HYDROGEN_HIGH', title: 'Update betaFn', contract: 'betaFn returns 20', verify: 'node --check src/beta.js' }
      ],
      ir_ops: [
        { seq: '2.1', step: 2, verb: 'EDIT', file: 'src/beta.js', locator: '@sym:betaFn', spec: 'Update betaFn' }
      ],
      step_deps: { 2: [1] },
      transcript_path: txNeon45,
      workspace_path: tmpWs45
    });
    assert.ok(!dAppend45.isError && dAppend45.content[0].text.includes('SQLITE_DRAFT: DRAFT_APPEND') && dAppend45.content[0].text.includes('CHUNKS=2'), `draft_append must accumulate chunk 2 (got: ${dAppend45.content[0].text})`);

    // (2) In-memory dry-run validator blocks missing anchor at draft_commit without deleting draft
    const commitFail45 = srv45.handleToolCall('planning_cplan', {
      feature: 'Chunked SQLite Color Optimization',
      mode: 'draft_commit',
      transcript_path: txNeon45,
      workspace_path: tmpWs45
    });
    assert.ok(commitFail45.isError && commitFail45.content[0].text.includes('BLOCKED_BY_DRY_RUN_VALIDATOR'), `draft_commit must block missing @sym anchor in memory (got: ${commitFail45.content[0].text})`);

    // Fix Step 1 anchor via mode="patch_step" and commit cleanly
    const dPatch45 = srv45.handleToolCall('planning_cplan', {
      feature: 'Chunked SQLite Color Optimization',
      mode: 'patch_step',
      step_number: 1,
      steps: [
        { step: 1, model: 'HYDROGEN_HIGH', title: 'Update alphaFn fixed', contract: 'alphaFn returns 10', verify: 'node --check src/alpha.js' }
      ],
      ir_ops: [
        { seq: '1.1', step: 1, verb: 'EDIT', file: 'src/alpha.js', locator: '@sym:alphaFn', spec: 'Update alphaFn behavior' }
      ],
      transcript_path: txNeon45,
      workspace_path: tmpWs45
    });
    assert.ok(!dPatch45.isError && dPatch45.content[0].text.includes('SQLITE_DRAFT: PATCH_STEP'), `patch_step must succeed (got: ${dPatch45.content[0].text})`);

    const commitOk45 = srv45.handleToolCall('planning_cplan', {
      feature: 'Chunked SQLite Color Optimization',
      mode: 'draft_commit',
      transcript_path: txNeon45,
      workspace_path: tmpWs45
    });
    assert.ok(!commitOk45.isError && commitOk45.content[0].text.includes('CCPLAN_PASSED') && commitOk45.content[0].text.includes('VIEW=none'), `draft_commit must promote to CCPLAN_PASSED with VIEW=none (got: ${commitOk45.content[0].text})`);
    assert.strictEqual(fs.existsSync(path.join(tmpBase45, 'ir_plans')), false, 'Pure SQLite planning must create zero ir_plans/ dirs on disk');
    assert.strictEqual(fs.existsSync(path.join(tmpBase45, 'plan_view.md')), false, 'Pure SQLite planning must create zero plan_view.md by default');
    assert.strictEqual(fs.existsSync(path.join(tmpWs45, 'plan_view.md')), false, 'Workspace must have zero plan_view.md by default');

    const dbCheck45 = pgDb45.openPlansDb({ dbPath: tmpPlansDb45, readonly: true });
    for (const tblName45 of ['workspace_defaults', 'verify_timings', 'plan_drafts']) {
      const ddl45 = dbCheck45.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(tblName45);
      assert.ok(ddl45 && /\bSTRICT\b/i.test(ddl45.sql), `${tblName45} must exist as STRICT table in plans.db`);
    }
    const step1Row45 = dbCheck45.prepare('SELECT contract_text, hygiene_text, sweep_text FROM steps WHERE step_num = 1').get();
    assert.ok(step1Row45 && step1Row45.contract_text === 'alphaFn returns 10' && /!NONASCII/.test(step1Row45.hygiene_text || ''), 'Step 1 must persist structured contract and inherited workspace_defaults hygiene');
    const draftAfterCommit45 = dbCheck45.prepare('SELECT COUNT(*) AS cnt FROM plan_drafts').get().cnt;
    assert.strictEqual(draftAfterCommit45, 0, 'Committed draft must be cleared from plan_drafts');
    pgDb45.closePlansDb(dbCheck45);

    // Inline mechanical patch JS syntax error rejected in memory by validateIrOpsDryRunInMemory
    const drySyntax45 = pgComp45.validateIrOpsDryRunInMemory([
      {
        seq: '1.1',
        step: 1,
        verb: 'EDIT',
        file: 'src/alpha.js',
        locator: '@sym:alphaFn',
        target: 'return 1;',
        replacement: 'return (((;'
      }
    ], tmpWs45);
    assert.strictEqual(drySyntax45.ok, false, 'validateIrOpsDryRunInMemory must reject invalid JS syntax in replacement slice');
    assert.ok(drySyntax45.blockers.some(b => b.code === 'PATCH_SYNTAX_ERROR'), `Expected PATCH_SYNTAX_ERROR, got ${JSON.stringify(drySyntax45.blockers)}`);

    // (3) Adaptive verify_timings scales p95*1.5 cleanly above 60000ms up to 240000ms
    pgDb45.recordVerifyTimingInSqlite(tmpWs45, 'node --check src/alpha.js', 90000, { dbPath: tmpPlansDb45 });
    const adpMid45 = pgDb45.getAdaptiveVerifyTimeoutMs(tmpWs45, 'node --check src/alpha.js', { dbPath: tmpPlansDb45 });
    assert.strictEqual(adpMid45.timeoutMs, 135000, `Adaptive timeout for 90000ms sample must be 135000ms (got ${adpMid45.timeoutMs})`);
    pgDb45.recordVerifyTimingInSqlite(tmpWs45, 'node --check src/beta.js', 200000, { dbPath: tmpPlansDb45 });
    const adpCap45 = pgDb45.getAdaptiveVerifyTimeoutMs(tmpWs45, 'node --check src/beta.js', { dbPath: tmpPlansDb45 });
    assert.strictEqual(adpCap45.timeoutMs, 240000, `Adaptive timeout must clamp at 240000ms ceiling (got ${adpCap45.timeoutMs})`);

    // (4) workspace_defaults hygiene gate blocks UTF-8 BOM / em-dash on S1, then clean S1 completes with adaptive_timeout=135000ms
    const unlock45 = srv45.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: txHydro45,
      workspace_path: tmpWs45
    });
    assert.ok(!unlock45.isError, `Sprint unlock must succeed (got: ${unlock45.content[0].text})`);
    fs.writeFileSync(fileAlpha45, '\uFEFFfunction alphaFn() {\n  // dash \u2014 leak\n  return 10;\n}\nmodule.exports = { alphaFn };\n', 'utf8');
    const bomBlocked45 = srv45.handleToolCall('planning_step_complete', {
      step_number: 1,
      step_summary: 'Dirty edit',
      auto_verify: true,
      skip_delta_check: true,
      transcript_path: txHydro45,
      workspace_path: tmpWs45
    });
    assert.ok(bomBlocked45.isError && bomBlocked45.content[0].text.includes('BLOCKED_BY_HYGIENE_GATE'), `Inherited workspace_defaults hygiene must block UTF-8 BOM and em-dash (got: ${bomBlocked45.content[0].text})`);

    fs.writeFileSync(fileAlpha45, 'function alphaFn() {\n  return 10;\n}\nmodule.exports = { alphaFn };\n', 'utf8');
    const done1_45 = srv45.handleToolCall('planning_step_complete', {
      step_number: 1,
      step_summary: 'Updated alphaFn cleanly',
      auto_verify: true,
      transcript_path: txHydro45,
      workspace_path: tmpWs45
    });
    assert.ok(!done1_45.isError && done1_45.content[0].text.includes('adaptive_timeout=135000ms'), `Step 1 auto_verify must pass with adaptive_timeout=135000ms (got: ${done1_45.content[0].text})`);

    // (5) Zero-boilerplate auto_verify in-process hygiene gate catches UTF-8 BOM even when [HYGIENE_k] and workspace_defaults are omitted
    const tmpWs45Zero = path.join(tmpBase45, 'ws45_zero');
    fs.mkdirSync(path.join(tmpWs45Zero, 'src'), { recursive: true });
    const fileGamma45 = path.join(tmpWs45Zero, 'src', 'gamma.js');
    fs.writeFileSync(fileGamma45, 'function gammaFn() {\n  return 1;\n}\nmodule.exports = { gammaFn };\n', 'utf8');
    const cplanZero45 = srv45.handleToolCall('planning_cplan', {
      feature: 'Zero Boilerplate Hygiene Check',
      mode: 'single',
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Edit gammaFn', verify: 'node --check src/gamma.js' }],
      ir_ops: [{ seq: '1.1', step: 1, verb: 'EDIT', file: 'src/gamma.js', locator: '@sym:gammaFn', spec: 'Update gammaFn' }],
      transcript_path: txNeon45,
      workspace_path: tmpWs45Zero
    });
    assert.ok(!cplanZero45.isError && cplanZero45.content[0].text.includes('CCPLAN_PASSED'), `Zero-boilerplate cplan must pass (got: ${cplanZero45.content[0].text})`);
    assert.ok(!srv45.handleToolCall('planning_approve_execution', { developer_confirmation: 'sprint', transcript_path: txHydro45, workspace_path: tmpWs45Zero }).isError);
    fs.writeFileSync(fileGamma45, '\uFEFFfunction gammaFn() {\n  return 2;\n}\nmodule.exports = { gammaFn };\n', 'utf8');
    const autoHygBlock45 = srv45.handleToolCall('planning_step_complete', {
      step_number: 1,
      step_summary: 'BOM edit without explicit HYGIENE_1',
      auto_verify: true,
      skip_delta_check: true,
      transcript_path: txHydro45,
      workspace_path: tmpWs45Zero
    });
    assert.ok(autoHygBlock45.isError && autoHygBlock45.content[0].text.includes('BLOCKED_BY_AUTO_VERIFY_HYGIENE'), `auto_verify in-process hygiene must catch BOM even without [HYGIENE_1] (got: ${autoHygBlock45.content[0].text})`);
    pgState45.invalidateTreeHashCache(tmpWs45Zero);
    srv45.clearWorkspaceBackups(tmpWs45Zero);
    pgState45.workspaceCache.delete(pgState45.resolveWorkspaceStateFile(tmpWs45Zero).filePath);

    // (6) Wave 1 Remediation regressions: DEF-152a4a63, DEF-6589e0c3, DEF-5068159a, DEF-9e9bcb89, DEF-e4d71ce1
    const tmpWs45Rem = path.join(tmpBase45, 'ws45_rem');
    const tmpWs45Merge = path.join(tmpBase45, 'ws45_merge');
    try {
      fs.mkdirSync(path.join(tmpWs45Rem, 'src'), { recursive: true });
      const fileRem45 = path.join(tmpWs45Rem, 'src', 'rem.js');
      fs.writeFileSync(fileRem45, 'function remFn() {\n  return 1;\n}\nmodule.exports = { remFn };\n', 'utf8');
      const convOwner45 = ['11111111', '2222', '4333', '8444', '555555555555'].join('-');
      const convForeign45 = ['aaaaaaaa', 'bbbb', '4ccc', '8ddd', 'eeeeeeeeeeee'].join('-');

      // (6a) DEF-152a4a63: verify_blueprint:true and mark_ccplan_passed:true validate sqlite://plans.db blueprints and block unaddressed open defects
      const cplanRemClean = srv45.handleToolCall('planning_cplan', {
        feature: 'SQLite Blueprint Verification Regression',
        mode: 'single',
        auto_ccplan: false,
        conversation_id: convOwner45,
        workspace_defaults: { verify_timeout_ms: 75000, extras: { vcs: 'SVN' } },
        steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Update remFn', verify: 'node --check src/rem.js' }],
        ir_ops: [{ seq: '1.1', step: 1, verb: 'EDIT', file: 'src/rem.js', locator: '@sym:remFn', spec: 'Update remFn cleanly' }],
        transcript_path: txNeon45,
        workspace_path: tmpWs45Rem
      });
      assert.ok(!cplanRemClean.isError, `SQLite cplan with auto_ccplan:false must succeed (got: ${cplanRemClean.content[0].text})`);
      const remStateAfterCplan = pgState45.getWorkspaceEntry(tmpWs45Rem).state;
      assert.strictEqual(remStateAfterCplan.plan.plan_path, 'sqlite://plans.db', 'Pure SQLite cplan must record sqlite://plans.db');
      assert.ok(typeof remStateAfterCplan.plan.compiled_anir_md === 'string' && remStateAfterCplan.plan.compiled_anir_md.includes('[STEP_1'), 'state.plan.compiled_anir_md must be persisted');

      const verifySqlOk = srv45.handleToolCall('planning_get_status', {
        verify_blueprint: true,
        workspace_path: tmpWs45Rem
      });
      assert.ok(!verifySqlOk.isError && !verifySqlOk.content[0].text.includes('BLOCKED_BY_MISSING_BLUEPRINT'), `verify_blueprint:true must validate sqlite://plans.db without BLOCKED_BY_MISSING_BLUEPRINT (got: ${verifySqlOk.content[0].text})`);
      assert.strictEqual(pgState45.getWorkspaceEntry(tmpWs45Rem).state.workflow_phase, 'CCPLAN_PASSED', 'verify_blueprint:true must promote valid SQLite blueprint to CCPLAN_PASSED');

      // Log an open defect, re-stage SQLite plan without referencing the defect ID, verify both verify_blueprint and mark_ccplan_passed fail closed
      const logDefRes = srv45.handleToolCall('planning_get_status', {
        log_defect: 'P0 unaddressed sqlite blueprint defect for DEF-152a4a63 regression',
        workspace_path: tmpWs45Rem
      });
      assert.ok(!logDefRes.isError, `log_defect must succeed (got: ${logDefRes.content[0].text})`);
      const defIdMatch = logDefRes.content[0].text.match(/DEF-[a-f0-9]+/i);
      assert.ok(defIdMatch, `Expected DEF-* id in log_defect response (got: ${logDefRes.content[0].text})`);
      const openDefId45 = defIdMatch[0];

      const cplanRemWithDefect = srv45.handleToolCall('planning_cplan', {
        feature: 'SQLite Blueprint Verification With Open Defect',
        mode: 'single',
        auto_ccplan: false,
        conversation_id: convOwner45,
        steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Unrelated remFn tweak', verify: 'node --check src/rem.js' }],
        ir_ops: [{ seq: '1.1', step: 1, verb: 'EDIT', file: 'src/rem.js', locator: '@sym:remFn', spec: 'Unrelated remFn tweak' }],
        transcript_path: txNeon45,
        workspace_path: tmpWs45Rem
      });
      assert.ok(!cplanRemWithDefect.isError, `Re-staging cplan with auto_ccplan:false must succeed (got: ${cplanRemWithDefect.content[0].text})`);

      const verifySqlBlocked = srv45.handleToolCall('planning_get_status', {
        verify_blueprint: true,
        workspace_path: tmpWs45Rem
      });
      assert.ok(!verifySqlBlocked.content[0].text.includes('BLOCKED_BY_MISSING_BLUEPRINT'), 'verify_blueprint must never fail with BLOCKED_BY_MISSING_BLUEPRINT on sqlite://plans.db');
      assert.notStrictEqual(pgState45.getWorkspaceEntry(tmpWs45Rem).state.workflow_phase, 'CCPLAN_PASSED', 'verify_blueprint must NOT promote when open defect is unaddressed');

      const markBlocked = srv45.handleToolCall('planning_get_status', {
        mark_ccplan_passed: true,
        workspace_path: tmpWs45Rem
      });
      assert.ok(markBlocked.isError && markBlocked.content[0].text.includes('BLOCKED_BY_BLUEPRINT_VERIFIER'), `mark_ccplan_passed:true must fail closed with BLOCKED_BY_BLUEPRINT_VERIFIER on unaddressed open defect (got: ${markBlocked.content[0].text})`);

      srv45.handleToolCall('planning_get_status', { resolve_defect: openDefId45, workspace_path: tmpWs45Rem });

      // (6b) DEF-6589e0c3: Foreign conversation draft_start and workspace_defaults mutations blocked before SQLite writes
      const foreignAwaiting = srv45.handleToolCall('planning_cplan', {
        feature: 'Foreign Hijack Attempt',
        mode: 'draft_start',
        conversation_id: convForeign45,
        lane: 'default',
        workspace_defaults: { verify_timeout_ms: 123456, extras: { vcs: 'FORGED' } },
        steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Hijack', verify: 'node --check src/rem.js' }],
        ir_ops: [{ seq: '1.1', step: 1, verb: 'EDIT', file: 'src/rem.js', locator: '@sym:remFn', spec: 'Hijack' }],
        transcript_path: txNeon45,
        workspace_path: tmpWs45Rem
      });
      assert.ok(foreignAwaiting.isError && foreignAwaiting.content[0].text.includes('BLOCKED_BY_CONCURRENT_AWAITING_APPROVAL'), `Foreign draft_start in AWAITING_APPROVAL must be blocked (got: ${foreignAwaiting.content[0].text})`);
      const wsDefAfterBlock = pgDb45.getWorkspaceDefaultsInSqlite(tmpWs45Rem, { dbPath: tmpPlansDb45 });
      assert.ok(wsDefAfterBlock.found && wsDefAfterBlock.defaults.verify_timeout_ms === 75000 && wsDefAfterBlock.defaults.extras.vcs === 'SVN', 'Blocked foreign draft_start must not mutate workspace_defaults in SQLite');
      const draftAfterBlock = pgDb45.loadPlanDraftFromSqlite(tmpWs45Rem, { dbPath: tmpPlansDb45 });
      assert.strictEqual(draftAfterBlock.found, false, 'Blocked foreign draft_start must not create a row in plan_drafts');

      // Unlock STAGE_2_EXECUTION and verify foreign draft_start is blocked with BLOCKED_BY_CONCURRENT_ACTIVE_SPRINT
      const markOkRem = srv45.handleToolCall('planning_get_status', { mark_ccplan_passed: true, workspace_path: tmpWs45Rem });
      assert.ok(!markOkRem.isError, `mark_ccplan_passed after resolving defect must succeed (got: ${markOkRem.content[0].text})`);
      const unlockRem = srv45.handleToolCall('planning_approve_execution', { developer_confirmation: 'sprint', transcript_path: txHydro45, workspace_path: tmpWs45Rem });
      assert.ok(!unlockRem.isError, `Unlock rem workspace must succeed (got: ${unlockRem.content[0].text})`);
      const foreignStage2 = srv45.handleToolCall('planning_cplan', {
        feature: 'Foreign Stage 2 Hijack',
        mode: 'draft_start',
        conversation_id: convForeign45,
        lane: 'default',
        workspace_defaults: { verify_timeout_ms: 199999, extras: { vcs: 'STAGE2_FORGED' } },
        steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Hijack 2', verify: 'node --check src/rem.js' }],
        ir_ops: [{ seq: '1.1', step: 1, verb: 'EDIT', file: 'src/rem.js', locator: '@sym:remFn', spec: 'Hijack 2' }],
        transcript_path: txNeon45,
        workspace_path: tmpWs45Rem
      });
      assert.ok(foreignStage2.isError && foreignStage2.content[0].text.includes('BLOCKED_BY_CONCURRENT_ACTIVE_SPRINT'), `Foreign draft_start in STAGE_2_EXECUTION must be blocked (got: ${foreignStage2.content[0].text})`);
      const wsDefAfterStage2 = pgDb45.getWorkspaceDefaultsInSqlite(tmpWs45Rem, { dbPath: tmpPlansDb45 });
      assert.ok(wsDefAfterStage2.found && wsDefAfterStage2.defaults.verify_timeout_ms === 75000 && wsDefAfterStage2.defaults.extras.vcs === 'SVN', 'Blocked foreign Stage 2 draft_start must not mutate workspace_defaults');

      // (6c) DEF-5068159a: draft_commit merges explicit step numbers without duplication, preserves sparse step slots, deep-merges workspace_defaults.extras, and forwards noCollisionByStep
      fs.mkdirSync(path.join(tmpWs45Merge, 'src'), { recursive: true });
      const fileM1 = path.join(tmpWs45Merge, 'src', 'm1.js');
      const fileM2 = path.join(tmpWs45Merge, 'src', 'm2.js');
      fs.writeFileSync(fileM1, 'function m1Fn() {\n  return 1;\n}\nmodule.exports = { m1Fn };\n', 'utf8');
      fs.writeFileSync(fileM2, 'function m2Fn() {\n  return 2;\n}\nmodule.exports = { m2Fn };\n', 'utf8');

      const dStartMerge = srv45.handleToolCall('planning_cplan', {
        feature: 'Draft Merge Hygiene Regression',
        mode: 'draft_start',
        workspace_defaults: {
          hygiene: `BOM=0 ${pipeCh} !EMDASH`,
          extras: { vcs: 'SVN', contract: 'base contract' }
        },
        steps: [
          null,
          { step: 2, model: 'HYDROGEN_HIGH', title: 'Original S2 Title', verify: 'node --check src/m2.js', no_collision: `file="src/m2.js" ${pipeCh} token="FORBIDDEN_MERGE_TOK"` }
        ],
        ir_ops: [
          { seq: '1.1', step: 1, verb: 'EDIT', file: 'src/m1.js', locator: '@sym:m1Fn', spec: 'Edit m1Fn' },
          { seq: '2.1', step: 2, verb: 'EDIT', file: 'src/m2.js', locator: '@sym:m2Fn', spec: 'Edit m2Fn' }
        ],
        transcript_path: txNeon45,
        workspace_path: tmpWs45Merge
      });
      assert.ok(!dStartMerge.isError, `Merge draft_start must succeed (got: ${dStartMerge.content[0].text})`);

      const dCommitMerge = srv45.handleToolCall('planning_cplan', {
        feature: 'Draft Merge Hygiene Regression',
        mode: 'draft_commit',
        workspace_defaults: {
          extras: { probe: 'node --check src/m1.js' }
        },
        steps: [
          { step: 2, model: 'HYDROGEN_HIGH', title: 'Updated S2 Title', verify: 'node --check src/m2.js', no_collision: `file="src/m2.js" ${pipeCh} token="FORBIDDEN_MERGE_TOK"` }
        ],
        transcript_path: txNeon45,
        workspace_path: tmpWs45Merge
      });
      assert.ok(!dCommitMerge.isError && dCommitMerge.content[0].text.includes('CCPLAN_PASSED'), `Merge draft_commit must succeed and promote to CCPLAN_PASSED (got: ${dCommitMerge.content[0].text})`);

      const mergeState = pgState45.getWorkspaceEntry(tmpWs45Merge).state;
      assert.strictEqual(mergeState.plan.steps.length, 2, `Merged step count must be 2 with zero duplication (got ${mergeState.plan.steps.length}: ${JSON.stringify(mergeState.plan.steps)})`);
      assert.ok(!mergeState.plan.steps[0].includes('Updated S2 Title'), `Sparse step 2 must never shift onto step 1 (got S1="${mergeState.plan.steps[0]}")`);
      assert.ok(mergeState.plan.steps[1].includes('Updated S2 Title'), `Step 2 must carry merged title without duplication (got S2="${mergeState.plan.steps[1]}")`);
      assert.ok(mergeState.plan.step_no_collisions && Array.isArray(mergeState.plan.step_no_collisions['2']) && mergeState.plan.step_no_collisions['2'].length === 1, 'noCollisionByStep must be parsed and persisted on state.plan.step_no_collisions');

      const wsDefMerged = pgDb45.getWorkspaceDefaultsInSqlite(tmpWs45Merge, { dbPath: tmpPlansDb45 });
      assert.ok(wsDefMerged.found && wsDefMerged.defaults.extras.vcs === 'SVN' && wsDefMerged.defaults.extras.contract === 'base contract' && wsDefMerged.defaults.extras.probe === 'node --check src/m1.js', `workspace_defaults.extras must deep-merge losslessly (got: ${JSON.stringify(wsDefMerged.defaults && wsDefMerged.defaults.extras)})`);

      // (6d) DEF-9e9bcb89: planning_safe_write_file guards sqlite://plans.db cleanly
      const unlockMerge = srv45.handleToolCall('planning_approve_execution', { developer_confirmation: 'sprint', transcript_path: txHydro45, workspace_path: tmpWs45Merge });
      assert.ok(!unlockMerge.isError, `Unlock merge workspace must succeed (got: ${unlockMerge.content[0].text})`);
      const safeWriteOk = srv45.handleToolCall('planning_safe_write_file', {
        file_path: fileM1,
        content: 'function m1Fn() {\n  return 11;\n}\nmodule.exports = { m1Fn };\n',
        workspace_path: tmpWs45Merge
      });
      assert.ok(!safeWriteOk.isError, `planning_safe_write_file must work cleanly when plan_path is sqlite://plans.db (got: ${safeWriteOk.content[0].text})`);
      const safeWriteOut = srv45.handleToolCall('planning_safe_write_file', {
        file_path: path.join(tmpWs45Merge, 'other_dir', 'outside.js'),
        content: 'module.exports = {};\n',
        workspace_path: tmpWs45Merge
      });
      assert.ok(safeWriteOut.isError && safeWriteOut.content[0].text.includes('BLOCKED_BY_SAFE_WRITE_FENCE'), `Out-of-blast-radius write must still be blocked under sqlite://plans.db (got: ${safeWriteOut.content[0].text})`);

      // (6e) DEF-e4d71ce1: README automated gate count parity (45/45)
      const readmeText45 = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8');
      assert.ok(readmeText45.includes('45/45 automated gates') && !readmeText45.includes('44/44 automated gates'), 'README.md must report 45/45 automated gates');

      // (6f) Live Audit Remediation Regressions (B1-B11, I1-I6)
      const pgCompiler45 = require('./pg_compiler');
      const pgVerifier45 = require('./pg_verifier');
      const tmpWs45Audit = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-gate45-audit-'));
      fs.mkdirSync(path.join(tmpWs45Audit, 'src'), { recursive: true });
      const fileAudA = path.join(tmpWs45Audit, 'src', 'aud_a.js');
      const fileAudB = path.join(tmpWs45Audit, 'src', 'aud_b.js');
      fs.writeFileSync(fileAudA, 'function audAlpha() {\n  return 1;\n}\nmodule.exports = { audAlpha };\n', 'utf8');
      fs.writeFileSync(fileAudB, 'function audBeta() {\n  return 2;\n}\nmodule.exports = { audBeta };\n', 'utf8');
      const prevDrift45 = global.__PLANNING_GUARD_SCHEMA_DRIFT__;
      try {
        // B10: !BOM hygiene alias accepted by both strict verifier and compiler parser
        const hyStrict45 = pgVerifier45.validateHygieneDirectiveStrict(`file="src/aud_a.js" ${pipeCh} !BOM ${pipeCh} !EMDASH`, 1);
        assert.ok(hyStrict45.ok && hyStrict45.parsed.bom === 0, `B10 strict hygiene must accept !BOM as BOM=0 (got: ${JSON.stringify(hyStrict45)})`);
        const hyComp45 = pgCompiler45.parseHygieneDirective(`file="src/aud_a.js" ${pipeCh} !BOM ${pipeCh} !EMDASH`, 1);
        assert.strictEqual(hyComp45.bom, 0, 'B10 parseHygieneDirective must accept !BOM as bom=0');
        assert.strictEqual(hyComp45.unknownTokens.length, 0, 'B10 parseHygieneDirective must report 0 unknown tokens for !BOM');

        // B9: DELETE-then-EDIT and DELETE-then-DELETE blocked with DELETED_TARGET_FILE; DELETE-then-CREATE-then-EDIT passes
        const drDelEdit = pgCompiler45.validateIrOpsDryRunInMemory([
          { step: 1, verb: 'DELETE', file: 'src/aud_b.js', spec: 'Remove aud_b.js' },
          { step: 2, verb: 'EDIT', file: 'src/aud_b.js', locator: '@sym:audBeta', spec: 'Edit deleted file' }
        ], tmpWs45Audit);
        assert.ok(!drDelEdit.ok && drDelEdit.blockers.some(b => b.code === 'DELETED_TARGET_FILE'), `B9 DELETE->EDIT must fail with DELETED_TARGET_FILE (got: ${JSON.stringify(drDelEdit)})`);
        const drDelRecreate = pgCompiler45.validateIrOpsDryRunInMemory([
          { step: 1, verb: 'DELETE', file: 'src/aud_b.js', spec: 'Remove aud_b.js' },
          { step: 2, verb: 'CREATE', file: 'src/aud_b.js', content: 'function audBeta() { return 99; }\n', spec: 'Recreate aud_b.js' },
          { step: 3, verb: 'EDIT', file: 'src/aud_b.js', locator: '@sym:audBeta', spec: 'Edit recreated file' }
        ], tmpWs45Audit);
        assert.ok(drDelRecreate.ok, `B9 DELETE->CREATE->EDIT must succeed (got: ${JSON.stringify(drDelRecreate)})`);

        // I5: planning_amend_step with no active plan returns BLOCKED_BY_MISSING_PLAN
        const amendMissing45 = srv45.handleToolCall('planning_amend_step', { step_number: 1, reason: 'test', workspace_path: tmpWs45Audit });
        assert.ok(amendMissing45.isError && amendMissing45.content[0].text.includes('BLOCKED_BY_MISSING_PLAN'), `I5 amend_step without plan must return BLOCKED_BY_MISSING_PLAN (got: ${amendMissing45.content[0].text})`);

        // B1 + B4: draft_start(render_view:true) -> draft_append(no render_view) -> draft_commit resolves plan_view.md next to plans.db
        const expectedViewPath45 = path.join(path.dirname(tmpPlansDb45), 'plan_view.md');
        if (fs.existsSync(expectedViewPath45)) fs.unlinkSync(expectedViewPath45);
        const badSqliteDir45 = path.join(tmpWs45Audit, 'sqlite:');
        const dStartB4 = srv45.handleToolCall('planning_cplan', {
          feature: 'Audit B1 B4 Draft View',
          mode: 'draft_start',
          render_view: true,
          steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Edit aud_a', verify: 'node --check src/aud_a.js' }],
          ir_ops: [{ seq: '1.1', step: 1, verb: 'EDIT', file: 'src/aud_a.js', locator: '@sym:audAlpha', target: 'return 1;', replacement: 'return 42;', spec: 'Update audAlpha return' }],
          transcript_path: txNeon45,
          workspace_path: tmpWs45Audit
        });
        assert.ok(!dStartB4.isError, `B4 draft_start must succeed (got: ${dStartB4.content[0].text})`);
        const dAppB4 = srv45.handleToolCall('planning_cplan', {
          feature: 'Audit B1 B4 Draft View',
          mode: 'draft_append',
          steps: [{ step: 2, model: 'HYDROGEN_HIGH', title: 'Create aud_c', verify: 'node --check src/aud_c.js' }],
          ir_ops: [{ seq: '2.1', step: 2, verb: 'CREATE', file: 'src/aud_c.js', content: 'module.exports = { created: true };\n', spec: 'Create aud_c.js' }],
          transcript_path: txNeon45,
          workspace_path: tmpWs45Audit
        });
        assert.ok(!dAppB4.isError, `B4 draft_append must succeed (got: ${dAppB4.content[0].text})`);
        const dComB4 = srv45.handleToolCall('planning_cplan', {
          feature: 'Audit B1 B4 Draft View',
          mode: 'draft_commit',
          transcript_path: txNeon45,
          workspace_path: tmpWs45Audit
        });
        assert.ok(!dComB4.isError && dComB4.content[0].text.includes('VIEW=plan_view.md'), `B1+B4 draft_commit must preserve render_view:true and render plan_view.md (got: ${dComB4.content[0].text})`);
        assert.ok(fs.existsSync(expectedViewPath45), `B1 plan_view.md must be written next to plans.db at ${expectedViewPath45}`);
        assert.ok(!fs.existsSync(badSqliteDir45), 'B1 must never create ws/sqlite: directory');

        // B5/I2: mode="patch_step" on locked AWAITING_APPROVAL SQLite blueprint without active draft row
        const lockedPatch45 = srv45.handleToolCall('planning_cplan', {
          feature: 'Audit B1 B4 Draft View',
          mode: 'patch_step',
          step_number: 2,
          steps: [{ step: 2, model: 'HYDROGEN_HIGH', title: 'Create aud_c patched', verify: 'node --check src/aud_c.js' }],
          ir_ops: [{ seq: '2.1', step: 2, verb: 'CREATE', file: 'src/aud_c.js', content: 'module.exports = { created: 2 };\n', spec: 'Create patched aud_c.js' }],
          transcript_path: txNeon45,
          workspace_path: tmpWs45Audit
        });
        assert.ok(!lockedPatch45.isError && lockedPatch45.content[0].text.includes('CCPLAN_PASSED'), `B5/I2 patch_step on locked AWAITING_APPROVAL SQLite plan must succeed (got: ${lockedPatch45.content[0].text})`);
        const patchedSt45 = pgState45.getWorkspaceEntry(tmpWs45Audit).state;
        assert.ok(patchedSt45.plan.steps[1].includes('Create aud_c patched'), `B5/I2 patched step 2 title must persist (got: ${patchedSt45.plan.steps[1]})`);

        // B2: apply_compiled_patches auto-applies both EDIT (step 1) and CREATE (step 2) from ir_ops
        assert.ok(Array.isArray(patchedSt45.plan.compiled_patches) && patchedSt45.plan.compiled_patches.length >= 2, `B2 compiled_patches must contain EDIT and CREATE patches (got: ${patchedSt45.plan.compiled_patches.length})`);
        const unlockAud45 = srv45.handleToolCall('planning_approve_execution', {
          developer_confirmation: 'sprint',
          apply_compiled_patches: true,
          transcript_path: txHydro45,
          workspace_path: tmpWs45Audit
        });
        assert.ok(!unlockAud45.isError, `B2 unlock with apply_compiled_patches must succeed (got: ${unlockAud45.content[0].text})`);
        assert.ok(fs.readFileSync(fileAudA, 'utf8').includes('return 42;'), 'B2 EDIT compiled patch must be auto-applied to src/aud_a.js');
        const applyCreateRes45 = pgCompiler45.applyCompiledPatches(patchedSt45.plan.compiled_patches, tmpWs45Audit, 2);
        assert.ok(applyCreateRes45.ok && fs.existsSync(path.join(tmpWs45Audit, 'src', 'aud_c.js')) && fs.readFileSync(path.join(tmpWs45Audit, 'src', 'aud_c.js'), 'utf8').includes('created: 2'), `B2 CREATE compiled patch must write src/aud_c.js (got: ${JSON.stringify(applyCreateRes45)})`);

        // B8 + B11: CMD-only SQLite blueprint (structured steps, empty ir_ops) promotes to CCPLAN_PASSED and persists steps.cmds_json
        const tmpWs45Cmd = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-gate45-cmd-'));
        try {
          const cplanCmdOnly = srv45.handleToolCall('planning_cplan', {
            feature: 'CMD Only SQLite Plan B8 B11',
            steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Run version probe', cmd: ['node -v'], verify: 'node -v' }],
            transcript_path: txNeon45,
            workspace_path: tmpWs45Cmd
          });
          assert.ok(!cplanCmdOnly.isError && cplanCmdOnly.content[0].text.includes('CCPLAN_PASSED'), `B8 CMD-only SQLite plan must succeed and promote to CCPLAN_PASSED (got: ${cplanCmdOnly.content[0].text})`);
          const cmdState45 = pgState45.getWorkspaceEntry(tmpWs45Cmd).state;
          assert.strictEqual(cmdState45.plan.plan_path, 'sqlite://plans.db', 'B8 CMD-only structured steps must default to sqlite://plans.db');
          const { DatabaseSync: DbSync45 } = require('node:sqlite');
          const chkDb45 = new DbSync45(tmpPlansDb45, { readOnly: true });
          try {
            const cmdRow45 = chkDb45.prepare('SELECT cmds_json FROM steps WHERE title LIKE ? ORDER BY rowid DESC LIMIT 1').get('%Run version probe%');
            assert.ok(cmdRow45 && typeof cmdRow45.cmds_json === 'string' && JSON.parse(cmdRow45.cmds_json).includes('node -v'), `B11 steps.cmds_json must persist step commands (got: ${JSON.stringify(cmdRow45)})`);
          } finally {
            chkDb45.close();
          }
        } finally {
          try { pgState45.invalidateTreeHashCache(tmpWs45Cmd); } catch (invErrCmd) { void invErrCmd; }
          try { srv45.clearWorkspaceBackups(tmpWs45Cmd); } catch (bkErrCmd) { void bkErrCmd; }
          try {
            const sfCmd = pgState45.resolveWorkspaceStateFile(tmpWs45Cmd).filePath;
            pgState45.workspaceCache.delete(sfCmd);
            if (fs.existsSync(sfCmd)) fs.unlinkSync(sfCmd);
          } catch (cleanErrCmd) { void cleanErrCmd; }
          try { fs.rmSync(tmpWs45Cmd, { recursive: true, force: true }); } catch (rmErrCmd) { void rmErrCmd; }
        }

        // B3 + I1: server.js advertises capabilities.tools.listChanged=true and handleGetStatus surfaces [WARN: MCP_SCHEMA_DRIFT]
        const srvSrc45 = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
        assert.ok(srvSrc45.includes('listChanged: true') && srvSrc45.includes('notifications/tools/list_changed'), 'B3 server.js must advertise listChanged:true and emit notifications/tools/list_changed');
        global.__PLANNING_GUARD_SCHEMA_DRIFT__ = true;
        const driftStat45 = srv45.handleToolCall('planning_get_status', { workspace_path: tmpWs45Audit });
        assert.ok(driftStat45.content[0].text.includes('[WARN: MCP_SCHEMA_DRIFT'), `I1 planning_get_status must surface [WARN: MCP_SCHEMA_DRIFT] when schema drift flag is set (got: ${driftStat45.content[0].text})`);
        global.__PLANNING_GUARD_SCHEMA_DRIFT__ = false;

        // B7 + I4 + I6: install.js non-TTY askConfirmation fail-closed (no CONIN$ hang) + 150000ms default verify timeout
        const instSrc45 = fs.readFileSync(path.join(__dirname, 'install.js'), 'utf8');
        assert.ok(instSrc45.includes("process.env.AGY_FORCE_CONIN !== '1'"), 'B7/I6 planning-guard/install.js must fail closed on non-TTY unless AGY_FORCE_CONIN=1');
        assert.ok(instSrc45.includes('|| 150000'), 'I4 planning-guard/install.js default verifyTimeoutMs must be 150000');
        const { spawnSync: spawnSync45 } = require('child_process');
        const instNonTty45 = spawnSync45(process.execPath, [path.join(__dirname, 'install.js')], {
          input: '',
          encoding: 'utf8',
          timeout: 8000,
          windowsHide: true,
          env: { ...process.env, AGY_FORCE_CONIN: '', HOME: tmpWs45Audit, USERPROFILE: tmpWs45Audit }
        });
        assert.ok(!instNonTty45.error && instNonTty45.status === 0, `B7 non-TTY install.js must abort cleanly without hanging (err=${instNonTty45.error && instNonTty45.error.message}, status=${instNonTty45.status})`);

        // Gap 1: planning-guard/uninstall.js non-TTY fail-closed without CONIN$ hang
        const uninstSrc45 = fs.readFileSync(path.join(__dirname, 'uninstall.js'), 'utf8');
        assert.ok(uninstSrc45.includes("process.env.AGY_FORCE_CONIN !== '1'"), 'Gap1 planning-guard/uninstall.js must fail closed on non-TTY unless AGY_FORCE_CONIN=1');
        const uninstNonTty45 = spawnSync45(process.execPath, [path.join(__dirname, 'uninstall.js')], {
          input: '',
          encoding: 'utf8',
          timeout: 8000,
          windowsHide: true,
          env: { ...process.env, AGY_FORCE_CONIN: '', HOME: tmpWs45Audit, USERPROFILE: tmpWs45Audit }
        });
        assert.ok(!uninstNonTty45.error && uninstNonTty45.status === 0, `Gap1 non-TTY uninstall.js must abort cleanly without hanging (err=${uninstNonTty45.error && uninstNonTty45.error.message}, status=${uninstNonTty45.status})`);

        // DEF-a32e3f6f (P2/B3/I1): server.js clears __PLANNING_GUARD_SCHEMA_DRIFT__ on revert to clientKnownToolsHash
        assert.ok(
          /nextToolsHash !== clientKnownToolsHash[\s\S]{0,260}\}\s*else\s*\{\s*global\.__PLANNING_GUARD_SCHEMA_DRIFT__\s*=\s*false;/.test(srvSrc45),
          'DEF-a32e3f6f server.js must clear global.__PLANNING_GUARD_SCHEMA_DRIFT__=false when tools hash reverts to clientKnownToolsHash'
        );

        // DEF-c2cef6c3 (P0/B2), Gap 2 (CREATE->EDIT memFiles seeding), DEF-08c5181e (P1 patch ordering),
        // DEF-63cb6587 (P1 locked patch_step step_deps clear), DEF #6b (sqlite:// plan_content guard),
        // and Pure SQLite-Native auto-probe + xplan_remediation zero-.md preflight parity
        const pgComp45 = require('./pg_compiler');
        const tmpWs45RemPass = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-g45-rempass-'));
        try {
          // 1. DEF-c2cef6c3: TARGET_START/TARGET_END with interior template-literal backticks + outer backtick wrapper compat
          const tplFile45 = path.join(tmpWs45RemPass, 'tpl_sample.js');
          fs.writeFileSync(tplFile45, [
            'function greet(name) {',
            '  const msg = `hello ${name}`;',
            '  const plain = 1;',
            '  return `${msg}:${plain}`;',
            '}',
            'module.exports = { greet };',
            ''
          ].join('\n'), 'utf8');

          const btMd45 = [
            '[ANIR_PLAN | VER: 5.0 | PROFILE: HYDROGEN | GROUNDING: VERIFIED]',
            '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Update template literal and plain constant]',
            '[ISA_OP|1.1|S1|EDIT|tpl_sample.js|@sym:greet|L1-5|SPEC:Update backtick template line]',
            'TARGET_START: const msg = `hello ${name}`;',
            'TARGET_END: return `${msg}:${plain}`;',
            '<<<REPLACE',
            '  const msg = `hi ${name}`;',
            '  const plain = 2;',
            '  return `${msg}:${plain}`;',
            'REPLACE>>>',
            '[ISA_OP|1.2|S1|EDIT|tpl_sample.js|@sym:greet|L1-5|SPEC:Outer backtick wrapped directive compat]',
            'TARGET_START: `const plain = 2;`',
            '<<<REPLACE',
            '  const plain = 3;',
            'REPLACE>>>',
            '[VERIFY_1: node --check tpl_sample.js]',
            ''
          ].join('\n');
          const btDry45 = pgComp45.simulateFplanDryRun(btMd45, tmpWs45RemPass, 'hydrogen');
          assert.ok(btDry45.ok && btDry45.errors.length === 0, `DEF-c2cef6c3 backtick TARGET_START/TARGET_END must pass dry-run (errs=${JSON.stringify(btDry45.errors)})`);
          assert.strictEqual(btDry45.patches.length, 2, 'DEF-c2cef6c3 must produce 2 patches (interior template backticks + outer wrapper compat)');
          assert.ok(btDry45.patches[0].targetSlice.includes('`hello ${name}`'), 'DEF-c2cef6c3 must preserve interior template-literal backticks without truncation');

          // 2. Gap 2 + DEF-08c5181e: CREATE (OP_1.1) -> EDIT (OP_1.2) -> EDIT (OP_1.10) on new file via SQLite-native planning_cplan
          const ordCplan45 = srv45.handleToolCall('planning_cplan', {
            workspace_path: tmpWs45RemPass,
            feature: 'Gap2 and DEF-08c5181e CREATE to EDIT ordering',
            executor_profile: 'hydrogen',
            steps: [{ step: 1, title: 'Create and patch new module', verify: 'node --check new_mod.js' }],
            ir_ops: [
              {
                step: 1,
                seq: '1.1',
                verb: 'CREATE',
                file: 'new_mod.js',
                spec: 'Create new_mod.js with template literal',
                content: 'function fmt(v) {\n  const out = `val=${v}`;\n  const tag = 1;\n  return `${out}:${tag}`;\n}\nmodule.exports = { fmt };\n'
              },
              {
                step: 1,
                seq: '1.2',
                verb: 'EDIT',
                file: 'new_mod.js',
                locator: '@sym:fmt',
                target: 'const out = `val=${v}`;',
                replacement: '  const out = `v2=${v}`;',
                spec: 'Edit newly created file line with backticks'
              },
              {
                step: 1,
                seq: '1.10',
                verb: 'EDIT',
                file: 'new_mod.js',
                locator: '@sym:fmt',
                target: 'const tag = 1;',
                replacement: '  const tag = 10;',
                spec: 'Second edit at OP_1.10 to verify numeric sort'
              }
            ]
          });
          assert.ok(!ordCplan45.isError, `Gap2+DEF-08c5181e CREATE->EDIT SQLite cplan must succeed (got: ${ordCplan45.content[0].text})`);
          const ordState45 = pgState45.getWorkspaceEntry(tmpWs45RemPass).state;
          const ordPatches45 = (ordState45.plan && Array.isArray(ordState45.plan.compiled_patches)) ? ordState45.plan.compiled_patches : [];
          assert.strictEqual(ordPatches45.length, 3, `DEF-08c5181e must retain all 3 patches (got ${ordPatches45.length})`);
          assert.deepStrictEqual(
            ordPatches45.map(p => p.opId),
            ['OP_1.1', 'OP_1.2', 'OP_1.10'],
            `DEF-08c5181e compiledPatchesMerged must sort numerically by opId so CREATE executes before EDIT (got ${JSON.stringify(ordPatches45.map(p => p.opId))})`
          );

          // 3. DEF-63cb6587: locked-plan patch_step must replace/clear targetStepNum step_deps instead of additive merge
          const depCplan45 = srv45.handleToolCall('planning_cplan', {
            workspace_path: tmpWs45RemPass,
            feature: 'DEF-63cb6587 locked patch_step step_deps clear',
            executor_profile: 'hydrogen',
            steps: [
              { step: 1, title: 'Step one edit', verify: 'node --check tpl_sample.js' },
              { step: 2, title: 'Step two edit', deps: [1], verify: 'node --check tpl_sample.js' }
            ],
            step_deps: { '2': [1] },
            ir_ops: [
              { step: 1, verb: 'EDIT', file: 'tpl_sample.js', locator: '@sym:greet', spec: 'Edit step 1' },
              { step: 2, verb: 'EDIT', file: 'tpl_sample.js', locator: '@sym:greet', spec: 'Edit step 2' }
            ]
          });
          assert.ok(!depCplan45.isError, `DEF-63cb6587 initial cplan must succeed (got: ${depCplan45.content[0].text})`);
          const patchClear45 = srv45.handleToolCall('planning_cplan', {
            workspace_path: tmpWs45RemPass,
            mode: 'patch_step',
            step_number: 2,
            step_deps: { '2': [] }
          });
          assert.ok(!patchClear45.isError, `DEF-63cb6587 locked patch_step clear must succeed (got: ${patchClear45.content[0].text})`);
          const depState45 = pgState45.getWorkspaceEntry(tmpWs45RemPass).state;
          const s2DepsAfter45 = depState45.plan && depState45.plan.step_deps && (depState45.plan.step_deps['2'] || depState45.plan.step_deps[2]);
          assert.ok(!s2DepsAfter45 || s2DepsAfter45.length === 0, `DEF-63cb6587 locked patch_step must clear step 2 deps (got: ${JSON.stringify(depState45.plan && depState45.plan.step_deps)})`);

          // 4. DEF #6b: callerProvidedPlanContent with sqlite:// plan_path must NOT write ws/sqlite: on disk
          const sqliteContentMd45 = [
            '[ANIR_PLAN | VER: 5.0 | PROFILE: HYDROGEN | GROUNDING: VERIFIED]',
            '[META: FEATURE := Sqlite URI Plan Content Guard | WORKSPACE := ' + tmpWs45RemPass.replace(/\\/g, '/') + ' | VCS := SVN]',
            '[BLIND_SPOTS: BS_01: Keep sqlite URI in memory]',
            '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Edit tpl_sample.js in memory]',
            '[OP_1.1: EDIT tpl_sample.js #L1-L6 | ANCHOR: "@sym:greet" | SPEC: Verify sqlite URI stays in memory]',
            '[VERIFY_1: node --check tpl_sample.js]',
            ''
          ].join('\n');
          const sqUriRes45 = srv45.handleToolCall('planning_cplan', {
            workspace_path: tmpWs45RemPass,
            feature: 'DEF 6b sqlite URI plan_content guard',
            plan_path: 'sqlite://plans.db',
            plan_content: sqliteContentMd45,
            executor_profile: 'hydrogen'
          });
          assert.ok(!sqUriRes45.isError, `DEF #6b sqlite:// plan_content cplan must succeed (got: ${sqUriRes45.content[0].text})`);
          assert.ok(!fs.existsSync(path.join(tmpWs45RemPass, 'sqlite:')), 'DEF #6b sqlite:// plan_path must not create a sqlite: directory in workspace');

          // 5. Pure SQLite-Native auto-probe for test/verify JS files + xplan_remediation zero-.md Gate 19 parity
          const autoProbeMd45 = pgComp45.compileIrOpsToAnirPlan({
            steps: [{ step: 1, title: 'Add regression test' }],
            ir_ops: [{ step: 1, verb: 'EDIT', file: 'mcps/planning-guard/verify.js', locator: '@sym:runAll', spec: 'Add test' }]
          }, 'Auto Probe Test', { profile: 'hydrogen', workspace: tmpWs45RemPass });
          assert.ok(/\[PROBE_1:\s*node --check mcps\/planning-guard\/verify\.js\]/.test(autoProbeMd45), `Auto-probe must emit [PROBE_1: node --check ...] for test JS edits (got: ${autoProbeMd45})`);

          const rfcSimWs45 = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-g45-rfc-'));
          try {
            fs.mkdirSync(path.join(rfcSimWs45, 'rfcs'), { recursive: true });
            fs.mkdirSync(path.join(rfcSimWs45, 'tests'), { recursive: true });
            fs.mkdirSync(path.join(rfcSimWs45, 'mcps', 'planning-guard'), { recursive: true });
            fs.writeFileSync(path.join(rfcSimWs45, 'tests', 'sync_all_gists.js'), '// stub\n', 'utf8');
            fs.writeFileSync(path.join(rfcSimWs45, 'mcps', 'planning-guard', 'pg_compiler.js'), 'function demo() { return 1; }\n', 'utf8');
            fs.writeFileSync(path.join(rfcSimWs45, 'mcps', 'planning-guard', 'verify.js'), 'process.exit(0);\n', 'utf8');
            const zeroMdRemPlan45 = [
              '[ANIR_PLAN | VER: 5.0 | PROFILE: HYDROGEN | GROUNDING: VERIFIED]',
              '[META: FEATURE := Zero MD Remediation | WORKSPACE := ' + rfcSimWs45.replace(/\\/g, '/') + ' | VCS := SVN]',
              '[BLIND_SPOTS: BS_01: Keep Gate 19 strict for normal plans]',
              '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Patch pg_compiler.js and run verify.js]',
              '[OP_1.1: EDIT mcps/planning-guard/pg_compiler.js #L1-L1 | ANCHOR: "@sym:demo" | SPEC: Fix compiler]',
              '[VERIFY_1: node mcps/planning-guard/verify.js]',
              '[COMPLETE_1: auto_verify=true]',
              ''
            ].join('\n');
            const g19Strict45 = pgComp45.auditBlueprintPreflight(
              ['Step 1: Patch pg_compiler.js and run verify.js'],
              'sqlite://plans.db',
              ['mcps/planning-guard/pg_compiler.js'],
              rfcSimWs45,
              { plan_content: zeroMdRemPlan45, enforce_preflight_audit: true, enforce_deployment_gate: true, xplan_remediation: false }
            );
            assert.ok(!g19Strict45.ok && g19Strict45.errorText.includes('BLOCKED_BY_RFC_LEGE_ARTIS_GATE'), 'Gate 19 must stay strict for normal non-remediation non-deferred plans');
            const g19RemPass45 = pgComp45.auditBlueprintPreflight(
              ['Step 1: Patch pg_compiler.js and run verify.js'],
              'sqlite://plans.db',
              ['mcps/planning-guard/pg_compiler.js'],
              rfcSimWs45,
              { plan_content: zeroMdRemPlan45, enforce_preflight_audit: true, enforce_deployment_gate: true, xplan_remediation: true }
            );
            assert.ok(g19RemPass45.ok, `Zero-MD xplan_remediation plan must pass Gate 19 preflight (got: ${g19RemPass45.errorText})`);
          } finally {
            try { fs.rmSync(rfcSimWs45, { recursive: true, force: true }); } catch (rmRfcErr) { void rmRfcErr; }
          }
        } finally {
          try { pgState45.invalidateTreeHashCache(tmpWs45RemPass); } catch (invRemErr) { void invRemErr; }
          try { srv45.clearWorkspaceBackups(tmpWs45RemPass); } catch (bkRemErr) { void bkRemErr; }
          try {
            const sfRemPass = pgState45.resolveWorkspaceStateFile(tmpWs45RemPass).filePath;
            pgState45.workspaceCache.delete(sfRemPass);
            if (fs.existsSync(sfRemPass)) fs.unlinkSync(sfRemPass);
          } catch (sfRemErr) { void sfRemErr; }
          try { fs.rmSync(tmpWs45RemPass, { recursive: true, force: true }); } catch (rmRemErr) { void rmRemErr; }
        }
      } finally {
        global.__PLANNING_GUARD_SCHEMA_DRIFT__ = prevDrift45;
        try { pgState45.invalidateTreeHashCache(tmpWs45Audit); } catch (invErrAud) { void invErrAud; }
        try { srv45.clearWorkspaceBackups(tmpWs45Audit); } catch (bkErrAud) { void bkErrAud; }
        try {
          const sfAud = pgState45.resolveWorkspaceStateFile(tmpWs45Audit).filePath;
          pgState45.workspaceCache.delete(sfAud);
          if (fs.existsSync(sfAud)) fs.unlinkSync(sfAud);
        } catch (cleanErrAud) { void cleanErrAud; }
        try { fs.rmSync(tmpWs45Audit, { recursive: true, force: true }); } catch (rmErrAud) { void rmErrAud; }
      }
    } finally {
      for (const extraWs of [tmpWs45Rem, tmpWs45Merge]) {
        try { pgState45.invalidateTreeHashCache(extraWs); } catch (invErr45) { void invErr45; }
        try { srv45.clearWorkspaceBackups(extraWs); } catch (bkErr45) { void bkErr45; }
        try {
          const sf = pgState45.resolveWorkspaceStateFile(extraWs).filePath;
          pgState45.workspaceCache.delete(sf);
          if (fs.existsSync(sf)) fs.unlinkSync(sf);
        } catch (cleanErr45) { void cleanErr45; }
      }
    }

    const g45Elapsed = Date.now() - g45Start;
    results.push({ name: g45Name, status: 'PASSED', elapsed: g45Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g45Name}... PASSED [OK] (${g45Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g45Elapsed = Date.now() - g45Start;
    results.push({ name: g45Name, status: 'FAILED', elapsed: g45Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g45Name}... FAILED [ERR] (${g45Elapsed}ms): ${err.message}`);
  } finally {
    try { pgDb45.closeAllPlansDbs(); } catch (closeErr) { void closeErr; }
    if (prevPlansDbEnv45 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDbEnv45;
    if (prevSqliteOnlyEnv45 === undefined) delete process.env.PLANNING_GUARD_SQLITE_ONLY;
    else process.env.PLANNING_GUARD_SQLITE_ONLY = prevSqliteOnlyEnv45;
    if (prevLegacyMirrorEnv45 === undefined) delete process.env.PLANNING_GUARD_LEGACY_JSON_MIRROR;
    else process.env.PLANNING_GUARD_LEGACY_JSON_MIRROR = prevLegacyMirrorEnv45;
    try { pgState45.invalidateTreeHashCache(tmpWs45); } catch (invErr) { void invErr; }
    try { srv45.clearWorkspaceBackups(tmpWs45); } catch (bkErr) { void bkErr; }
    try { pgState45.workspaceCache.delete(stateFile45); } catch (cacheErr) { void cacheErr; }
    try { if (fs.existsSync(stateFile45)) fs.unlinkSync(stateFile45); } catch (cleanErr) { void cleanErr; }
    try { if (manifestFile45 && fs.existsSync(manifestFile45)) fs.unlinkSync(manifestFile45); } catch (cleanErr) { void cleanErr; }
    try { if (waveDir45 && fs.existsSync(waveDir45)) fs.rmSync(waveDir45, { recursive: true, force: true }); } catch (cleanErr) { void cleanErr; }
    try { if (fs.existsSync(tmpBase45)) fs.rmSync(tmpBase45, { recursive: true, force: true }); } catch (cleanErr) { void cleanErr; }
  }
  }

  // Gate 46: 1.46 Fleet Adversarial Fixes (Dry-Run CRLF/BOM/ESM/Patch, @sym Preflight, Composable Status, Xplan Lock, Bounds, Draft Dry-Run/Neon, Prune Legacy & Home Isolation)
  if (shouldRunGate('1.46')) {
  total++;
  const g46Start = Date.now();
  const g46Name = '1.46 Fleet Adversarial Fixes (Dry-Run CRLF/BOM/ESM/Patch, @sym Preflight, Composable Status, Xplan Lock, Bounds, Draft Dry-Run/Neon, Prune Legacy & Home Isolation)';
  const os46 = require('node:os');
  const srv46 = require(SERVER_PATH);
  const pgState46 = require(path.join(__dirname, 'pg_state.js'));
  const pgDb46 = require(path.join(__dirname, 'pg_db.js'));
  const pgComp46 = require(path.join(__dirname, 'pg_compiler.js'));
  const pgVer46 = require(path.join(__dirname, 'pg_verifier.js'));
  const tmpBase46 = fs.mkdtempSync(path.join(os46.tmpdir(), 'pg_gate46_'));
  const tmpWs46 = path.join(tmpBase46, 'ws46');
  const tmpDb46 = path.join(tmpBase46, 'plans46.db');
  const prevPlansDb46 = process.env.PLANNING_GUARD_PLANS_DB;
  const prevSqliteOnly46 = process.env.PLANNING_GUARD_SQLITE_ONLY;
  const prevLegacyMirror46 = process.env.PLANNING_GUARD_LEGACY_JSON_MIRROR;
  const prevBootToolsHash46 = global.__PLANNING_GUARD_BOOT_TOOLS_HASH__;
  const seededManifests46 = [];
  try {
    pgDb46.closeAllPlansDbs();
    delete process.env.PLANNING_GUARD_LEGACY_JSON_MIRROR;
    process.env.PLANNING_GUARD_SQLITE_ONLY = '1';
    process.env.PLANNING_GUARD_PLANS_DB = tmpDb46;

    // 1. PLANNING_GUARD_HOME_DIR isolation + 112 exports + boot TOOLS hash + schema extensions
    assert.ok(
      pgState46.PLANNING_GUARD_HOME_DIR &&
      pgState46.PLANNING_GUARD_HOME_DIR.toLowerCase().startsWith(os46.tmpdir().toLowerCase()),
      `verify.js must isolate PLANNING_GUARD_HOME_DIR into os.tmpdir(), got: ${pgState46.PLANNING_GUARD_HOME_DIR}`
    );
    assert.strictEqual(Object.keys(srv46).length, 112, `Expected exact 112 exports in server.js, got ${Object.keys(srv46).length}`);
    assert.ok(
      typeof global.__PLANNING_GUARD_BOOT_TOOLS_HASH__ === 'string' && /^[a-f0-9]{64}$/.test(global.__PLANNING_GUARD_BOOT_TOOLS_HASH__),
      'server.js must expose 64-hex global.__PLANNING_GUARD_BOOT_TOOLS_HASH__'
    );
    const tStatus46 = srv46.TOOLS.find(t => t.name === 'planning_get_status');
    const tCplan46 = srv46.TOOLS.find(t => t.name === 'planning_cplan');
    const tArchive46 = srv46.TOOLS.find(t => t.name === 'planning_archive');
    assert.ok(tStatus46.inputSchema.properties.force && tStatus46.inputSchema.properties.force.type === 'boolean', 'planning_get_status schema must include force boolean');
    assert.ok(tCplan46.inputSchema.properties.plan_path && tCplan46.inputSchema.properties.plan_path.type === 'string', 'planning_cplan schema must include plan_path string');
    assert.ok(tCplan46.inputSchema.properties.executor_profile && Array.isArray(tCplan46.inputSchema.properties.executor_profile.enum) && tCplan46.inputSchema.properties.executor_profile.enum.includes('neon_high'), 'planning_cplan schema must preserve executor_profile enum');
    assert.strictEqual(tCplan46.inputSchema.properties.ir_ops, undefined, 'Option A Tier-2: eager planning_cplan must omit ir_ops sub-schema');
    assert.strictEqual(tCplan46.inputSchema.properties.op, undefined, 'Option A Tier-2: eager planning_cplan must omit op sub-schema');
    assert.strictEqual(tCplan46.inputSchema.properties.workspace_defaults, undefined, 'Option A Tier-2: eager planning_cplan must omit workspace_defaults sub-schema');
    assert.ok(Buffer.byteLength(JSON.stringify(tCplan46), 'utf8') <= 1800, `Option A Tier-2: eager planning_cplan JSON must stay <=1800B (got ${Buffer.byteLength(JSON.stringify(tCplan46), 'utf8')})`);
    assert.ok(tArchive46.inputSchema.properties.action.enum.includes('prune_legacy'), 'planning_archive.action.enum must include prune_legacy');

    // 2. Dry-run CRLF + BOM + op.patch + ESM + duplicate class method syntax fixes
    fs.mkdirSync(path.join(tmpWs46, 'src'), { recursive: true });
    const bomCrlfJs = path.join(tmpWs46, 'src', 'crlf_bom.js');
    const esmMjs = path.join(tmpWs46, 'src', 'esm_mod.mjs');
    const classJs = path.join(tmpWs46, 'src', 'cls_mod.js');
    fs.writeFileSync(bomCrlfJs, '\uFEFFfunction greet() {\r\n  return 1;\r\n}\r\nmodule.exports = { greet };\r\n', 'utf8');
    fs.writeFileSync(esmMjs, 'export function doubleVal(x) {\n  return x * 2;\n}\n', 'utf8');
    fs.writeFileSync(classJs, 'class Box {\n  open() { return 1; }\n}\nclass Crate {\n  open() { return 2; }\n}\nmodule.exports = { Box, Crate };\n', 'utf8');

    const drGood46 = pgComp46.validateIrOpsDryRunInMemory([
      {
        seq: '1.1',
        step: 1,
        verb: 'EDIT',
        file: 'src/crlf_bom.js',
        patch: '<<<REPLACE\nfunction greet() {\n  return 1;\n}\n===\nfunction greet() {\n  return 42;\n}\nREPLACE>>>'
      },
      {
        seq: '1.2',
        step: 1,
        verb: 'EDIT',
        file: 'src/esm_mod.mjs',
        target: 'export function doubleVal(x) {\n  return x * 2;\n}',
        replacement: 'export function doubleVal(x) {\n  return x * 3;\n}'
      }
    ], tmpWs46);
    assert.strictEqual(drGood46.ok, true, `Dry-run CRLF/BOM op.patch and ESM EDIT must pass: ${JSON.stringify(drGood46.blockers)}`);

    const drDupMethod46 = pgComp46.validateIrOpsDryRunInMemory([
      {
        seq: '1.3',
        step: 1,
        verb: 'EDIT',
        file: 'src/cls_mod.js',
        locator: '@sym:open'
      }
    ], tmpWs46);
    assert.strictEqual(drDupMethod46.ok, false, 'Duplicate class method @sym anchor without startLine must fail');
    assert.ok(drDupMethod46.blockers.some(b => b.code === 'AMBIGUOUS_SYMBOL_ANCHOR'), `Expected AMBIGUOUS_SYMBOL_ANCHOR for duplicate class method: ${JSON.stringify(drDupMethod46.blockers)}`);

    const drSyntaxErr46 = pgComp46.validateIrOpsDryRunInMemory([
      {
        seq: '1.4',
        step: 1,
        verb: 'EDIT',
        file: 'src/cls_mod.js',
        target: '  open() { return 1; }',
        replacement: '  open( { return 1; }'
      }
    ], tmpWs46);
    assert.strictEqual(drSyntaxErr46.ok, false, 'Malformed replacement syntax in dry-run must fail syntax check');
    assert.ok(drSyntaxErr46.blockers.some(b => b.code === 'PATCH_SYNTAX_ERROR'), `Expected PATCH_SYNTAX_ERROR for syntax error: ${JSON.stringify(drSyntaxErr46.blockers)}`);

    // 3. @sym: EDIT preflight !BOM/!EMDASH bypass fix (issues outside @sym span are still caught)
    const emDashSymJs = path.join(tmpWs46, 'src', 'sym_emdash.js');
    fs.writeFileSync(emDashSymJs, '\uFEFF// header \u2014 em-dash\nfunction symBad() {\n  return 1;\n}\nmodule.exports = { symBad };\n', 'utf8');
    const bpSymEm = [
      '# Preflight @sym Hygiene Check',
      'VER: 5.0',
      'PROFILE: HYDROGEN',
      '[STEP_1 | TITLE: Update symBad]',
      '[ISA_OP|1.1|S1|EDIT|src/sym_emdash.js|@sym:symBad|SPEC:clean]',
      '[VERIFY_1: node --check src/sym_emdash.js]'
    ].join('\n');
    const verSymBom = pgVer46.verifyBlueprintDeterministic(bpSymEm, tmpWs46, {});
    assert.strictEqual(verSymBom.ok, false, '@sym EDIT target with pre-existing BOM/em-dash outside @sym span must fail preflight');
    assert.ok(
      verSymBom.blockers.some(b => /PREFLIGHT_HYGIENE/i.test(String(b)) && /BOM|em-dash/i.test(String(b))),
      `Expected PREFLIGHT_HYGIENE BOM/em-dash blocker for @sym target, got: ${JSON.stringify(verSymBom.blockers)}`
    );

    // 4. Composable status flags, mark_xplan_verdict guard, strict step bounds, draft validate/nplan carry-over & MCP_SCHEMA_DRIFT
    const txNeon46 = path.join(tmpWs46, 'tx_neon46.jsonl');
    const txHydro46 = path.join(tmpWs46, 'tx_hydro46.jsonl');
    writeAgedTxSync(txNeon46, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Model Selection: Gemini 4 Neon (High)\ncplan neon' }) + '\n', 'utf8');
    writeAgedTxSync(txHydro46, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Model Selection: Gemini 4 Hydrogen (XHigh)\nsprint' }) + '\n', 'utf8');

    const cleanTarget46 = path.join(tmpWs46, 'src', 'clean46.js');
    fs.writeFileSync(cleanTarget46, 'function cleanRun() {\n  return 10;\n}\nmodule.exports = { cleanRun };\n', 'utf8');

    const badDraftStart = srv46.handleToolCall('planning_cplan', {
      feature: 'Gate 46 Draft Carry-Over Test',
      mode: 'draft_start',
      executor_profile: 'neon_high',
      steps: [{ step: 1, model: 'NEON_HIGH', title: 'Update cleanRun', verify: 'node --check src/clean46.js' }],
      transcript_path: txNeon46,
      workspace_path: tmpWs46
    });
    assert.ok(!badDraftStart.isError, `draft_start must succeed: ${badDraftStart.content[0].text}`);

    const badDraftAppend = srv46.handleToolCall('planning_cplan', {
      mode: 'draft_append',
      ir_ops: [{ seq: '1.1', step: 1, verb: 'EDIT', file: 'src/clean46.js', locator: '@sym:nonExistentSym', spec: 'fail eager dry run' }],
      transcript_path: txNeon46,
      workspace_path: tmpWs46
    });
    assert.strictEqual(badDraftAppend.isError, true, 'Eager draft_append dry-run must block missing @sym anchor');
    assert.ok(badDraftAppend.content[0].text.includes('BLOCKED_BY_DRY_RUN_VALIDATOR'), 'Expected BLOCKED_BY_DRY_RUN_VALIDATOR');

    const deferredAppend = srv46.handleToolCall('planning_cplan', {
      mode: 'draft_append',
      validate: false,
      ir_ops: [{ seq: '1.1', step: 1, verb: 'EDIT', file: 'src/clean46.js', locator: '@sym:cleanRun', target: 'return 10;', replacement: 'return 20;', spec: 'update cleanRun' }],
      transcript_path: txNeon46,
      workspace_path: tmpWs46
    });
    assert.ok(!deferredAppend.isError, `draft_append with validate:false must succeed: ${deferredAppend.content[0].text}`);

    const commitRes46 = srv46.handleToolCall('planning_cplan', {
      mode: 'draft_commit',
      transcript_path: txNeon46,
      workspace_path: tmpWs46
    });
    assert.ok(!commitRes46.isError && commitRes46.content[0].text.includes('CCPLAN_PASSED'), `draft_commit with carried-over nplan must pass: ${commitRes46.content[0].text}`);

    const composedRes46 = srv46.handleToolCall('planning_get_status', {
      list_defects: true,
      verify_audit_chain: true,
      workspace_path: tmpWs46
    });
    const composedTxt46 = composedRes46.content[0].text;
    assert.ok(
      composedTxt46.includes('DEFECT_LEDGER') && composedTxt46.includes('AUDIT_CHAIN_VERIFIED'),
      `Composable status flags must emit both defect ledger and audit chain verification, got: ${composedTxt46}`
    );

    global.__PLANNING_GUARD_BOOT_TOOLS_HASH__ = '0'.repeat(64);
    const driftStatus46 = srv46.handleToolCall('planning_get_status', { workspace_path: tmpWs46 });
    assert.ok(driftStatus46.content[0].text.includes('MCP_SCHEMA_DRIFT'), 'Boot TOOLS hash mismatch must surface [WARN: MCP_SCHEMA_DRIFT]');
    global.__PLANNING_GUARD_BOOT_TOOLS_HASH__ = prevBootToolsHash46;

    const unlockRes46 = srv46.handleToolCall('planning_approve_execution', {
      developer_confirmation: 'sprint',
      transcript_path: txNeon46,
      workspace_path: tmpWs46
    });
    assert.ok(!unlockRes46.isError, `Neon sprint unlock must succeed: ${unlockRes46.content[0].text}`);

    const oobGetStep = srv46.handleToolCall('planning_get_step', { step_number: 99, workspace_path: tmpWs46 });
    assert.strictEqual(oobGetStep.isError, true, 'planning_get_step out-of-range step must error');
    assert.ok(oobGetStep.content[0].text.includes('STEP_NOT_FOUND'), 'planning_get_step out-of-range step must return STEP_NOT_FOUND');

    for (const [label, toolArgs] of [
      ['step_number=99', { step_number: 99, step_summary: 'Out of bounds test', workspace_path: tmpWs46 }],
      ['step_number=0', { step_number: 0, step_summary: 'Out of bounds zero test', workspace_path: tmpWs46 }],
      ['steps_completed=[99]', { steps_completed: [99], step_summary: 'Out of bounds batch test', workspace_path: tmpWs46 }]
    ]) {
      const oobRes = srv46.handleToolCall('planning_step_complete', toolArgs);
      assert.strictEqual(oobRes.isError, true, `planning_step_complete(${label}) must error`);
      assert.ok(oobRes.content[0].text.includes('BLOCKED_BY_STEP_OUT_OF_RANGE'), `planning_step_complete(${label}) must return BLOCKED_BY_STEP_OUT_OF_RANGE`);
    }

    const blockedXplan46 = srv46.handleToolCall('planning_get_status', {
      mark_xplan_verdict: 'PASS',
      transcript_path: txNeon46,
      workspace_path: tmpWs46
    });
    assert.strictEqual(blockedXplan46.isError, true, 'mark_xplan_verdict while unlocked/incomplete must block');
    assert.ok(blockedXplan46.content[0].text.includes('BLOCKED_BY_INCOMPLETE_SPRINT_XPLAN'), 'Expected BLOCKED_BY_INCOMPLETE_SPRINT_XPLAN');

    const forcedXplan46 = srv46.handleToolCall('planning_get_status', {
      mark_xplan_verdict: 'PASS',
      force: true,
      transcript_path: txNeon46,
      workspace_path: tmpWs46
    });
    assert.ok(!forcedXplan46.isError && forcedXplan46.content[0].text.includes('XPLAN_PASSED'), `mark_xplan_verdict with force:true must override cleanly: ${forcedXplan46.content[0].text}`);

    // 5. planning_archive(action: "prune_legacy") dry-run preview & confirmed orphan cleanup
    const manDir46 = pgState46.MANIFESTS_DIR;
    fs.mkdirSync(manDir46, { recursive: true });
    const orphanMan46 = path.join(manDir46, '__gate46_orphan_manifest.json');
    const keepMan46 = path.join(manDir46, '__gate46_keep_manifest.json');
    seededManifests46.push(orphanMan46, keepMan46);
    fs.writeFileSync(orphanMan46, JSON.stringify({ workspace_root: path.join(tmpBase46, '__mock_missing_ws__') }), 'utf8');
    fs.writeFileSync(keepMan46, JSON.stringify({ workspace_root: path.parse(__dirname).root }), 'utf8');

    const pruneDry46 = srv46.handleToolCall('planning_archive', { action: 'prune_legacy', workspace_path: tmpWs46 });
    assert.ok(pruneDry46.content[0].text.includes('PRUNE_LEGACY_BLOCKED_UNTIL_CONFIRMED') && fs.existsSync(orphanMan46), 'prune_legacy without confirm:true must preview without deleting');

    const pruneConfirmed46 = srv46.handleToolCall('planning_archive', { action: 'prune_legacy', confirm: true, workspace_path: tmpWs46 });
    assert.ok(pruneConfirmed46.content[0].text.includes('LEGACY_MANIFESTS_PRUNED') && !fs.existsSync(orphanMan46) && fs.existsSync(keepMan46), 'prune_legacy with confirm:true must delete orphan and preserve live manifest');

    // 7. Regression coverage: BOM-prefixed unique literal anchor (DEF-51755f7a) & cumulative draft_start(CREATE)->draft_append(EDIT) (DEF-8a606a92)
    const bomLitFile46 = path.join(tmpWs46, 'src', 'bom_literal_anchor.js');
    fs.writeFileSync(bomLitFile46, '\uFEFFconst alphaBom = 1;\nconst betaBom = 2;\nmodule.exports = { alphaBom, betaBom };\n', 'utf8');
    const bomLitDry46 = pgComp46.validateIrOpsDryRunInMemory([{
      step: 1,
      verb: 'EDIT',
      file: 'src/bom_literal_anchor.js',
      locator: 'const betaBom = 2;',
      target: 'const betaBom = 2;',
      replacement: 'const betaBom = 3;'
    }], tmpWs46);
    assert.strictEqual(bomLitDry46.ok, true, `Unique literal anchor in BOM file must pass dry-run without AMBIGUOUS_ANCHOR, got: ${JSON.stringify(bomLitDry46.blockers)}`);

    const multiDraftWs46 = path.join(tmpBase46, 'ws46_multidraft');
    fs.mkdirSync(path.join(multiDraftWs46, 'src'), { recursive: true });
    const mdStart46 = srv46.handleToolCall('planning_cplan', {
      workspace_path: multiDraftWs46,
      mode: 'draft_start',
      feature: 'Multi-Chunk Create Then Edit',
      steps: [{ step: 1, title: 'Create generated helper' }],
      ir_ops: [{ step: 1, verb: 'CREATE', file: 'src/gen_helper.js', content: 'function calc(n) {\n  return n + 1;\n}\nmodule.exports = { calc };\n' }],
      bypass_model_gate: true
    });
    assert.ok(!mdStart46.isError, `draft_start CREATE must succeed, got: ${mdStart46.content[0].text}`);
    const mdAppend46 = srv46.handleToolCall('planning_cplan', {
      workspace_path: multiDraftWs46,
      mode: 'draft_append',
      feature: 'Multi-Chunk Create Then Edit',
      steps: [{ step: 2, title: 'Edit generated helper' }],
      ir_ops: [{ step: 2, verb: 'EDIT', file: 'src/gen_helper.js', locator: '@sym:calc', target: 'return n + 1;', replacement: 'return n + 2;' }],
      bypass_model_gate: true
    });
    assert.ok(!mdAppend46.isError, `draft_append EDIT on file created in draft_start must pass cumulative dry-run, got: ${mdAppend46.content[0].text}`);

    // 8. Regression coverage: SQLite-native cplan with per-step deps (parseStepDepsTokens), multi-wave XPLAN_PASSED trigger refresh with wave_num=NULL defect, stale plan_nonce fallback, and approve_execution guard
    const syncDepsWs46 = path.join(tmpBase46, 'ws46_sync_deps');
    fs.mkdirSync(path.join(syncDepsWs46, 'src'), { recursive: true });
    fs.writeFileSync(path.join(syncDepsWs46, 'src', 'mod_a.js'), 'const a = 1;\nmodule.exports = { a };\n', 'utf8');
    fs.writeFileSync(path.join(syncDepsWs46, 'src', 'mod_b.js'), 'const b = 1;\nmodule.exports = { b };\n', 'utf8');
    const cplanDeps46A = srv46.handleToolCall('planning_cplan', {
      workspace_path: syncDepsWs46,
      feature: 'Pass 11 Prior Plan',
      wave_num: 1,
      wave_queue: [
        { wave_num: 1, label: 'Wave 1', status: 'ACTIVE' },
        { wave_num: 2, label: 'Wave 2', status: 'XPLAN_PASSED' }
      ],
      steps: [
        { step: 1, title: 'Pass 11 Step 1', verify: 'node -v', contract: 'old contract', complete: 'auto_verify: true' }
      ],
      ir_ops: [
        { step: 1, seq: '1.1', verb: 'EDIT', file: 'src/mod_a.js', locator: 'const a = 1;', target: 'const a = 1;', replacement: 'const a = 2;' }
      ],
      blind_spots: ['BS_01: old pass'],
      bypass_model_gate: true
    });
    assert.ok(!cplanDeps46A.isError && cplanDeps46A.content[0].text.includes('[SQLITE_PLAN: SYNCED'), `Pass 11 cplan must sync SQLite, got: ${cplanDeps46A.content[0].text}`);
    pgDb46.recordReceiptInSqlite(syncDepsWs46, { step_num: 1, status: 'VERIFIED_PASS', command: 'node -v', working_tree_hash: 'h11', receipt_sig: 's11' }, { dbPath: tmpDb46 });
    pgDb46.markStepStatusInSqlite(syncDepsWs46, 1, 'COMPLETED', { summary: 'pass 11 completed' }, { dbPath: tmpDb46 });
    pgDb46.syncDefectsToSqlite(syncDepsWs46, [{ id: 'DEF-46NULLW', severity: 'P1', wave_num: null, summary: 'Cross-wave open defect with null wave_num' }], { dbPath: tmpDb46 });

    const cplanDeps46B = srv46.handleToolCall('planning_cplan', {
      workspace_path: syncDepsWs46,
      feature: 'Pass 12 Fresh Plan With Step Deps',
      wave_num: 1,
      wave_queue: [
        { wave_num: 1, label: 'Wave 1', status: 'REMEDIATING', remediation_pass_count: 12 },
        { wave_num: 2, label: 'Wave 2', status: 'XPLAN_PASSED' }
      ],
      steps: [
        { step: 1, title: 'Pass 12 Fresh S1', assert: ['CONTAINS(src/mod_a.js, "a = 3")', 'CONTAINS(src/mod_a.js, "module.exports")'], contract: 'fresh s1 contract', verify: 'node -v', complete: 'auto_verify: true' },
        { step: 2, title: 'Pass 12 Fresh S2', deps: [1], contract: 'fresh s2 contract', verify: 'node -v', complete: 'auto_verify: true' }
      ],
      ir_ops: [
        { step: 1, seq: '1.1', verb: 'EDIT', file: 'src/mod_a.js', locator: 'const a = 1;', target: 'const a = 1;', replacement: 'const a = 3;' },
        { step: 2, seq: '2.1', verb: 'EDIT', file: 'src/mod_b.js', locator: 'const b = 1;', target: 'const b = 1;', replacement: 'const b = 2;' }
      ],
      blind_spots: ['BS_01: fresh pass with step deps and W2 XPLAN_PASSED'],
      auto_ccplan: false,
      bypass_model_gate: true
    });
    assert.ok(!cplanDeps46B.isError && cplanDeps46B.content[0].text.includes('[SQLITE_PLAN: SYNCED') && cplanDeps46B.content[0].text.includes('DEPS=1'), `Pass 12 cplan with step deps and W2=XPLAN_PASSED must sync cleanly, got: ${cplanDeps46B.content[0].text}`);

    const getStep46Fresh1 = srv46.handleToolCall('planning_get_step', { step_number: 1, workspace_path: syncDepsWs46 });
    const getStep46Fresh2 = srv46.handleToolCall('planning_get_step', { step_number: 2, workspace_path: syncDepsWs46 });
    assert.ok(!getStep46Fresh1.isError && getStep46Fresh1.content[0].text.includes('STATUS:PENDING') && getStep46Fresh1.content[0].text.includes('SRC:sqlite') && getStep46Fresh1.content[0].text.includes('Pass 12 Fresh S1'), `planning_get_step(1) must return fresh PENDING SQLite step, got: ${getStep46Fresh1.content[0].text}`);
    assert.ok(getStep46Fresh1.content[0].text.includes('CONTAINS(src/mod_a.js, "a = 3") | CONTAINS(src/mod_a.js, "module.exports")'), `Array assert must join with ' | ', got: ${getStep46Fresh1.content[0].text}`);
    assert.ok(!getStep46Fresh2.isError && getStep46Fresh2.content[0].text.includes('[DEPS: S1]') && getStep46Fresh2.content[0].text.includes('Pass 12 Fresh S2'), `planning_get_step(2) must reflect persisted [DEPS: S1], got: ${getStep46Fresh2.content[0].text}`);

    assert.throws(() => {
      pgDb46.markWaveStatusInSqlite(syncDepsWs46, 1, 'XPLAN_PASSED', { dbPath: tmpDb46 });
    }, /ERR_KERNEL_OPEN_DEFECTS/, 'trg_wave_zero_nit_xplan must still block transitioning ACTIVE wave to XPLAN_PASSED while OPEN defect exists');

    // Simulate stale SQLite nonce drift: planning_get_step must fall back to state_fallback with [SQLITE_SYNC_STALE] and approve_execution must not leak stale SQLite STEP_MICRO
    const driftDb46 = pgDb46.openPlansDb(tmpDb46);
    const driftProgId46 = driftDb46.prepare('SELECT program_id FROM programs WHERE LOWER(workspace_root) = LOWER(?)').get(path.resolve(syncDepsWs46).replace(/\\/g, '/')).program_id;
    driftDb46.prepare("UPDATE programs SET plan_nonce = 'stale_nonce_p11' WHERE program_id = ?").run(driftProgId46);
    driftDb46.prepare("UPDATE waves SET plan_nonce = 'stale_nonce_p11' WHERE program_id = ? AND wave_num = 1").run(driftProgId46);
    driftDb46.prepare("UPDATE steps SET title = 'STALE_PASS11_TITLE', require_receipt = 0, status = 'COMPLETED' WHERE program_id = ? AND step_num = 1").run(driftProgId46);
    pgDb46.closePlansDb(driftDb46);

    const readyDrift46 = pgDb46.getReadyStepsInSqlite(syncDepsWs46, { dbPath: tmpDb46, planNonce: 'fresh_nonce_expected' });
    assert.strictEqual(readyDrift46.staleNonce, true, 'getReadyStepsInSqlite must report staleNonce=true when plan_nonce disagrees');

    const getStep46Drift = srv46.handleToolCall('planning_get_step', { step_number: 1, workspace_path: syncDepsWs46 });
    assert.ok(!getStep46Drift.isError && getStep46Drift.content[0].text.includes('SRC:state_fallback') && getStep46Drift.content[0].text.includes('STATUS:PENDING') && getStep46Drift.content[0].text.includes('[SQLITE_SYNC_STALE:') && !getStep46Drift.content[0].text.includes('STALE_PASS11_TITLE'), `Stale SQLite nonce must fall back cleanly to active state plan, got: ${getStep46Drift.content[0].text}`);

    const approve46Drift = srv46.handleToolCall('planning_approve_execution', { developer_confirmation: 'go 1', workspace_path: syncDepsWs46, apply_compiled_patches: false, bypass_model_gate: true });
    assert.ok(!approve46Drift.isError && !approve46Drift.content[0].text.includes('STALE_PASS11_TITLE') && approve46Drift.content[0].text.includes('[SQLITE_SYNC_STALE:'), `planning_approve_execution must surface [SQLITE_SYNC_STALE] and never embed stale SQLite STEP_MICRO on nonce mismatch, got: ${approve46Drift.content[0].text}`);

    // Regression coverage (DEF-9fd9486a): null/empty waveNum must preserve activeWave > 1 and defect_history must persist NULL (not NaN)
    const nullWaveWs46 = path.join(tmpBase46, 'ws46_null_wave');
    fs.mkdirSync(path.join(nullWaveWs46, 'src'), { recursive: true });
    fs.writeFileSync(path.join(nullWaveWs46, 'src', 'w2_mod.js'), 'const w2 = 1;\nmodule.exports = { w2 };\n', 'utf8');
    const cplanNullW46 = srv46.handleToolCall('planning_cplan', {
      workspace_path: nullWaveWs46,
      feature: 'Wave 2 Null Coercion Guard',
      wave_num: 2,
      wave_queue: [
        { wave_num: 1, label: 'Wave 1', status: 'XPLAN_PASSED' },
        { wave_num: 2, label: 'Wave 2', status: 'ACTIVE' }
      ],
      steps: [{ step: 1, title: 'Wave 2 Step 1', verify: 'node -v', contract: 'w2 contract', complete: 'auto_verify: true' }],
      ir_ops: [{ step: 1, seq: '1.1', verb: 'EDIT', file: 'src/w2_mod.js', locator: 'const w2 = 1;', target: 'const w2 = 1;', replacement: 'const w2 = 2;' }],
      blind_spots: ['BS_01: preserve activeWave=2 on null waveNum'],
      bypass_model_gate: true
    });
    assert.ok(!cplanNullW46.isError && cplanNullW46.content[0].text.includes('[SQLITE_PLAN: SYNCED'), `Wave 2 cplan must sync, got: ${cplanNullW46.content[0].text}`);
    const microNullW46 = pgDb46.getStepMicroPayload(nullWaveWs46, 1, { dbPath: tmpDb46, waveNum: null, state: { plan: { wave_num: null } } });
    assert.ok(microNullW46 && microNullW46.ok && microNullW46.source === 'sqlite' && microNullW46.title.includes('Wave 2 Step 1'), `getStepMicroPayload(waveNum: null) must preserve activeWave=2, got: ${JSON.stringify(microNullW46)}`);
    const markNullW46 = pgDb46.markStepStatusInSqlite(nullWaveWs46, 1, 'IN_PROGRESS', {}, { dbPath: tmpDb46, waveNum: null });
    assert.ok(markNullW46 && markNullW46.ok && markNullW46.updated === 1, `markStepStatusInSqlite(waveNum: null) must update activeWave=2 step, got: ${JSON.stringify(markNullW46)}`);
    const defSyncNull46 = pgDb46.syncDefectsToSqlite(nullWaveWs46, [{ id: 'DEF-46HISTNULL', severity: 'P1', wave_num: null, step_num: null, summary: 'Null wave and step defect history check' }], { dbPath: tmpDb46 });
    assert.ok(defSyncNull46 && defSyncNull46.ok, `syncDefectsToSqlite with null wave_num/step_num must succeed, got: ${JSON.stringify(defSyncNull46)}`);
    const histDb46 = pgDb46.openPlansDb(tmpDb46);
    const histRow46 = histDb46.prepare('SELECT wave_num, step_num FROM defect_history WHERE defect_id = ?').get('DEF-46HISTNULL');
    pgDb46.closePlansDb(histDb46);
    assert.ok(histRow46 && histRow46.wave_num === null && histRow46.step_num === null, `defect_history must store SQL NULL for null wave_num/step_num, got: ${JSON.stringify(histRow46)}`);

    // Verify [SQLITE_PLAN: SYNC_ERROR] banner & state.plan.sqlite_sync_error persistence when SQLite sync throws
    const syncErrWs46 = path.join(tmpBase46, 'ws46_sync_err');
    fs.mkdirSync(path.join(syncErrWs46, 'src'), { recursive: true });
    fs.writeFileSync(path.join(syncErrWs46, 'src', 'err_mod.js'), 'const e = 1;\nmodule.exports = { e };\n', 'utf8');
    const origIngestIr46 = pgDb46.ingestIrOpsToSqlite;
    pgDb46.ingestIrOpsToSqlite = () => { throw new Error('MOCK_SQLITE_SYNC_THROW'); };
    let cplanSyncErr46 = null;
    try {
      cplanSyncErr46 = srv46.handleToolCall('planning_cplan', {
        workspace_path: syncErrWs46,
        feature: 'Surfaced Sync Error Check',
        steps: [{ step: 1, title: 'Step 1', verify: 'node -v', contract: 'check sync err', complete: 'auto_verify: true' }],
        ir_ops: [{ step: 1, seq: '1.1', verb: 'EDIT', file: 'src/err_mod.js', locator: 'const e = 1;', target: 'const e = 1;', replacement: 'const e = 2;' }],
        blind_spots: ['BS_01: surface sync error'],
        bypass_model_gate: true
      });
    } finally {
      pgDb46.ingestIrOpsToSqlite = origIngestIr46;
    }
    assert.ok(!cplanSyncErr46.isError && cplanSyncErr46.content[0].text.includes('[SQLITE_PLAN: SYNC_ERROR | ERR=MOCK_SQLITE_SYNC_THROW]'), `cplan must surface [SQLITE_PLAN: SYNC_ERROR], got: ${cplanSyncErr46 && cplanSyncErr46.content[0].text}`);
    const errStateEntry46 = pgState46.getWorkspaceEntry(syncErrWs46).state;
    assert.strictEqual(errStateEntry46 && errStateEntry46.plan && errStateEntry46.plan.sqlite_sync_error, 'MOCK_SQLITE_SYNC_THROW', 'state.plan.sqlite_sync_error must record sync failure');

    const g46Elapsed = Date.now() - g46Start;
    results.push({ name: g46Name, status: 'PASSED', elapsed: g46Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g46Name}... PASSED [OK] (${g46Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g46Elapsed = Date.now() - g46Start;
    results.push({ name: g46Name, status: 'FAILED', elapsed: g46Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g46Name}... FAILED [ERR] (${g46Elapsed}ms): ${err.message}`);
  } finally {
    global.__PLANNING_GUARD_BOOT_TOOLS_HASH__ = prevBootToolsHash46;
    for (const mf of seededManifests46) {
      try { if (fs.existsSync(mf)) fs.unlinkSync(mf); } catch (mfErr) { void mfErr; }
    }
    try { pgDb46.closeAllPlansDbs(); } catch (closeErr46) { void closeErr46; }
    if (prevPlansDb46 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDb46;
    if (prevSqliteOnly46 === undefined) delete process.env.PLANNING_GUARD_SQLITE_ONLY;
    else process.env.PLANNING_GUARD_SQLITE_ONLY = prevSqliteOnly46;
    if (prevLegacyMirror46 === undefined) delete process.env.PLANNING_GUARD_LEGACY_JSON_MIRROR;
    else process.env.PLANNING_GUARD_LEGACY_JSON_MIRROR = prevLegacyMirror46;
    try { pgState46.invalidateTreeHashCache(tmpWs46); } catch (invErr46) { void invErr46; }
    try { srv46.clearWorkspaceBackups(tmpWs46); } catch (bkErr46) { void bkErr46; }
    try {
      const sf46 = pgState46.resolveWorkspaceStateFile(tmpWs46).filePath;
      pgState46.workspaceCache.delete(sf46);
      if (fs.existsSync(sf46)) fs.unlinkSync(sf46);
    } catch (sfErr46) { void sfErr46; }
    try { if (fs.existsSync(tmpBase46)) fs.rmSync(tmpBase46, { recursive: true, force: true }); } catch (rmErr46) { void rmErr46; }
  }
  }

  // Gate 47: 1.47 Sprint 1 Stop-the-Bleeding (|| Pipe Round-Trip, Large @sym Body Range, Lossless OP_SPECS, Aggregated Cplan + patch_op, Wave Rollover, Banner Dedup, Receipt Reuse & --gate)
  if (shouldRunGate('1.47')) {
  total++;
  const g47Start = Date.now();
  const g47Name = '1.47 Sprint 1 Stop-the-Bleeding (|| Pipe Round-Trip, Large @sym Body Range, Lossless OP_SPECS, Aggregated Cplan + patch_op, Wave Rollover, Banner Dedup, Receipt Reuse & --gate)';
  const os47 = require('node:os');
  const srv47 = require(SERVER_PATH);
  const pgState47 = require(path.join(__dirname, 'pg_state.js'));
  const pgCompiler47 = require(path.join(__dirname, 'pg_compiler.js'));
  const pgVerifier47 = require(path.join(__dirname, 'pg_verifier.js'));
  const pgDb47 = require(path.join(__dirname, 'pg_db.js'));
  const tmpBase47 = fs.mkdtempSync(path.join(os47.tmpdir(), 'pg_g47_'));
  const tmpDb47 = path.join(tmpBase47, 'plans47.db');
  const tmpWs47 = path.join(tmpBase47, 'ws47');
  const wsAgg47 = path.join(tmpBase47, 'ws47_agg');
  const wsRoll47 = path.join(tmpBase47, 'ws47_roll');
  const wsStatusRoll47 = path.join(tmpBase47, 'ws47_status_roll');
  const wsSqlReuse47 = path.join(tmpBase47, 'ws47_sql_reuse');
  const wsPatchOp47 = path.join(tmpBase47, 'ws47_patch_op');
  const wsResetDraft47 = path.join(tmpBase47, 'ws47_reset_draft');
  const prevPlansDb47 = process.env.PLANNING_GUARD_PLANS_DB;
  const prevSqliteOnly47 = process.env.PLANNING_GUARD_SQLITE_ONLY;
  const prevReceipts47 = srv47.RECEIPTS_FILE;
  process.env.PLANNING_GUARD_PLANS_DB = tmpDb47;
  process.env.PLANNING_GUARD_SQLITE_ONLY = '1';
  try {
    fs.mkdirSync(path.join(tmpWs47, 'src'), { recursive: true });
    // (1) || anchor pipe preservation + (2) large @sym:fn body-range validation (>250L)
    const pipeContent47 = 'const val = opts.a || opts.b;\nmodule.exports = { val };\n';
    fs.writeFileSync(path.join(tmpWs47, 'src', 'pipe_mod.js'), pipeContent47, 'utf8');
    const bigBody47 = ['function bigHandler(x) {'];
    for (let li = 0; li < 380; li++) bigBody47.push(`  const k_${li} = x + ${li};`);
    bigBody47.push('  return k_379;\n}\nmodule.exports = { bigHandler };\n');
    fs.writeFileSync(path.join(tmpWs47, 'src', 'big_mod.js'), bigBody47.join('\n'), 'utf8');

    const md47 = pgCompiler47.compileIrOpsToAnirPlan({
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Pipe and big fn test', contract: 'Preserve pipe and large sym', verify: 'node --check src/pipe_mod.js' }],
      ir_ops: [
        { step: 1, seq: '1.1', verb: 'EDIT', file: 'src/pipe_mod.js', locator: 'opts.a || opts.b', lines: 'L1-2', spec: 'Preserve || anchor' },
        { step: 1, seq: '1.2', verb: 'EDIT', file: 'src/big_mod.js', locator: '@sym:bigHandler', lines: 'L340-355', spec: 'Edit inside 380L fn' }
      ]
    }, 'G47 Pipe & BigSym', { workspace: tmpWs47 });
    assert.ok(md47.includes('{{PIPE}}{{PIPE}}'), `compileIrOpsToAnirPlan must encode || as {{PIPE}}{{PIPE}}: ${md47}`);
    assert.ok(!md47.includes('opts.a // opts.b'), 'compileIrOpsToAnirPlan must never corrupt || into //');
    const ver47 = pgVerifier47.verifyBlueprintDeterministic(md47, tmpWs47);
    assert.strictEqual(ver47.ok, true, `verifyBlueprintDeterministic must pass || and >300L @sym body range: ${ver47.blockers.join(' | ')}`);
    const drPipe47 = pgCompiler47.validateIrOpsDryRunInMemory([
      { step: 1, seq: '1.1', verb: 'EDIT', file: 'src/pipe_mod.js', locator: 'opts.a || opts.b', lines: 'L1-2' }
    ], tmpWs47);
    assert.strictEqual(drPipe47.ok, true, `Dry-run must validate || locator verbatim: ${JSON.stringify(drPipe47.blockers)}`);

    // (3) Lossless getStepMicroPayload [OP_SPECS: ...] hydration + explicit maxBytes compatibility + includePatches
    const longSpec47 = 'Detailed surgical spec '.repeat(140).trim();
    const sync47 = pgDb47.ingestIrOpsToSqlite(tmpWs47, {
      feature: 'G47 Lossless Hydration',
      planNonce: 'nonce_g47_lossless',
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Lossless step', verify: 'node --check src/pipe_mod.js', contract: 'Lossless OP_SPECS contract' }],
      irOps: [{ step: 1, seq: '1.1', verb: 'EDIT', file: 'src/pipe_mod.js', locator: 'opts.a || opts.b', lines: 'L1-2', spec: longSpec47 }],
      compiledPatches: [{ stepNum: 1, opId: 'OP_1.1', relFile: 'src/pipe_mod.js', targetSlice: 'opts.a || opts.b', replacement: 'opts.a || opts.c' }]
    }, { dbPath: tmpDb47 });
    assert.strictEqual(sync47.ok, true, 'ingestIrOpsToSqlite must succeed for G47 lossless test');
    const microDefault47 = pgDb47.getStepMicroPayload(tmpWs47, 1, { dbPath: tmpDb47, includePatches: true });
    assert.ok(microDefault47.anirText.includes('[OPS: OP_1.1:EDIT:src/pipe_mod.js#L1-2]'), 'getStepMicroPayload must retain [OPS: ...]');
    assert.ok(microDefault47.anirText.includes('[OP_SPECS: OP_1.1:EDIT:src/pipe_mod.js#L1-2 | ANCHOR:"opts.a || opts.b" | SPEC:'), 'getStepMicroPayload must emit lossless [OP_SPECS: ...] with decoded || anchor and spec');
    assert.ok(microDefault47.anirText.includes('| PATCH:') && microDefault47.anirText.length > 2400, 'Default 12000B budget must preserve long specs + unapplied patch');
    const microBounded47 = pgDb47.getStepMicroPayload(tmpWs47, 1, { dbPath: tmpDb47, maxBytes: 420 });
    assert.ok(Buffer.byteLength(microBounded47.anirText, 'utf8') <= 420, `Explicit maxBytes=420 must be strictly honoured (got ${Buffer.byteLength(microBounded47.anirText, 'utf8')})`);

    // (4) Aggregated 1-pass handleCplan blockers + auto-stashed draft + mode=patch_op & patch_step recovery + (6) banner dedup + 64KB warn lift
    fs.mkdirSync(path.join(wsAgg47, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wsAgg47, 'src', 'a.js'), 'const alpha = 1;\nmodule.exports = { alpha };\n', 'utf8');
    fs.writeFileSync(path.join(wsAgg47, 'src', 'b.js'), 'const beta = 1;\nmodule.exports = { beta };\n', 'utf8');
    const longValidSpec47 = 'Safe descriptive spec without issues '.repeat(550).trim();
    const aggReject47 = srv47.handleToolCall('planning_cplan', {
      workspace_path: wsAgg47,
      feature: 'G47 Aggregated Reject',
      steps: [
        { step: 1, model: 'HYDROGEN_HIGH', title: 'Bad op 1.1 and 1.2', verify: 'rm -rf src', contract: 'Clean step' }
      ],
      ir_ops: [
        { step: 1, seq: '1.1', verb: 'EDIT', file: 'src/a.js', locator: 'NONEXISTENT_ANCHOR_47', lines: 'L1-2', spec: 'Fix missing anchor' },
        { step: 1, seq: '1.2', verb: 'EDIT', file: 'src/b.js', locator: 'const beta = 1;', lines: 'L1-2', spec: longValidSpec47 }
      ],
      blind_spots: ['BS_01: aggregated check'],
      bypass_model_gate: true
    });
    assert.strictEqual(aggReject47.isError, true, 'Invalid SQLite cplan must reject');
    const rejTxt47 = aggReject47.content[0].text;
    assert.ok(rejTxt47.includes('BLOCKED_BY_DRY_RUN_VALIDATOR'), `Aggregated reject must include DRY_RUN header: ${rejTxt47}`);
    assert.ok(rejTxt47.includes('BLOCKED_BY_PREFLIGHT_PLAN_AUDIT') || rejTxt47.includes('BLOCKED_BY_UNSAFE_VERIFY_CMD') || rejTxt47.includes('BLOCKED_BY_MUTATING_VERIFY_CMD'), `Aggregated reject must continue into preflight/verifier in 1 pass: ${rejTxt47}`);
    assert.ok(rejTxt47.includes('[AUTO_STASHED_DRAFT:') && rejTxt47.includes('mode: "patch_op"'), `Rejected mode=single must auto-stash draft with patch_op hint: ${rejTxt47}`);

    const patchOpDraft47 = srv47.handleToolCall('planning_cplan', {
      workspace_path: wsAgg47,
      feature: 'G47 Aggregated Reject',
      mode: 'patch_op',
      op_id: '1.1',
      locator: 'const alpha = 1;',
      bypass_model_gate: true
    });
    assert.ok(!patchOpDraft47.isError && patchOpDraft47.content[0].text.includes('[SQLITE_DRAFT: PATCH_OP'), `patch_op on stashed draft must succeed: ${patchOpDraft47.content[0].text}`);

    const patchStepDraft47 = srv47.handleToolCall('planning_cplan', {
      workspace_path: wsAgg47,
      feature: 'G47 Aggregated Reject',
      mode: 'patch_step',
      step_number: 1,
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Fixed step 1', verify: 'node --check src/a.js', contract: 'Clean step' }],
      bypass_model_gate: true
    });
    assert.ok(!patchStepDraft47.isError && patchStepDraft47.content[0].text.includes('[SQLITE_DRAFT: PATCH_STEP'), `patch_step on stashed draft must succeed: ${patchStepDraft47.content[0].text}`);

    const commitRecovered47 = srv47.handleToolCall('planning_cplan', {
      workspace_path: wsAgg47,
      feature: 'G47 Aggregated Reject',
      mode: 'draft_commit',
      bypass_model_gate: true
    });
    assert.ok(!commitRecovered47.isError && commitRecovered47.content[0].text.includes('CCPLAN_PASSED'), `draft_commit after patch_op + patch_step must promote to CCPLAN_PASSED: ${commitRecovered47.content[0].text}`);
    const cplanTxt47 = commitRecovered47.content[0].text;
    assert.ok(!cplanTxt47.includes('[HUD_PHASES]:') && !cplanTxt47.includes('[HUD_CONTEXT]:'), 'Banner dedup must remove redundant HUD_PHASES/HUD_CONTEXT lines');
    assert.ok(cplanTxt47.includes('[HUD | FLIGHT_DECK') && cplanTxt47.includes('[HUD_NEXT_ACTION]:') && cplanTxt47.includes('[MODEL_SWITCH_DIRECTIVE:') && cplanTxt47.includes('[NEXT_STEP_GUIDE'), 'Banner dedup must preserve asserted HUD, switch directive, and Next Step Guide');
    assert.ok(!cplanTxt47.includes('[BLUEPRINT_SIZE_WARN:'), `20KB SQLite blueprint (<64KB) must not trigger legacy 16KB BLUEPRINT_SIZE_WARN: ${cplanTxt47}`);

    // Also verify mode=patch_op directly on locked AWAITING_APPROVAL SQLite blueprint
    const patchOpLocked47 = srv47.handleToolCall('planning_cplan', {
      workspace_path: wsAgg47,
      feature: 'G47 Aggregated Reject',
      mode: 'patch_op',
      op_id: '1.1',
      spec: 'Updated locked op spec via patch_op',
      bypass_model_gate: true
    });
    assert.ok(!patchOpLocked47.isError && patchOpLocked47.content[0].text.includes('CCPLAN_PASSED'), `patch_op on locked AWAITING_APPROVAL SQLite plan must update and re-lock: ${patchOpLocked47.content[0].text}`);

    // (5) Clean wave-queue rollover resetting stale pass counts and pruning old W3..W6 rows
    fs.mkdirSync(path.join(wsRoll47, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wsRoll47, 'src', 'w.js'), 'const w = 1;\nmodule.exports = { w };\n', 'utf8');
    pgDb47.syncPlanToSqlite(wsRoll47, {
      active_feature: 'Old Multi-Wave',
      workflow_phase: 'XPLAN_PASSED',
      wave_program: {
        active_wave: 3,
        waves: [
          { wave_num: 1, label: 'Old W1', status: 'XPLAN_PASSED', remediation_pass_count: 13 },
          { wave_num: 2, label: 'Old W2', status: 'XPLAN_PASSED', remediation_pass_count: 8 },
          { wave_num: 3, label: 'Old W3', status: 'XPLAN_PASSED', remediation_pass_count: 6 }
        ]
      },
      plan: { plan_path: 'sqlite://plans.db', wave_num: 3, steps: ['Step 1: Old'] }
    }, { dbPath: tmpDb47 });
    const rollRes47 = srv47.handleToolCall('planning_cplan', {
      workspace_path: wsRoll47,
      feature: 'Fresh Sprint After Passed Waves',
      wave_num: 1,
      wave_queue: [
        { wave_num: 1, label: 'Fresh W1', status: 'ACTIVE' },
        { wave_num: 2, label: 'Fresh W2', status: 'PENDING' }
      ],
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Fresh step', verify: 'node --check src/w.js', contract: 'Clean wave' }],
      ir_ops: [{ step: 1, seq: '1.1', verb: 'EDIT', file: 'src/w.js', locator: 'const w = 1;', lines: 'L1-2', spec: 'Rollover check' }],
      blind_spots: ['BS_01: clean rollover'],
      bypass_model_gate: true
    });
    assert.ok(!rollRes47.isError, `Wave rollover cplan must succeed: ${rollRes47.content[0].text}`);
    const dbCheck47 = pgDb47.openPlansDb(tmpDb47, { readonly: true });
    const progRow47 = dbCheck47.prepare('SELECT program_id FROM programs WHERE LOWER(workspace_root) = LOWER(?)').get(path.resolve(wsRoll47).replace(/\\/g, '/'));
    const waveRows47 = dbCheck47.prepare('SELECT wave_num, status, remediation_pass_count FROM waves WHERE program_id = ? ORDER BY wave_num').all(progRow47.program_id);
    pgDb47.closePlansDb(dbCheck47);
    assert.strictEqual(waveRows47.length, 2, `Rollover must prune superseded W3 row (got ${JSON.stringify(waveRows47)})`);
    assert.strictEqual(waveRows47.every(r => Number(r.remediation_pass_count) === 0), true, `Rollover must reset remediation_pass_count to 0 (got ${JSON.stringify(waveRows47)})`);

    // (7) Same-tree HMAC receipt reuse in handleStepComplete without cmdDuplicatesVerify
    const verifyCmd47 = 'node --check src/w.js';
    const unlock47 = srv47.handleToolCall('planning_approve_execution', {
      workspace_path: wsRoll47,
      developer_confirmation: 'go 1',
      apply_compiled_patches: false,
      bypass_model_gate: true
    });
    assert.ok(!unlock47.isError, `Unlock failed: ${unlock47.content[0].text}`);
    fs.writeFileSync(path.join(wsRoll47, 'src', 'w.js'), 'const w = 2;\nmodule.exports = { w };\n', 'utf8');
    pgState47.invalidateTreeHashCache(wsRoll47);
    const currTree47 = pgState47.getSanitisedTreeHash(wsRoll47);
    const wsKey47 = path.resolve(wsRoll47).toLowerCase().replace(/\\/g, '/');
    const recTime47 = new Date().toISOString();
    const recSig47 = pgState47.computeReceiptSignature(wsKey47, currTree47, 'VERIFIED_PASS', 0, 1, 0, verifyCmd47, [], recTime47);
    const rStore47 = (prevReceipts47 && fs.existsSync(prevReceipts47)) ? (JSON.parse(fs.readFileSync(prevReceipts47, 'utf8')) || {}) : {};
    rStore47[wsKey47] = {
      status: 'VERIFIED_PASS',
      exit_code: 0,
      passed_count: 1,
      failed_count: 0,
      command: verifyCmd47,
      working_tree_hash: currTree47,
      receipt_sig: recSig47,
      timestamp: recTime47
    };
    fs.mkdirSync(path.dirname(prevReceipts47), { recursive: true });
    fs.writeFileSync(prevReceipts47, JSON.stringify(rStore47, null, 2), 'utf8');
    const stepReuse47 = srv47.handleToolCall('planning_step_complete', {
      workspace_path: wsRoll47,
      step_number: 1,
      step_summary: 'Verified receipt reuse on unchanged tree',
      auto_verify: true,
      verify_cmd: verifyCmd47,
      bypass_model_gate: true
    });
    assert.ok(!stepReuse47.isError && stepReuse47.content[0].text.includes('DEDUP_REUSED'), `Same-tree verified receipt must reuse cleanly with DEDUP_REUSED: ${stepReuse47.content[0].text}`);

    // (8) verify.js --gate <N> CLI filter test (invoking fast Gate 7 to avoid recursion)
    const gateCli47 = cp.spawnSync(process.execPath, [__filename, '--gate', '7'], {
      encoding: 'utf8',
      env: { ...process.env, PLANNING_GUARD_PLANS_DB: path.join(tmpBase47, 'cli_plans.db') }
    });
    assert.strictEqual(gateCli47.status, 0, `verify.js --gate 7 must exit 0 (stderr: ${gateCli47.stderr})`);
    assert.ok(gateCli47.stdout.includes('TOTAL GATES: 1 | PASSED: 1') && gateCli47.stdout.includes('[Gate 1] 1.7 CLI Flag Engine'), `--gate 7 must run exactly 1 gate (got: ${gateCli47.stdout})`);

    // (9) DEF-8c3edb6a: estimateSymbolEndLine tracks signature parenDepth, multi-line templates, and regex literals
    const pgDir47 = __dirname;
    const findSymLine47 = (fileName, fnName) => {
      const lns = fs.readFileSync(path.join(pgDir47, fileName), 'utf8').split(/\r?\n/);
      const idx = lns.findIndex(l => new RegExp(`^function\\s+${fnName}\\s*\\(`).test(l));
      return idx >= 0 ? idx + 1 : 1;
    };
    const cplanStart47 = findSymLine47('pg_handlers.js', 'handleCplan');
    const draftStart47 = findSymLine47('pg_db.js', 'savePlanDraftInSqlite');
    const realSymMd47 = pgCompiler47.compileIrOpsToAnirPlan({
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Large handler and db @sym spans', contract: 'Verify deep body lines pass', verify: 'node --check pg_handlers.js' }],
      ir_ops: [
        { step: 1, seq: '1.1', verb: 'EDIT', file: 'pg_handlers.js', locator: '@sym:handleCplan', lines: `L${cplanStart47 + 60}-${cplanStart47 + 150}`, spec: 'Patch deep inside handleCplan' },
        { step: 1, seq: '1.2', verb: 'EDIT', file: 'pg_db.js', locator: '@sym:savePlanDraftInSqlite', lines: `L${draftStart47 + 15}-${draftStart47 + 95}`, spec: 'Patch deep inside savePlanDraftInSqlite with opts = {}' }
      ]
    }, 'G47 Real Large @sym Spans', { workspace: pgDir47 });
    const verReal47 = pgVerifier47.verifyBlueprintDeterministic(realSymMd47, pgDir47);
    assert.strictEqual(verReal47.ok, true, `DEF-8c3edb6a: @sym:handleCplan and @sym:savePlanDraftInSqlite deep lines must pass: ${verReal47.blockers.join(' | ')}`);

    const trickyPad47 = Array.from({ length: 24 }, (_, idx) => `  const pad_${idx} = ${idx};`);
    const trickySrc47 = [
      'function trickyFn(a, opts = {}) {',
      '  const rx = /^[\'"`{}]+\\/test\\/[a/b]/g;',
      '  const tmpl = `line1',
      '    ${(() => { const x = { k: 1 }; return `${x.k}`; })()}',
      '    line3 with } and \'quotes\'`;',
      ...trickyPad47,
      '  return { rx, tmpl, pad_23 };',
      '}'
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(tmpWs47, 'src', 'tricky_mod.js'), trickySrc47, 'utf8');
    const trickyMd47 = pgCompiler47.compileIrOpsToAnirPlan({
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Tricky regex/template @sym span', contract: 'Verify deep line past opts={}, template, regex', verify: 'node --check src/tricky_mod.js' }],
      ir_ops: [{ step: 1, seq: '1.1', verb: 'EDIT', file: 'src/tricky_mod.js', locator: '@sym:trickyFn', lines: 'L28-31', spec: 'Edit end of trickyFn' }]
    }, 'G47 Tricky @sym Span', { workspace: tmpWs47 });
    const verTricky47 = pgVerifier47.verifyBlueprintDeterministic(trickyMd47, tmpWs47);
    assert.strictEqual(verTricky47.ok, true, `DEF-8c3edb6a: trickyFn deep body line must pass: ${verTricky47.blockers.join(' | ')}`);

    // (10) DEF-5a793b96: planning_get_status(register_waves, reset_waves: true) prunes superseded rows and resets pass counts
    fs.mkdirSync(path.join(wsStatusRoll47, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wsStatusRoll47, 'src', 's.js'), 'const s = 1;\n', 'utf8');
    pgDb47.syncWaveProgramToSqlite(wsStatusRoll47, {
      active_wave: 3,
      waves: [
        { wave_num: 1, label: 'Stale W1', status: 'XPLAN_PASSED', remediation_pass_count: 9, plan_nonce: 'stale_nonce_1' },
        { wave_num: 2, label: 'Stale W2', status: 'REMEDIATING', remediation_pass_count: 4, plan_nonce: 'stale_nonce_2' },
        { wave_num: 3, label: 'Stale W3', status: 'PENDING', remediation_pass_count: 2, plan_nonce: 'stale_nonce_3' }
      ]
    }, { dbPath: tmpDb47 });
    const regReset47 = srv47.handleToolCall('planning_get_status', {
      workspace_path: wsStatusRoll47,
      register_waves: [
        { wave_num: 1, label: 'Clean W1', status: 'ACTIVE' },
        { wave_num: 2, label: 'Clean W2', status: 'PENDING' }
      ],
      reset_waves: true
    });
    assert.ok(!regReset47.isError, `planning_get_status(register_waves, reset_waves:true) must succeed: ${regReset47.content[0].text}`);
    const dbStatusRoll47 = pgDb47.openPlansDb(tmpDb47, { readonly: true });
    const progStatus47 = dbStatusRoll47.prepare('SELECT program_id FROM programs WHERE LOWER(workspace_root) = LOWER(?)').get(path.resolve(wsStatusRoll47).replace(/\\/g, '/'));
    const waveStatusRows47 = dbStatusRoll47.prepare('SELECT wave_num, status, remediation_pass_count, plan_nonce FROM waves WHERE program_id = ? ORDER BY wave_num').all(progStatus47.program_id);
    pgDb47.closePlansDb(dbStatusRoll47);
    assert.strictEqual(waveStatusRows47.length, 2, `DEF-5a793b96: reset_waves=true must prune W3 (got ${JSON.stringify(waveStatusRows47)})`);
    assert.strictEqual(waveStatusRows47.every(r => Number(r.remediation_pass_count) === 0 && r.plan_nonce === null), true, `DEF-5a793b96: reset_waves=true must zero pass counts and clear stale nonces (got ${JSON.stringify(waveStatusRows47)})`);

    // (11) DEF-17855b23: SQLite-only same-tree HMAC receipt reuse emits DEDUP_REUSED from SQLite without RECEIPTS_FILE
    fs.mkdirSync(path.join(wsSqlReuse47, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wsSqlReuse47, 'src', 'r.js'), 'const r = 1;\nmodule.exports = { r };\n', 'utf8');
    const cplanSqlReuse47 = srv47.handleToolCall('planning_cplan', {
      workspace_path: wsSqlReuse47,
      feature: 'G47 SQLite Receipt Reuse',
      steps: [
        { step: 1, model: 'HYDROGEN_HIGH', title: 'Step 1 runs verify', verify: 'node --check src/r.js', contract: 'Generate SQLite receipt' },
        { step: 2, model: 'HYDROGEN_HIGH', title: 'Step 2 reuses SQLite receipt', verify: 'node --check src/r.js', contract: 'Reuse SQLite receipt on unchanged tree' }
      ],
      ir_ops: [
        { step: 1, seq: '1.1', verb: 'EDIT', file: 'src/r.js', locator: 'const r = 1;', lines: 'L1-2', spec: 'Update r for step 1' },
        { step: 2, seq: '2.1', verb: 'EDIT', file: 'src/r.js', locator: 'module.exports', lines: 'L1-2', spec: 'Check r for step 2' }
      ],
      blind_spots: ['BS_01: SQLite-only receipt reuse'],
      bypass_model_gate: true
    });
    assert.ok(!cplanSqlReuse47.isError, `cplan for SQLite receipt reuse failed: ${cplanSqlReuse47.content[0].text}`);
    const unlockSqlReuse47 = srv47.handleToolCall('planning_approve_execution', {
      workspace_path: wsSqlReuse47,
      developer_confirmation: 'go all',
      apply_compiled_patches: false,
      bypass_model_gate: true
    });
    assert.ok(!unlockSqlReuse47.isError, `unlock for SQLite receipt reuse failed: ${unlockSqlReuse47.content[0].text}`);
    fs.writeFileSync(path.join(wsSqlReuse47, 'src', 'r.js'), 'const r = 2;\nmodule.exports = { r };\n', 'utf8');
    pgState47.invalidateTreeHashCache(wsSqlReuse47);
    const step1Sql47 = srv47.handleToolCall('planning_step_complete', {
      workspace_path: wsSqlReuse47,
      step_number: 1,
      step_summary: 'Modified src/r.js and verified syntax',
      auto_verify: true,
      verify_cmd: 'node --check src/r.js',
      verify_tree_change: true,
      bypass_model_gate: true
    });
    assert.ok(!step1Sql47.isError && step1Sql47.content[0].text.includes('[VERIFY:PASS'), `Step 1 auto_verify must pass: ${step1Sql47.content[0].text}`);
    if (prevReceipts47 && fs.existsSync(prevReceipts47)) {
      const rCheck47 = JSON.parse(fs.readFileSync(prevReceipts47, 'utf8')) || {};
      assert.strictEqual(rCheck47[path.resolve(wsSqlReuse47).toLowerCase().replace(/\\/g, '/')], undefined, 'SQLite-only auto_verify must not rely on RECEIPTS_FILE');
    }
    const step2Sql47 = srv47.handleToolCall('planning_step_complete', {
      workspace_path: wsSqlReuse47,
      step_number: 2,
      step_summary: 'Verified same-tree SQLite receipt reuse',
      auto_verify: true,
      verify_cmd: 'node --check src/r.js',
      verify_tree_change: false,
      skip_delta_check: true,
      bypass_model_gate: true
    });
    assert.ok(!step2Sql47.isError && step2Sql47.content[0].text.includes('DEDUP_REUSED'), `DEF-17855b23: Step 2 must reuse SQLite receipt with DEDUP_REUSED: ${step2Sql47.content[0].text}`);

    // (12) DEF-74f4d317 + Option A Tier-2: eager planning_cplan omits op/ir_ops sub-schemas to prevent giant-JSON bloat while runtime patch_op handles args.op + alias replacement
    const cplanSchemaTool47 = (srv47.TOOLS || []).find(t => t && t.name === 'planning_cplan');
    const cplanProps47 = cplanSchemaTool47 && cplanSchemaTool47.inputSchema && cplanSchemaTool47.inputSchema.properties;
    assert.ok(cplanProps47 && cplanProps47.feature && cplanProps47.plan_path, 'Option A Tier-2: eager planning_cplan must expose feature and plan_path');
    assert.strictEqual(cplanProps47.op, undefined, 'Option A Tier-2: eager planning_cplan intentionally omits op sub-schema');
    assert.strictEqual(cplanProps47.ir_ops, undefined, 'Option A Tier-2: eager planning_cplan intentionally omits ir_ops sub-schema');

    fs.mkdirSync(path.join(wsPatchOp47, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wsPatchOp47, 'src', 'p.js'), 'const alpha = 1;\nmodule.exports = { alpha };\n', 'utf8');
    const draftStartOp47 = srv47.handleToolCall('planning_cplan', {
      workspace_path: wsPatchOp47,
      feature: 'G47 patch_op args.op',
      mode: 'draft_start',
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Draft op', verify: 'node --check src/p.js', contract: 'Alias replacement clean' }],
      ir_ops: [{ step: 1, seq: '1.1', verb: 'EDIT', file: 'src/p.js', anchor: 'BAD_ANCHOR_47', start_line: 1, end_line: 2, spec: 'Initial' }],
      blind_spots: ['BS_01: patch_op schema parity'],
      bypass_model_gate: true
    });
    assert.ok(!draftStartOp47.isError, `draft_start failed: ${draftStartOp47.content[0].text}`);
    const patchViaOp47 = srv47.handleToolCall('planning_cplan', {
      workspace_path: wsPatchOp47,
      feature: 'G47 patch_op args.op',
      mode: 'patch_op',
      op_id: '1.1',
      op: { locator: 'const alpha = 1;', lines: 'L1-2', spec: 'Updated via args.op without repeating file' },
      bypass_model_gate: true
    });
    assert.ok(!patchViaOp47.isError && patchViaOp47.content[0].text.includes('[SQLITE_DRAFT: PATCH_OP'), `DEF-74f4d317: mode=patch_op with args.op (anchor->locator, start_line->lines) must pass eager dry-run: ${patchViaOp47.content[0].text}`);
    const patchBackAlias47 = srv47.handleToolCall('planning_cplan', {
      workspace_path: wsPatchOp47,
      feature: 'G47 patch_op args.op',
      mode: 'patch_op',
      op_id: '1.1',
      op: { anchor: 'const alpha = 1;', start_line: 1, end_line: 2, spec: 'Switched back to anchor + start_line cleanly' },
      bypass_model_gate: true
    });
    assert.ok(!patchBackAlias47.isError && patchBackAlias47.content[0].text.includes('[SQLITE_DRAFT: PATCH_OP'), `DEF-74f4d317: replacing lines/locator with start_line/anchor must pass dry-run: ${patchBackAlias47.content[0].text}`);
    const commitOp47 = srv47.handleToolCall('planning_cplan', {
      workspace_path: wsPatchOp47,
      feature: 'G47 patch_op args.op',
      mode: 'draft_commit',
      bypass_model_gate: true
    });
    assert.ok(!commitOp47.isError && commitOp47.content[0].text.includes('CCPLAN_PASSED'), `draft_commit after args.op patches must pass: ${commitOp47.content[0].text}`);

    // (12b) DEF-42b59612: patch_op alias parity (snake_case start_line/end_line over camelCase startLine/endLine, expectedSha256 over sha, direct title field)
    const pSlice47 = fs.readFileSync(path.join(wsPatchOp47, 'src', 'p.js'), 'utf8').split(/\r?\n/).slice(0, 2).join('\n');
    const pSha47 = require('node:crypto').createHash('sha256').update(pSlice47, 'utf8').digest('hex');
    const draftAlias47 = srv47.handleToolCall('planning_cplan', {
      workspace_path: wsPatchOp47,
      feature: 'G47 patch_op alias parity',
      mode: 'draft_start',
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Draft alias op', verify: 'node --check src/p.js', contract: 'Alias persistence clean' }],
      ir_ops: [{ step: 1, seq: '1.1', verb: 'EDIT', file: 'src/p.js', anchor: 'const alpha = 1;', startLine: 99, endLine: 105, sha: '0000000000000000', spec: 'Initial' }],
      blind_spots: ['BS_01: alias parity'],
      bypass_model_gate: true
    });
    assert.ok(!draftAlias47.isError, `draftAlias47 failed: ${draftAlias47.content[0].text}`);
    const patchAlias47 = srv47.handleToolCall('planning_cplan', {
      workspace_path: wsPatchOp47,
      feature: 'G47 patch_op alias parity',
      mode: 'patch_op',
      op_id: '1.1',
      start_line: 1,
      end_line: 2,
      expectedSha256: pSha47,
      title: 'Direct title alias check',
      bypass_model_gate: true
    });
    assert.ok(!patchAlias47.isError && patchAlias47.content[0].text.includes('[SQLITE_DRAFT: PATCH_OP'), `DEF-42b59612: patch_op with start_line/end_line/expectedSha256/title must pass: ${patchAlias47.content[0].text}`);
    const loadedAliasDraft47 = pgDb47.loadPlanDraftFromSqlite(wsPatchOp47, { dbPath: tmpDb47 });
    const patchedOpRow47 = loadedAliasDraft47 && loadedAliasDraft47.draft && loadedAliasDraft47.draft.ir_ops && loadedAliasDraft47.draft.ir_ops[0];
    assert.ok(patchedOpRow47, 'DEF-42b59612: patched draft op must exist in SQLite');
    assert.strictEqual(patchedOpRow47.startLine, undefined, 'DEF-42b59612: startLine must be cleared when start_line is patched');
    assert.strictEqual(patchedOpRow47.endLine, undefined, 'DEF-42b59612: endLine must be cleared when end_line is patched');
    assert.strictEqual(patchedOpRow47.start_line, 1, 'DEF-42b59612: start_line must persist');
    assert.strictEqual(patchedOpRow47.end_line, 2, 'DEF-42b59612: end_line must persist');
    assert.strictEqual(patchedOpRow47.sha, undefined, 'DEF-42b59612: stale sha must be cleared when expectedSha256 is patched');
    assert.strictEqual(patchedOpRow47.expectedSha256, pSha47, 'DEF-42b59612: expectedSha256 must persist');
    assert.strictEqual(patchedOpRow47.title, 'Direct title alias check', 'DEF-42b59612: direct title field must persist');
    const commitAlias47 = srv47.handleToolCall('planning_cplan', {
      workspace_path: wsPatchOp47,
      feature: 'G47 patch_op alias parity',
      mode: 'draft_commit',
      bypass_model_gate: true
    });
    assert.ok(!commitAlias47.isError && commitAlias47.content[0].text.includes('CCPLAN_PASSED'), `DEF-42b59612: draft_commit after alias patch must pass: ${commitAlias47.content[0].text}`);

    // (12c) DEF-d3761365: draft_start with reset_waves=true preserved across draft_append and draft_commit
    fs.mkdirSync(path.join(wsResetDraft47, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wsResetDraft47, 'src', 'rw.js'), 'const rw = 1;\nmodule.exports = { rw };\n', 'utf8');
    const regOldWaves47 = srv47.handleToolCall('planning_get_status', {
      workspace_path: wsResetDraft47,
      register_waves: [
        { wave_num: 1, label: 'Old Active W1', status: 'ACTIVE', remediation_pass_count: 2 },
        { wave_num: 2, label: 'Old Pending W2', status: 'PENDING', remediation_pass_count: 1 }
      ]
    });
    assert.ok(!regOldWaves47.isError, `Seed wave queue failed: ${regOldWaves47.content[0].text}`);
    const draftResetStart47 = srv47.handleToolCall('planning_cplan', {
      workspace_path: wsResetDraft47,
      feature: 'G47 Reset Waves Draft Carry-Over',
      mode: 'draft_start',
      reset_waves: true,
      wave_num: 1,
      wave_queue: [{ wave_num: 1, label: 'Fresh Reset W1', status: 'ACTIVE' }],
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Reset wave step', verify: 'node --check src/rw.js', contract: 'Carry reset_waves to commit' }],
      blind_spots: ['BS_01: reset_waves draft propagation'],
      bypass_model_gate: true
    });
    assert.ok(!draftResetStart47.isError, `draftResetStart47 failed: ${draftResetStart47.content[0].text}`);
    const draftResetAppend47 = srv47.handleToolCall('planning_cplan', {
      workspace_path: wsResetDraft47,
      feature: 'G47 Reset Waves Draft Carry-Over',
      mode: 'draft_append',
      ir_ops: [{ step: 1, seq: '1.1', verb: 'EDIT', file: 'src/rw.js', locator: 'const rw = 1;', lines: 'L1-2', spec: 'Append op without repeating reset_waves' }],
      bypass_model_gate: true
    });
    assert.ok(!draftResetAppend47.isError, `draftResetAppend47 failed: ${draftResetAppend47.content[0].text}`);
    const draftResetCommit47 = srv47.handleToolCall('planning_cplan', {
      workspace_path: wsResetDraft47,
      feature: 'G47 Reset Waves Draft Carry-Over',
      mode: 'draft_commit',
      bypass_model_gate: true
    });
    assert.ok(!draftResetCommit47.isError && draftResetCommit47.content[0].text.includes('CCPLAN_PASSED'), `DEF-d3761365: draft_commit with inherited reset_waves must pass: ${draftResetCommit47.content[0].text}`);
    const dbResetCheck47 = pgDb47.openPlansDb(tmpDb47, { readonly: true });
    const resetProgRow47 = dbResetCheck47.prepare('SELECT program_id FROM programs WHERE LOWER(workspace_root) = LOWER(?)').get(path.resolve(wsResetDraft47).replace(/\\/g, '/'));
    const resetWaveRows47 = dbResetCheck47.prepare('SELECT wave_num, label, status, remediation_pass_count FROM waves WHERE program_id = ? ORDER BY wave_num').all(resetProgRow47.program_id);
    pgDb47.closePlansDb(dbResetCheck47);
    assert.strictEqual(resetWaveRows47.length, 1, `DEF-d3761365: reset_waves=true on draft_start must prune prior W2 across draft_commit (got ${JSON.stringify(resetWaveRows47)})`);
    assert.strictEqual(Number(resetWaveRows47[0].remediation_pass_count), 0, 'DEF-d3761365: reset_waves=true carry-over must reset remediation_pass_count to 0');

    // (13) DEF-3e411a30 & DEF-8a6f7687: benchmark_planning_guard.js handles Windows backslash --workspace, isolates non-planning output, and anchors isBlockedResult to first status line
    const bmCliPath47 = [
      path.resolve(__dirname, '..', '..', 'scripts', 'benchmark_planning_guard.js'),
      path.resolve(process.cwd(), 'scripts', 'benchmark_planning_guard.js')
    ].find(p => fs.existsSync(p));
    if (bmCliPath47) {
      const bmHome47 = path.join(tmpBase47, 'bm_home');
      const bmLogDir47 = path.join(bmHome47, '.gemini', 'antigravity', 'brain', 'bm_chat_1', '.system_generated', 'logs');
      fs.mkdirSync(bmLogDir47, { recursive: true });
      const bmTranscript47 = [
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-08T10:00:00Z', output_tokens: 100, tool_calls: [{ name: 'mcp_planning-guard_planning_cplan', args: JSON.stringify({ mode: 'draft_start', workspace_path: '"D:\\\\TestWs\\\\MyRepo"' }) }] }),
        JSON.stringify({ type: 'GENERIC', created_at: '2026-12-08T10:00:01Z', content: 'Created At: 2026-12-08T10:00:01Z\nCompleted At: 2026-12-08T10:00:01Z\n[SQLITE_DRAFT: STARTED]' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-08T10:00:10Z', output_tokens: 150, tool_calls: [{ name: 'mcp_planning-guard_planning_cplan', args: JSON.stringify({ mode: 'draft_commit', workspace_path: '"D:\\\\TestWs\\\\MyRepo"' }) }] }),
        JSON.stringify({ type: 'GENERIC', created_at: '2026-12-08T10:00:12Z', content: 'Created At: 2026-12-08T10:00:12Z\nCompleted At: 2026-12-08T10:00:12Z\n### [PLAN] CPLAN BLUEPRINT RECORDED' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-08T10:00:20Z', output_tokens: 80, tool_calls: [{ name: 'mcp_planning-guard_planning_approve_execution', args: JSON.stringify({ developer_confirmation: 'sprint', workspace_path: '"D:\\\\TestWs\\\\MyRepo"' }) }] }),
        JSON.stringify({ type: 'GENERIC', created_at: '2026-12-08T10:00:21Z', content: 'Created At: 2026-12-08T10:00:21Z\nCompleted At: 2026-12-08T10:00:21Z\n[OK] **EXECUTION GATE UNLOCKED**\n[OP_SPECS: OP_1.1:SPEC:Handle [BLOCKED] and BLOCKED_BY_DRY_RUN_VALIDATOR cleanly]' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-08T10:00:25Z', output_tokens: 90, tool_calls: [{ name: 'read_file', args: JSON.stringify({ Path: '"D:\\\\TestWs\\\\MyRepo\\\\verify.js"' }) }] }),
        JSON.stringify({ type: 'GENERIC', created_at: '2026-12-08T10:00:26Z', content: 'Created At: 2026-12-08T10:00:26Z\nCompleted At: 2026-12-08T10:00:26Z\n[OK] **Step 99 Completed**\n[BLOCKED] BLOCKED_BY_FAKE\n[XPLAN_PASSED]\nXPLAN_REMEDIATE' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-08T10:00:30Z', output_tokens: 70, tool_calls: [{ name: 'mcp_planning-guard_planning_step_complete', args: JSON.stringify({ step_number: 1, workspace_path: '"D:\\\\TestWs\\\\MyRepo"' }) }] }),
        JSON.stringify({ type: 'GENERIC', created_at: '2026-12-08T10:00:31Z', content: 'Created At: 2026-12-08T10:00:31Z\nCompleted At: 2026-12-08T10:00:31Z\n[OK] **Step 1 Completed**\n[NEXT_STEP_CONTEXT]\n[OP_SPECS: OP_2.1:SPEC:Body mentions [BLOCKED] and BLOCKED_BY_DETERMINISTIC_VERIFIER]' })
      ].join('\n') + '\n';
      fs.writeFileSync(path.join(bmLogDir47, 'transcript.jsonl'), bmTranscript47, 'utf8');
      const bmRun47 = cp.spawnSync(process.execPath, [bmCliPath47, '--workspace', 'D:\\TestWs\\MyRepo', '--json'], {
        encoding: 'utf8',
        env: { ...process.env, USERPROFILE: bmHome47, HOME: bmHome47 }
      });
      assert.strictEqual(bmRun47.status, 0, `benchmark_planning_guard.js failed (stderr: ${bmRun47.stderr})`);
      const bmJson47 = JSON.parse(bmRun47.stdout);
      assert.strictEqual(bmJson47.matchedChats, 1, `DEF-3e411a30: Windows backslash --workspace must match 1 chat (got ${bmRun47.stdout})`);
      assert.strictEqual(bmJson47.cohorts.sqlite.avgRetryOutTokens, 0, 'DEF-3e411a30: clean draft_start/draft_commit must report 0 retry tokens');
      assert.strictEqual(bmJson47.cohorts.sqlite.stepsCompleted, 1, 'DEF-3e411a30: read_file output must not inflate stepsCompleted');
      assert.strictEqual(bmJson47.cohorts.sqlite.stepCompleteRejectRatePct, 0, 'DEF-8a6f7687: embedded [BLOCKED] / BLOCKED_BY_ in [OK] body must produce 0 false rejects');
      assert.strictEqual(bmJson47.cohorts.sqlite.xplanCount, 0, 'DEF-3e411a30: read_file output must not inflate xplanCount');
      assert.ok(bmJson47.cohorts.sqlite.avgSecPerStep !== null && Number.isFinite(bmJson47.cohorts.sqlite.avgSecPerStep), `DEF-8a6f7687: embedded BLOCKED_BY_ in [OK] unlock/step_complete must preserve non-null avgSecPerStep (got ${JSON.stringify(bmJson47.cohorts.sqlite)})`);

      const bmErrHome47 = path.join(tmpBase47, 'bm_err_home');
      const bmErrLogDir47 = path.join(bmErrHome47, '.gemini', 'antigravity', 'brain', 'bm_chat_2', '.system_generated', 'logs');
      fs.mkdirSync(bmErrLogDir47, { recursive: true });
      const bmErrTranscript47 = [
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-08T11:00:00Z', output_tokens: 100, tool_calls: [{ name: 'mcp_planning-guard_planning_cplan', args: JSON.stringify({ mode: 'draft_start', workspace_path: '"D:\\\\TestWs\\\\MyRepo"' }) }] }),
        JSON.stringify({ type: 'GENERIC', created_at: '2026-12-08T11:00:01Z', content: 'Created At: 2026-12-08T11:00:01Z\nCompleted At: 2026-12-08T11:00:01Z\nEncountered error in step execution: [BLOCKED] **BLOCKED_BY_DRY_RUN_VALIDATOR**' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-08T11:00:10Z', output_tokens: 150, tool_calls: [{ name: 'mcp_planning-guard_planning_cplan', args: JSON.stringify({ mode: 'draft_commit', workspace_path: '"D:\\\\TestWs\\\\MyRepo"' }) }] }),
        JSON.stringify({ type: 'GENERIC', created_at: '2026-12-08T11:00:12Z', content: 'Created At: 2026-12-08T11:00:12Z\nCompleted At: 2026-12-08T11:00:12Z\n### [PLAN] CPLAN BLUEPRINT RECORDED' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-08T11:00:20Z', output_tokens: 80, tool_calls: [{ name: 'mcp_planning-guard_planning_approve_execution', args: JSON.stringify({ developer_confirmation: 'sprint', workspace_path: '"D:\\\\TestWs\\\\MyRepo"' }) }] }),
        JSON.stringify({ type: 'GENERIC', created_at: '2026-12-08T11:00:21Z', content: 'Created At: 2026-12-08T11:00:21Z\nCompleted At: 2026-12-08T11:00:21Z\n[OK] **EXECUTION GATE UNLOCKED**' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-08T11:00:25Z', output_tokens: 70, tool_calls: [{ name: 'mcp_planning-guard_planning_step_complete', args: JSON.stringify({ step_number: 1, workspace_path: '"D:\\\\TestWs\\\\MyRepo"' }) }] }),
        JSON.stringify({ type: 'GENERIC', created_at: '2026-12-08T11:00:26Z', content: 'Created At: 2026-12-08T11:00:26Z\nCompleted At: 2026-12-08T11:00:26Z\nEncountered error in step execution: [BLOCKED] **BLOCKED_BY_VERIFICATION_FAILURE**' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: '2026-12-08T11:00:35Z', output_tokens: 70, tool_calls: [{ name: 'mcp_planning-guard_planning_step_complete', args: JSON.stringify({ step_number: 1, workspace_path: '"D:\\\\TestWs\\\\MyRepo"' }) }] }),
        JSON.stringify({ type: 'GENERIC', created_at: '2026-12-08T11:00:36Z', content: 'Created At: 2026-12-08T11:00:36Z\nCompleted At: 2026-12-08T11:00:36Z\n[OK] **Step 1 Completed**' })
      ].join('\n') + '\n';
      fs.writeFileSync(path.join(bmErrLogDir47, 'transcript.jsonl'), bmErrTranscript47, 'utf8');
      const bmErrRun47 = cp.spawnSync(process.execPath, [bmCliPath47, '--workspace', 'D:\\TestWs\\MyRepo', '--json'], {
        encoding: 'utf8',
        env: { ...process.env, USERPROFILE: bmErrHome47, HOME: bmErrHome47 }
      });
      assert.strictEqual(bmErrRun47.status, 0, `benchmark_planning_guard.js error-prefix run failed (stderr: ${bmErrRun47.stderr})`);
      const bmErrJson47 = JSON.parse(bmErrRun47.stdout);
      assert.strictEqual(bmErrJson47.cohorts.sqlite.avgRetryOutTokens, 150, 'DEF-8a6f7687: real Encountered error in step execution: [BLOCKED] on cplan must record retry tokens');
      assert.strictEqual(bmErrJson47.cohorts.sqlite.stepCompleteRejectRatePct, 50, 'DEF-8a6f7687: real Encountered error in step execution: [BLOCKED] on step_complete must increment rejects');
    }

    const g47Elapsed = Date.now() - g47Start;
    results.push({ name: g47Name, status: 'PASSED', elapsed: g47Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g47Name}... PASSED [OK] (${g47Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g47Elapsed = Date.now() - g47Start;
    results.push({ name: g47Name, status: 'FAILED', elapsed: g47Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g47Name}... FAILED [ERR] (${g47Elapsed}ms): ${err.message}`);
  } finally {
    try { pgDb47.closeAllPlansDbs(); } catch (cErr47) { void cErr47; }
    if (prevPlansDb47 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDb47;
    if (prevSqliteOnly47 === undefined) delete process.env.PLANNING_GUARD_SQLITE_ONLY;
    else process.env.PLANNING_GUARD_SQLITE_ONLY = prevSqliteOnly47;
    try {
      if (prevReceipts47 && fs.existsSync(prevReceipts47)) {
        const rs = JSON.parse(fs.readFileSync(prevReceipts47, 'utf8')) || {};
        delete rs[path.resolve(wsRoll47).toLowerCase().replace(/\\/g, '/')];
        delete rs[path.resolve(wsSqlReuse47).toLowerCase().replace(/\\/g, '/')];
        fs.writeFileSync(prevReceipts47, JSON.stringify(rs, null, 2), 'utf8');
      }
    } catch (recErr47) { void recErr47; }
    for (const wDir of [tmpWs47, wsAgg47, wsRoll47, wsStatusRoll47, wsSqlReuse47, wsPatchOp47, wsResetDraft47]) {
      try { pgState47.invalidateTreeHashCache(wDir); } catch (invErr47) { void invErr47; }
      try { srv47.clearWorkspaceBackups(wDir); } catch (bkErr47) { void bkErr47; }
      try {
        const sf = pgState47.resolveWorkspaceStateFile(wDir).filePath;
        pgState47.workspaceCache.delete(sf);
        if (fs.existsSync(sf)) fs.unlinkSync(sf);
      } catch (sfErr47) { void sfErr47; }
      try {
        const mf = srv47.getSprintManifestPath(wDir);
        if (mf && fs.existsSync(mf)) fs.unlinkSync(mf);
      } catch (mfErr47) { void mfErr47; }
    }
    try { if (fs.existsSync(tmpBase47)) fs.rmSync(tmpBase47, { recursive: true, force: true }); } catch (rmErr47) { void rmErr47; }
  }
  }

  // Gate 48: 1.48 Sprint 2 Stage 2 Execution Acceleration & High-Signal Diagnostics
  if (shouldRunGate('1.48')) {
  total++;
  const g48Start = Date.now();
  const g48Name = '1.48 Sprint 2 Stage 2 Execution Acceleration & High-Signal Diagnostics';
  const os48 = require('node:os');
  const srv48 = require(SERVER_PATH);
  const pgState48 = require(path.join(__dirname, 'pg_state.js'));
  const pgCompiler48 = require(path.join(__dirname, 'pg_compiler.js'));
  const pgHandlers48 = require(path.join(__dirname, 'pg_handlers.js'));
  const pgDb48 = require(path.join(__dirname, 'pg_db.js'));
  const tmpBase48 = fs.mkdtempSync(path.join(os48.tmpdir(), 'pg_g48_'));
  const tmpDb48 = path.join(tmpBase48, 'plans48.db');
  const tmpWs48 = path.join(tmpBase48, 'ws48');
  const wsBatch48 = path.join(tmpBase48, 'ws48_batch');
  const prevPlansDb48 = process.env.PLANNING_GUARD_PLANS_DB;
  const prevSqliteOnly48 = process.env.PLANNING_GUARD_SQLITE_ONLY;
  const prevReceipts48 = srv48.RECEIPTS_FILE;
  process.env.PLANNING_GUARD_PLANS_DB = tmpDb48;
  process.env.PLANNING_GUARD_SQLITE_ONLY = '1';
  try {
    fs.mkdirSync(path.join(tmpWs48, 'src'), { recursive: true });

    // (1) preLoadDiskTargets: 7KB/60L budget, dynamic banner, wider non-symbol radius, OP line-range fallback, sentSliceHashes & opt-out
    const rangeLines48 = Array.from({ length: 60 }, (_, idx) => `const line_${idx + 1} = ${idx + 1};`).join('\n') + '\n';
    fs.writeFileSync(path.join(tmpWs48, 'src', 'range_only.js'), rangeLines48, 'utf8');
    fs.writeFileSync(path.join(tmpWs48, 'src', 'single_line.js'), rangeLines48, 'utf8');
    const mixedLines48 = [
      'function anchorFn() {',
      '  const a = 1;',
      '  return a;',
      '}',
      ...Array.from({ length: 45 }, (_, idx) => `const pad_${idx + 5} = ${idx + 5};`)
    ].join('\n') + '\n';
    fs.writeFileSync(path.join(tmpWs48, 'src', 'anchor_cov.js'), mixedLines48, 'utf8');

    const hashes48 = new Set();
    const opsFallback48 = [
      '[OP_1.1:EDIT:src/range_only.js:#L20-24]',
      '[OP_1.2:EDIT:src/single_line.js:#L15]',
      '[OP_1.3:EDIT:src/anchor_cov.js:#L2-3]',
      '[ANCHOR: src/anchor_cov.js | "@sym:anchorFn"]',
      '[OP_1.4:EDIT:src/anchor_cov.js:#L40-44]'
    ];
    const sliceOut1 = pgCompiler48.preLoadDiskTargets(opsFallback48, tmpWs48, 'hydrogen', { sentSliceHashes: hashes48 });
    assert.ok(sliceOut1.includes('[NEXT_STEP_CONTEXT | MAX<=7.0KB | <=60L/OP]'), `Expected dynamic 7.0KB/60L banner (got: ${sliceOut1.slice(0, 200)})`);
    assert.ok(sliceOut1.includes('[TARGET_SLICE: src/range_only.js #L14-L30]'), `Expected +/-6 fallback #L14-L30 (got: ${sliceOut1})`);
    assert.ok(sliceOut1.includes('[TARGET_SLICE: src/single_line.js #L9-L21]'), `Expected single-line fallback #L9-L21 (got: ${sliceOut1})`);
    assert.ok(sliceOut1.includes('[TARGET_SLICE: src/anchor_cov.js #L1-L4 | @sym:anchorFn]'), 'Anchor slice must hydrate');
    assert.ok(sliceOut1.includes('[TARGET_SLICE: src/anchor_cov.js #L34-L50]'), `Disjoint OP fallback in same file must still hydrate (got: ${sliceOut1})`);
    assert.strictEqual((sliceOut1.match(/\[TARGET_SLICE: src\/anchor_cov\.js/g) || []).length, 2, 'Anchor-covered OP_1.3 must not duplicate #L1-L4');

    const wideRadiusOut48 = pgCompiler48.preLoadDiskTargets(['[ANCHOR: src/range_only.js | "const line_25 = 25;"]'], tmpWs48, 'hydrogen');
    assert.ok(wideRadiusOut48.includes('[TARGET_SLICE: src/range_only.js #L19-L39]'), `Standard non-symbol radius must be -6..+14 (#L19-L39, got: ${wideRadiusOut48})`);
    const flashRadiusOut48 = pgCompiler48.preLoadDiskTargets(['[ANCHOR: src/range_only.js | "const line_25 = 25;"]'], tmpWs48, 'flash_handoff');
    assert.ok(flashRadiusOut48.includes('[TARGET_SLICE: src/range_only.js #L22-L31]'), `flash_handoff non-symbol radius must be -3..+6 (#L22-L31, got: ${flashRadiusOut48})`);

    const sliceOut2 = pgCompiler48.preLoadDiskTargets(opsFallback48, tmpWs48, 'hydrogen', { sentSliceHashes: hashes48 });
    assert.ok(sliceOut2.includes('[SLICE_CACHED: src/range_only.js #L14-L30'), 'Second call must deduplicate via sentSliceHashes');
    assert.strictEqual(pgCompiler48.preLoadDiskTargets(opsFallback48, tmpWs48, 'hydrogen', { includeNextContext: false }), '', 'includeNextContext=false must return empty string');

    const bigLines48 = Array.from({ length: 120 }, (_, idx) => `const big_${idx + 1} = "${'x'.repeat(100)}_${idx + 1}";`).join('\n') + '\n';
    fs.writeFileSync(path.join(tmpWs48, 'src', 'big_budget.js'), bigLines48, 'utf8');
    const midBudgetOut48 = pgCompiler48.preLoadDiskTargets([
      '[OP_1.1:EDIT:src/big_budget.js:#L10-50]'
    ], tmpWs48, 'hydrogen');
    assert.ok(Buffer.byteLength(midBudgetOut48, 'utf8') > 3584 && !midBudgetOut48.includes('[TARGET_SLICES_TRUNCATED:'), '5KB slice must fit inside raised 7KB budget without truncation');
    const overBudgetOut48 = pgCompiler48.preLoadDiskTargets([
      '[OP_1.1:EDIT:src/big_budget.js:#L10-50]',
      '[OP_1.2:EDIT:src/big_budget.js:#L70-110]'
    ], tmpWs48, 'hydrogen');
    assert.ok(overBudgetOut48.includes('[TARGET_SLICES_TRUNCATED: <= 7.0 KB budget reached]'), 'Slices > 7KB must truncate cleanly at 7.0 KB ceiling');

    // (2) evaluateStepHygieneChecks pinpoint L<line>:<col> U+XXXX diagnostics for !EMDASH and !NONASCII
    const emTxt48 = [
      'const clean = 1;',
      'const a1 = "foo \u2014 bar";',
      'const a2 = "\u2014 \u2014 \u2014";',
      'const a3 = "\u2014 \u2014 \u2014";'
    ].join('\r\n') + '\r\n';
    fs.writeFileSync(path.join(tmpWs48, 'src', 'hyg_em.js'), emTxt48, 'utf8');
    fs.writeFileSync(path.join(tmpWs48, 'src', 'hyg_na.js'), 'const ok = 1;\nconst bad = "caf\u00E9";\n', 'utf8');
    const directPos48 = pgCompiler48.findOffendingCharPositions(emTxt48, ch => ch === '\u2014', 5);
    assert.strictEqual(directPos48.total, 7, 'findOffendingCharPositions must count all 7 em-dashes across CRLF lines');
    assert.strictEqual(directPos48.hits.length, 5, 'findOffendingCharPositions must cap hits at maxHits=5');
    assert.strictEqual(directPos48.hits[0].line, 2);
    assert.strictEqual(directPos48.hits[0].col, 17);
    const hygRes48 = pgCompiler48.evaluateStepHygieneChecks([
      { stepNum: 1, file: 'src/hyg_em.js', noEmdash: true },
      { stepNum: 1, file: 'src/hyg_na.js', noNonAscii: true }
    ], tmpWs48);
    assert.strictEqual(hygRes48.ok, false);
    const emFail48 = hygRes48.failures.find(f => f.includes('hyg_em.js')) || '';
    const naFail48 = hygRes48.failures.find(f => f.includes('hyg_na.js')) || '';
    assert.ok(emFail48.includes('forbidden U+2014 em-dash detected (!EMDASH)') && emFail48.includes('L2:17 (U+2014') && emFail48.includes('7 total'), `Unexpected !EMDASH diagnostic: ${emFail48}`);
    assert.ok(naFail48.includes('forbidden non-ASCII character (byte > 127) detected (!NONASCII)') && naFail48.includes('L2:17 (U+00E9'), `Unexpected !NONASCII diagnostic: ${naFail48}`);
    assert.strictEqual(/[^\x00-\x7F]/.test(emFail48) || /[^\x00-\x7F]/.test(naFail48), false, 'Hygiene diagnostics snippets must remain pure 7-bit ASCII');

    // (3) checkStepScopeBoundaryFence plan-wide checksums.json companion inheritance + align_fleet_versions --refresh-checksums
    fs.mkdirSync(path.join(tmpWs48, 'mcps', 'pkg-a'), { recursive: true });
    fs.mkdirSync(path.join(tmpWs48, 'mcps', 'pkg-b'), { recursive: true });
    fs.mkdirSync(path.join(tmpWs48, 'docs'), { recursive: true });
    const pkgAMod48 = path.join(tmpWs48, 'mcps', 'pkg-a', 'mod.js');
    const pkgAOther48 = path.join(tmpWs48, 'mcps', 'pkg-a', 'other.js');
    const pkgACheck48 = path.join(tmpWs48, 'mcps', 'pkg-a', 'checksums.json');
    const pkgBCheck48 = path.join(tmpWs48, 'mcps', 'pkg-b', 'checksums.json');
    const doc48 = path.join(tmpWs48, 'docs', 'README.md');
    fs.writeFileSync(pkgAMod48, 'const a = 1;\n', 'utf8');
    fs.writeFileSync(pkgAOther48, 'const o = 1;\n', 'utf8');
    fs.writeFileSync(pkgACheck48, '{"mod.js":"1"}\n', 'utf8');
    fs.writeFileSync(pkgBCheck48, '{"b.js":"1"}\n', 'utf8');
    fs.writeFileSync(doc48, '# Doc\n', 'utf8');
    const snapStart48 = pgState48.snapshotWorkspaceCodeStatus(tmpWs48);
    const planOps48 = {
      1: ['[OP_1.1:EDIT:mcps/pkg-a/mod.js]'],
      2: ['[OP_2.1:EDIT:docs/README.md]'],
      3: ['[OP_3.1:EDIT:mcps/pkg-b/mod.js]']
    };
    fs.writeFileSync(pkgACheck48, '{"mod.js":"2"}\n', 'utf8');
    const fenceInheritOk48 = pgState48.checkStepScopeBoundaryFence(tmpWs48, 2, snapStart48, planOps48[2], [], {}, null, [], planOps48);
    assert.strictEqual(fenceInheritOk48.ok, true, `Step 2 must inherit Step 1 pkg-a checksums.json companion (offenders: ${fenceInheritOk48.offenders.join(', ')})`);

    fs.writeFileSync(pkgBCheck48, '{"b.js":"2"}\n', 'utf8');
    const fenceFutureBlocked48 = pgState48.checkStepScopeBoundaryFence(tmpWs48, 2, snapStart48, planOps48[2], [], {}, null, [], planOps48);
    assert.strictEqual(fenceFutureBlocked48.ok, false);
    assert.ok(fenceFutureBlocked48.offenders.includes('mcps/pkg-b/checksums.json'), 'Untargeted/future pkg-b checksums.json must remain blocked without align_fleet_versions --refresh-checksums');

    const fenceAlignOk48 = pgState48.checkStepScopeBoundaryFence(
      tmpWs48,
      2,
      snapStart48,
      planOps48[2],
      [],
      {},
      null,
      [{ id: '1', cmd: 'node scripts/align_fleet_versions.js --refresh-checksums' }],
      planOps48
    );
    assert.strictEqual(fenceAlignOk48.ok, true, `align_fleet_versions --refresh-checksums must whitelist mcps/*/checksums.json (offenders: ${fenceAlignOk48.offenders.join(', ')})`);

    fs.writeFileSync(pkgAOther48, 'const o = 2;\n', 'utf8');
    const fenceCodeBlocked48 = pgState48.checkStepScopeBoundaryFence(
      tmpWs48,
      2,
      snapStart48,
      planOps48[2],
      [],
      {},
      null,
      [{ id: '1', cmd: 'node scripts/align_fleet_versions.js --refresh-checksums' }],
      planOps48
    );
    assert.strictEqual(fenceCodeBlocked48.ok, false);
    assert.ok(fenceCodeBlocked48.offenders.includes('mcps/pkg-a/other.js'), 'Code-file scope fence must stay strict even when checksums companions are whitelisted');

    // (4) formatAutoVerifyFailureDiagnostic: startup noise filtering, AssertionError/SyntaxError retention & tail fallback
    const noise48 = Array.from({ length: 65 }, (_, i) => `[Gate ${i + 1}] startup check passed ok ${'x'.repeat(30)}`).join('\n');
    const buriedDiag48 = pgHandlers48.formatAutoVerifyFailureDiagnostic({
      stdout: `${noise48}\nrunning assertions...\n[FAIL] gate mismatch`,
      stderr: 'AssertionError [ERR_ASSERTION]: Expected 1 to equal 2\nExpected: 1\nActual: 2\n    at Object.<anonymous> (test.js:12:5)'
    }, 1200);
    assert.ok(buriedDiag48.length <= 1200, 'Diagnostic must stay within maxChars=1200');
    assert.ok(!buriedDiag48.includes('[Gate 1] startup check passed'), 'Top startup noise must be stripped');
    assert.ok(buriedDiag48.includes('AssertionError') && buriedDiag48.includes('Expected: 1') && buriedDiag48.includes('Actual: 2'), `Buried AssertionError details must be surfaced (got: ${buriedDiag48})`);

    const synDiag48 = pgHandlers48.formatAutoVerifyFailureDiagnostic({
      stdout: '',
      stderr: 'file.js:4\nconst x = ;\n          ^\nSyntaxError: Unexpected token \';\''
    }, 1200);
    assert.ok(synDiag48.includes('SyntaxError: Unexpected token'), 'SyntaxError must be retained');

    const noSigDiag48 = pgHandlers48.formatAutoVerifyFailureDiagnostic({
      stdout: `${noise48}\nfinal custom crash sentinel at line 999`,
      stderr: ''
    }, 200);
    assert.ok(noSigDiag48.length <= 200 && noSigDiag48.includes('final custom crash sentinel at line 999') && !noSigDiag48.includes('[Gate 1] startup'), `Tail fallback must keep end of output (got: ${noSigDiag48})`);

    // (5) BATCH_EXECUTION handleStepComplete STEP_MICRO + TARGET_SLICE next-step handoff & handleGetStep include_slices opt-in
    fs.mkdirSync(path.join(wsBatch48, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wsBatch48, 'src', 's1.js'), 'const s1 = 1;\nmodule.exports = { s1 };\n', 'utf8');
    fs.writeFileSync(path.join(wsBatch48, 'src', 's2.js'), 'function nextStepTarget(x) {\n  return x + 1;\n}\nmodule.exports = { nextStepTarget };\n', 'utf8');
    const cplan48 = srv48.handleToolCall('planning_cplan', {
      workspace_path: wsBatch48,
      feature: 'Gate 48 Batch Handoff',
      bypass_model_gate: true,
      skip_preflight_audit: true,
      steps: [
        { step: 1, model: 'HYDROGEN_HIGH', title: 'Edit s1', contract: 's1 returns 2', verify: 'node --check src/s1.js' },
        { step: 2, model: 'HYDROGEN_HIGH', title: 'Edit s2', contract: 's2 returns x+2', verify: 'node --check src/s2.js' }
      ],
      ir_ops: [
        { step: 1, seq: '1.1', verb: 'EDIT', file: 'src/s1.js', locator: 'const s1 = 1;', lines: 'L1-2', spec: 'Update s1 constant' },
        { step: 2, seq: '2.1', verb: 'EDIT', file: 'src/s2.js', locator: '@sym:nextStepTarget', lines: 'L1-3', spec: 'Update nextStepTarget body' }
      ]
    });
    assert.ok(!cplan48.isError, `cplan failed: ${cplan48.content[0].text}`);
    const unlock48 = srv48.handleToolCall('planning_approve_execution', {
      workspace_path: wsBatch48,
      developer_confirmation: 'sprint',
      apply_compiled_patches: false,
      bypass_model_gate: true
    });
    assert.ok(!unlock48.isError, `unlock failed: ${unlock48.content[0].text}`);

    const getStepDefault48 = srv48.handleToolCall('planning_get_step', { workspace_path: wsBatch48, step_number: 2 });
    assert.ok(!getStepDefault48.isError, 'planning_get_step default failed');
    const defaultTxt48 = getStepDefault48.content[0].text;
    assert.ok(defaultTxt48.length < 1024 && !defaultTxt48.includes('[TARGET_SLICE:'), `Default planning_get_step must stay <1KB without slices (len=${defaultTxt48.length}): ${defaultTxt48}`);

    const getStepSlices48 = srv48.handleToolCall('planning_get_step', { workspace_path: wsBatch48, step_number: 2, include_slices: true });
    assert.ok(!getStepSlices48.isError, 'planning_get_step include_slices failed');
    const sliceTxt48 = getStepSlices48.content[0].text;
    assert.ok(sliceTxt48.includes('[TARGET_SLICE: src/s2.js #L1-L3 | @sym:nextStepTarget]') && sliceTxt48.includes('function nextStepTarget(x)'), `include_slices=true must hydrate TARGET_SLICE (got: ${sliceTxt48})`);

    fs.writeFileSync(path.join(wsBatch48, 'src', 's1.js'), 'const s1 = 2;\nmodule.exports = { s1 };\n', 'utf8');
    const step1Done48 = srv48.handleToolCall('planning_step_complete', {
      workspace_path: wsBatch48,
      step_number: 1,
      step_summary: 'Completed s1 edit for Gate 48 batch handoff check',
      auto_verify: true,
      verify_cmd: 'node --check src/s1.js',
      bypass_model_gate: true
    });
    assert.ok(!step1Done48.isError, `step 1 complete failed: ${step1Done48.content[0].text}`);
    const handoffTxt48 = step1Done48.content[0].text;
    assert.ok(handoffTxt48.includes('[LOOP] Continuing BATCH_EXECUTION mode.'), 'Must continue BATCH_EXECUTION');
    assert.ok(handoffTxt48.includes('[STEP_MICRO S2 |'), `BATCH_EXECUTION handoff must embed [STEP_MICRO S2 (got: ${handoffTxt48})`);
    assert.ok(handoffTxt48.includes('[OP_SPECS: OP_2.1:EDIT:src/s2.js#L1-3'), `BATCH_EXECUTION handoff must embed Step 2 OP_SPECS (got: ${handoffTxt48})`);
    assert.ok(handoffTxt48.includes('[TARGET_SLICE: src/s2.js #L1-L3 | @sym:nextStepTarget]'), `BATCH_EXECUTION handoff must embed Step 2 TARGET_SLICE (got: ${handoffTxt48})`);

    // (6) Remediation coverage: leading newline i===0 boundary, cold SQLite micro.ops slice synthesis & sqliteNonceMismatch guard
    const leadingNl48 = pgCompiler48.findOffendingCharPositions('\nabc', ch => ch === '\n', 5);
    assert.strictEqual(leadingNl48.total, 1, `Expected 1 leading newline hit (got: ${leadingNl48.total})`);
    assert.strictEqual(leadingNl48.hits.length, 1, 'Expected 1 recorded hit for leading newline');
    assert.strictEqual(leadingNl48.hits[0].line, 1, 'Leading newline at i===0 must report line 1');
    assert.strictEqual(leadingNl48.hits[0].col, 1, 'Leading newline at i===0 must report col 1');
    assert.ok(leadingNl48.hits[0].label.startsWith('L1:1 '), `Leading newline label must start with L1:1 (got: ${leadingNl48.hits[0].label})`);

    const batchEntry48 = pgState48.getWorkspaceEntry(wsBatch48);
    const savedOps48 = batchEntry48.state.plan.anir_ops_by_step;
    const savedPlanNonce48 = batchEntry48.state.plan_nonce;
    const savedInnerNonce48 = batchEntry48.state.plan.plan_nonce;
    try {
      // (6b) Cold SQLite micro.ops slice synthesis when state.plan.anir_ops_by_step is empty
      batchEntry48.state.plan.anir_ops_by_step = {};
      const coldSlicesRes48 = srv48.handleToolCall('planning_get_step', { workspace_path: wsBatch48, step_number: 2, include_slices: true });
      assert.ok(!coldSlicesRes48.isError, `cold SQLite micro.ops include_slices failed: ${coldSlicesRes48.content[0].text}`);
      const coldSlicesTxt48 = coldSlicesRes48.content[0].text;
      assert.ok(
        coldSlicesTxt48.includes('[TARGET_SLICE: src/s2.js #L1-L3 | @sym:nextStepTarget]') && coldSlicesTxt48.includes('function nextStepTarget(x)'),
        `cold SQLite micro.ops must synthesise TARGET_SLICE when state.plan.anir_ops_by_step is empty (got: ${coldSlicesTxt48})`
      );

      // (6c) sqliteNonceMismatch must suppress TARGET_SLICE even with include_slices=true and populated state ops
      batchEntry48.state.plan.anir_ops_by_step = savedOps48;
      batchEntry48.state.plan_nonce = 'stale0000nonce48';
      batchEntry48.state.plan.plan_nonce = 'stale0000nonce48';
      const mismatchRes48 = srv48.handleToolCall('planning_get_step', { workspace_path: wsBatch48, step_number: 2, include_slices: true });
      assert.ok(!mismatchRes48.isError, `sqliteNonceMismatch planning_get_step failed: ${mismatchRes48.content[0].text}`);
      const mismatchTxt48 = mismatchRes48.content[0].text;
      assert.ok(mismatchTxt48.includes('[SQLITE_SYNC_STALE:'), `sqliteNonceMismatch must emit SQLITE_SYNC_STALE banner (got: ${mismatchTxt48})`);
      assert.ok(!mismatchTxt48.includes('[TARGET_SLICE:'), `sqliteNonceMismatch must suppress TARGET_SLICE (got: ${mismatchTxt48})`);
    } finally {
      batchEntry48.state.plan.anir_ops_by_step = savedOps48;
      batchEntry48.state.plan_nonce = savedPlanNonce48;
      batchEntry48.state.plan.plan_nonce = savedInnerNonce48;
    }

    const g48Elapsed = Date.now() - g48Start;
    results.push({ name: g48Name, status: 'PASSED', elapsed: g48Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g48Name}... PASSED [OK] (${g48Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g48Elapsed = Date.now() - g48Start;
    results.push({ name: g48Name, status: 'FAILED', elapsed: g48Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g48Name}... FAILED [ERR] (${g48Elapsed}ms): ${err.message}`);
  } finally {
    try { pgDb48.closeAllPlansDbs(); } catch (cErr48) { void cErr48; }
    if (prevPlansDb48 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDb48;
    if (prevSqliteOnly48 === undefined) delete process.env.PLANNING_GUARD_SQLITE_ONLY;
    else process.env.PLANNING_GUARD_SQLITE_ONLY = prevSqliteOnly48;
    try {
      if (prevReceipts48 && fs.existsSync(prevReceipts48)) {
        const rs = JSON.parse(fs.readFileSync(prevReceipts48, 'utf8')) || {};
        delete rs[path.resolve(wsBatch48).toLowerCase().replace(/\\/g, '/')];
        fs.writeFileSync(prevReceipts48, JSON.stringify(rs, null, 2), 'utf8');
      }
    } catch (recErr48) { void recErr48; }
    for (const wDir of [tmpWs48, wsBatch48]) {
      try { pgState48.invalidateTreeHashCache(wDir); } catch (invErr48) { void invErr48; }
      try { srv48.clearWorkspaceBackups(wDir); } catch (bkErr48) { void bkErr48; }
      try {
        const sf = pgState48.resolveWorkspaceStateFile(wDir).filePath;
        pgState48.workspaceCache.delete(sf);
        if (fs.existsSync(sf)) fs.unlinkSync(sf);
      } catch (sfErr48) { void sfErr48; }
      try {
        const mf = srv48.getSprintManifestPath(wDir);
        if (mf && fs.existsSync(mf)) fs.unlinkSync(mf);
      } catch (mfErr48) { void mfErr48; }
    }
    try { if (fs.existsSync(tmpBase48)) fs.rmSync(tmpBase48, { recursive: true, force: true }); } catch (rmErr48) { void rmErr48; }
  }
  }

  // Gate 49: 1.49 Sprint 3 Vaccines (Patch Atomicity, Cplan Validation, Stage 2 Windowing, SVN Add Fence & 112 Exports)
  if (shouldRunGate('1.49')) {
  total++;
  const g49Start = Date.now();
  const g49Name = '1.49 Sprint 3 Vaccines (Patch Atomicity, Cplan Validation, Stage 2 Windowing, SVN Add Fence & 112 Exports)';
  const os49 = require('node:os');
  const srv49 = require(SERVER_PATH);
  const pgState49 = require(path.join(__dirname, 'pg_state.js'));
  const pgCompiler49 = require(path.join(__dirname, 'pg_compiler.js'));
  const pgVerifier49 = require(path.join(__dirname, 'pg_verifier.js'));
  const pgDb49 = require(path.join(__dirname, 'pg_db.js'));
  const tmpBase49 = fs.mkdtempSync(path.join(os49.tmpdir(), 'pg_g49_'));
  const tmpDb49 = path.join(tmpBase49, 'plans49.db');
  const wsPatch49 = path.join(tmpBase49, 'ws_patch49');
  const wsLong49 = path.join(tmpBase49, 'ws_long49');
  const wsSvn49 = path.join(tmpBase49, 'ws_svn49');
  const prevPlansDb49 = process.env.PLANNING_GUARD_PLANS_DB;
  const prevSqliteOnly49 = process.env.PLANNING_GUARD_SQLITE_ONLY;
  const prevReceipts49 = srv49.RECEIPTS_FILE;
  process.env.PLANNING_GUARD_PLANS_DB = tmpDb49;
  process.env.PLANNING_GUARD_SQLITE_ONLY = '1';
  try {
    fs.mkdirSync(path.join(wsPatch49, 'src'), { recursive: true });
    fs.mkdirSync(path.join(wsLong49, 'src'), { recursive: true });
    fs.mkdirSync(path.join(wsSvn49, 'src'), { recursive: true });
    fs.mkdirSync(path.join(wsSvn49, '.svn'), { recursive: true });

    // (1) Lossless multi-line patch compilation, closest TARGET_END selection, tail overlap rejection & atomic vm.Script zero-write rollback
    const tailDupFile49 = path.join(wsPatch49, 'src', 'tail_dup.js');
    const tailDupOrig49 = [
      'const firstLine49 = 1;',
      'const trailingGuardOne = 100;',
      'const trailingGuardTwo = 200;',
      ''
    ].join('\n');
    fs.writeFileSync(tailDupFile49, tailDupOrig49, 'utf8');
    const tailOverlapRes49 = pgCompiler49.applyCompiledPatches([{
      stepNum: 1,
      opId: 'OP_1.1',
      relFile: 'src/tail_dup.js',
      targetSlice: 'const firstLine49 = 1;',
      replacement: 'const firstLine49 = 10;\nconst trailingGuardOne = 100;'
    }], wsPatch49, 1);
    assert.strictEqual(tailOverlapRes49.ok, false, 'Tail-duplicating replacement must be rejected');
    assert.ok(tailOverlapRes49.error.includes('BLOCKED_BY_PATCH_BOUNDARY_OVERLAP'), `Expected BLOCKED_BY_PATCH_BOUNDARY_OVERLAP, got: ${tailOverlapRes49.error}`);
    assert.strictEqual(fs.readFileSync(tailDupFile49, 'utf8'), tailDupOrig49, 'Tail overlap rejection must not mutate disk');

    const goodAtomicFile49 = path.join(wsPatch49, 'src', 'good_atomic.js');
    const badAtomicFile49 = path.join(wsPatch49, 'src', 'bad_atomic.js');
    fs.writeFileSync(goodAtomicFile49, 'const goodVal49 = 1;\n', 'utf8');
    fs.writeFileSync(badAtomicFile49, 'const badVal49 = 1;\n', 'utf8');
    const atomicRes49 = pgCompiler49.applyCompiledPatches([
      { stepNum: 1, opId: 'OP_1.1', relFile: 'src/good_atomic.js', targetSlice: 'const goodVal49 = 1;', replacement: 'const goodVal49 = 2;' },
      { stepNum: 1, opId: 'OP_1.2', relFile: 'src/bad_atomic.js', targetSlice: 'const badVal49 = 1;', replacement: 'const badVal49 = ;' }
    ], wsPatch49, 1);
    assert.strictEqual(atomicRes49.ok, false, 'Syntactically invalid sibling patch must abort step atomically');
    assert.ok(atomicRes49.error.includes('BLOCKED_BY_PATCH_SYNTAX_ERROR'), `Expected BLOCKED_BY_PATCH_SYNTAX_ERROR, got: ${atomicRes49.error}`);
    assert.strictEqual(fs.readFileSync(goodAtomicFile49, 'utf8'), 'const goodVal49 = 1;\n', 'Atomic vm.Script check must leave valid sibling file untouched');
    assert.strictEqual(fs.readFileSync(badAtomicFile49, 'utf8'), 'const badVal49 = 1;\n', 'Atomic vm.Script check must leave invalid file untouched');

    const endPickFile49 = path.join(wsPatch49, 'src', 'end_pick.js');
    fs.writeFileSync(endPickFile49, [
      'function earlierHelper49() {',
      '  return 0;',
      '}',
      ...Array.from({ length: 10 }, (_, idx) => `const padLine49_${idx} = ${idx};`),
      'function targetFn49(flag) {',
      '  const uniqueStart49 = 10;',
      '  if (flag) {',
      '    return 1;',
      '  }',
      '  return 2;',
      '}',
      ''
    ].join('\n'), 'utf8');
    const compiledDual49 = pgCompiler49.compileIrOpsToAnirPlan({
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Update targetFn49', verify: 'node --check src/end_pick.js' }],
      ir_ops: [{
        step: 1,
        seq: '1.1',
        verb: 'EDIT',
        file: 'src/end_pick.js',
        locator: '@sym:targetFn49',
        lines: 'L14-L20',
        target: '  const uniqueStart49 = 10;\n  if (flag) {\n    return 1;\n  }\n  return 2;\n}',
        replacement: '  const uniqueStart49 = 20;\n  if (flag) {\n    return 10;\n  }\n  return 20;\n}',
        spec: 'Update multi-line targetFn49 body'
      }]
    }, 'Gate 49 Dual Compile', { workspace: wsPatch49 });
    assert.ok(compiledDual49.includes('<<<REPLACE\n  const uniqueStart49 = 10;') && compiledDual49.includes('\n===\n  const uniqueStart49 = 20;'), 'compileIrOpsToAnirPlan must emit lossless <<<REPLACE dual-block');
    const closestEndAnir49 = [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN | GROUNDING: VERIFIED]',
      '[META: FEATURE := Closest End Test | WORKSPACE := ' + wsPatch49 + ' | VCS := SVN]',
      '[BLIND_SPOTS: BS_01: Closest TARGET_END selection]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Update targetFn49]',
      '[OP_1.1: EDIT src/end_pick.js #L14-L20 | SPEC: Select L20 closing brace]',
      'TARGET_START: const uniqueStart49 = 10;',
      'TARGET_END: }',
      '<<<REPLACE',
      'const uniqueStart49 = 20;\n  if (flag) {\n    return 10;\n  }\n  return 20;\n}',
      'REPLACE>>>',
      '[VERIFY_1: node --check src/end_pick.js]'
    ].join('\n');
    const closestSim49 = pgCompiler49.simulateFplanDryRun(closestEndAnir49, wsPatch49, 'hydrogen');
    assert.strictEqual(closestSim49.ok, true, `Closest TARGET_END selection must succeed, got: ${JSON.stringify(closestSim49.errors)}`);
    assert.ok(closestSim49.patches[0].targetSlice.endsWith('return 2;\n}'), `Must pick L20 closing brace over L18 inner brace, got: ${closestSim49.patches[0].targetSlice}`);

    // (2) Unified single + batched mode=patch_op dry-run validation on draft and locked plans
    const modFile49 = path.join(wsPatch49, 'src', 'mod.js');
    fs.writeFileSync(modFile49, 'const alpha = 1;\nconst beta = 2;\nmodule.exports = { alpha, beta };\n', 'utf8');
    const draftStart49 = srv49.handleToolCall('planning_cplan', {
      mode: 'draft_start',
      workspace_path: wsPatch49,
      feature: 'Gate49 PatchOp Unified',
      bypass_model_gate: true,
      skip_preflight_audit: true,
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Edit mod', verify: 'node --check src/mod.js' }],
      ir_ops: [
        { step: 1, seq: '1.1', verb: 'EDIT', file: 'src/mod.js', locator: 'const alpha = 1;', target: 'const alpha = 1;', replacement: 'const alpha = 5;', spec: 'Update alpha' },
        { step: 1, seq: '1.2', verb: 'EDIT', file: 'src/mod.js', locator: 'const beta = 2;', target: 'const beta = 2;', replacement: 'const beta = 6;', spec: 'Update beta' }
      ]
    });
    assert.ok(!draftStart49.isError, `draft_start failed: ${draftStart49.content[0].text}`);

    const badSingleDraft49 = srv49.handleToolCall('planning_cplan', {
      mode: 'patch_op',
      workspace_path: wsPatch49,
      feature: 'Gate49 PatchOp Unified',
      op_id: '1.1',
      op: { locator: 'MISSING_LOCATOR_49' },
      bypass_model_gate: true
    });
    assert.ok(badSingleDraft49.isError && badSingleDraft49.content[0].text.includes('BLOCKED_BY_DRY_RUN_VALIDATOR') && badSingleDraft49.content[0].text.includes('draft unchanged'), `Single bad draft patch_op must fail eagerly: ${badSingleDraft49.content[0].text}`);

    const badBatchDraft49 = srv49.handleToolCall('planning_cplan', {
      mode: 'patch_op',
      workspace_path: wsPatch49,
      feature: 'Gate49 PatchOp Unified',
      ir_ops: [
        { seq: '1.1', target: 'const alpha = 1;', replacement: 'const alpha = 10;' },
        { seq: '1.2', target: 'const beta = 2;', replacement: 'const beta = ;' }
      ],
      bypass_model_gate: true
    });
    assert.ok(badBatchDraft49.isError && badBatchDraft49.content[0].text.includes('BLOCKED_BY_DRY_RUN_VALIDATOR') && badBatchDraft49.content[0].text.includes('PATCH_SYNTAX_ERROR') && badBatchDraft49.content[0].text.includes('draft unchanged'), `Batched bad draft patch_op must fail eagerly: ${badBatchDraft49.content[0].text}`);

    const goodBatchDraft49 = srv49.handleToolCall('planning_cplan', {
      mode: 'patch_op',
      workspace_path: wsPatch49,
      feature: 'Gate49 PatchOp Unified',
      ir_ops: [
        { seq: '1.1', target: 'const alpha = 1;', replacement: 'const alpha = 10;' },
        { seq: '1.2', target: 'const beta = 2;', replacement: 'const beta = 20;' }
      ],
      bypass_model_gate: true
    });
    assert.ok(!goodBatchDraft49.isError, `Valid batched draft patch_op failed: ${goodBatchDraft49.content[0].text}`);

    const commit49 = srv49.handleToolCall('planning_cplan', {
      mode: 'draft_commit',
      workspace_path: wsPatch49,
      feature: 'Gate49 PatchOp Unified',
      bypass_model_gate: true,
      skip_preflight_audit: true
    });
    assert.ok(!commit49.isError && commit49.content[0].text.includes('CPLAN BLUEPRINT RECORDED'), `draft_commit failed: ${commit49.content[0].text}`);

    const badSingleLocked49 = srv49.handleToolCall('planning_cplan', {
      mode: 'patch_op',
      workspace_path: wsPatch49,
      feature: 'Gate49 PatchOp Unified',
      op_id: '1.1',
      op: { replacement: 'const alpha = ;' },
      bypass_model_gate: true
    });
    assert.ok(badSingleLocked49.isError && badSingleLocked49.content[0].text.includes('BLOCKED_BY_DRY_RUN_VALIDATOR') && badSingleLocked49.content[0].text.includes('locked blueprint unchanged'), `Single bad locked patch_op must fail eagerly: ${badSingleLocked49.content[0].text}`);

    const badBatchLocked49 = srv49.handleToolCall('planning_cplan', {
      mode: 'patch_op',
      workspace_path: wsPatch49,
      feature: 'Gate49 PatchOp Unified',
      ir_ops: [
        { seq: '1.1', replacement: 'const alpha = 11;' },
        { seq: '1.2', replacement: 'const beta = ;' }
      ],
      bypass_model_gate: true
    });
    assert.ok(badBatchLocked49.isError && badBatchLocked49.content[0].text.includes('BLOCKED_BY_DRY_RUN_VALIDATOR') && badBatchLocked49.content[0].text.includes('locked blueprint unchanged'), `Batched bad locked patch_op must fail eagerly: ${badBatchLocked49.content[0].text}`);
    const lockedPatches49 = pgState49.getWorkspaceEntry(wsPatch49).state.plan.compiled_patches || [];
    assert.ok(lockedPatches49.some(p => p.replacement && p.replacement.includes('const alpha = 10;')) && lockedPatches49.some(p => p.replacement && p.replacement.includes('const beta = 20;')), 'Failed locked patch_op must leave existing compiled_patches intact');

    // (3) Per-step opCode index, AMBIGUOUS_ANCHOR line hints + unique inline bypass, HYGIENE/SWEEP aliases & UNSAFE_PWSH_CMD alignment
    const perStepDr49 = pgCompiler49.validateIrOpsDryRunInMemory([
      { step: 1, verb: 'EDIT', file: 'src/mod.js', locator: 'const alpha = 1;' },
      { step: 2, verb: 'EDIT', file: 'src/missing_s2.js', locator: 'const x = 1;' }
    ], wsPatch49);
    assert.strictEqual(perStepDr49.ok, false);
    assert.strictEqual(perStepDr49.blockers[0].op, 'OP_2.1', `Step 2 first op without explicit seq must report OP_2.1, got: ${JSON.stringify(perStepDr49.blockers[0])}`);

    const dupAnchorFile49 = path.join(wsPatch49, 'src', 'dup_anchor.js');
    fs.writeFileSync(dupAnchorFile49, [
      '// marker A',
      'let dupTag49 = 1;',
      'const gap1 = 1;',
      'const gap2 = 2;',
      'dupTag49 = 1;',
      'const gap3 = 3;',
      'const gap4 = 4;',
      'const gap5 = 5;',
      'dupTag49 = 1;',
      'const gap6 = 6;',
      'const gap7 = 7;',
      'dupTag49 = 1;',
      ''
    ].join('\n'), 'utf8');
    const ambigHintDr49 = pgCompiler49.validateIrOpsDryRunInMemory([
      { step: 1, seq: '1.1', verb: 'EDIT', file: 'src/dup_anchor.js', locator: 'dupTag49 = 1;', spec: 'Update dupTag49' }
    ], wsPatch49);
    assert.strictEqual(ambigHintDr49.ok, false);
    assert.strictEqual(ambigHintDr49.blockers[0].code, 'AMBIGUOUS_ANCHOR');
    assert.ok(ambigHintDr49.blockers[0].detail.includes('L2, L5, L9 (+1 more)'), `AMBIGUOUS_ANCHOR must include line hints, got: ${ambigHintDr49.blockers[0].detail}`);

    const uniqueInlineDr49 = pgCompiler49.validateIrOpsDryRunInMemory([
      { step: 1, seq: '1.1', verb: 'EDIT', file: 'src/dup_anchor.js', locator: 'dupTag49 = 1;', target: '// marker A\nlet dupTag49 = 1;', replacement: '// marker A\nlet dupTag49 = 99;', spec: 'Unique inline target bypasses AMBIGUOUS_ANCHOR' }
    ], wsPatch49);
    assert.strictEqual(uniqueInlineDr49.ok, true, `Unique inline target must bypass AMBIGUOUS_ANCHOR, got: ${JSON.stringify(uniqueInlineDr49.blockers)}`);

    const hygAlias1 = pgVerifier49.validateHygieneDirectiveStrict('BOM=0 | NO_EMDASH | NO_NONASCII', 1);
    const hygAlias2 = pgVerifier49.validateHygieneDirectiveStrict('ASCII_ONLY | EOL=LF', 1);
    assert.strictEqual(hygAlias1.ok && hygAlias1.parsed.noEmdash && hygAlias1.parsed.noNonAscii, true, 'HYGIENE must accept NO_EMDASH & NO_NONASCII');
    assert.strictEqual(hygAlias2.ok && hygAlias2.parsed.noNonAscii && hygAlias2.parsed.eol === 'LF', true, 'HYGIENE must accept ASCII_ONLY');
    const swpAlias49 = pgVerifier49.validateSweepDirectiveStrict('file=src/mod.js | regex=alpha | expect=0', wsPatch49, 1);
    assert.strictEqual(swpAlias49.ok && swpAlias49.parsed.dir === 'src/mod.js' && swpAlias49.parsed.expectMax === 0, true, `SWEEP aliases failed: ${JSON.stringify(swpAlias49)}`);
    const vcmdEnv49 = pgVerifier49.validateVerifyCmdSafe("$env:AGY_SKIP_MCP_REFRESH='1'; node --check src/mod.js", 1);
    assert.strictEqual(vcmdEnv49.ok, true, `validateVerifyCmdSafe must allow leading $env: prefix: ${JSON.stringify(vcmdEnv49.errors)}`);
    const assertExemptMd49 = [
      '[ANIR_PLAN | VER: 4.1 | PROFILE: HYDROGEN | GROUNDING: VERIFIED]',
      '[META: FEATURE := Assert Exempt | WORKSPACE := ' + wsPatch49 + ' | VCS := SVN]',
      '[BLIND_SPOTS: BS_01: Pure machine assert check]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Assert tilde]',
      '[OP_1.1: EDIT src/mod.js #L1-L2 | ANCHOR: "const alpha = 1;" | SPEC: Check assert exemption]',
      '[ASSERT_1: CONTAINS(src/mod.js, "~/foo")]',
      '[VERIFY_1: node --check src/mod.js]'
    ].join('\n');
    const assertLint49 = pgCompiler49.runAnirV4CcplanLinter(assertExemptMd49, ['Edit src/mod.js'], pgCompiler49.compilePlanToAnir(assertExemptMd49, wsPatch49), wsPatch49, 'hydrogen');
    assert.ok(!assertLint49.some(i => i.includes('BLOCKED_BY_UNSAFE_PWSH_CMD')), `Pure machine ASSERT CONTAINS("~/foo") must not trigger BLOCKED_BY_UNSAFE_PWSH_CMD, got: ${JSON.stringify(assertLint49)}`);

    // (4) >60L @sym: op-line windowing in preLoadDiskTargets & [AUTO_VERIFY_HANDLES_CHECK cue
    const longBodyLines49 = ['function longTargetFn49(x) {'];
    for (let ln = 2; ln <= 69; ln++) longBodyLines49.push(`  const pad_${ln} = ${ln};`);
    longBodyLines49.push('  const targetMarker70 = x + 70;');
    for (let ln = 71; ln <= 80; ln++) longBodyLines49.push(`  const tail_${ln} = ${ln};`);
    longBodyLines49.push('  return targetMarker70;');
    longBodyLines49.push('}');
    fs.writeFileSync(path.join(wsLong49, 'src', 'long_fn.js'), longBodyLines49.join('\n') + '\n', 'utf8');
    const winSlice49 = pgCompiler49.preLoadDiskTargets(
      ['[ANCHOR: src/long_fn.js | "@sym:longTargetFn49"]'],
      wsLong49,
      'hydrogen',
      { opLineRanges: ['[OP_1.1:EDIT:src/long_fn.js:#L70-72]'] }
    );
    assert.ok(winSlice49.includes('@sym:longTargetFn49 @L70-L72]'), `Expected >60L @sym: op-line windowing header, got: ${winSlice49}`);
    assert.ok(winSlice49.includes('const targetMarker70 = x + 70;'), 'Windowed slice must include target line 70');
    const cueOut49 = pgCompiler49.formatStepDirectiveBlock({
      step_complete_flags: { 1: { auto_verify: true } },
      verify_cmd_by_step: { 1: 'node --check src/long_fn.js' }
    }, 1);
    assert.ok(cueOut49.includes('[AUTO_VERIFY_HANDLES_CHECK:'), `Expected [AUTO_VERIFY_HANDLES_CHECK cue, got: ${cueOut49}`);

    // (5) svn add scope fence allow/deny paths
    const svnCmdAdded49 = path.join(wsSvn49, 'src', 'cmd_added.js');
    const svnPriorWrite49 = path.join(wsSvn49, 'src', 'prior_write.js');
    const svnWildAdded49 = path.join(wsSvn49, 'src', 'wild_added.js');
    const svnUndecAdded49 = path.join(wsSvn49, 'src', 'undeclared_added.js');
    fs.writeFileSync(svnCmdAdded49, 'const a = 1;\n', 'utf8');
    fs.writeFileSync(svnPriorWrite49, 'const b = 1;\n', 'utf8');
    fs.writeFileSync(svnWildAdded49, 'const c = 1;\n', 'utf8');
    fs.writeFileSync(svnUndecAdded49, 'const d = 1;\n', 'utf8');
    const svnStartSnap49 = pgState49.snapshotWorkspaceCodeStatus(wsSvn49, { root: wsSvn49, rawStatus: '' });
    const svnFenceAllow49 = pgState49.checkStepScopeBoundaryFence(
      wsSvn49,
      2,
      svnStartSnap49,
      ['[OP_2.1:EDIT:src/dummy.js]'],
      [],
      {},
      { root: wsSvn49, rawStatus: 'A       src/cmd_added.js\nA       src/prior_write.js\n' },
      ['svn add src/cmd_added.js'],
      { 1: ['[OP_1.1:WRITE:src/prior_write.js]'], 2: ['[OP_2.1:EDIT:src/dummy.js]'] }
    );
    assert.strictEqual(svnFenceAllow49.ok, true, `Declared svn add and prior-step WRITE target must be allowed, got: ${JSON.stringify(svnFenceAllow49.offenders)}`);

    const svnFenceDenyWild49 = pgState49.checkStepScopeBoundaryFence(
      wsSvn49,
      2,
      svnStartSnap49,
      ['[OP_2.1:EDIT:src/dummy.js]'],
      [],
      {},
      { root: wsSvn49, rawStatus: 'A       src/wild_added.js\n' },
      ['svn add *'],
      { 2: ['[OP_2.1:EDIT:src/dummy.js]'] }
    );
    assert.strictEqual(svnFenceDenyWild49.ok, false, 'Wildcard svn add * must not allow added files');
    assert.ok(svnFenceDenyWild49.offenders.includes('src/wild_added.js'), `Expected wild_added.js offender, got: ${JSON.stringify(svnFenceDenyWild49.offenders)}`);

    const svnFenceDenyUndec49 = pgState49.checkStepScopeBoundaryFence(
      wsSvn49,
      2,
      svnStartSnap49,
      ['[OP_2.1:EDIT:src/dummy.js]'],
      [],
      {},
      { root: wsSvn49, rawStatus: 'A       src/undeclared_added.js\n' },
      ['svn add src/cmd_added.js'],
      { 2: ['[OP_2.1:EDIT:src/dummy.js]'] }
    );
    assert.strictEqual(svnFenceDenyUndec49.ok, false, 'Undeclared svn add file must be blocked');
    assert.ok(svnFenceDenyUndec49.offenders.includes('src/undeclared_added.js'), `Expected undeclared_added.js offender, got: ${JSON.stringify(svnFenceDenyUndec49.offenders)}`);

    // (6) Exact 112 server.js exports parity
    const exportCount49 = Object.keys(srv49).length;
    assert.strictEqual(exportCount49, 112, `Expected exact 112 exports on mcps/planning-guard/server.js, got: ${exportCount49}`);

    const g49Elapsed = Date.now() - g49Start;
    results.push({ name: g49Name, status: 'PASSED', elapsed: g49Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g49Name}... PASSED [OK] (${g49Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g49Elapsed = Date.now() - g49Start;
    results.push({ name: g49Name, status: 'FAILED', elapsed: g49Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g49Name}... FAILED [ERR] (${g49Elapsed}ms): ${err.message}`);
  } finally {
    try { pgDb49.closeAllPlansDbs(); } catch (cErr49) { void cErr49; }
    if (prevPlansDb49 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDb49;
    if (prevSqliteOnly49 === undefined) delete process.env.PLANNING_GUARD_SQLITE_ONLY;
    else process.env.PLANNING_GUARD_SQLITE_ONLY = prevSqliteOnly49;
    try {
      if (prevReceipts49 && fs.existsSync(prevReceipts49)) {
        const rs = JSON.parse(fs.readFileSync(prevReceipts49, 'utf8')) || {};
        for (const wDir of [wsPatch49, wsLong49, wsSvn49]) {
          delete rs[path.resolve(wDir).toLowerCase().replace(/\\/g, '/')];
        }
        fs.writeFileSync(prevReceipts49, JSON.stringify(rs, null, 2), 'utf8');
      }
    } catch (recErr49) { void recErr49; }
    for (const wDir of [wsPatch49, wsLong49, wsSvn49]) {
      try { pgState49.invalidateTreeHashCache(wDir); } catch (invErr49) { void invErr49; }
      try { srv49.clearWorkspaceBackups(wDir); } catch (bkErr49) { void bkErr49; }
      try {
        const sf = pgState49.resolveWorkspaceStateFile(wDir).filePath;
        pgState49.workspaceCache.delete(sf);
        if (fs.existsSync(sf)) fs.unlinkSync(sf);
      } catch (sfErr49) { void sfErr49; }
      try {
        const mf = srv49.getSprintManifestPath(wDir);
        if (mf && fs.existsSync(mf)) fs.unlinkSync(mf);
      } catch (mfErr49) { void mfErr49; }
    }
    try { if (fs.existsSync(tmpBase49)) fs.rmSync(tmpBase49, { recursive: true, force: true }); } catch (rmErr49) { void rmErr49; }
  }
  }

  // Gate 50: 1.50 Option A Tier-2 Permanent Giant-JSON Cure & Auto-Verify Hardening
  if (shouldRunGate('1.50')) {
  total++;
  const g50Start = Date.now();
  const g50Name = '1.50 Option A Tier-2 Permanent Giant-JSON Cure & Auto-Verify Hardening';
  const os50 = require('node:os');
  const srv50 = require(SERVER_PATH);
  const pgState50 = require(path.join(__dirname, 'pg_state.js'));
  const pgHandlers50 = require(path.join(__dirname, 'pg_handlers.js'));
  const pgDb50 = require(path.join(__dirname, 'pg_db.js'));
  const tmpBase50 = fs.mkdtempSync(path.join(os50.tmpdir(), 'pg_g50_'));
  const tmpDb50 = path.join(tmpBase50, 'plans50.db');
  const wsBad50 = path.join(tmpBase50, 'ws_bad50');
  const wsPar50 = path.join(tmpBase50, 'ws_par50');
  const wsDisk50 = path.join(tmpBase50, 'ws_disk50');
  const wsReuse50 = path.join(tmpBase50, 'ws_reuse50');
  const prevPlansDb50 = process.env.PLANNING_GUARD_PLANS_DB;
  const prevSqliteOnly50 = process.env.PLANNING_GUARD_SQLITE_ONLY;
  const prevReceipts50 = srv50.RECEIPTS_FILE;
  process.env.PLANNING_GUARD_PLANS_DB = tmpDb50;
  process.env.PLANNING_GUARD_SQLITE_ONLY = '1';
  try {
    // (1) formatAutoVerifyFailureDiagnostic: 2000-char default, footer filter, idx-1..idx+6 window, AUTO_VERIFY_TIMEOUT
    const footerShadowLines = [
      'preamble noise 1',
      'AssertionError [ERR_ASSERTION]: deep assert failure',
      'Expected: 10',
      'Actual: 20',
      'context line +3',
      'context line +4',
      'context line +5',
      'context line +6',
      ...Array.from({ length: 12 }, (_, idx) => `separator noise line ${idx + 1}`),
      'TOTAL GATES: 50 | PASSED: 49 | FAILED: 1',
      'Sponsored by Biomed Systems Limited - Error: banner',
      'trailing line a',
      'trailing line b',
      'trailing line c',
      'trailing line d'
    ].join('\n');
    const diag50 = pgHandlers50.formatAutoVerifyFailureDiagnostic({ stdout: footerShadowLines, stderr: '' });
    assert.ok(diag50.includes('context line +6'), `Expected idx-1..idx+6 window to include context line +6 (got: ${diag50})`);
    assert.ok(!diag50.includes('TOTAL GATES: 50') && !diag50.includes('Sponsored by Biomed'), `Footer TOTAL GATES / Sponsored lines must not trigger signal scan (got: ${diag50})`);
    const longDiagSrc = 'FAIL: real_root_cause_marker\n' + 'detail '.repeat(260);
    const defaultCapDiag = pgHandlers50.formatAutoVerifyFailureDiagnostic({ stdout: longDiagSrc, stderr: '' });
    assert.ok(defaultCapDiag.length > 1200 && defaultCapDiag.length <= 2000, `Default cap must be 2000 chars (got ${defaultCapDiag.length})`);
    const toDiag = pgHandlers50.formatAutoVerifyFailureDiagnostic({
      code: 'ETIMEDOUT',
      killed: true,
      elapsedMs: 140012,
      timeoutMs: 140000,
      failedSubCmd: 'node tests/slow.js',
      stdout: 'line1\nline2\nline3\nline4\nline5\nline6\nline7'
    });
    assert.ok(toDiag.startsWith('AUTO_VERIFY_TIMEOUT') && toDiag.includes('elapsedMs=140012') && toDiag.includes('timeoutMs=140000') && toDiag.includes('failedSubCmd=node tests/slow.js'), `Timeout diagnostic missing metadata: ${toDiag}`);
    assert.ok(!toDiag.includes('line2') && toDiag.includes('line3') && toDiag.includes('line7'), `Timeout diagnostic must keep last 5 lines: ${toDiag}`);

    // (2) vm.Script syntax catch reports relPath:line without pg_handlers.js stack leak + in-process .json syntax check + hygiene coords
    fs.mkdirSync(path.join(wsBad50, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wsBad50, 'src', 'bad_js.js'), 'const a = 1;\nconst b = 2;\nconst broken = ;\n', 'utf8');
    fs.writeFileSync(path.join(wsBad50, 'src', 'bad_cfg.json'), '{"ok": 1, }\n', 'utf8');
    fs.writeFileSync(path.join(wsBad50, 'src', 'em7.md'), [
      '# clean 1',
      'foo \u2014 bar',
      '\u2014 \u2014 \u2014',
      '\u2014 \u2014 \u2014'
    ].join('\n') + '\n', 'utf8');
    fs.writeFileSync(path.join(wsBad50, 'src', 'na.js'), '// ok\nconst s = "caf\u00E9";\n', 'utf8');

    const cplanBad50 = srv50.handleToolCall('planning_cplan', {
      workspace_path: wsBad50,
      feature: 'G50 Bad Syntax & Hygiene',
      bypass_model_gate: true,
      skip_preflight_audit: true,
      steps: [
        { step: 1, model: 'HYDROGEN_HIGH', title: 'JS syntax check', verify: 'node -e "process.exit(0)"', contract: 'JS syntax' },
        { step: 2, model: 'HYDROGEN_HIGH', title: 'JSON syntax check', verify: 'node -e "require(\'fs\').writeFileSync(\'should_not_exist.txt\', \'1\')"', contract: 'JSON syntax' },
        { step: 3, model: 'HYDROGEN_HIGH', title: 'Hygiene coords check', verify: 'node -e "process.exit(0)"', contract: 'Hygiene coords' }
      ],
      ir_ops: [
        { step: 1, seq: '1.1', verb: 'EDIT', file: 'src/bad_js.js', locator: 'const broken = ;', lines: 'L1-3', spec: 'JS syntax' },
        { step: 2, seq: '2.1', verb: 'EDIT', file: 'src/bad_cfg.json', locator: '"ok"', lines: 'L1-1', spec: 'JSON syntax' },
        { step: 3, seq: '3.1', verb: 'EDIT', file: 'src/em7.md', locator: '# clean 1', lines: 'L1-4', spec: 'Em-dash coords' },
        { step: 3, seq: '3.2', verb: 'EDIT', file: 'src/na.js', locator: '// ok', lines: 'L1-2', spec: 'Non-ASCII coords' }
      ]
    });
    assert.ok(!cplanBad50.isError, `cplanBad50 failed: ${cplanBad50.content[0].text}`);
    const unlockBad50 = srv50.handleToolCall('planning_approve_execution', {
      workspace_path: wsBad50,
      developer_confirmation: 'sprint',
      apply_compiled_patches: false,
      bypass_model_gate: true
    });
    assert.ok(!unlockBad50.isError, `unlockBad50 failed: ${unlockBad50.content[0].text}`);

    const badJsRes50 = srv50.handleToolCall('planning_step_complete', {
      workspace_path: wsBad50,
      step_number: 1,
      step_summary: 'Check bad js',
      auto_verify: true,
      verify_tree_change: false,
      skip_delta_check: true,
      bypass_model_gate: true
    });
    assert.ok(badJsRes50.isError, 'Bad JS must fail auto_verify');
    const badJsTxt50 = badJsRes50.content[0].text;
    assert.ok(badJsTxt50.includes('src/bad_js.js:3') && badJsTxt50.includes('SyntaxError'), `Expected relPath:line SyntaxError (got: ${badJsTxt50})`);
    assert.strictEqual(badJsTxt50.includes('pg_handlers.js'), false, `vm.Script error must not leak pg_handlers.js stack (got: ${badJsTxt50})`);

    fs.writeFileSync(path.join(wsBad50, 'src', 'bad_js.js'), 'const a = 1;\nconst b = 2;\nconst broken = 3;\n', 'utf8');
    const okJsRes50 = srv50.handleToolCall('planning_step_complete', {
      workspace_path: wsBad50,
      step_number: 1,
      step_summary: 'Pass fixed js',
      auto_verify: true,
      verify_tree_change: false,
      skip_delta_check: true,
      bypass_model_gate: true
    });
    assert.ok(!okJsRes50.isError, `Fixed JS must complete Step 1 cleanly (got: ${okJsRes50.content[0].text})`);
    const badJsonRes50 = srv50.handleToolCall('planning_step_complete', {
      workspace_path: wsBad50,
      step_number: 2,
      step_summary: 'Check bad json',
      auto_verify: true,
      verify_tree_change: false,
      skip_delta_check: true,
      bypass_model_gate: true
    });
    assert.ok(badJsonRes50.isError && badJsonRes50.content[0].text.includes('src/bad_cfg.json: JSON SyntaxError:'), `Expected in-process JSON SyntaxError (got: ${badJsonRes50.content[0].text})`);
    assert.strictEqual(fs.existsSync(path.join(wsBad50, 'should_not_exist.txt')), false, 'In-process JSON check must block before spawning child command');

    fs.writeFileSync(path.join(wsBad50, 'src', 'bad_cfg.json'), '{"ok": 1}\n', 'utf8');
    const okJsonRes50 = srv50.handleToolCall('planning_step_complete', {
      workspace_path: wsBad50,
      step_number: 2,
      step_summary: 'Pass fixed json',
      auto_verify: true,
      verify_cmd: 'node -e "process.exit(0)"',
      verify_tree_change: false,
      skip_delta_check: true,
      bypass_model_gate: true
    });
    assert.ok(!okJsonRes50.isError, `Fixed JSON must complete Step 2 cleanly (got: ${okJsonRes50.content[0].text})`);
    pgDb50.upsertWorkspaceDefaultsInSqlite(wsBad50, { hygiene: '!BOM | !EMDASH | !NONASCII' }, { dbPath: tmpDb50 });
    const badHygRes50 = srv50.handleToolCall('planning_step_complete', {
      workspace_path: wsBad50,
      step_number: 3,
      step_summary: 'Check hygiene coords',
      auto_verify: true,
      verify_tree_change: false,
      skip_delta_check: true,
      bypass_model_gate: true
    });
    assert.ok(badHygRes50.isError, 'Bad hygiene must block');
    const badHygTxt50 = badHygRes50.content[0].text;
    assert.ok(badHygTxt50.includes('BLOCKED_BY_AUTO_VERIFY_HYGIENE'), `Expected BLOCKED_BY_AUTO_VERIFY_HYGIENE (got: ${badHygTxt50})`);
    assert.ok(badHygTxt50.includes('src/em7.md:2:5 (U+2014)') && badHygTxt50.includes('(+2 more)'), `Expected first 5 em-dash coordinates + remainder (got: ${badHygTxt50})`);
    assert.ok(badHygTxt50.includes('src/na.js:2:15 (U+00E9)'), `Expected exact non-ASCII coordinate (got: ${badHygTxt50})`);

    // (3) 140000ms timeout cap, redundant node --check stripping, fail-fast parallel verify suites & 10KB response cap
    assert.strictEqual(pgHandlers50.MAX_AUTO_VERIFY_TIMEOUT_MS, 140000, 'MAX_AUTO_VERIFY_TIMEOUT_MS must be 140000');
    const capCheck240 = pgDb50.getAdaptiveVerifyTimeoutMs(wsPar50, 'node tests/verify_a.js', { dbPath: tmpDb50, requestedTimeoutMs: 220000, maxMs: 140000 });
    assert.ok(capCheck240.timeoutMs <= 220000, 'pgDb helper check ok');
    const capCheckDefault = pgDb50.getAdaptiveVerifyTimeoutMs(wsPar50, 'node tests/verify_a.js', { dbPath: tmpDb50, requestedTimeoutMs: 240000 });
    assert.strictEqual(capCheckDefault.timeoutMs, 240000, 'pgDb.js default 240000 ceiling must remain untouched');

    fs.mkdirSync(path.join(wsPar50, 'src'), { recursive: true });
    fs.mkdirSync(path.join(wsPar50, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(wsPar50, 'src', 'ok.js'), 'const ok = 1;\nmodule.exports = { ok };\n', 'utf8');
    fs.writeFileSync(path.join(wsPar50, 'src', 'big_next.js'), Array.from({ length: 120 }, (_, i) => `const k_${i} = "${'z'.repeat(90)}_${i}";`).join('\n') + '\n', 'utf8');
    fs.writeFileSync(path.join(wsPar50, 'tests', 'verify_a.js'), 'console.log("PASSED: 3");\n', 'utf8');
    fs.writeFileSync(path.join(wsPar50, 'tests', 'verify_b.js'), 'console.log("PASSED: 4");\n', 'utf8');
    fs.writeFileSync(path.join(wsPar50, 'tests', 'verify_fail_fast.js'), 'setTimeout(() => { console.error("FAIL: fast boom"); process.exit(1); }, 80);\n', 'utf8');
    fs.writeFileSync(path.join(wsPar50, 'tests', 'verify_slow_sib.js'), 'const fs=require("fs"); setTimeout(() => { fs.writeFileSync("slow_ran.txt", "1"); process.exit(0); }, 4500);\n', 'utf8');

    const cplanPar50 = srv50.handleToolCall('planning_cplan', {
      workspace_path: wsPar50,
      feature: 'G50 Parallel & Strip & Cap',
      bypass_model_gate: true,
      skip_preflight_audit: true,
      steps: [
        { step: 1, model: 'HYDROGEN_HIGH', title: 'Redundant node --check strip', verify: 'node --check src/ok.js', contract: 'Strip redundant check' },
        { step: 2, model: 'HYDROGEN_HIGH', title: 'Parallel fail-fast & pass', verify: 'node tests/verify_a.js && node tests/verify_b.js', contract: 'Parallel pass' }
      ],
      ir_ops: [
        { step: 1, seq: '1.1', verb: 'EDIT', file: 'src/ok.js', locator: 'const ok = 1;', lines: 'L1-2', spec: 'Step 1' },
        { step: 2, seq: '2.1', verb: 'EDIT', file: 'src/big_next.js', locator: 'const k_0', lines: 'L1-110', spec: 'Step 2' }
      ]
    });
    assert.ok(!cplanPar50.isError, `cplanPar50 failed: ${cplanPar50.content[0].text}`);
    const unlockPar50 = srv50.handleToolCall('planning_approve_execution', {
      workspace_path: wsPar50,
      developer_confirmation: 'sprint',
      apply_compiled_patches: false,
      bypass_model_gate: true
    });
    assert.ok(!unlockPar50.isError);

    const ffStart50 = Date.now();
    const ffRes50 = srv50.handleToolCall('planning_step_complete', {
      workspace_path: wsPar50,
      step_number: 1,
      step_summary: 'Test fail fast parallel',
      auto_verify: true,
      verify_cmd: 'node tests/verify_fail_fast.js && node tests/verify_slow_sib.js',
      verify_tree_change: false,
      skip_delta_check: true,
      bypass_model_gate: true
    });
    const ffElapsed50 = Date.now() - ffStart50;
    assert.ok(ffRes50.isError && ffRes50.content[0].text.includes('FAIL: fast boom'), `Fail-fast parallel must surface fast failure (got: ${ffRes50.content[0].text})`);
    assert.ok(ffElapsed50 < 3500, `Fail-fast parallel must abort slow sibling quickly (took ${ffElapsed50}ms)`);
    assert.strictEqual(fs.existsSync(path.join(wsPar50, 'slow_ran.txt')), false, 'Slow sibling must be killed before writing marker');

    const stripRes50 = srv50.handleToolCall('planning_step_complete', {
      workspace_path: wsPar50,
      step_number: 1,
      step_summary: 'Completed redundant check strip step',
      auto_verify: true,
      verify_cmd: 'node --check src/ok.js',
      verify_tree_change: false,
      skip_delta_check: true,
      bypass_model_gate: true
    });
    assert.ok(!stripRes50.isError && stripRes50.content[0].text.includes('IN_PROCESS_SYNTAX_REUSED'), `Expected IN_PROCESS_SYNTAX_REUSED (got: ${stripRes50.content[0].text})`);

    const parPassRes50 = srv50.handleToolCall('planning_step_complete', {
      workspace_path: wsPar50,
      step_number: 2,
      step_summary: 'Parallel passing verify suites',
      auto_verify: true,
      verify_cmd: 'node --check src/big_next.js && node tests/verify_a.js && node tests/verify_b.js',
      verify_tree_change: false,
      skip_delta_check: true,
      bypass_model_gate: true
    });
    assert.ok(!parPassRes50.isError && parPassRes50.content[0].text.includes('passed=7') && parPassRes50.content[0].text.includes('subcmds_skipped=1'), `Expected parallel passed=7 & skipped=1 (got: ${parPassRes50.content[0].text})`);

    // capStepCompleteOutput <= 10240 bytes keeping head + footers
    const giantPayload50 = [
      '[OK] **Step 1 Completed**: Did work',
      '[TRUTH_ATTESTATION: tree=abcd1234 | modified_targets=1 | receipt=VERIFIED_PASS:sig123]',
      '[VERIFY:PASS | passed=49 | cmd=node verify.js | sig=sig123]',
      '[LOOP] Continuing BATCH_EXECUTION mode.',
      '[NEXT_STEP_CONTEXT | MAX<=7.0KB | <=60L/OP]',
      '[TARGET_SLICE: a.js #L1-L10]\n' + 'x'.repeat(5500),
      '[TARGET_SLICE: b.js #L1-L10]\n' + 'y'.repeat(5500),
      '[STEP_MICRO S2 | TITLE: Next]\n' + 'z'.repeat(4000),
      '[CONTEXT_RADAR: WARN | KB=180>=150]',
      '[OPERATOR_OPTIONS: sprint / go all]'
    ].join('\n');
    const capped50 = pgHandlers50.capStepCompleteOutput(giantPayload50, 10240);
    assert.ok(Buffer.byteLength(capped50, 'utf8') <= 10240, `Capped output must be <=10240B (got ${Buffer.byteLength(capped50, 'utf8')})`);
    assert.ok(capped50.includes('[TRUTH_ATTESTATION:') && capped50.includes('[CONTEXT_RADAR:') && capped50.includes('[OPERATOR_OPTIONS:'), 'Cap must preserve head receipts and footer banners');

    // (4) Cross-receipt per-subcommand reuse in real SVN workspace (currHash !== 'untracked')
    const svnRepoReuse50 = path.join(tmpBase50, 'svn_repo_reuse50');
    cp.execFileSync('svnadmin', ['create', svnRepoReuse50], { stdio: 'ignore', timeout: 20000, windowsHide: true });
    const svnRepoUrl50 = require('node:url').pathToFileURL(svnRepoReuse50).href;
    cp.execFileSync('svn', ['checkout', svnRepoUrl50, wsReuse50], { stdio: 'ignore', timeout: 20000, windowsHide: true });
    fs.mkdirSync(path.join(wsReuse50, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(wsReuse50, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wsReuse50, 'src', 'm.js'), 'const m = 1;\n', 'utf8');
    fs.writeFileSync(path.join(wsReuse50, 'tests', 'sub_one.js'), 'const fs=require("fs"); const p="sub_one_runs.txt"; fs.writeFileSync(p, String(Number(fs.existsSync(p)?fs.readFileSync(p,"utf8"):0)+1)); console.log("PASSED: 2");\n', 'utf8');
    fs.writeFileSync(path.join(wsReuse50, 'tests', 'sub_two.js'), 'console.log("PASSED: 2");\n', 'utf8');
    const cplanReuse50 = srv50.handleToolCall('planning_cplan', {
      workspace_path: wsReuse50,
      feature: 'G50 Per-Subcommand Reuse',
      bypass_model_gate: true,
      skip_preflight_audit: true,
      steps: [
        { step: 1, model: 'HYDROGEN_HIGH', title: 'Run two suites', verify: 'node tests/sub_one.js && node tests/sub_two.js', contract: 'Run both' },
        { step: 2, model: 'HYDROGEN_HIGH', title: 'Reuse sub_one', verify: 'node tests/sub_one.js', contract: 'Reuse sub_one' }
      ],
      ir_ops: [
        { step: 1, seq: '1.1', verb: 'EDIT', file: 'src/m.js', locator: 'const m = 1;', lines: 'L1-1', spec: 'Step 1' },
        { step: 2, seq: '2.1', verb: 'EDIT', file: 'src/m.js', locator: 'const m = 1;', lines: 'L1-1', spec: 'Step 2' }
      ]
    });
    assert.ok(!cplanReuse50.isError);
    assert.ok(!srv50.handleToolCall('planning_approve_execution', { workspace_path: wsReuse50, developer_confirmation: 'sprint', apply_compiled_patches: false, bypass_model_gate: true }).isError);
    const s1Reuse50 = srv50.handleToolCall('planning_step_complete', {
      workspace_path: wsReuse50, step_number: 1, step_summary: 'Ran combined suites', auto_verify: true, verify_tree_change: false, skip_delta_check: true, bypass_model_gate: true
    });
    assert.ok(!s1Reuse50.isError, `s1Reuse50 failed: ${s1Reuse50.content[0].text}`);
    assert.strictEqual(fs.readFileSync(path.join(wsReuse50, 'sub_one_runs.txt'), 'utf8').trim(), '1');
    const s2Reuse50 = srv50.handleToolCall('planning_step_complete', {
      workspace_path: wsReuse50, step_number: 2, step_summary: 'Reused sub_one', auto_verify: true, verify_tree_change: false, skip_delta_check: true, bypass_model_gate: true
    });
    assert.ok(!s2Reuse50.isError && s2Reuse50.content[0].text.includes('SUBCMD_CACHE_REUSED'), `Expected SUBCMD_CACHE_REUSED (got: ${s2Reuse50.content[0].text})`);
    assert.strictEqual(fs.readFileSync(path.join(wsReuse50, 'sub_one_runs.txt'), 'utf8').trim(), '1', 'sub_one.js must not re-run on same tree');

    // (5) Disk-first plan.md locking via plan_path + silent plans.db sync + PLAN_FILE banner on unlock + Tier-2 eager schema caps
    fs.mkdirSync(path.join(wsDisk50, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wsDisk50, 'src', 'app.js'), 'function hello50() { return 1; }\nmodule.exports = { hello50 };\n', 'utf8');
    const diskPlanPath50 = path.join(tmpBase50, 'artifact_plan.md');
    fs.writeFileSync(diskPlanPath50, [
      '[ANIR_PLAN | VER: 5.0 | PROFILE: HYDROGEN | GROUNDING: VERIFIED]',
      '[FEATURE: Disk-First G50]',
      '[META: DEFER_GIST_SYNC | VCS: SVN | ROLLBACK: svn revert -R .]',
      '[BLIND_SPOTS: BS_01: Keep hello50 intact]',
      '',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | FILES: 1 | TITLE: Update hello50]',
      '[CONTRACT_1: hello50 returns 2]',
      '[OP_1.1: EDIT src/app.js #L1-2 | ANCHOR: "@sym:hello50" | SPEC: Return 2]',
      '[HYGIENE_1: !BOM | !EMDASH | !NONASCII]',
      '[VERIFY_1: node --check src/app.js]',
      '[COMPLETE_1: auto_verify: true | verify_tree_change: false]'
    ].join('\n') + '\n', 'utf8');

    const cplanDisk50 = srv50.handleToolCall('planning_cplan', {
      workspace_path: wsDisk50,
      feature: 'Disk-First G50',
      plan_path: diskPlanPath50,
      bypass_model_gate: true
    });
    assert.ok(!cplanDisk50.isError && cplanDisk50.content[0].text.includes('CCPLAN_PASSED'), `Disk-first plan.md cplan failed: ${cplanDisk50.content[0].text}`);
    const unlockDisk50 = srv50.handleToolCall('planning_approve_execution', {
      workspace_path: wsDisk50,
      developer_confirmation: 'sprint',
      apply_compiled_patches: false,
      bypass_model_gate: true
    });
    assert.ok(!unlockDisk50.isError && unlockDisk50.content[0].text.includes(`[PLAN_FILE: ${diskPlanPath50}]`), `Unlock must emit PLAN_FILE banner (got: ${unlockDisk50.content[0].text})`);

    const cplanTool50 = srv50.TOOLS.find(t => t && t.name === 'planning_cplan');
    const eagerTools50 = srv50.TOOLS.filter(t => t && t._meta && t._meta['antigravity/alwaysLoad']);
    const cplanBytes50 = Buffer.byteLength(JSON.stringify(cplanTool50), 'utf8');
    const eagerBytes50 = eagerTools50.reduce((acc, t) => acc + Buffer.byteLength(JSON.stringify(t), 'utf8'), 0);
    assert.ok(cplanBytes50 <= 1800, `planning_cplan eager schema must be <=1800B (got ${cplanBytes50})`);
    assert.ok(eagerBytes50 <= 5500, `Total eager planning-guard schema must be <=5500B (got ${eagerBytes50})`);
    assert.strictEqual(srv50.TOOLS.length, 13, 'Exact 13 tools required');
    assert.strictEqual(Object.keys(srv50).length, 112, 'Exact 112 exports required');

    const g50Elapsed = Date.now() - g50Start;
    results.push({ name: g50Name, status: 'PASSED', elapsed: g50Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g50Name}... PASSED [OK] (${g50Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g50Elapsed = Date.now() - g50Start;
    results.push({ name: g50Name, status: 'FAILED', elapsed: g50Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g50Name}... FAILED [ERR] (${g50Elapsed}ms): ${err.message}`);
  } finally {
    try { pgDb50.closeAllPlansDbs(); } catch (cErr50) { void cErr50; }
    if (prevPlansDb50 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDb50;
    if (prevSqliteOnly50 === undefined) delete process.env.PLANNING_GUARD_SQLITE_ONLY;
    else process.env.PLANNING_GUARD_SQLITE_ONLY = prevSqliteOnly50;
    try {
      if (prevReceipts50 && fs.existsSync(prevReceipts50)) {
        const rs = JSON.parse(fs.readFileSync(prevReceipts50, 'utf8')) || {};
        for (const wDir of [wsBad50, wsPar50, wsDisk50, wsReuse50]) {
          delete rs[path.resolve(wDir).toLowerCase().replace(/\\/g, '/')];
        }
        fs.writeFileSync(prevReceipts50, JSON.stringify(rs, null, 2), 'utf8');
      }
    } catch (recErr50) { void recErr50; }
    for (const wDir of [wsBad50, wsPar50, wsDisk50, wsReuse50]) {
      try { pgState50.invalidateTreeHashCache(wDir); } catch (invErr50) { void invErr50; }
      try { srv50.clearWorkspaceBackups(wDir); } catch (bkErr50) { void bkErr50; }
      try {
        const sf = pgState50.resolveWorkspaceStateFile(wDir).filePath;
        pgState50.workspaceCache.delete(sf);
        if (fs.existsSync(sf)) fs.unlinkSync(sf);
      } catch (sfErr50) { void sfErr50; }
      try {
        const mf = srv50.getSprintManifestPath(wDir);
        if (mf && fs.existsSync(mf)) fs.unlinkSync(mf);
      } catch (mfErr50) { void mfErr50; }
    }
    try { if (fs.existsSync(tmpBase50)) fs.rmSync(tmpBase50, { recursive: true, force: true }); } catch (rmErr50) { void rmErr50; }
  }
  }

  try {
    const waveRootDir = require(SERVER_PATH).WAVE_MANIFESTS_DIR;
    assert.ok(waveRootDir && typeof waveRootDir === 'string', 'WAVE_MANIFESTS_DIR must be exported by server.js');
    const synthWsRx = /(?:^|[\\\/])__(?:mock_verify_|v\d+_|svn_worktree_)[A-Za-z0-9_.-]+__$|[\\\/](?:Temp|tmp)[\\\/]pg_/i;
    const isSyntheticWaveDir = (dirFull) => {
      const jsonFiles = fs.readdirSync(dirFull).filter(n => /\.json$/i.test(n));
      if (jsonFiles.length === 0) return false;
      return jsonFiles.every(jf => {
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(dirFull, jf), 'utf8'));
          return parsed && typeof parsed.workspace_root === 'string' && synthWsRx.test(parsed.workspace_root);
        } catch (_) {
          return false;
        }
      });
    };
    if (fs.existsSync(waveRootDir)) {
      for (const ent of fs.readdirSync(waveRootDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const dirFull = path.join(waveRootDir, ent.name);
        if (isSyntheticWaveDir(dirFull)) {
          fs.rmSync(dirFull, { recursive: true, force: true });
        }
      }
      const remainingSynthetic = fs.readdirSync(waveRootDir, { withFileTypes: true })
        .filter(ent => ent.isDirectory() && isSyntheticWaveDir(path.join(waveRootDir, ent.name)));
      assert.strictEqual(
        remainingSynthetic.length,
        0,
        `Synthetic wave-manifest sweep left ${remainingSynthetic.length} orphan director(ies) in ${waveRootDir}`
      );
    }
  } catch (waveSweepErr) {
    console.error(`  [Wave Sweep] FAILED [ERR]: ${waveSweepErr && waveSweepErr.message ? waveSweepErr.message : String(waveSweepErr)}`);
    process.exit(1);
  }

  // Gate 51: 1.51 RFC-001/002/003/004 Audit Remediation (DEF-C1..C6)
  if (shouldRunGate('1.51')) {
  total++;
  const g51Start = Date.now();
  const g51Name = '1.51 RFC-001/002/003/004 Audit Remediation (DEF-C1..C6)';
  const os51 = require('node:os');
  const crypto51 = require('node:crypto');
  const srv51 = require(SERVER_PATH);
  const pgState51 = require(path.join(__dirname, 'pg_state.js'));
  const pgDb51 = require(path.join(__dirname, 'pg_db.js'));
  const pgVer51 = require(path.join(__dirname, 'pg_verifier.js'));
  const tmpBase51 = fs.mkdtempSync(path.join(os51.tmpdir(), 'pg_g51_'));
  const tmpDb51 = path.join(tmpBase51, 'plans51.db');
  const wsCold51 = path.join(tmpBase51, 'ws_cold51');
  const wsScope51 = path.join(tmpBase51, 'ws_scope51');
  const wsCcplan51 = path.join(tmpBase51, 'ws_ccplan51');
  const wsDbHotfix51 = path.join(tmpBase51, 'ws_dbhotfix51');
  const wsMdEmoji51 = path.join(tmpBase51, 'ws_md_emoji51');
  const wsStrictMd51 = path.join(tmpBase51, 'ws_strict_md51');
  const isoPgDir51 = path.join(tmpBase51, 'iso_pg_deploy51');
  const isoHome51 = path.join(tmpBase51, 'iso_home51');
  const legDbPath51 = path.join(tmpBase51, 'legacy_non_strict51.db');
  const prevPlansDb51 = process.env.PLANNING_GUARD_PLANS_DB;
  const prevSqliteOnly51 = process.env.PLANNING_GUARD_SQLITE_ONLY;
  const prevReceipts51 = srv51.RECEIPTS_FILE;
  process.env.PLANNING_GUARD_PLANS_DB = tmpDb51;
  process.env.PLANNING_GUARD_SQLITE_ONLY = '1';
  try {
    // (1) DEF-C1: Cold workspace with no locked cplan blocks go/sprint with BLOCKED_BY_MISSING_PLAN
    fs.mkdirSync(wsCold51, { recursive: true });
    for (const cmd of ['go', 'sprint']) {
      const noPlanUnlock = srv51.handleToolCall('planning_approve_execution', {
        developer_confirmation: cmd,
        workspace_path: wsCold51,
        bypass_model_gate: true
      });
      assert.strictEqual(noPlanUnlock.isError, true, `Cold workspace "${cmd}" without plan must error`);
      assert.ok(noPlanUnlock.content[0].text.includes('BLOCKED_BY_MISSING_PLAN'), `Expected BLOCKED_BY_MISSING_PLAN for "${cmd}", got: ${noPlanUnlock.content[0].text}`);
    }

    // (2) DEF-C2 + DEF-C6: cplan populates blast_radius, safe_write_file blocks dirname sibling, preserves BOM, and Stage-2 guards propose_tradeoffs / empty request_approval
    fs.mkdirSync(path.join(wsScope51, 'src'), { recursive: true });
    const allowedBom51 = path.join(wsScope51, 'src', 'allowed_bom.js');
    const siblingJs51 = path.join(wsScope51, 'src', 'sibling.js');
    fs.writeFileSync(allowedBom51, '\uFEFFconst a51 = 1;\nmodule.exports = { a51 };\n', 'utf8');
    fs.writeFileSync(siblingJs51, 'const sib51 = 1;\n', 'utf8');

    const emptyReq51 = srv51.handleToolCall('planning_request_approval', {
      summary_of_consensus: 'Empty plan rejection test',
      action_plan: [],
      workspace_path: wsScope51
    });
    assert.strictEqual(emptyReq51.isError, true, 'planning_request_approval with empty steps must error');
    assert.ok(emptyReq51.content[0].text.includes('BLOCKED_BY_EMPTY_PLAN'), `Expected BLOCKED_BY_EMPTY_PLAN, got: ${emptyReq51.content[0].text}`);

    const cplanScope51 = srv51.handleToolCall('planning_cplan', {
      workspace_path: wsScope51,
      feature: 'Gate 51 Scope & Receipt Test',
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Update allowed_bom.js', verify: 'node --check src/allowed_bom.js', contract: 'Preserve BOM and enforce scope' }],
      ir_ops: [{ step: 1, seq: '1.1', verb: 'EDIT', file: 'src/allowed_bom.js', locator: 'const a51 = 1;', lines: 'L1-2', spec: 'Bump a51' }],
      blind_spots: ['BS_01: test sibling block and BOM preservation'],
      bypass_model_gate: true
    });
    assert.ok(!cplanScope51.isError && cplanScope51.content[0].text.includes('CCPLAN_PASSED'), `Scope cplan must pass: ${cplanScope51.content[0].text}`);
    const scopeEntry51 = pgState51.getWorkspaceEntry(wsScope51);
    assert.ok(
      scopeEntry51.state.blast_radius &&
      Array.isArray(scopeEntry51.state.blast_radius.affected_files) &&
      scopeEntry51.state.blast_radius.affected_files.some(f => /src\/allowed_bom\.js$/i.test(String(f).replace(/\\/g, '/'))),
      `cplan must auto-populate blast_radius.affected_files from step targets (got: ${JSON.stringify(scopeEntry51.state.blast_radius)})`
    );

    const unlockScope51 = srv51.handleToolCall('planning_approve_execution', {
      workspace_path: wsScope51,
      developer_confirmation: 'sprint',
      apply_compiled_patches: false,
      bypass_model_gate: true
    });
    assert.ok(!unlockScope51.isError, `Scope unlock failed: ${unlockScope51.content[0].text}`);

    const activeTradeoff51 = srv51.handleToolCall('planning_propose_tradeoffs', {
      workspace_path: wsScope51,
      feature: 'Clobber Attempt'
    });
    assert.strictEqual(activeTradeoff51.isError, true, 'planning_propose_tradeoffs must block during STAGE_2_EXECUTION');
    assert.ok(activeTradeoff51.content[0].text.includes('BLOCKED_BY_ACTIVE_SPRINT'), `Expected BLOCKED_BY_ACTIVE_SPRINT, got: ${activeTradeoff51.content[0].text}`);
    assert.strictEqual(pgState51.getWorkspaceEntry(wsScope51).state.stage, 'STAGE_2_EXECUTION', 'Blocked propose_tradeoffs must leave STAGE_2_EXECUTION intact');

    const siblingWrite51 = srv51.handleToolCall('planning_safe_write_file', {
      workspace_path: wsScope51,
      target_file: siblingJs51,
      content: 'const sib51 = 2;\n'
    });
    assert.strictEqual(siblingWrite51.isError, true, 'Sibling file in same directory outside blast_radius must be blocked');
    assert.ok(siblingWrite51.content[0].text.includes('BLOCKED_BY_SAFE_WRITE_FENCE'), `Expected BLOCKED_BY_SAFE_WRITE_FENCE, got: ${siblingWrite51.content[0].text}`);

    const bomWrite51 = srv51.handleToolCall('planning_safe_write_file', {
      workspace_path: wsScope51,
      target_file: allowedBom51,
      content: 'const a51 = 2;\nmodule.exports = { a51 };\n'
    });
    assert.ok(!bomWrite51.isError, `In-scope BOM safe_write_file failed: ${bomWrite51.content[0].text}`);
    const bomBytes51 = fs.readFileSync(allowedBom51);
    assert.ok(bomBytes51[0] === 0xEF && bomBytes51[1] === 0xBB && bomBytes51[2] === 0xBF, 'planning_safe_write_file must preserve pre-existing UTF-8 BOM on overwrite');

    // (3) DEF-C3: require_receipt=1 on VERIFY step + legacy non-STRICT 6-core-table rebuild to STRICT
    const wsScopeHash51 = crypto51.createHash('sha256').update(path.resolve(wsScope51).replace(/\\/g, '/').toLowerCase()).digest('hex').slice(0, 16);
    const dbCheck51 = pgDb51.openPlansDb(tmpDb51);
    const stepReqRow51 = dbCheck51.prepare('SELECT step_id, require_receipt FROM steps WHERE program_id = ? AND step_num = 1').get(`PRG-${wsScopeHash51}`);
    assert.ok(stepReqRow51 && Number(stepReqRow51.require_receipt) === 1, `Step declaring [VERIFY_1] must store require_receipt=1 (got: ${JSON.stringify(stepReqRow51)})`);
    assert.throws(() => {
      dbCheck51.prepare("UPDATE steps SET status = 'COMPLETED' WHERE step_id = ?").run(stepReqRow51.step_id);
    }, /ERR_KERNEL_RECEIPT_REQUIRED/, 'trg_step_require_receipt must block COMPLETED update without VERIFIED_PASS receipt');
    pgDb51.closePlansDb(dbCheck51);

    const SqliteSync51 = pgDb51.getDatabaseSync();
    const legRaw51 = new SqliteSync51(legDbPath51);
    legRaw51.exec(`
      CREATE TABLE programs (program_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL UNIQUE, workspace_root TEXT NOT NULL, feature TEXT NOT NULL, plan_path TEXT, plan_view_path TEXT, plan_nonce TEXT, plan_version TEXT DEFAULT '4.2', executor_profile TEXT DEFAULT 'hydrogen', working_tree_hash TEXT, workflow_phase TEXT DEFAULT 'PLAN_LOCKED', active_wave INTEGER DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE waves (wave_id TEXT PRIMARY KEY, program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE, wave_num INTEGER NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING', remediation_pass_count INTEGER NOT NULL DEFAULT 0, plan_path TEXT, plan_nonce TEXT, conversation_id TEXT, updated_at TEXT NOT NULL, UNIQUE(program_id, wave_num));
      CREATE TABLE steps (step_id TEXT PRIMARY KEY, wave_id TEXT NOT NULL REFERENCES waves(wave_id) ON DELETE CASCADE, program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE, step_num INTEGER NOT NULL, title TEXT NOT NULL, model_tier TEXT NOT NULL DEFAULT 'HYDROGEN_HIGH', status TEXT NOT NULL DEFAULT 'PENDING', require_receipt INTEGER NOT NULL DEFAULT 0, tree_hash_after TEXT, verify_cmd TEXT, fast_verify_cmd TEXT, contract_text TEXT, assert_text TEXT, probe_text TEXT, hygiene_text TEXT, sweep_text TEXT, complete_flags_json TEXT, is_stale INTEGER NOT NULL DEFAULT 0, stale_reason TEXT, summary TEXT, completed_at TEXT, UNIQUE(wave_id, step_num));
      CREATE TABLE ops (op_id TEXT PRIMARY KEY, step_id TEXT NOT NULL REFERENCES steps(step_id) ON DELETE CASCADE, program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE, op_code TEXT NOT NULL, verb TEXT NOT NULL, target_file TEXT NOT NULL, start_line INTEGER, end_line INTEGER, anchor_text TEXT, spec_text TEXT, expected_sha256 TEXT, patch_blob_hash TEXT, status TEXT NOT NULL DEFAULT 'PENDING');
      CREATE TABLE step_companions (companion_id TEXT PRIMARY KEY, step_id TEXT NOT NULL REFERENCES steps(step_id) ON DELETE CASCADE, program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE, companion_file TEXT NOT NULL, companion_kind TEXT NOT NULL DEFAULT 'AUTO', source_file TEXT, UNIQUE(step_id, companion_file));
      CREATE TABLE defects (defect_id TEXT PRIMARY KEY, program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE, workspace_hash TEXT NOT NULL, severity TEXT NOT NULL DEFAULT 'P1', status TEXT NOT NULL DEFAULT 'OPEN', wave_num INTEGER, step_num INTEGER, target_file TEXT, summary TEXT NOT NULL, source TEXT DEFAULT 'planning-guard', remediation_op_id TEXT REFERENCES ops(op_id) ON DELETE SET NULL, resolution TEXT, created_at TEXT NOT NULL, resolved_at TEXT);
      CREATE TABLE receipts (receipt_id TEXT PRIMARY KEY, program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE, step_id TEXT REFERENCES steps(step_id) ON DELETE SET NULL, step_num INTEGER NOT NULL, status TEXT NOT NULL, command TEXT, passed_count INTEGER DEFAULT 0, failed_count INTEGER DEFAULT 0, working_tree_hash TEXT, receipt_sig TEXT, created_at TEXT NOT NULL) STRICT;
      INSERT INTO programs (program_id, workspace_hash, workspace_root, feature, created_at, updated_at) VALUES ('PRG-leg51', 'leg51hash', '/tmp/leg51', 'Legacy Non-STRICT Rows', '2026-01-01', '2026-01-01');
      INSERT INTO waves (wave_id, program_id, wave_num, label, status, updated_at) VALUES ('PRG-leg51:W1', 'PRG-leg51', 1, 'W1', 'ACTIVE', '2026-01-01');
      INSERT INTO steps (step_id, wave_id, program_id, step_num, title, verify_cmd) VALUES ('PRG-leg51:W1:S1', 'PRG-leg51:W1', 'PRG-leg51', 1, 'Preserved Step', 'node -v');
      INSERT INTO ops (op_id, step_id, program_id, op_code, verb, target_file) VALUES ('PRG-leg51:W1:S1:OP_1.1', 'PRG-leg51:W1:S1', 'PRG-leg51', 'OP_1.1', 'EDIT', 'src/a.js');
      INSERT INTO step_companions (companion_id, step_id, program_id, companion_file) VALUES ('CMP-51', 'PRG-leg51:W1:S1', 'PRG-leg51', 'src/a.min.js');
      INSERT INTO defects (defect_id, program_id, workspace_hash, summary, created_at) VALUES ('DEF-51', 'PRG-leg51', 'leg51hash', 'Preserved defect', '2026-01-01');
      PRAGMA user_version = 5;
    `);
    legRaw51.close();

    const legMig51 = pgDb51.ensurePlansDbMigrated(legDbPath51);
    assert.strictEqual(legMig51.ok, true, `Legacy core STRICT migration failed: ${JSON.stringify(legMig51)}`);
    const legVerifyDb51 = pgDb51.openPlansDb({ dbPath: legDbPath51, readonly: true });
    for (const tbl of ['programs', 'waves', 'steps', 'ops', 'step_companions', 'defects']) {
      const tblSql = legVerifyDb51.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(tbl);
      assert.ok(tblSql && /\bSTRICT\b/i.test(tblSql.sql), `Core table ${tbl} must be rebuilt as STRICT (got: ${tblSql && tblSql.sql})`);
      const cnt = legVerifyDb51.prepare(`SELECT COUNT(*) AS cnt FROM ${tbl}`).get();
      assert.strictEqual(Number(cnt.cnt), 1, `Migrated core table ${tbl} must preserve its existing row`);
    }
    const fkViolations51 = legVerifyDb51.prepare('PRAGMA foreign_key_check').all();
    assert.strictEqual(fkViolations51.length, 0, `Migrated DB must have 0 FK violations (got: ${JSON.stringify(fkViolations51)})`);
    pgDb51.closePlansDb(legVerifyDb51);

    // (4) DEF-C4: auto_ccplan BOM, forbidden git command in CMD/VERIFY, 0-step blueprint block, and VER: 4.0 auto_ccplan execution
    fs.mkdirSync(path.join(wsCcplan51, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wsCcplan51, 'src', 'mod51.js'), 'const m51 = 1;\nmodule.exports = { m51 };\n', 'utf8');

    const bomPlanVer51 = pgVer51.verifyBlueprintDeterministic('\uFEFF[ANIR_PLAN | VER: 5.0 | PROFILE: HYDROGEN]\n[STEP_1 | TITLE: BOM Check]\n[OP_1.1: EDIT src/mod51.js #L1-L2 | ANCHOR: "const m51 = 1;" | SPEC: x]\n[VERIFY_1: node --check src/mod51.js]', wsCcplan51);
    assert.strictEqual(bomPlanVer51.ok, false, 'Leading UTF-8 BOM in blueprint must fail verifyBlueprintDeterministic');
    assert.ok(bomPlanVer51.blockers.some(b => b.includes('BLUEPRINT_HYGIENE') && b.includes('BOM')), `Expected BLUEPRINT_HYGIENE BOM blocker, got: ${JSON.stringify(bomPlanVer51.blockers)}`);

    const gitCmdVer51 = pgVer51.verifyBlueprintDeterministic('[ANIR_PLAN | VER: 5.0 | PROFILE: HYDROGEN]\n[STEP_1 | TITLE: Git Cmd Check]\n[OP_1.1: EDIT src/mod51.js #L1-L2 | ANCHOR: "const m51 = 1;" | SPEC: x]\n[CMD_1: git commit -m bad]\n[VERIFY_1: git push origin main]', wsCcplan51);
    assert.strictEqual(gitCmdVer51.ok, false, 'Forbidden git commands in [CMD_1]/[VERIFY_1] must fail verifyBlueprintDeterministic');
    assert.ok(gitCmdVer51.blockers.some(b => b.includes('CMD_FIREWALL_BLOCKED') && b.includes('CMD_1')), `Expected CMD_FIREWALL_BLOCKED on CMD_1, got: ${JSON.stringify(gitCmdVer51.blockers)}`);
    assert.ok(gitCmdVer51.blockers.some(b => b.includes('CMD_FIREWALL_BLOCKED') && b.includes('VERIFY_1')), `Expected CMD_FIREWALL_BLOCKED on VERIFY_1, got: ${JSON.stringify(gitCmdVer51.blockers)}`);

    const zeroStepPlan51 = path.join(wsCcplan51, 'zero_step51.md');
    fs.writeFileSync(zeroStepPlan51, '[ANIR_PLAN | VER: 5.0 | PROFILE: HYDROGEN]\n[BLIND_SPOTS: BS_01: zero steps]\n', 'utf8');
    const zeroStepCplan51 = srv51.handleToolCall('planning_cplan', {
      workspace_path: wsCcplan51,
      feature: 'Zero Step Rejection Test',
      plan_path: zeroStepPlan51,
      bypass_model_gate: true
    });
    assert.strictEqual(zeroStepCplan51.isError, true, '0-step blueprint must be rejected by planning_cplan');
    assert.ok(zeroStepCplan51.content[0].text.includes('BLOCKED_BY_EMPTY_PLAN'), `Expected BLOCKED_BY_EMPTY_PLAN, got: ${zeroStepCplan51.content[0].text}`);

    const v4AutoPlan51 = path.join(wsCcplan51, 'v4_auto51.md');
    fs.writeFileSync(v4AutoPlan51, [
      '[ANIR_PLAN | VER: 4.0 | PROFILE: HYDROGEN | GROUNDING: VERIFIED]',
      '[BLIND_SPOTS: BS_01: verify auto_ccplan runs for v4.0]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: V4 Auto CCPLAN Check]',
      '[OP_1.1: EDIT src/mod51.js #L1-L2 | ANCHOR: "const m51 = 1;" | SPEC: bump]',
      '[VERIFY_1: node --check src/mod51.js]'
    ].join('\n'), 'utf8');
    const v4AutoRes51 = srv51.handleToolCall('planning_cplan', {
      workspace_path: wsCcplan51,
      feature: 'V4 Auto CCPLAN Promotion',
      plan_path: v4AutoPlan51,
      bypass_model_gate: true
    });
    assert.ok(!v4AutoRes51.isError && v4AutoRes51.content[0].text.includes('CCPLAN_PASSED'), `VER: 4.0 blueprint with auto_ccplan default must auto-promote to CCPLAN_PASSED (got: ${v4AutoRes51.content[0].text})`);

    // (5) DEF-C5: db_error_log fast-path enforces retired/wrong-model gate
    fs.mkdirSync(wsDbHotfix51, { recursive: true });
    fs.writeFileSync(path.join(wsDbHotfix51, 'fix.sql'), '-- sql\n', 'utf8');
    const txRetiredSql51 = path.join(wsDbHotfix51, 'tx_retired.jsonl');
    fs.writeFileSync(txRetiredSql51, [
      JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Claude Sonnet 4 (Thinking).\nSqlException (0x80131904): Msg 207, Level 16, State 1, Invalid column name.' })
    ].join('\n') + '\n', 'utf8');
    const dbRetiredBlock51 = srv51.handleToolCall('planning_approve_execution', {
      fast_path: 'db_error_log',
      target_files: ['fix.sql'],
      transcript_path: txRetiredSql51,
      workspace_path: wsDbHotfix51
    });
    assert.strictEqual(dbRetiredBlock51.isError, true, 'db_error_log with retired Claude Sonnet 4 must be blocked');
    assert.ok(dbRetiredBlock51.content[0].text.includes('BLOCKED_BY_RETIRED_OR_WEAK_MODEL'), `Expected BLOCKED_BY_RETIRED_OR_WEAK_MODEL for db_error_log, got: ${dbRetiredBlock51.content[0].text}`);

    // (6) Markdown !NONASCII exemption for workspace_defaults vs explicit step-level [HYGIENE_1] !NONASCII & isolated Gate 47 @sym parity
    fs.mkdirSync(path.join(wsMdEmoji51, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(wsMdEmoji51, 'README.md'), '# \u{1F4BC} Fleet Overview\nClean ASCII body.\n', 'utf8');
    fs.writeFileSync(path.join(wsMdEmoji51, 'ok51.js'), 'const ok51 = 1;\nmodule.exports = { ok51 };\n', 'utf8');
    pgDb51.upsertWorkspaceDefaultsInSqlite(wsMdEmoji51, { hygiene: '!BOM | !EMDASH | !NONASCII' }, { dbPath: tmpDb51 });
    const planMdEmoji51 = path.join(wsMdEmoji51, 'plan_md_emoji51.md');
    fs.writeFileSync(planMdEmoji51, [
      '[ANIR_PLAN | VER: 5.0 | PROFILE: HYDROGEN | GROUNDING: EXEMPT]',
      '[BLIND_SPOTS: BS_01: Keep emoji in README.md while enforcing !NONASCII on JS via workspace_defaults]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Update README and JS]',
      '[OP_1.1: EDIT README.md #L1-L2 | ANCHOR: "Fleet Overview" | SPEC: Preserve UTF-8 emoji heading]',
      '[OP_1.2: EDIT ok51.js #L1-L2 | ANCHOR: "const ok51 = 1;" | SPEC: Keep JS ASCII]',
      '[VERIFY_1: node --check ok51.js]'
    ].join('\n'), 'utf8');
    const cplanMd51 = srv51.handleToolCall('planning_cplan', {
      workspace_path: wsMdEmoji51,
      feature: 'Markdown Emoji Workspace Defaults Check',
      plan_path: planMdEmoji51,
      bypass_model_gate: true
    });
    assert.ok(!cplanMd51.isError && cplanMd51.content[0].text.includes('CCPLAN_PASSED'), `Markdown emoji cplan must pass: ${cplanMd51.content[0].text}`);
    const unlockMd51 = srv51.handleToolCall('planning_approve_execution', {
      workspace_path: wsMdEmoji51,
      developer_confirmation: 'sprint',
      apply_compiled_patches: false,
      bypass_model_gate: true
    });
    assert.ok(!unlockMd51.isError, `Markdown emoji unlock failed: ${unlockMd51.content[0].text}`);
    const stepMdOk51 = srv51.handleToolCall('planning_step_complete', {
      workspace_path: wsMdEmoji51,
      step_number: 1,
      step_summary: 'Completed Markdown emoji update without step-level !NONASCII',
      auto_verify: true,
      verify_tree_change: false,
      skip_delta_check: true,
      bypass_model_gate: true
    });
    assert.ok(!stepMdOk51.isError, `workspace_defaults !NONASCII must allow UTF-8 emoji in .md when step_hygiene lacks !NONASCII (got: ${stepMdOk51.content[0].text})`);

    fs.mkdirSync(path.join(wsStrictMd51, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(wsStrictMd51, 'docs', 'strict.md'), '# Strict Docs\ncaf\u00E9\n', 'utf8');
    const planStrictMd51 = path.join(wsStrictMd51, 'plan_strict_md51.md');
    fs.writeFileSync(planStrictMd51, [
      '[ANIR_PLAN | VER: 5.0 | PROFILE: HYDROGEN | GROUNDING: EXEMPT]',
      '[BLIND_SPOTS: BS_01: Explicit step-level !NONASCII on Markdown file must still block]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Enforce strict ASCII on docs/strict.md]',
      '[OP_1.1: EDIT docs/strict.md #L1-L2 | ANCHOR: "# Strict Docs" | SPEC: Strict ASCII doc]',
      '[HYGIENE_1: file=docs/strict.md | !NONASCII]',
      '[VERIFY_1: node -e "process.exit(0)"]'
    ].join('\n'), 'utf8');
    const cplanStrict51 = srv51.handleToolCall('planning_cplan', {
      workspace_path: wsStrictMd51,
      feature: 'Strict Markdown Step Hygiene Check',
      plan_path: planStrictMd51,
      bypass_model_gate: true
    });
    assert.ok(!cplanStrict51.isError && cplanStrict51.content[0].text.includes('CCPLAN_PASSED'), `Strict Markdown cplan must pass: ${cplanStrict51.content[0].text}`);
    const unlockStrict51 = srv51.handleToolCall('planning_approve_execution', {
      workspace_path: wsStrictMd51,
      developer_confirmation: 'sprint',
      apply_compiled_patches: false,
      bypass_model_gate: true
    });
    assert.ok(!unlockStrict51.isError, `Strict Markdown unlock failed: ${unlockStrict51.content[0].text}`);
    const stepStrictFail51 = srv51.handleToolCall('planning_step_complete', {
      workspace_path: wsStrictMd51,
      step_number: 1,
      step_summary: 'Attempt strict Markdown completion with non-ASCII byte',
      auto_verify: true,
      verify_tree_change: false,
      skip_delta_check: true,
      bypass_model_gate: true
    });
    assert.strictEqual(stepStrictFail51.isError, true, 'Explicit step-level [HYGIENE_1: file=docs/strict.md | !NONASCII] must block non-ASCII in Markdown');
    assert.ok(/BLOCKED_BY_(?:AUTO_VERIFY_)?HYGIENE/.test(stepStrictFail51.content[0].text), `Expected hygiene block for explicit Markdown !NONASCII, got: ${stepStrictFail51.content[0].text}`);

    fs.mkdirSync(isoPgDir51, { recursive: true });
    fs.mkdirSync(isoHome51, { recursive: true });
    for (const copyRel of [...RUNTIME_FILES, 'package.json', 'verify.js']) {
      fs.copyFileSync(path.join(__dirname, copyRel), path.join(isoPgDir51, copyRel));
    }
    const isoGate47 = cp.spawnSync(process.execPath, [path.join(isoPgDir51, 'verify.js'), '--gate', '47'], {
      cwd: isoPgDir51,
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...process.env,
        HOME: isoHome51,
        USERPROFILE: isoHome51,
        PLANNING_GUARD_HOME_DIR: isoHome51,
        PLANNING_GUARD_PLANS_DB: path.join(tmpBase51, 'iso_plans47.db')
      }
    });
    assert.strictEqual(isoGate47.status, 0, `Isolated non-trunk Gate 47 must exit 0 (stderr: ${isoGate47.stderr}\nstdout: ${isoGate47.stdout})`);
    assert.ok(isoGate47.stdout.includes('TOTAL GATES: 1 | PASSED: 1'), `Isolated non-trunk Gate 47 must pass 1/1 (got: ${isoGate47.stdout})`);

    const g51Elapsed = Date.now() - g51Start;
    results.push({ name: g51Name, status: 'PASSED', elapsed: g51Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g51Name}... PASSED [OK] (${g51Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g51Elapsed = Date.now() - g51Start;
    results.push({ name: g51Name, status: 'FAILED', elapsed: g51Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g51Name}... FAILED [ERR] (${g51Elapsed}ms): ${err.message}`);
  } finally {
    try { pgDb51.closeAllPlansDbs(); } catch (cErr51) { void cErr51; }
    if (prevPlansDb51 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDb51;
    if (prevSqliteOnly51 === undefined) delete process.env.PLANNING_GUARD_SQLITE_ONLY;
    else process.env.PLANNING_GUARD_SQLITE_ONLY = prevSqliteOnly51;
    try {
      if (prevReceipts51 && fs.existsSync(prevReceipts51)) {
        const rs = JSON.parse(fs.readFileSync(prevReceipts51, 'utf8')) || {};
        for (const wDir of [wsCold51, wsScope51, wsCcplan51, wsDbHotfix51, wsMdEmoji51, wsStrictMd51]) {
          delete rs[path.resolve(wDir).toLowerCase().replace(/\\/g, '/')];
        }
        fs.writeFileSync(prevReceipts51, JSON.stringify(rs, null, 2), 'utf8');
      }
    } catch (recErr51) { void recErr51; }
    for (const wDir of [wsCold51, wsScope51, wsCcplan51, wsDbHotfix51, wsMdEmoji51, wsStrictMd51]) {
      try { pgState51.invalidateTreeHashCache(wDir); } catch (invErr51) { void invErr51; }
      try { srv51.clearWorkspaceBackups(wDir); } catch (bkErr51) { void bkErr51; }
      try {
        const sf = pgState51.resolveWorkspaceStateFile(wDir).filePath;
        pgState51.workspaceCache.delete(sf);
        if (fs.existsSync(sf)) fs.unlinkSync(sf);
      } catch (sfErr51) { void sfErr51; }
      try {
        const mf = srv51.getSprintManifestPath(wDir);
        if (mf && fs.existsSync(mf)) fs.unlinkSync(mf);
      } catch (mfErr51) { void mfErr51; }
    }
    try { if (fs.existsSync(tmpBase51)) fs.rmSync(tmpBase51, { recursive: true, force: true }); } catch (rmErr51) { void rmErr51; }
  }
  }

  // Gate 52: 1.52 RFC-001/002/003/004 Audit Remediation (P1-3, P2-2, P2-6, P3-2, P3-3)
  if (shouldRunGate('1.52')) {
  total++;
  const g52Start = Date.now();
  const g52Name = '1.52 Audit Remediation: Spaced OP Paths, Empty Tradeoffs, Agent Approval, Sub-Action Guard, JSONL Telemetry & Scoped Teardown';
  const os52 = require('node:os');
  const srv52 = require(SERVER_PATH);
  const pgState52 = require(path.join(__dirname, 'pg_state.js'));
  const pgDb52 = require(path.join(__dirname, 'pg_db.js'));
  const pgTel52 = require(path.join(__dirname, 'pg_telemetry.js'));
  const tmpBase52 = fs.mkdtempSync(path.join(os52.tmpdir(), 'pg_g52_'));
  const tmpDb52 = path.join(tmpBase52, 'plans52.db');
  const ws52 = path.join(tmpBase52, 'ws_52');
  const prevPlansDb52 = process.env.PLANNING_GUARD_PLANS_DB;
  const prevSqliteOnly52 = process.env.PLANNING_GUARD_SQLITE_ONLY;
  process.env.PLANNING_GUARD_PLANS_DB = tmpDb52;
  process.env.PLANNING_GUARD_SQLITE_ONLY = '1';
  try {
    fs.mkdirSync(ws52, { recursive: true });

    // 1. P2-2: extractStepTargetRelPaths handles whitespace around colons in [OP_1.1: EDIT: module.js]
    const rels52 = pgState52.extractStepTargetRelPaths([
      '[OP_1.1: EDIT: module.js]',
      '[OP_1.2: WRITE : sub/new_file.js #L1-10]'
    ], [], 1);
    assert.deepStrictEqual(rels52, ['module.js', 'sub/new_file.js'], `Expected spaced OP target paths, got: ${JSON.stringify(rels52)}`);

    // 2. P3-2a: planning_propose_tradeoffs rejects empty approaches and missing feature
    const emptyApp52 = srv52.handleToolCall('planning_propose_tradeoffs', {
      workspace_path: ws52,
      feature: 'ValidFeature52',
      candidate_approaches: []
    });
    assert.strictEqual(emptyApp52.isError, true, 'Empty candidate_approaches must return isError:true');
    assert.ok(emptyApp52.content[0].text.includes('BLOCKED_BY_EMPTY_TRADEOFFS'), `Expected BLOCKED_BY_EMPTY_TRADEOFFS, got: ${emptyApp52.content[0].text}`);

    const emptyFeat52 = srv52.handleToolCall('planning_propose_tradeoffs', {
      workspace_path: ws52,
      candidate_approaches: [{ name: 'A', pros: ['p'], cons: ['c'] }]
    });
    assert.strictEqual(emptyFeat52.isError, true, 'Missing feature must return isError:true');
    assert.ok(emptyFeat52.content[0].text.includes('BLOCKED_BY_EMPTY_TRADEOFFS'));

    // 3. P3-2b: planning_request_approval allows concise internal agent steps while blocking user delegation
    const okApp52 = srv52.handleToolCall('planning_request_approval', {
      workspace_path: ws52,
      action_plan: ['Edit mod.js', 'Run node test_mod.js']
    });
    assert.ok(!okApp52.isError, `Concise internal agent step "Run node test_mod.js" must not false-positive: ${JSON.stringify(okApp52)}`);

    const badApp52 = srv52.handleToolCall('planning_request_approval', {
      workspace_path: ws52,
      action_plan: ['In PowerShell, run `svn status`']
    });
    assert.strictEqual(badApp52.isError, true, 'User-directed shell delegation must remain blocked');
    assert.ok(badApp52.content[0].text.includes('BLOCKED_BY_ANTI_DELEGATION_MANDATE'));

    // 4. P3-3a: handleArchive rejects unsupported sub_action on baseline & invariant
    const badBase52 = srv52.handleToolCall('planning_archive', { action: 'baseline', sub_action: 'bogus_sub', workspace_path: ws52 });
    assert.strictEqual(badBase52.isError, true, 'Unsupported baseline sub_action must error');
    assert.ok(badBase52.content[0].text.includes('INVALID_SUB_ACTION'));

    const badInv52 = srv52.handleToolCall('planning_archive', { action: 'invariant', sub_action: 'bogus_inv', workspace_path: ws52 });
    assert.strictEqual(badInv52.isError, true, 'Unsupported invariant sub_action must error');
    assert.ok(badInv52.content[0].text.includes('INVALID_SUB_ACTION'));

    // 5. P3-3b: scanModelSelectionInChunk trims JSONL quote boundary cleanly
    const jsonlChunk52 = JSON.stringify({
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh).'
    });
    const parsedModel52 = pgTel52.scanModelSelectionInChunk(jsonlChunk52);
    assert.strictEqual(parsedModel52, 'Gemini 4 Hydrogen (XHigh)', `Expected clean model label without JSONL quote bleed, got: ${parsedModel52}`);

    // 6. P2-6 & P1-3: install.js purges legacy state.json with [1/6]..[6/6], uninstall.js & template scope strictly to serverDir with zero pgrep
    const instSrc52 = fs.readFileSync(path.join(__dirname, 'install.js'), 'utf8');
    const uninstSrc52 = fs.readFileSync(path.join(__dirname, 'uninstall.js'), 'utf8');
    const tplUninstPath52 = path.join(__dirname, '..', '_template', 'uninstall.js');
    for (let stepIdx = 1; stepIdx <= 6; stepIdx++) {
      assert.ok(instSrc52.includes(`[${stepIdx}/6]`), `install.js must contain step banner [${stepIdx}/6]`);
    }
    assert.ok(!instSrc52.includes('[1/4]') && !instSrc52.includes('[3/4]') && !instSrc52.includes('[1/5]') && !instSrc52.includes('[5/5]'), 'install.js step numbering must use [1/6]..[6/6] without stale [1/4], [3/4], or [1/5]..[5/5] banners');
    assert.ok(instSrc52.includes("'state.json'") && !instSrc52.includes('Initialise state.json'), 'install.js must purge legacy state.json instead of creating it');
    const uninstTargets52 = [['planning-guard/uninstall.js', uninstSrc52]];
    if (fs.existsSync(tplUninstPath52)) {
      uninstTargets52.push(['_template/uninstall.js', fs.readFileSync(tplUninstPath52, 'utf8')]);
    }
    for (const [label, src] of uninstTargets52) {
      assert.ok(!/\bpgrep\b/.test(src), `${label} must have zero pgrep references`);
      assert.ok(!src.includes('cmdLine.includes(serverName.toLowerCase())'), `${label} must not match broad serverName`);
      assert.ok(src.includes('isTargetDaemonCmd(cmdLine, targetServerDir)'), `${label} must scope teardown audit to targetServerDir`);
    }

    // 7. P2-2a: Destructive command firewall & bullet-prefixed [VERIFY_k]/[VERIFY] directives in pg_verifier.js
    const pgVerifier52 = require(path.join(__dirname, 'pg_verifier.js'));
    for (const dangerousCmd of [
      'rm -rf /tmp/bad',
      'Remove-Item -Path C:\\Temp\\x -Recurse -Force',
      'del /s /q C:\\Temp\\x',
      'sqlcmd -Q "DROP TABLE dbo.Samples"',
      'sqlcmd -Q "DROP DATABASE prod_db"',
      'sqlcmd -Q "TRUNCATE TABLE dbo.Samples"'
    ]) {
      const safeRes52 = pgVerifier52.validateVerifyCmdSafe(dangerousCmd, 1);
      assert.strictEqual(safeRes52.ok, false, `validateVerifyCmdSafe must block destructive command: ${dangerousCmd}`);
      assert.ok(safeRes52.errors.some(e => e.includes('BLOCKED_BY_UNSAFE_VERIFY_CMD')), `Expected BLOCKED_BY_UNSAFE_VERIFY_CMD for ${dangerousCmd}`);
    }
    const bulletWs52 = path.join(tmpBase52, 'ws_bullet_52');
    fs.mkdirSync(path.join(bulletWs52, 'src'), { recursive: true });
    fs.writeFileSync(path.join(bulletWs52, 'src', 'app52.js'), 'const a = 1;\n', 'utf8');
    const bulletMd52 = [
      '[ANIR_PLAN | VER: 4.2 | PROFILE: HYDROGEN]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Bullet verify check]',
      '[OP_1.1: EDIT src/app52.js #L1-L1 | ANCHOR: "a = 1" | SPEC: Bump a]',
      '- [VERIFY_1: rm -rf ./tmp_evil]',
      '* [VERIFY: del /s /q ./tmp_evil]'
    ].join('\n');
    const bulletVer52 = pgVerifier52.verifyBlueprintDeterministic(bulletMd52, bulletWs52);
    assert.strictEqual(bulletVer52.ok, false, 'Bullet-prefixed destructive verify directives must fail verifyBlueprintDeterministic');
    assert.ok(bulletVer52.blockers.some(b => b.includes('BLOCKED_BY_UNSAFE_VERIFY_CMD')), `Expected BLOCKED_BY_UNSAFE_VERIFY_CMD blocker, got: ${JSON.stringify(bulletVer52.blockers)}`);

    // 8. P2-2b: Failed auto_ccplan suppresses "Stage 1 blueprint verified" switchBanner in planning_cplan
    const badPlanPath52 = path.join(tmpBase52, 'bad_plan52.md');
    fs.writeFileSync(badPlanPath52, bulletMd52, 'utf8');
    const badCplanRes52 = srv52.handleToolCall('planning_cplan', {
      workspace_path: bulletWs52,
      feature: 'Failed AutoCCPlan Banner 52',
      plan_path: badPlanPath52,
      auto_ccplan: true
    });
    assert.ok(badCplanRes52 && !badCplanRes52.isError, 'planning_cplan should record disk plan while keeping workflow unpromoted');
    assert.strictEqual(badCplanRes52.content[0].text.includes('Stage 1 blueprint verified'), false, `Failed auto_ccplan must not emit Stage 1 blueprint verified: ${badCplanRes52.content[0].text}`);
    assert.ok(badCplanRes52.content[0].text.includes('FAILED deterministic verification'), `Expected remediation banner on failed auto_ccplan: ${badCplanRes52.content[0].text}`);

    // 9. P2-4: Non-VCS (working_tree_hash === 'untracked') detects target file modified after receipt.timestamp + 250ms
    const nonVcsWs52 = path.join(tmpBase52, 'ws_nonvcs_52');
    fs.mkdirSync(path.join(nonVcsWs52, 'src'), { recursive: true });
    const nonVcsMod52 = path.join(nonVcsWs52, 'src', 'mod52.js');
    fs.writeFileSync(nonVcsMod52, 'const v52 = 1;\n', 'utf8');
    const nonVcsPlanPath52 = path.join(tmpBase52, 'nonvcs_plan52.md');
    fs.writeFileSync(nonVcsPlanPath52, [
      '[ANIR_PLAN | VER: 4.2 | PROFILE: HYDROGEN]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Non-VCS target edit]',
      '[OP_1.1: EDIT src/mod52.js #L1-L1 | ANCHOR: "v52 = 1" | SPEC: Bump v52 to 2]',
      '[VERIFY_1: node --check src/mod52.js]'
    ].join('\n'), 'utf8');
    const nvCplan52 = srv52.handleToolCall('planning_cplan', {
      workspace_path: nonVcsWs52,
      feature: 'Non-VCS Stale Receipt 52',
      plan_path: nonVcsPlanPath52,
      auto_ccplan: true
    });
    assert.ok(!nvCplan52.isError && nvCplan52.content[0].text.includes('CCPLAN_PASSED'), `Expected non-VCS cplan CCPLAN_PASSED: ${nvCplan52.content[0].text}`);
    const nvApprove52 = srv52.handleToolCall('planning_approve_execution', {
      workspace_path: nonVcsWs52,
      developer_confirmation: 'go',
      bypass_model_gate: true
    });
    assert.ok(!nvApprove52.isError, `planning_approve_execution must succeed: ${nvApprove52.content[0].text}`);

    const recTs52 = new Date().toISOString();
    const nvWsKey52 = path.resolve(nonVcsWs52).toLowerCase().replace(/\\/g, '/');
    const nvSig52 = pgState52.computeReceiptSignature(nvWsKey52, 'untracked', 'VERIFIED_PASS', 0, 2, 0, 'node test52.js', [], recTs52);
    const nvRecIns52 = pgDb52.recordReceiptInSqlite(nonVcsWs52, {
      step_num: 1,
      status: 'VERIFIED_PASS',
      command: 'node test52.js',
      passed_count: 2,
      failed_count: 0,
      working_tree_hash: 'untracked',
      timestamp: recTs52,
      receipt_sig: nvSig52
    }, { dbPath: tmpDb52 });
    assert.strictEqual(nvRecIns52.ok, true, 'recordReceiptInSqlite for non-VCS stale check must succeed');

    fs.writeFileSync(nonVcsMod52, 'const v52 = 2;\n', 'utf8');
    const futureSec52 = (Date.now() + 5000) / 1000;
    fs.utimesSync(nonVcsMod52, futureSec52, futureSec52);

    const staleStepRes52 = srv52.handleToolCall('planning_step_complete', {
      workspace_path: nonVcsWs52,
      step_number: 1,
      summary: 'All tests passed after edit',
      require_verified_receipt: true,
      auto_verify: false,
      bypass_model_gate: true
    });
    assert.strictEqual(staleStepRes52.isError, true, 'Post-receipt target edit in non-VCS workspace must fail with stale execution receipt');
    assert.ok(staleStepRes52.content[0].text.includes('BLOCKED_BY_STALE_EXECUTION_RECEIPT'), `Expected BLOCKED_BY_STALE_EXECUTION_RECEIPT, got: ${staleStepRes52.content[0].text}`);

    const freshPastSec52 = (Date.now() - 2000) / 1000;
    fs.utimesSync(nonVcsMod52, freshPastSec52, freshPastSec52);
    const freshTs52 = new Date().toISOString();
    const freshSig52 = pgState52.computeReceiptSignature(nvWsKey52, 'untracked', 'VERIFIED_PASS', 0, 2, 0, 'node test52.js', [], freshTs52);
    pgDb52.recordReceiptInSqlite(nonVcsWs52, {
      step_num: 1,
      status: 'VERIFIED_PASS',
      command: 'node test52.js',
      passed_count: 2,
      failed_count: 0,
      working_tree_hash: 'untracked',
      timestamp: freshTs52,
      receipt_sig: freshSig52
    }, { dbPath: tmpDb52 });
    const freshStepRes52 = srv52.handleToolCall('planning_step_complete', {
      workspace_path: nonVcsWs52,
      step_number: 1,
      summary: 'All tests passed after fresh run',
      require_verified_receipt: true,
      auto_verify: false,
      bypass_model_gate: true
    });
    assert.ok(!freshStepRes52.isError, `Fresh non-VCS receipt must allow planning_step_complete: ${freshStepRes52.content[0].text}`);

    const g52Elapsed = Date.now() - g52Start;
    results.push({ name: g52Name, status: 'PASSED', elapsed: g52Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g52Name}... PASSED [OK] (${g52Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g52Elapsed = Date.now() - g52Start;
    results.push({ name: g52Name, status: 'FAILED', elapsed: g52Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g52Name}... FAILED [ERR] (${g52Elapsed}ms): ${err.message}`);
  } finally {
    try { pgDb52.closeAllPlansDbs(); } catch (cErr52) { void cErr52; }
    if (prevPlansDb52 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDb52;
    if (prevSqliteOnly52 === undefined) delete process.env.PLANNING_GUARD_SQLITE_ONLY;
    else process.env.PLANNING_GUARD_SQLITE_ONLY = prevSqliteOnly52;
    try {
      const sf52 = pgState52.resolveWorkspaceStateFile(ws52).filePath;
      pgState52.workspaceCache.delete(sf52);
      if (fs.existsSync(sf52)) fs.unlinkSync(sf52);
    } catch (sfErr52) { void sfErr52; }
    try { if (fs.existsSync(tmpBase52)) fs.rmSync(tmpBase52, { recursive: true, force: true }); } catch (rmErr52) { void rmErr52; }
  }
  }

  // Gate 53: Wave 3 Multi-Chat Lane Decoupling, Target Leases, Scoped Hash & Recovery
  if (shouldRunGate('1.53')) {
  total++;
  const g53Start = Date.now();
  const g53Name = '1.53 Wave 3 Multi-Chat Lane Decoupling: SQLite v6, Auto-Lanes, Target Leases, Scoped Tree Hash & Stale Recovery';
  const os53 = require('node:os');
  const srv53 = require(SERVER_PATH);
  const pgState53 = require(path.join(__dirname, 'pg_state.js'));
  const pgDb53 = require(path.join(__dirname, 'pg_db.js'));
  const tmpBase53 = fs.mkdtempSync(path.join(os53.tmpdir(), 'pg_g53_'));
  const tmpDb53 = path.join(tmpBase53, 'plans53.db');
  const migDb53 = path.join(tmpBase53, 'mig_v5_to_v6.db');
  const wsMulti53 = path.join(tmpBase53, 'ws_multi_53');
  const svnRepo53 = path.join(tmpBase53, 'svn_repo_53');
  const wsSvn53 = path.join(tmpBase53, 'ws_svn_53');
  const prevPlansDb53 = process.env.PLANNING_GUARD_PLANS_DB;
  const prevSqliteOnly53 = process.env.PLANNING_GUARD_SQLITE_ONLY;
  const trackedLanes53 = ['default'];
  process.env.PLANNING_GUARD_PLANS_DB = tmpDb53;
  process.env.PLANNING_GUARD_SQLITE_ONLY = '1';
  try {
    // 1. v5 -> v6 schema migration creating workspace_lanes and conversation_lanes
    const DbSync53 = pgDb53.getDatabaseSync();
    const v5Seed = new DbSync53(migDb53);
    v5Seed.exec(`
      CREATE TABLE programs (program_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, workspace_root TEXT NOT NULL, feature TEXT, active_wave INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'DISCUSSION', executor_profile TEXT DEFAULT 'hydrogen', plan_path TEXT, plan_view_path TEXT, plan_nonce TEXT, working_tree_hash TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE workspace_state (workspace_hash TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, stage TEXT NOT NULL DEFAULT 'STAGE_1_DISCUSSION', workflow_phase TEXT NOT NULL DEFAULT 'DISCUSSION', active_feature TEXT, plan_nonce TEXT, next_step INTEGER, next_step_model TEXT, execution_mode TEXT, working_tree_hash TEXT, state_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      PRAGMA user_version = 5;
    `);
    v5Seed.close();
    const migRes53 = pgDb53.ensurePlansDbMigrated(migDb53);
    assert.ok(migRes53 && migRes53.ok && migRes53.migrated && migRes53.userVersion === 6, `Expected v5 -> v6 migration (got: ${JSON.stringify(migRes53)})`);
    const v6CheckDb = pgDb53.openPlansDb({ dbPath: migDb53, readonly: true });
    const v6Tables = v6CheckDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('workspace_lanes', 'conversation_lanes')").all().map(r => r.name);
    pgDb53.closePlansDb(v6CheckDb);
    assert.strictEqual(v6Tables.sort().join(','), 'conversation_lanes,workspace_lanes', 'v6 migration must create workspace_lanes and conversation_lanes');

    // 2. 3+ concurrent chats auto-allocating 'default' and '<feature-slug>-<conv4>' lanes plus soft-cap 12 enforcement
    fs.mkdirSync(path.join(wsMulti53, 'src'), { recursive: true });
    for (const fname of ['a.js', 'b.js', 'c.js', 'overlap.js']) {
      fs.writeFileSync(path.join(wsMulti53, 'src', fname), `const v = 1;\nmodule.exports = { v };\n`, 'utf8');
    }
    const conv1 = '11111111-1111-4111-8111-111111111111';
    const conv2 = '22222222-2222-4222-8222-222222222222';
    const conv3 = '33333333-3333-4333-8333-333333333333';
    const conv4 = '44444444-4444-4444-8444-444444444444';

    const c1 = srv53.handleToolCall('planning_cplan', {
      workspace_path: wsMulti53,
      conversation_id: conv1,
      feature: 'Lane One Core',
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Edit a', verify: 'node --check src/a.js' }],
      ir_ops: [{ step: 1, seq: '1.1', verb: 'EDIT', file: 'src/a.js', locator: 'const v = 1;', lines: 'L1-2', spec: 'Update a' }],
      bypass_model_gate: true
    });
    assert.ok(!c1.isError && c1.content[0].text.includes('[LANE: default | ACTIVE_LANES: 1/12]'), `Chat 1 must bind to default lane: ${c1.content[0].text}`);

    const c2 = srv53.handleToolCall('planning_cplan', {
      workspace_path: wsMulti53,
      conversation_id: conv2,
      feature: 'Auth Fix',
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Edit b', verify: 'node --check src/b.js' }],
      ir_ops: [{ step: 1, seq: '1.1', verb: 'EDIT', file: 'src/b.js', locator: 'const v = 1;', lines: 'L1-2', spec: 'Update b' }],
      bypass_model_gate: true
    });
    assert.ok(!c2.isError && c2.content[0].text.includes('[LANE: auth-fix-2222 | ACTIVE_LANES: 2/12]'), `Chat 2 must auto-allocate auth-fix-2222: ${c2.content[0].text}`);
    trackedLanes53.push('auth-fix-2222');

    const c3 = srv53.handleToolCall('planning_cplan', {
      workspace_path: wsMulti53,
      conversation_id: conv3,
      feature: 'UI Polish',
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Edit c', verify: 'node --check src/c.js' }],
      ir_ops: [{ step: 1, seq: '1.1', verb: 'EDIT', file: 'src/c.js', locator: 'const v = 1;', lines: 'L1-2', spec: 'Update c' }],
      bypass_model_gate: true
    });
    assert.ok(!c3.isError && c3.content[0].text.includes('[LANE: ui-polish-3333 | ACTIVE_LANES: 3/12]'), `Chat 3 must auto-allocate ui-polish-3333: ${c3.content[0].text}`);
    trackedLanes53.push('ui-polish-3333');

    // Fill active lanes up to 12 and verify 13th chat triggers BLOCKED_BY_LANE_CAP
    for (let li = 4; li <= 12; li++) {
      const capLane = `extra-lane-${li}`;
      trackedLanes53.push(capLane);
      pgDb53.upsertWorkspaceLaneInSqlite(wsMulti53, {
        lane_id: capLane,
        feature: `Cap ${li}`,
        stage: 'AWAITING_APPROVAL',
        owner_conversation_id: `cap-conv-${li}`,
        leased_files: []
      }, { dbPath: tmpDb53 });
    }
    const cCap = srv53.handleToolCall('planning_cplan', {
      workspace_path: wsMulti53,
      conversation_id: conv4,
      feature: 'Thirteenth Chat',
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Edit overlap', verify: 'node --check src/overlap.js' }],
      ir_ops: [{ step: 1, seq: '1.1', verb: 'EDIT', file: 'src/overlap.js', locator: 'const v = 1;', lines: 'L1-2', spec: 'Update overlap' }],
      bypass_model_gate: true
    });
    assert.ok(cCap.isError && cCap.content[0].text.includes('BLOCKED_BY_LANE_CAP'), `13th active lane must trigger BLOCKED_BY_LANE_CAP: ${cCap.content[0].text}`);
    for (let li = 4; li <= 12; li++) {
      srv53.handleToolCall('planning_archive', { action: 'release_lane', lane: `extra-lane-${li}`, workspace_path: wsMulti53 });
    }

    // 3. Target-file overlap warning vs sibling AWAITING_APPROVAL and hard-block BLOCKED_BY_TARGET_FILE_CONFLICT at cplan & approve_execution
    const cOverlapWarn = srv53.handleToolCall('planning_cplan', {
      workspace_path: wsMulti53,
      conversation_id: conv4,
      feature: 'Overlap Warn',
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Edit b overlap', verify: 'node --check src/b.js' }],
      ir_ops: [{ step: 1, seq: '1.1', verb: 'EDIT', file: 'src/b.js', locator: 'const v = 1;', lines: 'L1-2', spec: 'Overlap b' }],
      bypass_model_gate: true
    });
    assert.ok(!cOverlapWarn.isError && cOverlapWarn.content[0].text.includes('[TARGET_FILE_OVERLAP_WARNING:') && cOverlapWarn.content[0].text.includes('auth-fix-2222'), `Expected TARGET_FILE_OVERLAP_WARNING vs sibling AWAITING_APPROVAL: ${cOverlapWarn.content[0].text}`);
    trackedLanes53.push('overlap-warn-4444');

    const approveLane2 = srv53.handleToolCall('planning_approve_execution', {
      workspace_path: wsMulti53,
      conversation_id: conv2,
      developer_confirmation: 'sprint',
      apply_compiled_patches: false,
      bypass_model_gate: true
    });
    assert.ok(!approveLane2.isError && approveLane2.content[0].text.includes('[LANE: auth-fix-2222 |'), `Lane 2 unlock failed: ${approveLane2.content[0].text}`);

    const approveOverlapBlocked = srv53.handleToolCall('planning_approve_execution', {
      workspace_path: wsMulti53,
      conversation_id: conv4,
      developer_confirmation: 'sprint',
      apply_compiled_patches: false,
      bypass_model_gate: true
    });
    assert.ok(approveOverlapBlocked.isError && approveOverlapBlocked.content[0].text.includes('BLOCKED_BY_TARGET_FILE_CONFLICT'), `Unlocking overlapping lane during active Stage 2 must block: ${approveOverlapBlocked.content[0].text}`);

    const conv5 = '55555555-5555-4555-8555-555555555555';
    const cplanConflictBlocked = srv53.handleToolCall('planning_cplan', {
      workspace_path: wsMulti53,
      conversation_id: conv5,
      feature: 'Conflict At Cplan',
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Edit b direct', verify: 'node --check src/b.js' }],
      ir_ops: [{ step: 1, seq: '1.1', verb: 'EDIT', file: 'src/b.js', locator: 'const v = 1;', lines: 'L1-2', spec: 'Direct conflict' }],
      bypass_model_gate: true
    });
    assert.ok(cplanConflictBlocked.isError && cplanConflictBlocked.content[0].text.includes('BLOCKED_BY_TARGET_FILE_CONFLICT'), `cplan overlapping active Stage 2 sibling must hard-block: ${cplanConflictBlocked.content[0].text}`);

    // 4. Lane-scoped working_tree_hash & verify_tree_change isolation in real SVN sandbox when Lane B mutates disjoint fileB.js
    cp.execFileSync('svnadmin', ['create', svnRepo53], { stdio: 'ignore', timeout: 20000, windowsHide: true });
    const svnUrl53 = require('node:url').pathToFileURL(svnRepo53).href;
    cp.execFileSync('svn', ['checkout', svnUrl53, wsSvn53], { stdio: 'ignore', timeout: 20000, windowsHide: true });
    fs.mkdirSync(path.join(wsSvn53, 'src'), { recursive: true });
    const fileA53 = path.join(wsSvn53, 'src', 'fileA.js');
    const fileB53 = path.join(wsSvn53, 'src', 'fileB.js');
    fs.writeFileSync(fileA53, 'const aVal = 1;\nmodule.exports = { aVal };\n', 'utf8');
    fs.writeFileSync(fileB53, 'const bVal = 1;\nmodule.exports = { bVal };\n', 'utf8');
    cp.execFileSync('svn', ['add', 'src'], { cwd: wsSvn53, stdio: 'ignore', timeout: 20000, windowsHide: true });
    cp.execFileSync('svn', ['commit', '-m', 'init'], { cwd: wsSvn53, stdio: 'ignore', timeout: 20000, windowsHide: true });

    const convA53 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const convB53 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const cplanA53 = srv53.handleToolCall('planning_cplan', {
      workspace_path: wsSvn53,
      conversation_id: convA53,
      feature: 'Lane A Feature',
      steps: [
        { step: 1, model: 'HYDROGEN_HIGH', title: 'Update fileA step 1', verify: 'node --check src/fileA.js' },
        { step: 2, model: 'HYDROGEN_HIGH', title: 'Finalize fileA step 2', verify: 'node --check src/fileA.js' }
      ],
      ir_ops: [
        { step: 1, seq: '1.1', verb: 'EDIT', file: 'src/fileA.js', locator: 'const aVal = 1;', lines: 'L1-2', spec: 'Update fileA step 1' },
        { step: 2, seq: '2.1', verb: 'EDIT', file: 'src/fileA.js', locator: 'module.exports', lines: 'L1-2', spec: 'Finalize fileA step 2' }
      ],
      bypass_model_gate: true
    });
    assert.ok(!cplanA53.isError, `Lane A cplan failed: ${cplanA53.content[0].text}`);
    const cplanB53 = srv53.handleToolCall('planning_cplan', {
      workspace_path: wsSvn53,
      conversation_id: convB53,
      feature: 'Lane B Feature',
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Update fileB', verify: 'node --check src/fileB.js' }],
      ir_ops: [{ step: 1, seq: '1.1', verb: 'EDIT', file: 'src/fileB.js', locator: 'const bVal = 1;', lines: 'L1-2', spec: 'Update fileB' }],
      bypass_model_gate: true
    });
    assert.ok(!cplanB53.isError && cplanB53.content[0].text.includes('[LANE: lane-b-feature-bbbb |'), `Lane B auto-decouple failed: ${cplanB53.content[0].text}`);
    trackedLanes53.push('lane-b-feature-bbbb');

    assert.ok(!srv53.handleToolCall('planning_approve_execution', {
      workspace_path: wsSvn53, conversation_id: convA53, developer_confirmation: 'sprint', apply_compiled_patches: false, bypass_model_gate: true
    }).isError);
    assert.ok(!srv53.handleToolCall('planning_approve_execution', {
      workspace_path: wsSvn53, conversation_id: convB53, developer_confirmation: 'sprint', apply_compiled_patches: false, bypass_model_gate: true
    }).isError);

    // Mutate fileB.js only; Lane A placebo check must still catch unchanged fileA.js despite dirty repo tree
    fs.writeFileSync(fileB53, 'const bVal = 2;\nmodule.exports = { bVal };\n', 'utf8');
    const placeboA53 = srv53.handleToolCall('planning_step_complete', {
      workspace_path: wsSvn53,
      conversation_id: convA53,
      step_number: 1,
      step_summary: 'Verified fileA updates',
      verify_tree_change: true,
      skip_delta_check: true,
      bypass_model_gate: true
    });
    assert.ok(placeboA53.isError && placeboA53.content[0].text.includes('BLOCKED_BY_PLACEBO_STEP_GATE'), `Lane A unchanged fileA.js must trigger BLOCKED_BY_PLACEBO_STEP_GATE even after Lane B edits fileB.js: ${placeboA53.content[0].text}`);

    // Now Lane A mutates fileA.js; step_complete succeeds without failing scope fence on sibling fileB.js
    fs.writeFileSync(fileA53, 'const aVal = 2;\nmodule.exports = { aVal };\n', 'utf8');
    const doneA53 = srv53.handleToolCall('planning_step_complete', {
      workspace_path: wsSvn53,
      conversation_id: convA53,
      step_number: 1,
      step_summary: 'Updated fileA cleanly',
      auto_verify: true,
      verify_cmd: 'node --check src/fileA.js',
      verify_tree_change: true,
      bypass_model_gate: true
    });
    assert.ok(!doneA53.isError && doneA53.content[0].text.includes('[VERIFY:PASS'), `Lane A step_complete must succeed while sibling fileB.js is dirty: ${doneA53.content[0].text}`);

    // 5 & 7. Stale >30m [STALE_LANE_LEASE], planning_get_status lane list + [STALE], and release_lane recovery leaving Lane A intact
    const staleIso53 = new Date(Date.now() - 45 * 60 * 1000).toISOString();
    const staleDb53 = pgDb53.openPlansDb({ dbPath: tmpDb53 });
    staleDb53.prepare('UPDATE workspace_lanes SET last_activity_at = ?, updated_at = ? WHERE lane_id = ?').run(staleIso53, staleIso53, 'lane-b-feature-bbbb');
    pgDb53.closePlansDb(staleDb53);

    const statusB53 = srv53.handleToolCall('planning_get_status', { workspace_path: wsSvn53, conversation_id: convB53 });
    assert.ok(!statusB53.isError, `Status check failed: ${statusB53.content[0].text}`);
    assert.ok(statusB53.content[0].text.includes('[LANE: lane-b-feature-bbbb | ACTIVE_LANES: 2/12]'), `Status must report [LANE: ... | ACTIVE_LANES: 2/12]: ${statusB53.content[0].text}`);
    assert.ok(statusB53.content[0].text.includes('[STALE]'), `Status must mark idle >30m lane as [STALE]: ${statusB53.content[0].text}`);

    const convC53 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const staleConflict53 = srv53.handleToolCall('planning_cplan', {
      workspace_path: wsSvn53,
      conversation_id: convC53,
      feature: 'Takeover FileB',
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Edit fileB', verify: 'node --check src/fileB.js' }],
      ir_ops: [{ step: 1, seq: '1.1', verb: 'EDIT', file: 'src/fileB.js', locator: 'const bVal = 2;', lines: 'L1-2', spec: 'Edit fileB' }],
      bypass_model_gate: true
    });
    assert.ok(staleConflict53.isError && staleConflict53.content[0].text.includes('BLOCKED_BY_TARGET_FILE_CONFLICT') && staleConflict53.content[0].text.includes('[STALE_LANE_LEASE'), `Conflict vs >30m idle sibling must emit [STALE_LANE_LEASE]: ${staleConflict53.content[0].text}`);

    const relB53 = srv53.handleToolCall('planning_archive', { action: 'release_lane', lane: 'lane-b-feature-bbbb', workspace_path: wsSvn53 });
    assert.ok(!relB53.isError && relB53.content[0].text.includes('LANE_RELEASED') && relB53.content[0].text.includes('active_lanes=1/12'), `release_lane must free only target lane: ${relB53.content[0].text}`);

    // Re-open Lane C on fileB.js so active sibling exists for xplan PASS assertion
    const cplanC53 = srv53.handleToolCall('planning_cplan', {
      workspace_path: wsSvn53,
      conversation_id: convC53,
      feature: 'Lane C Active Sibling',
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Edit fileB', verify: 'node --check src/fileB.js' }],
      ir_ops: [{ step: 1, seq: '1.1', verb: 'EDIT', file: 'src/fileB.js', locator: 'const bVal = 2;', lines: 'L1-2', spec: 'Edit fileB' }],
      bypass_model_gate: true
    });
    assert.ok(!cplanC53.isError && cplanC53.content[0].text.includes('[LANE: lane-c-active-sibling-cccc |'), `Lane C must acquire fileB.js cleanly after release_lane: ${cplanC53.content[0].text}`);
    trackedLanes53.push('lane-c-active-sibling-cccc');

    const doneA53S2 = srv53.handleToolCall('planning_step_complete', {
      workspace_path: wsSvn53,
      conversation_id: convA53,
      step_number: 2,
      step_summary: 'Finalized fileA cleanly',
      auto_verify: true,
      verify_cmd: 'node --check src/fileA.js',
      verify_tree_change: false,
      skip_delta_check: true,
      bypass_model_gate: true
    });
    assert.ok(!doneA53S2.isError, `Lane A Step 2 must complete cleanly: ${doneA53S2.content[0].text}`);

    // 6. mark_xplan_verdict:'PASS' auto-releases finished Lane A slot and emits [SIBLING_LANES_ACTIVE] + file-scoped svn commit
    const xplanPassA53 = srv53.handleToolCall('planning_get_status', {
      workspace_path: wsSvn53,
      conversation_id: convA53,
      mark_xplan_verdict: 'PASS',
      bypass_model_gate: true
    });
    assert.ok(!xplanPassA53.isError, `mark_xplan_verdict PASS failed: ${xplanPassA53.content[0].text}`);
    assert.ok(xplanPassA53.content[0].text.includes('[SIBLING_LANES_ACTIVE:'), `xplan PASS with active sibling must emit [SIBLING_LANES_ACTIVE:]: ${xplanPassA53.content[0].text}`);
    assert.ok(xplanPassA53.content[0].text.includes('svn commit src/fileA.js') && !xplanPassA53.content[0].text.includes('src/fileB.js'), `xplan PASS commit hint must scope strictly to src/fileA.js: ${xplanPassA53.content[0].text}`);
    const lanesAfterPass53 = pgDb53.listWorkspaceLanesInSqlite(wsSvn53, { dbPath: tmpDb53, status: 'ACTIVE' });
    assert.strictEqual(lanesAfterPass53.activeCount, 1, `Only Lane C must remain active after Lane A xplan PASS (got ${JSON.stringify(lanesAfterPass53.lanes)})`);
    assert.strictEqual(lanesAfterPass53.lanes[0].lane_id, 'lane-c-active-sibling-cccc');

    // 8. Regression: non-refinement planning_cplan and planning_reset_discussion both clear stale state.step_file_baselines
    const relC53 = srv53.handleToolCall('planning_archive', { action: 'release_lane', lane: 'lane-c-active-sibling-cccc', workspace_path: wsSvn53 });
    assert.ok(!relC53.isError, `Release Lane C failed before baseline reset check: ${relC53.content[0].text}`);

    const convR53 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const cplanBroad53 = srv53.handleToolCall('planning_cplan', {
      workspace_path: wsSvn53,
      conversation_id: convR53,
      feature: 'Broad Baseline Plan',
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Edit fileA and fileB', verify: 'node --check src/fileA.js' }],
      ir_ops: [
        { step: 1, seq: '1.1', verb: 'EDIT', file: 'src/fileA.js', locator: 'const aVal', lines: 'L1-2', spec: 'Edit fileA' },
        { step: 1, seq: '1.2', verb: 'EDIT', file: 'src/fileB.js', locator: 'const bVal', lines: 'L1-2', spec: 'Edit fileB' }
      ],
      bypass_model_gate: true
    });
    assert.ok(!cplanBroad53.isError, `Broad Baseline Plan cplan failed: ${cplanBroad53.content[0].text}`);
    const approveBroad53 = srv53.handleToolCall('planning_approve_execution', {
      workspace_path: wsSvn53,
      conversation_id: convR53,
      developer_confirmation: 'sprint',
      apply_compiled_patches: false,
      bypass_model_gate: true
    });
    assert.ok(!approveBroad53.isError, `Broad Baseline Plan approve failed: ${approveBroad53.content[0].text}`);

    const cplanNarrow53 = srv53.handleToolCall('planning_cplan', {
      workspace_path: wsSvn53,
      conversation_id: convR53,
      feature: 'Narrow FileA Remediation',
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Edit fileA only', verify: 'node --check src/fileA.js' }],
      ir_ops: [{ step: 1, seq: '1.1', verb: 'EDIT', file: 'src/fileA.js', locator: 'const aVal', lines: 'L1-2', spec: 'Edit fileA only' }],
      bypass_model_gate: true
    });
    assert.ok(!cplanNarrow53.isError, `Narrow FileA cplan failed: ${cplanNarrow53.content[0].text}`);

    fs.writeFileSync(fileB53, 'const bVal = 3;\nmodule.exports = { bVal };\n', 'utf8');
    const approveNarrow53 = srv53.handleToolCall('planning_approve_execution', {
      workspace_path: wsSvn53,
      conversation_id: convR53,
      developer_confirmation: 'sprint',
      apply_compiled_patches: false,
      bypass_model_gate: true
    });
    assert.ok(!approveNarrow53.isError && approveNarrow53.content[0].text.includes('EXECUTION GATE UNLOCKED'), `Narrow cplan approve must not trip on stale step_file_baselines: ${approveNarrow53.content[0].text}`);

    const resetR53 = srv53.handleToolCall('planning_reset_discussion', {
      workspace_path: wsSvn53,
      conversation_id: convR53
    });
    assert.ok(!resetR53.isError, `planning_reset_discussion failed: ${resetR53.content[0].text}`);
    const stateAfterReset53 = pgState53.getWorkspaceEntry({ workspace_path: wsSvn53, conversation_id: convR53 }).state;
    assert.deepStrictEqual(stateAfterReset53.step_file_baselines, {}, 'planning_reset_discussion must reset step_file_baselines to {}');

    const cplanFileBOnly53 = srv53.handleToolCall('planning_cplan', {
      workspace_path: wsSvn53,
      conversation_id: convR53,
      feature: 'Narrow FileB Remediation',
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Edit fileB only', verify: 'node --check src/fileB.js' }],
      ir_ops: [{ step: 1, seq: '1.1', verb: 'EDIT', file: 'src/fileB.js', locator: 'const bVal', lines: 'L1-2', spec: 'Edit fileB only' }],
      bypass_model_gate: true
    });
    assert.ok(!cplanFileBOnly53.isError, `Narrow FileB cplan failed: ${cplanFileBOnly53.content[0].text}`);

    fs.writeFileSync(fileA53, 'const aVal = 3;\nmodule.exports = { aVal };\n', 'utf8');
    const approveFileBOnly53 = srv53.handleToolCall('planning_approve_execution', {
      workspace_path: wsSvn53,
      conversation_id: convR53,
      developer_confirmation: 'sprint',
      apply_compiled_patches: false,
      bypass_model_gate: true
    });
    assert.ok(!approveFileBOnly53.isError && approveFileBOnly53.content[0].text.includes('EXECUTION GATE UNLOCKED'), `Post-reset narrow cplan approve must not trip on stale step_file_baselines: ${approveFileBOnly53.content[0].text}`);

    // 9. Regression (RFC-003): After xplan PASS / release_lane leaves 0 active lanes, planning_get_status must emit consistent 0/12 counts
    fs.writeFileSync(fileB53, 'const bVal = 4;\nmodule.exports = { bVal };\n', 'utf8');
    const doneR53 = srv53.handleToolCall('planning_step_complete', {
      workspace_path: wsSvn53,
      conversation_id: convR53,
      step_number: 1,
      step_summary: 'Updated fileB cleanly for zero-lane status parity check',
      auto_verify: true,
      verify_cmd: 'node --check src/fileB.js',
      verify_tree_change: true,
      bypass_model_gate: true
    });
    assert.ok(!doneR53.isError, `convR53 step_complete failed: ${doneR53.content[0].text}`);

    const xplanPassR53 = srv53.handleToolCall('planning_get_status', {
      workspace_path: wsSvn53,
      conversation_id: convR53,
      mark_xplan_verdict: 'PASS',
      bypass_model_gate: true
    });
    assert.ok(!xplanPassR53.isError, `convR53 mark_xplan_verdict PASS failed: ${xplanPassR53.content[0].text}`);
    assert.ok(xplanPassR53.content[0].text.includes('[LANE: default | ACTIVE_LANES: 0/12]'), `xplan PASS with 0 remaining active lanes must report ACTIVE_LANES: 0/12, got: ${xplanPassR53.content[0].text}`);
    assert.ok(xplanPassR53.content[0].text.includes('(0/12 active)'), `xplan PASS with 0 remaining active lanes must report (0/12 active), got: ${xplanPassR53.content[0].text}`);
    assert.strictEqual(xplanPassR53.content[0].text.includes('ACTIVE_LANES: 1/12'), false, `xplan PASS must not emit contradictory ACTIVE_LANES: 1/12, got: ${xplanPassR53.content[0].text}`);

    const postPassStatusR53 = srv53.handleToolCall('planning_get_status', {
      workspace_path: wsSvn53,
      conversation_id: convR53
    });
    assert.ok(!postPassStatusR53.isError, `Post-PASS planning_get_status failed: ${postPassStatusR53.content[0].text}`);
    assert.ok(postPassStatusR53.content[0].text.includes('[LANE: default | ACTIVE_LANES: 0/12]'), `Post-PASS status must report ACTIVE_LANES: 0/12, got: ${postPassStatusR53.content[0].text}`);
    assert.ok(postPassStatusR53.content[0].text.includes('(0/12 active)'), `Post-PASS status must report (0/12 active), got: ${postPassStatusR53.content[0].text}`);

    const relDefaultR53 = srv53.handleToolCall('planning_archive', { action: 'release_lane', lane: 'default', workspace_path: wsSvn53 });
    assert.ok(!relDefaultR53.isError && relDefaultR53.content[0].text.includes('active_lanes=0/12'), `release_lane default must report active_lanes=0/12: ${relDefaultR53.content[0].text}`);
    const idleStatus53 = srv53.handleToolCall('planning_get_status', { workspace_path: wsSvn53 });
    assert.ok(!idleStatus53.isError, `Idle planning_get_status failed: ${idleStatus53.content[0].text}`);
    assert.ok(idleStatus53.content[0].text.includes('[LANE: default | ACTIVE_LANES: 0/12]'), `Idle status with 0 active lanes must report ACTIVE_LANES: 0/12, got: ${idleStatus53.content[0].text}`);
    assert.ok(idleStatus53.content[0].text.includes('(0/12 active)'), `Idle status with 0 active lanes must report (0/12 active), got: ${idleStatus53.content[0].text}`);

    const g53Elapsed = Date.now() - g53Start;
    results.push({ name: g53Name, status: 'PASSED', elapsed: g53Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g53Name}... PASSED [OK] (${g53Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g53Elapsed = Date.now() - g53Start;
    results.push({ name: g53Name, status: 'FAILED', elapsed: g53Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g53Name}... FAILED [ERR] (${g53Elapsed}ms): ${err.message}`);
  } finally {
    try { pgDb53.closeAllPlansDbs(); } catch (cErr53) { void cErr53; }
    if (prevPlansDb53 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDb53;
    if (prevSqliteOnly53 === undefined) delete process.env.PLANNING_GUARD_SQLITE_ONLY;
    else process.env.PLANNING_GUARD_SQLITE_ONLY = prevSqliteOnly53;
    for (const wDir of [wsMulti53, wsSvn53]) {
      try { pgState53.invalidateTreeHashCache(wDir); } catch (invErr53) { void invErr53; }
      for (const lId of trackedLanes53) {
        try { srv53.clearWorkspaceBackups(wDir, lId); } catch (bkErr53) { void bkErr53; }
        try {
          const sf = pgState53.resolveWorkspaceStateFile({ workspace_path: wDir, lane: lId }).filePath;
          pgState53.workspaceCache.delete(sf);
          if (fs.existsSync(sf)) fs.unlinkSync(sf);
        } catch (sfErr53) { void sfErr53; }
        try {
          const mf = pgState53.getSprintManifestPath(wDir, lId);
          if (mf && fs.existsSync(mf)) fs.unlinkSync(mf);
        } catch (mfErr53) { void mfErr53; }
        try {
          const rd = pgState53.getWorkspaceRunnerDir(wDir, lId);
          if (rd && fs.existsSync(rd)) fs.rmSync(rd, { recursive: true, force: true });
        } catch (rdErr53) { void rdErr53; }
      }
    }
    try { if (fs.existsSync(tmpBase53)) fs.rmSync(tmpBase53, { recursive: true, force: true }); } catch (rmErr53) { void rmErr53; }
  }
  }

  // Gate 54: Fleet Live Interop Audit Remediation (DEF-1..DEF-3)
  if (shouldRunGate('1.54')) {
  total++;
  const g54Start = Date.now();
  const g54Name = '1.54 DEF-1..DEF-3 Regressions: Failed auto_ccplan Lock, Out-Of-Order Step Bypass Block & Named Lane Reset Release';
  const os54 = require('node:os');
  const srv54 = require(SERVER_PATH);
  const pgState54 = require(path.join(__dirname, 'pg_state.js'));
  const pgDb54 = require(path.join(__dirname, 'pg_db.js'));
  const tmpBase54 = fs.mkdtempSync(path.join(os54.tmpdir(), 'pg_g54_'));
  const tmpDb54 = path.join(tmpBase54, 'plans54.db');
  const wsDef1_54 = path.join(tmpBase54, 'ws_def1');
  const wsDef2_54 = path.join(tmpBase54, 'ws_def2');
  const wsDef3_54 = path.join(tmpBase54, 'ws_def3');
  const prevPlansDb54 = process.env.PLANNING_GUARD_PLANS_DB;
  const prevSqliteOnly54 = process.env.PLANNING_GUARD_SQLITE_ONLY;
  const trackedLanes54 = ['default'];
  process.env.PLANNING_GUARD_PLANS_DB = tmpDb54;
  process.env.PLANNING_GUARD_SQLITE_ONLY = '1';
  try {
    // 1. DEF-1: auto_ccplan failure blocks planning_approve_execution until remediated & promoted
    fs.mkdirSync(path.join(wsDef1_54, 'src'), { recursive: true });
    const fDef1 = path.join(wsDef1_54, 'src', 'a.js');
    fs.writeFileSync(fDef1, 'const a = 1;\nmodule.exports = { a };\n', 'utf8');
    const planDef1 = path.join(tmpBase54, 'plan_def1.md');
    const cleanDef1Lines = [
      '[ANIR_PLAN | VER: 4.2 | PROFILE: HYDROGEN | GROUNDING: VERIFIED]',
      '[BLIND_SPOTS: BS_01: Keep export intact]',
      '[STEP_1 | MODEL: HYDROGEN_HIGH | TITLE: Update a]',
      '[OP_1.1: EDIT src/a.js #L1-L2 | ANCHOR: "const a = 1;" | SPEC: Bump a to 2]',
      '[VERIFY_1: node --check src/a.js]'
    ];
    fs.writeFileSync(planDef1, '\uFEFF' + cleanDef1Lines.join('\n').replace('Bump a to 2', 'Bump a \u2014 to 2') + '\n', 'utf8');
    const cplanFail54 = srv54.handleToolCall('planning_cplan', {
      workspace_path: wsDef1_54,
      feature: 'DEF1 Failed AutoCcplan Gate',
      plan_path: planDef1,
      auto_ccplan: true,
      bypass_model_gate: true
    });
    assert.ok(!cplanFail54.isError && cplanFail54.content[0].text.includes('FAILED deterministic verification'), `Expected failed auto_ccplan banner: ${cplanFail54.content[0].text}`);

    const approveBlocked54 = srv54.handleToolCall('planning_approve_execution', {
      workspace_path: wsDef1_54,
      developer_confirmation: 'sprint',
      apply_compiled_patches: false,
      bypass_model_gate: true
    });
    assert.ok(approveBlocked54.isError && approveBlocked54.content[0].text.includes('BLOCKED_BY_FAILED_CCPLAN'), `Failed auto_ccplan must block planning_approve_execution: ${approveBlocked54.content[0].text}`);

    fs.writeFileSync(planDef1, cleanDef1Lines.join('\n') + '\n', 'utf8');
    const cplanPass54 = srv54.handleToolCall('planning_cplan', {
      workspace_path: wsDef1_54,
      feature: 'DEF1 Failed AutoCcplan Gate',
      plan_path: planDef1,
      auto_ccplan: true,
      bypass_model_gate: true
    });
    assert.ok(!cplanPass54.isError && cplanPass54.content[0].text.includes('CCPLAN_PASSED'), `Remediated blueprint must promote to CCPLAN_PASSED: ${cplanPass54.content[0].text}`);
    const approveOk54 = srv54.handleToolCall('planning_approve_execution', {
      workspace_path: wsDef1_54,
      developer_confirmation: 'sprint',
      apply_compiled_patches: false,
      bypass_model_gate: true
    });
    assert.ok(!approveOk54.isError && approveOk54.content[0].text.includes('EXECUTION GATE UNLOCKED'), `Promoted blueprint must unlock cleanly: ${approveOk54.content[0].text}`);

    // 2. DEF-2: Under go 1 on 2-step plan, step 2 before step 1 is blocked without bypassing Ghost Edit Gate
    fs.mkdirSync(path.join(wsDef2_54, 'src'), { recursive: true });
    const fDef2A = path.join(wsDef2_54, 'src', 's1.js');
    const fDef2B = path.join(wsDef2_54, 'src', 's2.js');
    fs.writeFileSync(fDef2A, 'const s1 = 1;\nmodule.exports = { s1 };\n', 'utf8');
    fs.writeFileSync(fDef2B, 'const s2 = 1;\nmodule.exports = { s2 };\n', 'utf8');
    const cplanDef2 = srv54.handleToolCall('planning_cplan', {
      workspace_path: wsDef2_54,
      feature: 'DEF2 Out Of Order Guard',
      steps: [
        { step: 1, model: 'HYDROGEN_HIGH', title: 'Edit s1', verify: 'node --check src/s1.js' },
        { step: 2, model: 'HYDROGEN_HIGH', title: 'Edit s2', verify: 'node --check src/s2.js' }
      ],
      ir_ops: [
        { step: 1, seq: '1.1', verb: 'EDIT', file: 'src/s1.js', locator: 'const s1 = 1;', lines: 'L1-2', spec: 'Bump s1' },
        { step: 2, seq: '2.1', verb: 'EDIT', file: 'src/s2.js', locator: 'const s2 = 1;', lines: 'L1-2', spec: 'Bump s2' }
      ],
      bypass_model_gate: true
    });
    assert.ok(!cplanDef2.isError && cplanDef2.content[0].text.includes('CCPLAN_PASSED'), `DEF2 cplan failed: ${cplanDef2.content[0].text}`);
    const go1Def2 = srv54.handleToolCall('planning_approve_execution', {
      workspace_path: wsDef2_54,
      developer_confirmation: 'go 1',
      apply_compiled_patches: false,
      bypass_model_gate: true
    });
    assert.ok(!go1Def2.isError, `DEF2 go 1 failed: ${go1Def2.content[0].text}`);

    const skipStep2 = srv54.handleToolCall('planning_step_complete', {
      workspace_path: wsDef2_54,
      step_number: 2,
      step_summary: 'Attempted step 2 skip',
      auto_verify: true,
      verify_tree_change: false,
      bypass_model_gate: true
    });
    assert.ok(skipStep2.isError && skipStep2.content[0].text.includes('BLOCKED_BY_STEP_OUT_OF_ORDER'), `Out-of-order Step 2 must return BLOCKED_BY_STEP_OUT_OF_ORDER: ${skipStep2.content[0].text}`);

    const ghostS1 = srv54.handleToolCall('planning_step_complete', {
      workspace_path: wsDef2_54,
      step_number: 1,
      step_summary: 'Ghost step 1 check',
      auto_verify: true,
      verify_tree_change: false,
      bypass_model_gate: true
    });
    assert.ok(ghostS1.isError && ghostS1.content[0].text.includes('BLOCKED_BY_GHOST_EDIT_GATE'), `Step 1 Ghost Edit Gate must remain intact after blocked Step 2 skip: ${ghostS1.content[0].text}`);

    fs.writeFileSync(fDef2A, 'const s1 = 2;\nmodule.exports = { s1 };\n', 'utf8');
    const doneS1 = srv54.handleToolCall('planning_step_complete', {
      workspace_path: wsDef2_54,
      step_number: 1,
      step_summary: 'Completed step 1 cleanly',
      auto_verify: true,
      verify_tree_change: false,
      bypass_model_gate: true
    });
    assert.ok(!doneS1.isError, `Step 1 completion failed: ${doneS1.content[0].text}`);

    const reUnlockDef2 = srv54.handleToolCall('planning_approve_execution', {
      workspace_path: wsDef2_54,
      developer_confirmation: 'go',
      apply_compiled_patches: false,
      bypass_model_gate: true
    });
    assert.ok(!reUnlockDef2.isError, `DEF2 re-unlock for Step 1 idempotent check failed: ${reUnlockDef2.content[0].text}`);

    const dupS1 = srv54.handleToolCall('planning_step_complete', {
      workspace_path: wsDef2_54,
      step_number: 1,
      step_summary: 'Idempotent step 1 update',
      auto_verify: true,
      verify_tree_change: false,
      bypass_model_gate: true
    });
    assert.ok(!dupS1.isError && dupS1.content[0].text.includes('IDEMPOTENT UPDATE'), `Idempotent Step 1 update must keep working: ${dupS1.content[0].text}`);

    // 3. DEF-3: planning_reset_discussion on named lane sets workspace_lanes.status=RELEASED & decrements ACTIVE_LANES
    fs.mkdirSync(path.join(wsDef3_54, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wsDef3_54, 'src', 'l1.js'), 'const l1 = 1;\n', 'utf8');
    fs.writeFileSync(path.join(wsDef3_54, 'src', 'l2.js'), 'const l2 = 1;\n', 'utf8');
    const convDef3A = '12121212-1212-4121-8121-121212121212';
    const convDef3B = '34343434-3434-4343-8343-343434343434';
    const cDef3A = srv54.handleToolCall('planning_cplan', {
      workspace_path: wsDef3_54,
      conversation_id: convDef3A,
      feature: 'Lane Base Alpha',
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Edit l1', verify: 'node --check src/l1.js' }],
      ir_ops: [{ step: 1, seq: '1.1', verb: 'EDIT', file: 'src/l1.js', locator: 'const l1 = 1;', lines: 'L1-1', spec: 'Update l1' }],
      bypass_model_gate: true
    });
    assert.ok(!cDef3A.isError && cDef3A.content[0].text.includes('[LANE: default | ACTIVE_LANES: 1/12]'), `First chat must acquire default lane: ${cDef3A.content[0].text}`);

    const cDef3B = srv54.handleToolCall('planning_cplan', {
      workspace_path: wsDef3_54,
      conversation_id: convDef3B,
      feature: 'Named Lane Beta',
      steps: [{ step: 1, model: 'HYDROGEN_HIGH', title: 'Edit l2', verify: 'node --check src/l2.js' }],
      ir_ops: [{ step: 1, seq: '1.1', verb: 'EDIT', file: 'src/l2.js', locator: 'const l2 = 1;', lines: 'L1-1', spec: 'Update l2' }],
      bypass_model_gate: true
    });
    assert.ok(!cDef3B.isError && cDef3B.content[0].text.includes('[LANE: named-lane-beta-3434 | ACTIVE_LANES: 2/12]'), `Second chat must acquire named-lane-beta-3434: ${cDef3B.content[0].text}`);
    trackedLanes54.push('named-lane-beta-3434');

    const resetDef3B = srv54.handleToolCall('planning_reset_discussion', {
      workspace_path: wsDef3_54,
      lane: 'named-lane-beta-3434'
    });
    assert.ok(!resetDef3B.isError && resetDef3B.content[0].text.includes('STAGE_1_DISCUSSION'), `planning_reset_discussion failed: ${resetDef3B.content[0].text}`);

    const lanesDb54 = pgDb54.openPlansDb({ dbPath: tmpDb54, readonly: true });
    const wsHash54 = pgState54.computeWorkspaceHash(wsDef3_54);
    const betaRow54 = lanesDb54.prepare('SELECT status FROM workspace_lanes WHERE workspace_hash = ? AND lane_id = ?').get(wsHash54, 'named-lane-beta-3434');
    pgDb54.closePlansDb(lanesDb54);
    assert.strictEqual(betaRow54 && betaRow54.status, 'RELEASED', `workspace_lanes.status must be RELEASED after planning_reset_discussion (got: ${JSON.stringify(betaRow54)})`);

    const statusDef3A = srv54.handleToolCall('planning_get_status', {
      workspace_path: wsDef3_54,
      conversation_id: convDef3A
    });
    assert.ok(!statusDef3A.isError && statusDef3A.content[0].text.includes('[LANE: default | ACTIVE_LANES: 1/12]'), `ACTIVE_LANES must decrement to 1/12 after named lane reset: ${statusDef3A.content[0].text}`);

    const g54Elapsed = Date.now() - g54Start;
    results.push({ name: g54Name, status: 'PASSED', elapsed: g54Elapsed, error: null });
    console.log(`  [Gate ${total}] ${g54Name}... PASSED [OK] (${g54Elapsed}ms)`);
    passed++;
  } catch (err) {
    const g54Elapsed = Date.now() - g54Start;
    results.push({ name: g54Name, status: 'FAILED', elapsed: g54Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${g54Name}... FAILED [ERR] (${g54Elapsed}ms): ${err.message}`);
  } finally {
    try { pgDb54.closeAllPlansDbs(); } catch (cErr54) { void cErr54; }
    if (prevPlansDb54 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDb54;
    if (prevSqliteOnly54 === undefined) delete process.env.PLANNING_GUARD_SQLITE_ONLY;
    else process.env.PLANNING_GUARD_SQLITE_ONLY = prevSqliteOnly54;
    for (const wDir of [wsDef1_54, wsDef2_54, wsDef3_54]) {
      try { pgState54.invalidateTreeHashCache(wDir); } catch (invErr54) { void invErr54; }
      for (const lId of trackedLanes54) {
        try { srv54.clearWorkspaceBackups(wDir, lId); } catch (bkErr54) { void bkErr54; }
        try {
          const sf = pgState54.resolveWorkspaceStateFile({ workspace_path: wDir, lane: lId }).filePath;
          pgState54.workspaceCache.delete(sf);
          if (fs.existsSync(sf)) fs.unlinkSync(sf);
        } catch (sfErr54) { void sfErr54; }
        try {
          const mf = pgState54.getSprintManifestPath(wDir, lId);
          if (mf && fs.existsSync(mf)) fs.unlinkSync(mf);
        } catch (mfErr54) { void mfErr54; }
        try {
          const rd = pgState54.getWorkspaceRunnerDir(wDir, lId);
          if (rd && fs.existsSync(rd)) fs.rmSync(rd, { recursive: true, force: true });
        } catch (rdErr54) { void rdErr54; }
      }
    }
    try { if (fs.existsSync(tmpBase54)) fs.rmSync(tmpBase54, { recursive: true, force: true }); } catch (rmErr54) { void rmErr54; }
  }
  }

  console.log('\n================================================================================');
  console.log(`TOTAL GATES: ${total} | PASSED: ${passed} | FAILED: ${total - passed} | SUCCESS RATE: ${((passed / total) * 100).toFixed(1)}%`);
  console.log('Sponsored by Biomed Systems Limited (UK) - Enterprise MCP Advisory (ENQ-AUDIT | ENQ-MCP | ENQ-FLEET)');
  console.log('Direct 1-Click Commercial Dispatch via https://biobanking.co.uk/contact | https://gist.github.com/Tom-Zafred');
  console.log('================================================================================\n');

  if (passed !== total) {
    process.exit(1);
  }
  process.exit(0);
})();
