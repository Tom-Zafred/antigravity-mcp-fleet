#!/usr/bin/env node
/**
 * Standalone Zero-Dependency Verification Harness for RFC-003 (planning-guard v5.1.0)
 * Author: Tom Zafred (Biomed Systems Limited)
 * Standard: British English (en-GB) | Pure 7-Bit ASCII Output
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');
const http = require('node:http');
const cp = require('node:child_process');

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
console.log('        STANDALONE VERIFICATION HARNESS: RFC-003 planning-guard v5.1.0          ');
console.log('================================================================================\n');

const SERVER_PATH = path.join(__dirname, 'server.js');
const RUNTIME_FILES = ['pg_state.js', 'pg_telemetry.js', 'pg_defects.js', 'pg_verifier.js', 'pg_db.js', 'pg_compiler.js', 'pg_handlers.js', 'server.js'];
function readAllRuntimeSources() {
  return RUNTIME_FILES.map(f => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n');
}
let passed = 0;
let total = 0;
const results = [];

function runGate(name, fn) {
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
  for (const relFile of RUNTIME_FILES) {
    cp.execFileSync(process.execPath, ['-c', path.join(__dirname, relFile)], { stdio: 'pipe' });
  }
});

// Gate 2: Server Version & Tool Manifest Count
runGate('1.2 Server Metadata (v5.1.0) & 13-Tool Manifest Parity', () => {
  const serverContent = fs.readFileSync(SERVER_PATH, 'utf8');
  const allContent = readAllRuntimeSources();
  assert.ok(serverContent.includes("SERVER_VERSION = '5.1.0'"), 'Expected SERVER_VERSION = 5.1.0 in server.js');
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
  const stateFile = path.join(home, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash}.json`);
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
  const stateFile = path.join(home, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash}.json`);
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
  assert.strictEqual(out, 'planning-guard v5.1.0', `Expected 'planning-guard v5.1.0', got '${out}'`);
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
  const stateFile = path.join(home, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash}.json`);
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
  const stateFile = path.join(home, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash}.json`);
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
  const geminiMdPath = path.join(home, '.gemini', 'GEMINI.md');
  if (fs.existsSync(geminiMdPath)) {
    const gContent = fs.readFileSync(geminiMdPath, 'utf8');
    assert.ok((gContent.includes('Blind-Spot / Edge-Case Countermeasures') || gContent.includes('Blind-Spot Countermeasures')) && gContent.includes('"go <N>"'), 'GEMINI.md must contain PF-1 & Bounded Sprint invariants');
    if (shouldVerifyLiveHost) {
      assert.ok(gContent.includes('RFC-003 v5.1.0') && gContent.includes('Neon') && (gContent.includes('HYDROGEN_XHIGH') || gContent.includes('Hydrogen')), 'GEMINI.md must reflect RFC-003 v5.1.0 Neon/Hydrogen invariants');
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
    assert.ok(wsContent.includes("SERVER_VERSION = '5.1.0'"), 'Installed workstation server.js must be v5.1.0');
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
  const stateFile = path.join(home, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash}.json`);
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
  const stateFile = path.join(home, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash}.json`);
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
  const mockWs = path.join(__dirname, '__mock_verify_ws__');
  const mockPlan = path.join(mockWs, '__mock_plan__.md');
  const wsHash = require('node:crypto').createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(home, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash}.json`);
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
    const behavWs = path.join(__dirname, '__wave2_behav_ws__');
    const behavSvnRepo = path.join(require('node:os').tmpdir(), `__pg_gate15_svn_${process.pid}__`);
    const behavPlan = path.join(behavWs, 'plan.md');
    const behavTarget = path.join(behavWs, 'app.js');
    const behavTranscript = path.join(behavWs, 'transcript.jsonl');
    const behavWsKey = behavWs.toLowerCase().replace(/\\/g, '/');
    const behavHash = require('node:crypto').createHash('sha256').update(behavWsKey).digest('hex').substring(0, 16);
    const behavStateFile = path.join(home, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${behavHash}.json`);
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
  const mockWs = path.join(__dirname, '__mock_verify_v30_ws__');
  const mockPlan = path.join(mockWs, '__mock_plan_v30__.md');
  const mockTarget = path.join(mockWs, '__mock_fplan_target__.js');
  const mockTranscript = path.join(mockWs, '__mock_transcript__.jsonl');
  const wsHash = require('node:crypto').createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(home, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash}.json`);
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

    fs.writeFileSync(mockTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).' }) + '\n', 'utf8');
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
  const mockWs = path.join(__dirname, '__mock_verify_v30_governor_ws__');
  const mockPlan = path.join(mockWs, '__mock_plan_v30__.md');
  const sharedTarget = path.join(mockWs, 'shared_module.js');
  const docsTarget = path.join(mockWs, 'README.md');
  const mockTranscript = path.join(mockWs, 'transcript.jsonl');
  const mockFullTranscript = path.join(mockWs, 'transcript_full.jsonl');
  const wsHash = require('node:crypto').createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(home, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash}.json`);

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
    fs.writeFileSync(mockTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).' }) + '\n', 'utf8');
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
    assert.ok(!cplanOk.isError && cplanOk.content[0].text.includes('[HUD | FLIGHT_DECK v5.1.0'), 'planning_cplan must emit Flight-Deck v5.1.0 HUD');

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
    fs.writeFileSync(mockTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).' }) + '\n', 'utf8');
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
    fs.writeFileSync(mockTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (High).' }) + '\n', 'utf8');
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
  const mockWs = path.join(__dirname, '__mock_verify_db_hotfix_ws__');
  const fixSql = path.join(mockWs, 'fix.sql');
  const mockTranscript = path.join(mockWs, 'transcript.jsonl');
  const mockFullTranscript = path.join(mockWs, 'transcript_full.jsonl');
  const wsHash = require('node:crypto').createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(home, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash}.json`);

  try {
    fs.mkdirSync(mockWs, { recursive: true });
    fs.writeFileSync(fixSql, '-- initial\n', 'utf8');

    // 1. Refuse fast_path when latest USER_INPUT lacks DB error signature
    fs.writeFileSync(mockTranscript, JSON.stringify({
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
    fs.writeFileSync(mockTranscript, JSON.stringify({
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
  const mockWs = path.join(__dirname, '__pf1_deploy_gate_ws__');
  const mockPlan = path.join(mockWs, 'plan_pf1.md');
  const mockTranscript = path.join(mockWs, 'transcript.jsonl');
  const wsHash = require('node:crypto').createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(home, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash}.json`);

  try {
    fs.mkdirSync(path.join(mockWs, 'rfcs'), { recursive: true });
    fs.mkdirSync(path.join(mockWs, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(mockWs, 'mcps', 'planning-guard'), { recursive: true });
    fs.writeFileSync(path.join(mockWs, 'rfcs', 'Antigravity_RFC_Sample.md'), '# RFC\n', 'utf8');
    fs.writeFileSync(path.join(mockWs, 'tests', 'sync_all_gists.js'), '// sync\n', 'utf8');
    fs.writeFileSync(path.join(mockWs, 'mcps', 'planning-guard', 'server.js'), '// srv\n', 'utf8');
    fs.writeFileSync(mockTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).' }) + '\n', 'utf8');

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
  const mockWs = path.join(__dirname, '__svn_worktree_sentry_ws__');
  const mockPlan = path.join(mockWs, 'plan_svn.md');
  const mockTranscript = path.join(mockWs, 'transcript.jsonl');
  const targetJs = path.join(mockWs, 'target.js');
  const wsHash = require('node:crypto').createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(home, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash}.json`);

  try {
    fs.mkdirSync(path.join(mockWs, '.svn'), { recursive: true });
    fs.writeFileSync(targetJs, 'const x = 1;\n', 'utf8');
    fs.writeFileSync(mockTranscript, JSON.stringify({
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

    fs.writeFileSync(mockTranscript, JSON.stringify({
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
  const mockWs = path.join(__dirname, '__v321_model_memo_ws__');
  const mockPlan = path.join(mockWs, 'plan_v321.md');
  const mockTranscript = path.join(mockWs, 'transcript.jsonl');
  const targetFile = path.join(mockWs, 'module.js');
  const wsHash = require('node:crypto').createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(home, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash}.json`);

  try {
    fs.mkdirSync(mockWs, { recursive: true });
    fs.writeFileSync(targetFile, 'const x = 1;\n', 'utf8');

    // 1. NO_MODEL_SELECTION_TAG fallback via PLANNER_RESPONSE.model
    fs.writeFileSync(mockTranscript, JSON.stringify({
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
    fs.writeFileSync(mockTranscript, JSON.stringify({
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

    fs.writeFileSync(mockTranscript, JSON.stringify({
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
  const mockWs = path.join(__dirname, '__v330_bs6_ws__');
  const mockPlan = path.join(mockWs, 'plan_v330.md');
  const mockTranscript = path.join(mockWs, 'transcript.jsonl');
  const wsHash = require('node:crypto').createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(home, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash}.json`);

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
  const mockWs = path.join(__dirname, '__v330_3tier_ladder_ws__');
  const mockPlan = path.join(mockWs, 'plan_v330_ladder.md');
  const mockTranscript = path.join(mockWs, 'transcript.jsonl');
  const f1 = path.join(mockWs, 'step1_neon.js');
  const f2 = path.join(mockWs, 'step2_hard.js');
  const wsHash = require('node:crypto').createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(home, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash}.json`);

  try {
    fs.mkdirSync(mockWs, { recursive: true });
    fs.writeFileSync(f1, 'const n = 1;\n', 'utf8');
    fs.writeFileSync(f2, 'const h = 1;\n', 'utf8');
    fs.writeFileSync(mockTranscript, JSON.stringify({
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
    fs.writeFileSync(mockTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (High).' }) + '\n', 'utf8');
    assert.ok(!srv.handleToolCall('planning_approve_execution', { developer_confirmation: 'sprint', transcript_path: mockTranscript, workspace_path: mockWs }).isError);
    const failH4H = srv.handleToolCall('planning_step_fail', {
      step_number: 2,
      failure_reason: 'Complex edge case on Hydrogen High',
      transcript_path: mockTranscript,
      workspace_path: mockWs
    });
    assert.ok(failH4H.isError && failH4H.content[0].text.includes('Gemini 4 Hydrogen (XHigh)') && failH4H.content[0].text.includes('HYDROGEN_HIGH'), 'Strike on HYDROGEN_HIGH must advise Gemini 4 Hydrogen (XHigh)');

    // Strike 1 on HYDROGEN_XHIGH -> advise retry on HYDROGEN_XHIGH
    fs.writeFileSync(mockTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh).' }) + '\n', 'utf8');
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

    fs.writeFileSync(mockTranscript, JSON.stringify({ source: 'USER_EXPLICIT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).' }) + '\n', 'utf8');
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
  const mockWs = path.join(__dirname, '__v340_anir_v4_ws__');
  const mockPlan = path.join(mockWs, 'plan_v4.md');
  const mockTranscript = path.join(mockWs, 'transcript.jsonl');
  const targetJs = path.join(mockWs, 'target.js');
  const wsHash = require('node:crypto').createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(home, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash}.json`);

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
    fs.writeFileSync(mockTranscript, JSON.stringify({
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

    fs.writeFileSync(mockTranscript, JSON.stringify({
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
    cp.execFileSync('git', ['config', 'user.name', 'Runner'], { cwd: gitWs, stdio: 'pipe', windowsHide: true });
    cp.execFileSync('git', ['config', 'user.email', 'runner.local'], { cwd: gitWs, stdio: 'pipe', windowsHide: true });
    cp.execFileSync('git', ['add', '.'], { cwd: gitWs, stdio: 'pipe', windowsHide: true });
    cp.execFileSync('git', ['commit', '-m', 'init'], { cwd: gitWs, stdio: 'pipe', windowsHide: true });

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
    const childStateFile = path.join(home, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${childWsHash}.json`);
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
          '[OP_1.1: EDIT notes.md #L1-L1]',
          '[STEP_2 | MODEL: HYDROGEN_HIGH | FILES: 1]',
          '[OP_2.1: EDIT notes.md #L1-L1]',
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
  const mockWs = path.join(__dirname, '__v350_deterministic_ws__');
  const mockPlan = path.join(mockWs, 'plan_v350.md');
  const mockTranscript = path.join(mockWs, 'transcript.jsonl');
  const targetJs = path.join(mockWs, 'target.js');
  const otherJs = path.join(mockWs, 'other.js');
  const sharedJs = path.join(mockWs, 'shared.js');
  const liveMirrored = path.join(os.tmpdir(), `__v350_live_mirror_${process.pid}__.js`);
  const liveMirroredPosix = liveMirrored.replace(/\\/g, '/');
  const wsHash = require('node:crypto').createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(home, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash}.json`);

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
    fs.writeFileSync(mockTranscript, JSON.stringify({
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

    fs.writeFileSync(mockTranscript, JSON.stringify({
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
    fs.writeFileSync(mockTranscript, JSON.stringify({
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
    fs.writeFileSync(mockTranscript, JSON.stringify({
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
    fs.writeFileSync(mockTranscript, JSON.stringify({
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
    fs.writeFileSync(mockTranscript, JSON.stringify({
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
    cp.execFileSync('git', ['config', 'user.name', 'Runner'], { cwd: gitDiffWs, stdio: 'pipe', windowsHide: true });
    cp.execFileSync('git', ['config', 'user.email', 'runner.local'], { cwd: gitDiffWs, stdio: 'pipe', windowsHide: true });
    cp.execFileSync('git', ['add', '.'], { cwd: gitDiffWs, stdio: 'pipe', windowsHide: true });
    cp.execFileSync('git', ['commit', '-m', 'init'], { cwd: gitDiffWs, stdio: 'pipe', windowsHide: true });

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
    fs.writeFileSync(mockTranscript, JSON.stringify({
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
    fs.writeFileSync(mockTranscript, JSON.stringify({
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
  const mockWs = path.join(__dirname, '__mock_verify_v360_ws__');
  const mockPlan = path.join(mockWs, 'implementation_plan.md');
  const mockTranscript = path.join(mockWs, 'transcript.jsonl');
  const neonJs = path.join(mockWs, 'neon_step.js');
  const wsHash = crypto.createHash('sha256').update(path.resolve(mockWs).toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const userHome = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = userHome ? path.join(userHome, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash}.json`) : '';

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
    fs.writeFileSync(mockTranscript, plainCplanTranscript, 'utf8');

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
    fs.writeFileSync(mockTranscript, nplanTranscript, 'utf8');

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
    fs.writeFileSync(mockTranscript, JSON.stringify({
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
    fs.writeFileSync(mockTranscript, nplanTranscript, 'utf8');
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
  const mockWs = path.join(__dirname, '__v370_precision_ws__');
  const wsHash = cryptoMod.createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(home, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash}.json`);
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
    fs.writeFileSync(neonPlannerTranscript, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).\ncplan' }) + '\n' + JSON.stringify({ type: 'GENERIC', content: 'H'.repeat(100 * 1024) }) + '\n', 'utf8');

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
    fs.writeFileSync(hydroTranscript, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh).\ngo all' }) + '\n', 'utf8');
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
    const invM = instSrc.match(/# PLANNING GUARD INVARIANTS \(RFC-003 v5\.1\.0[\s\S]*?endTag/);
    assert.ok(invM && invM[0].length < 2100, `Compressed GEMINI.md invariants template must stay compact (<2100 chars, got ${invM ? invM[0].length : 0})`);
    assert.ok(instSrc.includes('RFC-003 v5.1.0') && instSrc.includes('quick_fix') && instSrc.includes('OPERATOR_OPTIONS'), 'install.js must include v5.1.0, quick_fix, and OPERATOR_OPTIONS invariants');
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
  const mockWs = path.join(__dirname, '__v380_comprehensive_ws__');
  const wsHash = cryptoMod.createHash('sha256').update(mockWs.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const mockStateFile = path.join(home, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash}.json`);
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
    fs.writeFileSync(tA, JSON.stringify({ type: 'USER_SETTINGS_CHANGE', content: 'Model Selection to Gemini 4 Neon (High)' }) + '\n', 'utf8');
    fs.writeFileSync(tB, JSON.stringify({ type: 'USER_SETTINGS_CHANGE', content: 'Model Selection to Gemini 4 Hydrogen (High)' }) + '\n' + JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'sprint' }) + '\n', 'utf8');
    fs.writeFileSync(tC, JSON.stringify({ type: 'USER_SETTINGS_CHANGE', content: 'Model Selection to Gemini 4 Neon (High)' }) + '\n', 'utf8');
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
    const mockStateFile2 = path.join(home, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash2}.json`);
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
    const mockStateFileHandoff = path.join(home, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHashHandoff}.json`);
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

  // Gate 30 (Async): RFC-003 v5.1.0 Flat 8-File Modularisation, Acyclic DAG, 112-Export Parity & 8-File Hot-Reload Eviction
  total++;
  const g30Start = Date.now();
  const g30Name = '1.30 RFC-003 v5.1.0 Flat 8-File Modularisation, Acyclic DAG, 112-Export Parity and 8-File Hot-Reload Eviction';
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
    assert.strictEqual(srv.SERVER_VERSION, '5.1.0', 'server.js SERVER_VERSION must be 5.1.0');
    assert.strictEqual(pgState.SERVER_VERSION, '5.1.0', 'pg_state.js SERVER_VERSION must be 5.1.0');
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
      assert.strictEqual(initRes.result.serverInfo.version, '5.1.0', 'Live stdio initialize must report v5.1.0');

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

  // Gate 31 (Async): RFC-003 v3.10.0 Zero-Babysit Verifier, Col-0 Indent Snap, Auto-CCPLAN, Defect Loop, Stale Sentinel & ANIR v4.2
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
  const stateFile31 = path.join(home31, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash31}.json`);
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
    fs.writeFileSync(neonTx, [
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
    fs.writeFileSync(plainTx, [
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

  // Gate 32: Anti-EOF Stream Resilience (NEON_ANTI_EOF_CONTRACT, 120KB Radar, API_EOF_STORM, Hydrogen Escape Hatch, >250L Advisory, 112-Export Parity)
  total++;
  const g32Name = '1.32 Anti-EOF Hardening (Neon Contract, 120KB Radar, EOF Storm Recency, Hydrogen Escape Hatch, Heavy Advisory & 112-Export Parity)';
  const g32Start = Date.now();
  const os32 = require('node:os');
  const crypto32 = require('node:crypto');
  const srv32 = require(SERVER_PATH);
  const tmpWs32 = fs.mkdtempSync(path.join(os32.tmpdir(), 'pg_eof_g32_'));
  const home32 = process.env.USERPROFILE || process.env.HOME || '';
  const wsHash32 = crypto32.createHash('sha256').update(tmpWs32.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const stateFile32 = path.join(home32, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash32}.json`);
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
    fs.writeFileSync(txNeon130, [
      JSON.stringify({ step_index: 1, type: 'GENERIC', source: 'SYSTEM', padding: padStr }),
      JSON.stringify({ step_index: 2, type: 'USER_SETTINGS_CHANGE', content: 'Model Selection to Gemini 4 Neon (High)' }),
      JSON.stringify({ step_index: 3, type: 'USER_INPUT', content: 'nplan' }),
      JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', model: 'Gemini 4 Neon (High)', content: 'ok' }),
      JSON.stringify({ step_index: 5, type: 'USER_INPUT', content: 'sprint' })
    ].join('\n') + '\n', 'utf8');

    const txHyd130 = path.join(tmpWs32, 'tx_hyd_130.jsonl');
    fs.writeFileSync(txHyd130, [
      JSON.stringify({ step_index: 1, type: 'GENERIC', source: 'SYSTEM', padding: padStr }),
      JSON.stringify({ step_index: 2, type: 'USER_SETTINGS_CHANGE', content: 'Model Selection to Gemini 4 Hydrogen (High)' }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', model: 'Gemini 4 Hydrogen (High)', content: 'ok' }),
      JSON.stringify({ step_index: 4, type: 'USER_INPUT', content: 'sprint' })
    ].join('\n') + '\n', 'utf8');

    const txHydEofStorm = path.join(tmpWs32, 'tx_hyd_eof.jsonl');
    fs.writeFileSync(txHydEofStorm, [
      JSON.stringify({ step_index: 1, type: 'USER_SETTINGS_CHANGE', content: 'Model Selection to Gemini 4 Hydrogen (High)' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', model: 'Gemini 4 Hydrogen (High)', content: 'ok' }),
      JSON.stringify({ step_index: 3, type: 'ERROR_MESSAGE', source: 'SYSTEM', message: 'streamGenerateContent: unexpected EOF' }),
      JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'ERROR', error: 'wsarecv: An existing connection was forcibly closed' }),
      JSON.stringify({ step_index: 5, type: 'USER_INPUT', content: 'sprint' })
    ].join('\n') + '\n', 'utf8');

    const txNeonEofCleared = path.join(tmpWs32, 'tx_neon_cleared.jsonl');
    fs.writeFileSync(txNeonEofCleared, [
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

  // ============================================================================
  // GATE 33: ccplan/planning-guard Hardening (Zero-OP/DELETE/Anchor, Open-Defect XPLAN_GATE, Comma-Split & Skills)
  // ============================================================================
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

  // ============================================================================
  // GATE 34: 1.34 Adversarial Hardening (Read-Only Probes, Patch Containment, Transcript Boundary, reset_baseline Taint, Tree/Timestamp Parity)
  // ============================================================================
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
    cp.execFileSync('git', ['config', 'user.name', 'Runner'], { cwd: tmpWs34, stdio: 'pipe', windowsHide: true });
    cp.execFileSync('git', ['config', 'user.email', 'runner.local'], { cwd: tmpWs34, stdio: 'pipe', windowsHide: true });
    cp.execFileSync('git', ['add', '.'], { cwd: tmpWs34, stdio: 'pipe', windowsHide: true });
    cp.execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpWs34, stdio: 'pipe', windowsHide: true });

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

  // Gate 35: planning_amend_step Preserves Existing step_file_baselines & cplan_file_baselines for Already-Edited Files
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

  // Gate 36 (Async): RFC-003 v3.11.0 Zero-Nit Gate, Wave Queue/Ledger, Adaptive 96KB/Neon Remediation, Shift-Left, Companion Scope, Natural Fix, Shell-Safe Verify, Inline Blockers & Self-Heal
  total++;
  const g36Name = '1.36 RFC-003 v3.11.0 Zero-Nit, Wave Queue/Ledger, 96KB Routing, Shift-Left, Companion Scope, Natural Fix, Shell-Safe Verify & Self-Heal';
  const g36Start = Date.now();
  const os36 = require('node:os');
  const crypto36 = require('node:crypto');
  const srv36 = require(SERVER_PATH);
  const tmpWs36 = fs.mkdtempSync(path.join(os36.tmpdir(), 'pg_v3110_g36_'));
  const home36 = process.env.USERPROFILE || process.env.HOME || '';
  const wsHash36 = crypto36.createHash('sha256').update(tmpWs36.toLowerCase().replace(/\\/g, '/')).digest('hex').substring(0, 16);
  const stateFile36 = path.join(home36, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash36}.json`);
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
    fs.writeFileSync(neonTx36, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).\ncplan' }) + '\n' + JSON.stringify({ type: 'GENERIC', content: 'N'.repeat(75 * 1024) }) + '\n', 'utf8');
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
    fs.writeFileSync(hydroTx36, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh).\nsprint' }) + '\n', 'utf8');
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
    fs.writeFileSync(neonEscTx36, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).\nsprint' }) + '\n', 'utf8');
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
    fs.writeFileSync(plainCplanTx36, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).\ncplan' }) + '\n', 'utf8');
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

  // Gate 37 (Async): RFC-003 v4.0.0 SQLite Plan Engine (plans.db + plan_view.md + VACUUM), planning_get_step, Turn-0 Halt, Auto-Companion & Preflight Gates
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
  const stateFile37 = path.join(home37, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash37}.json`);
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
    fs.writeFileSync(txHydro37, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh).' }) + '\n', 'utf8');
    const txNeon37 = path.join(tmpWs37, 'tx_neon37.jsonl');
    fs.writeFileSync(txNeon37, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).\ncplan' }) + '\n', 'utf8');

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

    const cplan37Ok = srv37.handleToolCall('planning_cplan', {
      feature: 'Gate 37 SQLite Plan',
      plan_path: plan37Path,
      transcript_path: txNeon37,
      workspace_path: tmpWs37
    });
    assert.ok(!cplan37Ok.isError && cplan37Ok.content[0].text.includes('[SQLITE_PLAN: SYNCED'), `Valid planning_cplan must emit [SQLITE_PLAN: SYNCED (got: ${cplan37Ok.content[0].text})`);
    assert.ok(cplan37Ok.content[0].text.includes('VIEW=plan_view.md'), 'cplan must render plan_view.md sibling');

    // Verify rendered plan_view.md is pure ASCII, zero BOM, zero U+2014 em-dash
    const planView37Path = path.join(tmpWs37, 'plan_view.md');
    assert.ok(fs.existsSync(planView37Path), 'plan_view.md sibling must exist on disk');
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

  // Gate 38 (Async): RFC-003 Wave 1 SQLite Core Weaponisation (v2 STRICT, Triggers, Stale-Slice SHA Guard, Snapshots, Collision Audit, Slice Cache, WAL Pool)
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
  const stateFile38 = path.join(home38, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash38}.json`);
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
    fs.writeFileSync(txNeon38, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).\ncplan' }) + '\n', 'utf8');
    fs.writeFileSync(txHydro38, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh).' }) + '\n', 'utf8');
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

  // Gate 39: RFC-003 Wave 2 ANIR-ISA v5.0 Plan VM, Step DAG, Single Source of Truth & FTS5 Defect Memory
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
  const stateFile39 = path.join(home39, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash39}.json`);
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
    fs.writeFileSync(txNeon39, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).\ncplan' }) + '\n', 'utf8');
    const txHydro39 = path.join(tmpWs39, 'tx_hydro39.jsonl');
    fs.writeFileSync(txHydro39, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh).' }) + '\n', 'utf8');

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
    const dbCycCheck39 = pgDb39.detectStepCyclesInSqlite(tmpWs39, { dbPath: tmpPlansDb39 });
    assert.strictEqual(dbCycCheck39.hasCycle, true, 'detectStepCyclesInSqlite WITH RECURSIVE must detect S1->S2->S1 cycle');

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
    const stateFile39H = path.join(home39, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash39H}.json`);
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

  // Gate 40 (Async): RFC-003 v5.1.0 Schema v4 Engine, External-Content FTS5, Statement Cache, SQLite-Primary Fast-Path, Hotspots & Job Metrics
  total++;
  const g40Start = Date.now();
  const g40Name = '1.40 RFC-003 v5.1.0 Schema v4 Engine, External-Content FTS5, Statement Cache, SQLite-Primary Fast-Path, Hotspots & Job Metrics';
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
  const stateFile40 = path.join(home40, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash40}.json`);
  const stateFile40Sql = path.join(home40, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash40Sql}.json`);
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
    assert.ok(migV1Res && migV1Res.ok && migV1Res.migrated && migV1Res.userVersion === 4, `v1 DB must migrate to user_version=4 (got: ${JSON.stringify(migV1Res)})`);
    const migV1Idem = pgDb40.ensurePlansDbMigrated(v1DbPath40);
    assert.ok(migV1Idem && migV1Idem.ok && migV1Idem.migrated === false && migV1Idem.alreadyCurrent === true, 'Second ensurePlansDbMigrated call must be an idempotent no-op');
    const v1VerifyDb = pgDb40.openPlansDb({ dbPath: v1DbPath40, readonly: true });
    assert.strictEqual(Number(v1VerifyDb.prepare('PRAGMA user_version').get().user_version), 4, 'Migrated v1 DB must report user_version=4');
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
    assert.ok(migV3Res && migV3Res.ok && migV3Res.migrated && migV3Res.userVersion === 4, 'v3 DB must auto-migrate to v4');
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
    fs.writeFileSync(txNeon40, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).\ncplan' }) + '\n', 'utf8');
    const txHydro40 = path.join(tmpWs40, 'tx_hydro40.jsonl');
    fs.writeFileSync(txHydro40, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh).' }) + '\n', 'utf8');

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
    assert.ok(derivedPlanFile && fs.existsSync(derivedPlanFile), `Omitted plan_path with ir_ops must derive deterministic file on disk (got: ${derivedPlanFile})`);
    const derivedPlanMd = fs.readFileSync(derivedPlanFile, 'utf8');
    assert.ok(derivedPlanMd.includes('colour') && derivedPlanMd.includes('behaviour'), 'Direct ir_ops compilation must normalise British English');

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

    try { if (derivedPlanFile && fs.existsSync(derivedPlanFile)) fs.unlinkSync(derivedPlanFile); } catch (_) {}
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

  // Gate 41: RFC-003 v5.1.0 Wave 2 Named Plan Archives, Auto-Compression, Module Invariants, UI Baselines, Precision Browser Plans & Lazy planning_archive Tool
  const g41Name = '1.41 RFC-003 v5.1.0 Wave 2: Named Plan Archives, Auto-Compression, Module Invariants, UI Baselines, Precision Browser Plans & Lazy planning_archive Tool';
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
  const stateFile41 = path.join(os41.homedir(), '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash41}.json`);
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

  // Gate 42: RFC-003 v5.1.0 Wave 3 - Persistent SQLite File-Hash Cache, Cold-Start Hydration, Invalidation & Release Parity
  total++;
  const g42Start = Date.now();
  const g42Name = '1.42 RFC-003 v5.1.0 Wave 3: Persistent SQLite File-Hash Cache, Cold-Start Hydration, Invalidation & Release Parity';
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
    assert.strictEqual(migRes42.ok && migRes42.migrated && migRes42.userVersion === 4, true, `Expected pre-Wave-3 v4 migration with userVersion=4: ${JSON.stringify(migRes42)}`);
    const migCheck42 = pgDb42.ensurePlansDbMigrated(tmpPreW3Db42);
    assert.strictEqual(migCheck42.ok && migCheck42.alreadyCurrent && !migCheck42.migrated && migCheck42.userVersion === 4, true, 'Second ensurePlansDbMigrated call must report alreadyCurrent=true');
    const DatabaseSync42 = pgDb42.getDatabaseSync();
    const roPreCheck42 = new DatabaseSync42(tmpPreW3Db42, { readOnly: true });
    const fhcRow42 = roPreCheck42.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'file_hash_cache'").get();
    const verRow42 = roPreCheck42.prepare('PRAGMA user_version').get();
    roPreCheck42.close();
    assert.ok(fhcRow42 && fhcRow42.name === 'file_hash_cache', 'ensurePlansDbMigrated must recreate file_hash_cache table');
    assert.strictEqual(Number(verRow42 && verRow42.user_version), 4, 'PLANS_DB_SCHEMA_VERSION must remain 4');

    // 3. Cold-start hydration across cache clear + DB reopen, plus getSanitisedTreeHash & LRU prune
    const seedMig42 = pgDb42.ensurePlansDbMigrated(tmpPlansDb42);
    assert.strictEqual(seedMig42.ok && seedMig42.userVersion === 4, true, 'Failed to initialise isolated Gate 42 plans.db');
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

    // 5. v5.1.0 release parity (metadata, 13 tools, 112 exports)
    const pkg42 = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    assert.strictEqual(pkg42.version, '5.1.0', `Expected package.json version 5.1.0, got ${pkg42.version}`);
    assert.strictEqual(srv42.SERVER_VERSION, '5.1.0', 'server.js SERVER_VERSION must be 5.1.0');
    assert.strictEqual(pgState42.SERVER_VERSION, '5.1.0', 'pg_state.js SERVER_VERSION must be 5.1.0');
    assert.strictEqual(pgDb42.PLANS_DB_SCHEMA_VERSION, 4, 'PLANS_DB_SCHEMA_VERSION must remain 4');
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
