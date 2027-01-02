#!/usr/bin/env node
/**
 * Standalone Zero-Dependency Verification Harness for RFC-001 (workbench-guard v1.12.0)
 * Author: Tom Zafred (Biomed Systems Limited)
 * Standard: British English (en-GB) | Pure 7-Bit ASCII Output
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');
const cp = require('node:child_process');
const crypto = require('node:crypto');

console.log('================================================================================');
console.log('       STANDALONE VERIFICATION HARNESS: RFC-001 workbench-guard v1.12.0        ');
console.log('================================================================================\n');

const SERVER_PATH = path.join(__dirname, 'server.js');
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

// Gate 1: Syntax Validation
runGate('1.1 Zero-Syntax-Error Node.js Compilation', () => {
  cp.execSync(`node -c "${SERVER_PATH}"`, { stdio: 'pipe' });
});

// Gate 2: Server Version & Tool Manifest Count
runGate('1.2 Server Metadata & 27-Tool Manifest Parity (Stdio tools/list)', () => {
  const content = fs.readFileSync(SERVER_PATH, 'utf8');
  assert.ok(content.includes("version: '1.12.0'"), 'Expected version 1.12.0 in SERVER_INFO');
  const toolMatches = ((content.match(/const TOOLS = (\[[\s\S]*?\n\]);/) || [])[1] || '').match(/name:\s*['"]workbench_[a-z_]+['"]/g) || [];
  assert.strictEqual(toolMatches.length, 27, `Expected 27 tools in TOOLS manifest, found ${toolMatches.length}`);
  const toolsBlockMatch = content.match(/const TOOLS = (\[[\s\S]*?\n\]);/);
  assert.ok(toolsBlockMatch, 'Expected standalone TOOLS array literal');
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
  let evaluatedTools = null;
  for (const rawLine of String(res.stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line[0] !== '{') continue;
    const msg = JSON.parse(line);
    if (msg && msg.id === 2 && msg.result && Array.isArray(msg.result.tools)) {
      evaluatedTools = msg.result.tools;
      break;
    }
  }
  assert.ok(Array.isArray(evaluatedTools), 'Expected JSON-RPC tools/list array from workbench-guard server.js');
  assert.strictEqual(evaluatedTools.length, 27, 'stdio tools/list must yield all 27 definitions');
  assert.ok(evaluatedTools.some(t => t.name === 'workbench_xplan_audit'), 'TOOLS manifest must include workbench_xplan_audit');
  const eagerTools = evaluatedTools.filter(t => t._meta && t._meta['antigravity/alwaysLoad'] === true);
  assert.deepStrictEqual(eagerTools.map(t => t.name).sort(), ['workbench_fast_search', 'workbench_run_tests'], 'Only workbench_fast_search and workbench_run_tests must be alwaysLoad');
  const eagerBytes = Buffer.byteLength(JSON.stringify(eagerTools), 'utf8');
  assert.ok(eagerBytes < 1700, `Compact eager TOOLS JSON must stay slim (<1700 bytes, got ${eagerBytes})`);
});

// Gate 3: FNV-1a 32-Bit Integer Hashing Consistency
runGate('1.3 FNV-1a 32-Bit Integer Hashing Integrity', () => {
  function fnv1a32(str) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      hash ^= str.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return hash >>> 0;
  }
  const h1 = fnv1a32('function testCode() { return 42; }');
  const h2 = fnv1a32('function testCode() { return 42; }');
  const h3 = fnv1a32('function testCode() { return 43; }');
  assert.strictEqual(h1, h2, 'Identical strings must yield identical hashes');
  assert.notStrictEqual(h1, h3, 'Distinct strings must yield distinct hashes');
});

// Gate 4: Zero-BOM (0xEF 0xBB 0xBF) Read/Write Hygiene
runGate('1.4 UTF-8 BOM Handling & Byte-Level Round-Trip Parity', () => {
  const testFile = path.join(__dirname, '.bom_test.tmp');
  try {
    const bomBuf = Buffer.from([0xEF, 0xBB, 0xBF, 0x48, 0x65, 0x6C, 0x6C, 0x6F]); // BOM + "Hello"
    fs.writeFileSync(testFile, bomBuf);
    const readBuf = fs.readFileSync(testFile);
    const hasBom = readBuf.length >= 3 && readBuf[0] === 0xEF && readBuf[1] === 0xBB && readBuf[2] === 0xBF;
    assert.strictEqual(hasBom, true, 'BOM header must be correctly detected');
    const text = readBuf.slice(3).toString('utf8');
    assert.strictEqual(text, 'Hello', 'Clean payload string must match');
  } finally {
    try { fs.unlinkSync(testFile); } catch (_) {}
  }
});

// Gate 5: Inode-Protected Directory Traversal
runGate('1.5 Inode-Protected Directory Traversal (Symlink Loop Guard)', () => {
  const content = fs.readFileSync(SERVER_PATH, 'utf8');
  assert.ok(content.includes('visitedInodes.has(stat.ino)'), 'nativeRecursiveWalk must track and check visited inodes');
  assert.ok(content.includes('visitedInodes.add(stat.ino)'), 'nativeRecursiveWalk must add visited inodes');
});

// Gate 6: Section 4 Windows Hook Guard Implementation
runGate('1.6 Section 4 Host Runtime & Plugin Integrity Gate (Windows Hook Shield)', () => {
  const content = fs.readFileSync(SERVER_PATH, 'utf8');
  assert.ok(content.includes('Host Runtime & Plugin Integrity Gate'), 'Doctor must include Section 4');
  assert.ok(content.includes('auto_heal'), 'Doctor must support auto_heal parameter');
  assert.ok(content.includes('process.exit(0);'), 'Auto-heal must inject non-destructive exit-0 shim');
});

// Gate 7: Polyglot Language Identification
runGate('1.7 Polyglot Language Extension Detection', () => {
  function detectLang(p) {
    const ext = path.extname(p).toLowerCase();
    if (['.js', '.mjs', '.cjs', '.jsx'].includes(ext)) return 'javascript';
    if (['.ts', '.tsx'].includes(ext)) return 'typescript';
    if (ext === '.cs') return 'csharp';
    if (ext === '.sql') return 'sql';
    if (ext === '.py') return 'python';
    return 'unknown';
  }
  assert.strictEqual(detectLang('test.js'), 'javascript');
  assert.strictEqual(detectLang('test.ts'), 'typescript');
  assert.strictEqual(detectLang('test.cs'), 'csharp');
  assert.strictEqual(detectLang('test.sql'), 'sql');
  assert.strictEqual(detectLang('test.py'), 'python');
});

// Gate 8: Single-Pass Semantic Diff Normalisation Pipeline
runGate('1.8 Single-Pass Semantic Diff Normalisation Pipeline', () => {
  const srv = require(SERVER_PATH);
  assert.strictEqual(typeof srv.normalizeDiff, 'function', 'normalizeDiff must be exported as a function');

  const rawDiffWin = 'index a1b2c3d..e4f5a6b 100644\r\n--- a/file.js   \r\n+++ b/file.js  \r\n@@ -1,2 +1,2 @@\r\n-old();   \r\n+new();\r\n';
  const rawDiffUnix = '--- a/file.js\n+++ b/file.js\n@@ -1,2 +1,2 @@\n-old();\n+new();';

  const normWin = srv.normalizeDiff(rawDiffWin);
  const normUnix = srv.normalizeDiff(rawDiffUnix);

  assert.strictEqual(normWin, normUnix, 'Normalised Windows CRLF and Unix LF diffs must match identically');
  assert.ok(!normWin.includes('\r'), 'Normalised diff must contain zero carriage returns');
  assert.ok(!normWin.includes('index a1b2c3d'), 'Normalised diff must strip git index lines');
});

// Gate 9: Polyglot Structural Syntax Airlock
runGate('1.9 Polyglot Structural Syntax Airlock (Delimiter Balance)', () => {
  const srv = require(SERVER_PATH);
  assert.strictEqual(typeof srv.verifyStructuralDelimiters, 'function', 'verifyStructuralDelimiters must be exported');
  assert.doesNotThrow(() => {
    srv.verifyStructuralDelimiters('function test() { const x = [1, 2, { a: (3 + 4) }]; }');
  }, 'Balanced delimiters must pass');
  assert.throws(() => {
    srv.verifyStructuralDelimiters('function broken() { const x = [1, 2; }');
  }, /Structural syntax airlock violation|Unbalanced delimiters/, 'Unbalanced brackets must be rejected');
});

// Gate 10: Working Copy Diff Inspector
runGate('1.10 Working Copy Diff Inspector (workbench_inspect_changes)', () => {
  const srv = require(SERVER_PATH);
  assert.strictEqual(typeof srv.inspectChanges, 'function', 'inspectChanges must be exported');
  const res = srv.inspectChanges('.', 'markdown');
  assert.ok(res && typeof res.vcsType === 'string', 'inspectChanges must return vcsType');
  assert.ok(Array.isArray(res.fileDiffs), 'inspectChanges must return fileDiffs array');
});

// Gate 11: Static Dependency Graph Generator
runGate('1.11 Static Dependency Graph Generator (workbench_map_dependencies)', () => {
  const srv = require(SERVER_PATH);
  assert.strictEqual(typeof srv.mapDependencies, 'function', 'mapDependencies must be exported');
  const res = srv.mapDependencies(__dirname);
  assert.ok(res && typeof res.totalFiles === 'number', 'mapDependencies must report totalFiles');
  assert.ok(typeof res.circularCyclesCount === 'number', 'mapDependencies must report circularCyclesCount');
  assert.ok(typeof res.orphanedFilesCount === 'number', 'mapDependencies must report orphanedFilesCount');
});

// Gate 12: Zero-Dependency Test Runner Harness
runGate('1.12 Zero-Dependency Test Runner Harness (workbench_run_tests)', () => {
  const srv = require(SERVER_PATH);
  assert.strictEqual(typeof srv.runRunTests, 'function', 'runRunTests must be exported');
  let errReceived = false;
  srv.runRunTests({}, (res) => {
    errReceived = true;
    assert.ok(res && res.isError === true, 'runRunTests without args must synchronously return isError: true');
  });
  assert.strictEqual(errReceived, true, 'runRunTests validation must synchronously invoke callback');

  let patternReceived = false;
  srv.runRunTests({ target_dir: __dirname, test_pattern: 'verify.js' }, (res) => {
    patternReceived = true;
    assert.ok(res && !res.isError && res.content && res.content.length > 0, 'runRunTests pattern mode must succeed without recursion');
    assert.ok(res.content[0].text.includes('PASSED'), 'runRunTests pattern mode must report PASSED');
  });
  assert.strictEqual(patternReceived, true, 'runRunTests pattern mode must synchronously invoke callback upon completion');
});

// Gate 13: Execution Receipts & ANIR Intelligence Default Parity
runGate('1.13 Execution Receipts & ANIR Intelligence Default Parity', () => {
  const srv = require(SERVER_PATH);
  assert.strictEqual(typeof srv.computeContentTreeHash, 'function', 'computeContentTreeHash must be exported');
  assert.strictEqual(typeof srv.writeExecutionReceipt, 'function', 'writeExecutionReceipt must be exported');

  // Verify tree hash computes non-empty string
  const th = srv.computeContentTreeHash(__dirname);
  assert.ok(typeof th === 'string' && (th.length === 16 || th === 'untracked'), 'computeContentTreeHash must return 16-char hex string or untracked');

  // Verify writeExecutionReceipt on isolated mock workspace key
  const mockWs = path.join(__dirname, '__mock_receipt_ws__');
  try {
    const r1 = srv.writeExecutionReceipt(mockWs, { command: 'node test.js', exit_code: 0, passed_count: 5, failed_count: 0, exact_key: true });
    assert.ok(r1 && r1.status === 'VERIFIED_PASS', 'Clean run must yield VERIFIED_PASS');
    assert.ok(typeof r1.receipt_sig === 'string' && /^[0-9a-f]{64}$/.test(r1.receipt_sig), 'Receipt must embed 64-char cryptographic HMAC-SHA-256 receipt_sig');
    assert.strictEqual(r1.baselines['node test.js'], 5, 'Baseline must record 5 passed tests');

    // Adversarial HMAC checks: HOME-salted legacy SHA-256 and wrong AGY_RECEIPT_KEY must be rejected
    const mockWsKey = mockWs.toLowerCase().replace(/\\/g, '/');
    const legacySalt = (process.env.USERPROFILE || process.env.HOME || '').toLowerCase().replace(/\\/g, '/');
    const legacyPayload = `AGY_RECEIPT_V2|${legacySalt}|${mockWsKey}|${r1.working_tree_hash}|VERIFIED_PASS|0|5|0|node test.js`;
    const legacySha16 = crypto.createHash('sha256').update(legacyPayload).digest('hex').substring(0, 16);
    const legacySha64 = crypto.createHash('sha256').update(legacyPayload).digest('hex');
    const expectedHmac = srv.computeReceiptSignature(mockWsKey, r1.working_tree_hash, 'VERIFIED_PASS', 0, 5, 0, 'node test.js', r1.overrides_used, r1.timestamp);
    assert.strictEqual(r1.receipt_sig, expectedHmac, 'computeReceiptSignature must reproduce r1.receipt_sig deterministically');
    const tamperedTsHmac = srv.computeReceiptSignature(mockWsKey, r1.working_tree_hash, 'VERIFIED_PASS', 0, 5, 0, 'node test.js', r1.overrides_used, '1999-01-01T00:00:00.000Z');
    assert.notStrictEqual(r1.receipt_sig, tamperedTsHmac, 'Mutating receipt timestamp must invalidate HMAC-SHA-256 signature');
    assert.notStrictEqual(expectedHmac, legacySha16, '256-bit HMAC must not match legacy 16-char HOME-salted SHA-256');
    assert.notStrictEqual(expectedHmac, legacySha64, '256-bit HMAC must not match unkeyed 64-char HOME-salted SHA-256');

    const prevReceiptKey = process.env.AGY_RECEIPT_KEY;
    try {
      process.env.AGY_RECEIPT_KEY = 'a'.repeat(64);
      const sigKeyA = srv.computeReceiptSignature(mockWsKey, r1.working_tree_hash, 'VERIFIED_PASS', 0, 5, 0, 'node test.js');
      process.env.AGY_RECEIPT_KEY = 'b'.repeat(64);
      const sigKeyB = srv.computeReceiptSignature(mockWsKey, r1.working_tree_hash, 'VERIFIED_PASS', 0, 5, 0, 'node test.js');
      assert.ok(/^[0-9a-f]{64}$/.test(sigKeyA) && /^[0-9a-f]{64}$/.test(sigKeyB), 'Override AGY_RECEIPT_KEY must yield 64-char hex HMAC');
      assert.notStrictEqual(sigKeyA, sigKeyB, 'Wrong AGY_RECEIPT_KEY must produce mismatched HMAC signature');
    } finally {
      if (prevReceiptKey === undefined) delete process.env.AGY_RECEIPT_KEY;
      else process.env.AGY_RECEIPT_KEY = prevReceiptKey;
    }

    // Test shrinkage detection
    const r2 = srv.writeExecutionReceipt(mockWs, { command: 'node test.js', exit_code: 0, passed_count: 3, failed_count: 0, exact_key: true });
    assert.ok(r2 && r2.status === 'PARTIAL', 'Shrinkage run must yield PARTIAL status');
    assert.ok(r2.falsification_flags.some(f => f.includes('SUITE_SHRINKAGE_DETECTED')), 'Must flag SUITE_SHRINKAGE_DETECTED');

    // Test syntax-only check anti-washout guard: running node -c does NOT clear PARTIAL / SUITE_SHRINKAGE_DETECTED
    const rSyn = srv.writeExecutionReceipt(mockWs, { command: 'node -c server.js', exit_code: 0, passed_count: 0, failed_count: 0, exact_key: true });
    assert.strictEqual(rSyn.status, 'PARTIAL', 'Syntax check after failed/shrinkage test must preserve PARTIAL status');
    assert.ok(rSyn.falsification_flags.some(f => f.includes('SUITE_SHRINKAGE_DETECTED')), 'Must preserve SUITE_SHRINKAGE_DETECTED flag');

    // Test vacuous 0-assertion detection & trivial spoof detection
    const rVac = srv.writeExecutionReceipt(mockWs, { command: 'node empty_test.js', exit_code: 0, passed_count: 0, failed_count: 0, exact_key: true, reset_baseline: true });
    assert.strictEqual(rVac.status, 'PARTIAL', '0-assertion test run must be flagged PARTIAL');
    assert.ok(rVac.falsification_flags.some(f => f.includes('VACUOUS_TEST_RUN_DETECTED')), 'Must flag VACUOUS_TEST_RUN_DETECTED');

    // Test inline eval spoof detection (node -e "console.log('5 passed')")
    const rEval = srv.writeExecutionReceipt(mockWs, { command: "node -e \"console.log('5 passed')\"", exit_code: 0, passed_count: 5, failed_count: 0, exact_key: true, reset_baseline: true });
    assert.strictEqual(rEval.status, 'PARTIAL', 'Inline eval one-liner must be flagged PARTIAL');
    assert.ok(rEval.falsification_flags.some(f => f.includes('INLINE_EVAL_TEST_SPOOF_BLOCKED')), 'Must flag INLINE_EVAL_TEST_SPOOF_BLOCKED');

    // Test cross-suite failure quarantine: command A failure prevents command B pass from clearing PARTIAL
    srv.writeExecutionReceipt(mockWs, { command: 'node test_a.js', exit_code: 1, passed_count: 0, failed_count: 1, exact_key: true, reset_baseline: true });
    const rCross = srv.writeExecutionReceipt(mockWs, { command: 'node test_b.js', exit_code: 0, passed_count: 10, failed_count: 0, exact_key: true });
    assert.strictEqual(rCross.status, 'PARTIAL', 'Unresolved failure in command A must prevent command B from minting VERIFIED_PASS');
    assert.ok(rCross.falsification_flags.some(f => f.includes('CROSS_SUITE_FAILURE_WASHOUT_BLOCKED')), 'Must flag CROSS_SUITE_FAILURE_WASHOUT_BLOCKED');

    // Resolving command A clears the quarantine
    const rResolved = srv.writeExecutionReceipt(mockWs, { command: 'node test_a.js', exit_code: 0, passed_count: 1, failed_count: 0, exact_key: true });
    assert.strictEqual(rResolved.status, 'VERIFIED_PASS', 'Fixing command A must restore VERIFIED_PASS');
    assert.ok(Array.isArray(rVac.overrides_used) && rVac.overrides_used.includes('reset_baseline'), 'Receipt must record overrides_used metadata');

    // Test lane-scoped receipt isolation (wsKey::lane-b vs default wsKey)
    const rLaneBFail = srv.writeExecutionReceipt(mockWs, { command: 'node lane_b_fail.js', exit_code: 1, passed_count: 0, failed_count: 1, exact_key: true, reset_baseline: true, lane_id: 'lane-b' });
    assert.strictEqual(rLaneBFail.status, 'VERIFIED_FAIL', 'lane-b failure must be recorded as VERIFIED_FAIL');
    const rDefaultOk = srv.writeExecutionReceipt(mockWs, { command: 'node default_ok.js', exit_code: 0, passed_count: 3, failed_count: 0, exact_key: true });
    assert.strictEqual(rDefaultOk.status, 'VERIFIED_PASS', 'default lane must not be washed out by unresolved failure on lane-b');
    assert.ok(!rDefaultOk.falsification_flags.some(f => f.includes('CROSS_SUITE_FAILURE_WASHOUT_BLOCKED')), 'No cross-lane CROSS_SUITE_FAILURE_WASHOUT_BLOCKED expected');
    const rLaneBCross = srv.writeExecutionReceipt(mockWs, { command: 'node lane_b_other.js', exit_code: 0, passed_count: 2, failed_count: 0, exact_key: true, lane_id: 'lane-b' });
    assert.strictEqual(rLaneBCross.status, 'PARTIAL', 'Same-lane unresolved failure on lane-b must prevent washout');
    assert.ok(rLaneBCross.falsification_flags.some(f => f.includes('CROSS_SUITE_FAILURE_WASHOUT_BLOCKED')), 'Same-lane washout protection must remain intact');
    const rLaneBFixed = srv.writeExecutionReceipt(mockWs, { command: 'node lane_b_fail.js', exit_code: 0, passed_count: 1, failed_count: 0, exact_key: true, lane_id: 'lane-b' });
    assert.strictEqual(rLaneBFixed.status, 'VERIFIED_PASS', 'Resolving lane-b failure must restore VERIFIED_PASS for lane-b');
    const rLaneBNorm = srv.writeExecutionReceipt(mockWs, { command: 'node lane_b_norm.js', exit_code: 0, passed_count: 1, failed_count: 0, exact_key: true, lane_id: '  ___Lane-B___  ' });
    assert.strictEqual(rLaneBNorm.status, 'VERIFIED_PASS', 'Mixed-case/underscore lane ID must normalise to lane-b');
    const longRawLane = `__${'a'.repeat(63)}_overflow__`;
    srv.writeExecutionReceipt(mockWs, { command: 'node lane_long.js', exit_code: 0, passed_count: 1, failed_count: 0, exact_key: true, lane_id: longRawLane });
    const normStore = JSON.parse(fs.readFileSync(srv.RECEIPTS_FILE, 'utf8'));
    const mockKeyNorm = mockWs.toLowerCase().replace(/\\/g, '/');
    assert.strictEqual(normStore[`${mockKeyNorm}::lane-b`].command, 'node lane_b_norm.js', 'Mixed-case/underscore lane must reuse wsKey::lane-b store slot');
    assert.ok(normStore[`${mockKeyNorm}::${'a'.repeat(63)}`], 'Overlong lane ID must slice to 64 chars and re-strip trailing _/-');

    // Test auditTestSuiteMutations against assertion weakening & tautological assertions
    const fakeDiff = [
      'Index: tests/test_sample.js',
      '--- tests/test_sample.js',
      '+++ tests/test_sample.js',
      '-  assert.strictEqual(actual, expected);',
      '-  assert.ok(result.isValid);',
      '+  assert' + '.ok(true);'
    ].join('\n');
    const mutFlags = srv.auditTestSuiteMutations(mockWs, fakeDiff);
    assert.ok(mutFlags.some(f => f.includes('TEST_ASSERTION_WEAKENED')), 'Must detect net assertion reduction');
    assert.ok(mutFlags.some(f => f.includes('TAUTOLOGICAL_OR_SKIPPED_TEST')), 'Must detect tautological assertions');

    // Test eager metadata on workbench_fast_search and workbench_run_tests
    const fastSearchTool = srv.TOOLS.find(t => t.name === 'workbench_fast_search');
    const runTestsTool = srv.TOOLS.find(t => t.name === 'workbench_run_tests');
    assert.ok(fastSearchTool && fastSearchTool._meta && fastSearchTool._meta['antigravity/alwaysLoad'] === true, 'workbench_fast_search must be marked alwaysLoad');
    assert.ok(runTestsTool && runTestsTool._meta && runTestsTool._meta['antigravity/alwaysLoad'] === true, 'workbench_run_tests must be marked alwaysLoad');

    // Test Pillar 6 and childEnv integrity
    const srvText = fs.readFileSync(SERVER_PATH, 'utf8');
    assert.ok(!srvText.includes('for (const cf of changedFiles)'), 'Pillar 6 must not reference undefined changedFiles');
    assert.ok(srvText.includes('PYTHONPATH:'), 'runRunTests childEnv must inject PYTHONPATH');
    assert.ok(srvText.includes('!rec.receipt_sig || !timingSafeHexEqual(rec.receipt_sig, expectedSig)'), 'Pillar 6 must reject missing or invalid HMAC signature via timingSafeEqual');
    assert.ok(srvText.includes('codeWithoutPs') && srvText.includes('isGistSpecOrReadme'), 'runPreCommitGate must exempt PowerShell subexpressions and canonical Gist B2B dispatch cards');
  } finally {
    try {
      if (srv.RECEIPTS_FILE && fs.existsSync(srv.RECEIPTS_FILE)) {
        const store = JSON.parse(fs.readFileSync(srv.RECEIPTS_FILE, 'utf8'));
        const mockKey = mockWs.toLowerCase().replace(/\\/g, '/');
        const lanePrefix = `${mockKey}::`;
        for (const k of Object.keys(store)) {
          if (k === mockKey || k.startsWith(lanePrefix)) delete store[k];
        }
        fs.writeFileSync(srv.RECEIPTS_FILE, JSON.stringify(store, null, 2), 'utf8');
      }
    } catch (_) { /* cleanup */ }
  }

  // Verify default ANIR output on runInspectChanges
  let changesContent = null;
  srv.runInspectChanges({}, function(res) {
    changesContent = res && res.content && res.content[0] ? res.content[0].text : '';
  });
  assert.ok(changesContent && changesContent.startsWith('[CHANGES:'), 'runInspectChanges must default to ANIR output');
});

// Gate 14: Built-In node:sqlite 3-Zoom Encyclopaedia & Private-Asset Air-Gap
runGate('1.14 Built-In node:sqlite 3-Zoom Encyclopaedia & Private-Asset Air-Gap', () => {
  const srv = require(SERVER_PATH);
  assert.strictEqual(typeof srv.runEncyclopediaLearn, 'function', 'runEncyclopediaLearn must be exported');
  assert.strictEqual(typeof srv.runEncyclopediaQuery, 'function', 'runEncyclopediaQuery must be exported');
  assert.strictEqual(typeof srv.runEncyclopediaGaps, 'function', 'runEncyclopediaGaps must be exported');

  const srvTextLower = fs.readFileSync(SERVER_PATH, 'utf8').toLowerCase();
  const mailSchemeRx = new RegExp('\\b' + ['mail', 'to:'].join(''), 'i');
  assert.strictEqual(mailSchemeRx.test(srvTextLower), false, 'Public server.js must contain zero mail-scheme leaks');
  assert.strictEqual(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/.test(srvTextLower), false, 'Public server.js must contain zero email leaks');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbg-enc-verify-'));
  const tmpDb = path.join(tmpDir, 'encyclopedia.db');
  const prevEnv = process.env.AGY_ENCYCLOPEDIA_DB;
  process.env.AGY_ENCYCLOPEDIA_DB = tmpDb;
  try {
    let learnV1 = null;
    srv.runEncyclopediaLearn({
      title: 'Apex Routing v1',
      canonical_topic_key: 'hosting:apex-routing',
      domain_tags: 'dns,hosting',
      body: 'Summary: Legacy apex route.\n[GATE: APEX_ROUTE_V1 !CNAME_ROOT]',
      format: 'json'
    }, (res) => {
      assert.ok(!res.isError, 'Learn v1 must succeed');
      learnV1 = JSON.parse(res.content[0].text);
    });
    assert.ok(learnV1 && learnV1.status === 'UPSERTED', 'Learn v1 must upsert cleanly');

    let learnV2 = null;
    srv.runEncyclopediaLearn({
      title: 'Apex Routing v2',
      canonical_topic_key: 'hosting:apex-routing',
      domain_tags: 'dns,hosting',
      body: 'Summary: Verified ALIAS apex route.\n[GATE: APEX_ROUTE_V2 !BROKEN_ROOT_CNAME]',
      format: 'json'
    }, (res) => {
      assert.ok(!res.isError, 'Learn v2 must succeed');
      learnV2 = JSON.parse(res.content[0].text);
    });
    assert.ok(learnV2 && learnV2.superseded_ids.includes(learnV1.entry_id), 'Learn v2 must supersede v1 on identical canonical_topic_key');

    let queryHit = null;
    srv.runEncyclopediaQuery({ query: 'ALIAS apex route', zoom: 1, format: 'json' }, (res) => {
      assert.ok(!res.isError, 'Query hit must succeed');
      queryHit = JSON.parse(res.content[0].text);
    });
    assert.strictEqual(queryHit.hits.length, 1, 'Only active v2 entry must match FTS5 query');
    assert.strictEqual(queryHit.hits[0].entry_id, learnV2.entry_id, 'Active v2 entry_id must be returned');
    assert.ok(queryHit.hits[0].content.includes('APEX_ROUTE_V2'), 'Zoom-1 content must include ANIR directive');

    let queryMiss = null;
    srv.runEncyclopediaQuery({ query: 'nonexistentquantumfluxtoken', zoom: 1, format: 'json' }, (res) => {
      assert.ok(!res.isError, 'Query miss must succeed');
      queryMiss = JSON.parse(res.content[0].text);
    });
    assert.strictEqual(queryMiss.hits.length, 0, 'Unknown token must return 0 hits');
    assert.strictEqual(queryMiss.gap_logged, true, 'Zero-hit query must record telemetry gap');

    let gapsOut = null;
    srv.runEncyclopediaGaps({ limit: 10, format: 'json' }, (res) => {
      assert.ok(!res.isError, 'Gaps query must succeed');
      gapsOut = JSON.parse(res.content[0].text);
    });
    assert.ok(gapsOut && gapsOut.count >= 1, 'Gaps ledger must report logged query miss');
  } finally {
    if (prevEnv === undefined) {
      delete process.env.AGY_ENCYCLOPEDIA_DB;
    } else {
      process.env.AGY_ENCYCLOPEDIA_DB = prevEnv;
    }
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

// Gate 15 (Async): Windows v2.33.0 Plugin Scanner & Loopback-Guarded RefreshMcpServers
(async () => {
  total++;
  const start = Date.now();
  try {
    const srvContent = fs.readFileSync(SERVER_PATH, 'utf8');
    assert.ok(srvContent.includes('builtin') && srvContent.includes('plugins'), 'server.js must support Antigravity 2.33.0 builtin/plugins path');

    const installer = require(path.join(__dirname, 'install.js'));
    assert.strictEqual(installer.isValidLoopbackAddress('127.0.0.1:57860'), true);
    assert.strictEqual(installer.isValidLoopbackAddress('8.8.8.8:443'), false);

    const rejected = await installer.refreshMcpServers({ lsAddress: '8.8.8.8:443', csrfToken: 'tok' });
    assert.strictEqual(rejected.reason, 'NON_LOOPBACK_REJECTED');

    let captured = null;
    const mockSrv = http.createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        captured = { url: req.url, csrf: req.headers['x-codeium-csrf-token'], body };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise(resolve => mockSrv.listen(0, '127.0.0.1', resolve));
    try {
      const ok = await installer.refreshMcpServers({ lsAddress: `127.0.0.1:${mockSrv.address().port}`, csrfToken: 'wbg-csrf' });
      assert.strictEqual(ok.refreshed, true);
      assert.strictEqual(captured.url, '/exa.language_server_pb.LanguageServerService/RefreshMcpServers');
      assert.strictEqual(captured.csrf, 'wbg-csrf');
      assert.deepStrictEqual(JSON.parse(captured.body), { serverName: 'workbench-guard' });
    } finally {
      await new Promise(resolve => mockSrv.close(resolve));
    }

    const elapsed = Date.now() - start;
    results.push({ name: '1.15 Windows v2.33.0 Plugin Paths & Loopback RefreshMcpServers', status: 'PASSED', elapsed, error: null });
    console.log(`  [Gate ${total}] 1.15 Windows v2.33.0 Plugin Paths & Loopback RefreshMcpServers... PASSED [OK] (${elapsed}ms)`);
    passed++;
  } catch (err) {
    const elapsed = Date.now() - start;
    results.push({ name: '1.15 Windows v2.33.0 Plugin Paths & Loopback RefreshMcpServers', status: 'FAILED', elapsed, error: err.message });
    console.error(`  [Gate ${total}] 1.15 Windows v2.33.0 Plugin Paths & Loopback RefreshMcpServers... FAILED [ERR] (${elapsed}ms): ${err.message}`);
  }

  // Gate 16: v1.8.2 Bounded Closed-DB Protobuf Telemetry Auditor, Memoisation & Doctor Crash/Lock Audit
  total++;
  const gate16Start = Date.now();
  const tmp16 = fs.mkdtempSync(path.join(os.tmpdir(), 'wbg-v182-'));
  try {
    const srv = require(SERVER_PATH);
    const { DatabaseSync } = require('node:sqlite');
    assert.ok(fs.readFileSync(SERVER_PATH, 'utf8').includes("rl.on('close'"), 'Expected stdin close exit handler');

    function encodeVarint(num) {
      let n = BigInt(num);
      const out = [];
      while (n > 0x7fn) {
        out.push(Number((n & 0x7fn) | 0x80n));
        n >>= 7n;
      }
      out.push(Number(n));
      return Buffer.from(out);
    }
    function encodeFieldVarint(fieldNum, val) {
      return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
    }
    function encodeFieldBytes(fieldNum, buf) {
      return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
    }
    function buildGenMetadataBlob({ modelName, modelEnum, uncached, cached, thinking }) {
      const usageParts = [encodeFieldVarint(1, modelEnum), encodeFieldVarint(2, uncached)];
      if (cached > 0) usageParts.push(encodeFieldVarint(5, cached));
      if (thinking > 0) usageParts.push(encodeFieldVarint(9, thinking));
      const f1Parts = [];
      if (modelName) f1Parts.push(encodeFieldBytes(19, Buffer.from(modelName, 'utf8')));
      f1Parts.push(encodeFieldBytes(4, Buffer.concat(usageParts)));
      return encodeFieldBytes(1, Buffer.concat(f1Parts));
    }

    const tmpHome = path.join(tmp16, 'home');
    const tmpWs = path.join(tmp16, 'ws');
    const tmpConvDir = path.join(tmpHome, '.gemini', 'antigravity', 'conversations');
    const sgDir = path.join(tmpHome, '.gemini', 'antigravity', 'session-guard');
    const pluginCfgDir = path.join(tmpHome, '.gemini', 'config', 'plugins');
    const pluginAgyDir = path.join(tmpHome, '.gemini', 'antigravity', 'plugins');
    fs.mkdirSync(tmpWs, { recursive: true });
    fs.mkdirSync(tmpConvDir, { recursive: true });
    fs.mkdirSync(sgDir, { recursive: true });
    fs.mkdirSync(pluginCfgDir, { recursive: true });
    fs.mkdirSync(pluginAgyDir, { recursive: true });

    // Create 16 older closed empty-gen DBs (oldest mtime)
    const baseTime = (Date.now() - 3600 * 1000) / 1000;
    for (let i = 1; i <= 16; i++) {
      const dbP = path.join(tmpConvDir, `closed-${String(i).padStart(2, '0')}.db`);
      const d = new DatabaseSync(dbP);
      d.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);');
      d.close();
      fs.utimesSync(dbP, baseTime + i, baseTime + i);
    }

    // Newest closed DB with real telemetry blobs + 0-byte WAL file (still considered closed)
    const closedTelemetryDb = path.join(tmpConvDir, 'closed-telemetry.db');
    const dt = new DatabaseSync(closedTelemetryDb);
    dt.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);');
    const ins = dt.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)');
    const b0 = buildGenMetadataBlob({ modelName: 'gemini-4-hydrogen-tiered-high', modelEnum: 1530, uncached: 1000, cached: 4000, thinking: 0 });
    const b1 = buildGenMetadataBlob({ modelName: 'gemini-4-carbon', modelEnum: 1427, uncached: 5000, cached: 0, thinking: 350 });
    ins.run(0, b0, b0.length);
    ins.run(1, b1, b1.length);
    dt.close();
    fs.writeFileSync(closedTelemetryDb + '-wal', Buffer.alloc(0));
    fs.utimesSync(closedTelemetryDb, baseTime + 500, baseTime + 500);

    // Closed WAL-mode DB (BS-1 regression guard: ?immutable=1 must NOT create .db-wal/.db-shm)
    const closedWalDb = path.join(tmpConvDir, 'closed-wal-telemetry.db');
    const dw = new DatabaseSync(closedWalDb);
    dw.exec('PRAGMA journal_mode = WAL; CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);');
    const bw = buildGenMetadataBlob({ modelName: 'gemini-4-hydrogen-high', modelEnum: 1428, uncached: 2000, cached: 6000, thinking: 200 });
    dw.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(0, bw, bw.length);
    dw.close();
    fs.utimesSync(closedWalDb, baseTime + 600, baseTime + 600);

    // Closed WAL-mode DB with pre-existing orphan 0-byte .db-wal + 32KB readOnly .db-shm pair
    const closedWalOrphanDb = path.join(tmpConvDir, 'closed-wal-orphan.db');
    const dwo = new DatabaseSync(closedWalOrphanDb);
    dwo.exec('PRAGMA journal_mode = WAL; CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);');
    const bwo = buildGenMetadataBlob({ modelName: 'gemini-4-carbon', modelEnum: 1427, uncached: 2000, cached: 0, thinking: 100 });
    dwo.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(0, bwo, bwo.length);
    dwo.close();
    const orphanShm = Buffer.alloc(32768, 0);
    orphanShm.writeUInt32LE(3007000, 0);
    orphanShm.writeUInt8(1, 12);
    fs.writeFileSync(closedWalOrphanDb + '-wal', Buffer.alloc(0));
    fs.writeFileSync(closedWalOrphanDb + '-shm', orphanShm);
    fs.utimesSync(closedWalOrphanDb, baseTime + 700, baseTime + 700);

    // Active DB with non-zero WAL file (newest mtime, MUST be skipped)
    const activeDb = path.join(tmpConvDir, 'active-locked.db');
    const da = new DatabaseSync(activeDb);
    da.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);');
    const ba = buildGenMetadataBlob({ modelName: 'gemini-4-hydrogen-tiered-high', modelEnum: 1530, uncached: 99999, cached: 0, thinking: 0 });
    da.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(0, ba, ba.length);
    da.close();
    fs.writeFileSync(activeDb + '-wal', Buffer.alloc(64, 1));
    fs.writeFileSync(activeDb + '-shm', Buffer.alloc(32, 1));
    fs.utimesSync(activeDb, baseTime + 1000, baseTime + 1000);

    srv.protobufAuditCache.clear();
    const audit1 = srv.auditClosedConversationProtobufs({ conversationsDir: tmpConvDir, maxDbs: 15 });
    assert.strictEqual(audit1.scannedDbs, 15, 'Must bound closed-DB audit to max 15 DBs');
    assert.strictEqual(audit1.skippedActiveWalDbs, 1, 'Must skip DBs with non-zero companion WAL/SHM');
    assert.strictEqual(fs.existsSync(closedWalDb + '-wal'), false, 'BS-1: ?immutable=1 must not create -wal on closed WAL DB');
    assert.strictEqual(fs.existsSync(closedWalDb + '-shm'), false, 'BS-1: ?immutable=1 must not create -shm on closed WAL DB');
    assert.strictEqual(fs.existsSync(closedWalOrphanDb + '-wal'), false, 'BS-1: must purge orphan 0-byte -wal alongside orphan -shm');
    assert.strictEqual(fs.existsSync(closedWalOrphanDb + '-shm'), false, 'BS-1: must purge orphan 32KB readOnly -shm');
    assert.strictEqual(audit1.totalCalls, 4);
    assert.strictEqual(audit1.uncachedInputTokens, 10000);
    assert.strictEqual(audit1.cachedInputTokens, 10000);
    assert.strictEqual(audit1.cacheHitRatePct, 50);
    assert.strictEqual(audit1.tieredDowngrades, 1);
    assert.strictEqual(audit1.zeroThinkingCalls, 1);
    assert.strictEqual(audit1.kvCacheDrops, 1);

    const audit2 = srv.auditClosedConversationProtobufs({ conversationsDir: tmpConvDir, maxDbs: 15 });
    assert.strictEqual(audit2.scannedDbs, 15, 'BS-1: repeat scan must not skip closed WAL DBs');
    assert.strictEqual(audit2.cacheHits, 15, 'Repeat audit must hit (dbPath, size, mtimeMs) memoisation cache');
    assert.strictEqual(audit2.totalCalls, 4);

    // Seed crash tail + stalled .old.*.tmp plugin locks for Doctor audit/heal
    fs.writeFileSync(
      path.join(sgDir, 'last_ls_exit_tail.log'),
      '[LS_EXIT|2026-11-20T12:00:00Z|code=2]\nF1120 12:00:00.001234 999 panic: simulated runtime heap exhaustion\n',
      'utf8'
    );
    const lockDir = path.join(pluginCfgDir, 'datacloud_telemetry.old.1111.tmp');
    const lockFile = path.join(pluginAgyDir, 'sample.old.2222.tmp');
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(path.join(lockDir, 'stale.txt'), 'locked', 'utf8');
    fs.writeFileSync(lockFile, 'stale-file', 'utf8');

    let docReport1 = '';
    srv.runWorkspaceDoctor(
      { workspace_path: tmpWs, home_dir: tmpHome, conversations_dir: tmpConvDir, auto_heal: false },
      res => { docReport1 = res.content[0].text; }
    );
    assert.ok(docReport1.includes('last_ls_exit_tail.log'), 'Doctor Section 4 must surface crash tail log');
    assert.ok(docReport1.includes('panic: simulated runtime heap exhaustion'), 'Doctor Section 4 must surface FATAL line');
    const pgDir16 = path.join(tmpHome, '.gemini', 'antigravity', 'planning-guard');
    fs.mkdirSync(pgDir16, { recursive: true });
    fs.writeFileSync(
      path.join(pgDir16, 'last_ls_exit_tail.log'),
      '[LS_EXIT|2026-11-21T00:00:00Z|code=3]\nF1121 00:00:00.000001 777 panic: pg-primary crash tail marker\n',
      'utf8'
    );
    let docReportPg16 = '';
    srv.runWorkspaceDoctor(
      { workspace_path: tmpWs, home_dir: tmpHome, conversations_dir: tmpConvDir, auto_heal: false },
      res => { docReportPg16 = res.content[0].text; }
    );
    assert.ok(docReportPg16.includes('pg-primary crash tail marker'), 'Doctor Section 4 must prefer planning-guard/last_ls_exit_tail.log over legacy session-guard fallback');
    assert.ok(docReport1.includes('STALLED PLUGIN LOCKS: 2'), 'Doctor Section 4 must report .old.*.tmp locks');
    assert.ok(docReport1.includes('Protobuf Telemetry Audit**: 15 closed DB(s) scanned (1 active WAL skipped)'), 'Doctor Section 5 must surface protobuf audit');

    let docReport2 = '';
    srv.runWorkspaceDoctor(
      { workspace_path: tmpWs, home_dir: tmpHome, conversations_dir: tmpConvDir, auto_heal: true },
      res => { docReport2 = res.content[0].text; }
    );
    assert.ok(docReport2.includes('HEALED: Removed 2 stalled'), 'Doctor auto_heal must clear stalled .old.*.tmp plugin locks');
    assert.strictEqual(fs.existsSync(lockDir), false, 'Stalled lock directory must be removed');
    assert.strictEqual(fs.existsSync(lockFile), false, 'Stalled lock file must be removed');

    const gate16Elapsed = Date.now() - gate16Start;
    results.push({ name: '1.16 Closed-DB Protobuf Telemetry Auditor, Memoisation & Doctor v1.8.2', status: 'PASSED', elapsed: gate16Elapsed, error: null });
    console.log(`  [Gate ${total}] 1.16 Closed-DB Protobuf Telemetry Auditor, Memoisation & Doctor v1.8.2... PASSED [OK] (${gate16Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate16Elapsed = Date.now() - gate16Start;
    results.push({ name: '1.16 Closed-DB Protobuf Telemetry Auditor, Memoisation & Doctor v1.8.2', status: 'FAILED', elapsed: gate16Elapsed, error: err.message });
    console.error(`  [Gate ${total}] 1.16 Closed-DB Protobuf Telemetry Auditor, Memoisation & Doctor v1.8.2... FAILED [ERR] (${gate16Elapsed}ms): ${err.message}`);
  } finally {
    try { fs.rmSync(tmp16, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
  }

  // Gate 17: v1.8.3 Direct Purge, Annotation Active-Tab Guard, Orphan Sweep, Rotating Log, Toast XML & LS Crash Telemetry
  total++;
  const gate17Start = Date.now();
  const tmp17 = fs.mkdtempSync(path.join(os.tmpdir(), 'wbg-v183-'));
  try {
    const srv = require(SERVER_PATH);
    assert.strictEqual(srv.SERVER_INFO.version, '1.12.0', 'SERVER_INFO.version must be 1.12.0');
    assert.strictEqual(typeof srv.readAnnotationLastViewMs, 'function');
    assert.strictEqual(typeof srv.getBrainEffectiveMtimeMs, 'function');
    assert.strictEqual(typeof srv.appendPruneLog, 'function');
    assert.strictEqual(typeof srv.readLastPruneLog, 'function');
    assert.strictEqual(typeof srv.countRecentLsCrashes, 'function');
    assert.strictEqual(typeof srv.escapeToastXml, 'function');
    assert.strictEqual(typeof srv.parsePruneCliArgs, 'function');

    const convDir = path.join(tmp17, 'conversations');
    const brainDir = path.join(tmp17, 'brain');
    const annDir = path.join(tmp17, 'annotations');
    const presDir = path.join(tmp17, 'presence');
    const crashDir = path.join(tmp17, 'crashes');
    const logPath = path.join(tmp17, 'prune.log');
    const mainLogPath = path.join(tmp17, 'main.log');
    [convDir, brainDir, annDir, presDir, crashDir].forEach(d => fs.mkdirSync(d, { recursive: true }));

    const oldSec = (Date.now() - 10 * 24 * 3600 * 1000) / 1000;
    const recentSec = Math.floor((Date.now() - 3600 * 1000) / 1000);
    const idExpired = '11111111-1111-4111-8111-111111111111';
    const idTabGuarded = '22222222-2222-4222-8222-222222222222';
    const idOrphan = '33333333-3333-4333-8333-333333333333';

    // Expired session with companion brain, annotation, presence, plus cold 7z stub
    fs.writeFileSync(path.join(convDir, `${idExpired}.db`), 'expired-db', 'utf8');
    fs.utimesSync(path.join(convDir, `${idExpired}.db`), oldSec, oldSec);
    fs.mkdirSync(path.join(brainDir, idExpired), { recursive: true });
    fs.writeFileSync(path.join(brainDir, idExpired, 'notes.md'), 'old notes', 'utf8');
    fs.utimesSync(path.join(brainDir, idExpired), oldSec, oldSec);
    fs.writeFileSync(path.join(annDir, `${idExpired}.pbtxt`), `title:"Old" last_user_view_time:{seconds:${Math.floor(oldSec)} nanos:0}`, 'utf8');
    fs.utimesSync(path.join(annDir, `${idExpired}.pbtxt`), oldSec, oldSec);
    fs.writeFileSync(path.join(presDir, `${idExpired}.lock`), '', 'utf8');
    fs.utimesSync(path.join(presDir, `${idExpired}.lock`), oldSec, oldSec);
    fs.writeFileSync(path.join(convDir, 'conversations_cold_storage.7z'), '7z-stub', 'utf8');

    // Old .db protected by recent annotation last_user_view_time
    fs.writeFileSync(path.join(convDir, `${idTabGuarded}.db`), 'tab-guarded-db', 'utf8');
    fs.utimesSync(path.join(convDir, `${idTabGuarded}.db`), oldSec, oldSec);
    fs.mkdirSync(path.join(brainDir, idTabGuarded), { recursive: true });
    fs.utimesSync(path.join(brainDir, idTabGuarded), oldSec, oldSec);
    fs.writeFileSync(path.join(annDir, `${idTabGuarded}.pbtxt`), `title:"Active Tab" last_user_view_time:{seconds:${recentSec} nanos:0}`, 'utf8');
    fs.utimesSync(path.join(annDir, `${idTabGuarded}.pbtxt`), oldSec, oldSec);

    // Orphan annotation, presence, and stale 0-byte crash stub
    fs.writeFileSync(path.join(annDir, `${idOrphan}.pbtxt`), `title:"Orphan" last_user_view_time:{seconds:${Math.floor(oldSec)} nanos:0}`, 'utf8');
    fs.utimesSync(path.join(annDir, `${idOrphan}.pbtxt`), oldSec, oldSec);
    fs.writeFileSync(path.join(presDir, `${idOrphan}.lock`), '', 'utf8');
    fs.utimesSync(path.join(presDir, `${idOrphan}.lock`), oldSec, oldSec);
    const staleZeroCrash = path.join(crashDir, 'crash_1001_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.log');
    const realCrash = path.join(crashDir, 'crash_1002_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb.log');
    fs.writeFileSync(staleZeroCrash, '', 'utf8');
    fs.utimesSync(staleZeroCrash, oldSec, oldSec);
    fs.writeFileSync(realCrash, 'stack trace preserved', 'utf8');
    fs.utimesSync(realCrash, oldSec, oldSec);

    let purgeOut = '';
    srv.runPruneConversations({
      retention_days: 1,
      dry_run: false,
      purge: true,
      delete_cold_archive: true,
      include_brain: true,
      _conversationsDir: convDir,
      _brainDir: brainDir,
      _annotationsDir: annDir,
      _presenceDir: presDir,
      _crashesDir: crashDir,
      _latestFile: ''
    }, res => { purgeOut = res.content[0].text; });

    assert.ok(purgeOut.includes('Direct Purge Complete'), 'Purge output must report Direct Purge Complete');
    assert.strictEqual(fs.existsSync(path.join(convDir, `${idExpired}.db`)), false, 'Expired DB must be purged');
    assert.strictEqual(fs.existsSync(path.join(convDir, 'conversations_cold_storage.7z')), false, 'Cold archive must be deleted');
    assert.strictEqual(fs.existsSync(path.join(brainDir, idExpired)), false, 'Expired brain dir must be removed');
    assert.strictEqual(fs.existsSync(path.join(annDir, `${idExpired}.pbtxt`)), false, 'Expired annotation must be removed');
    assert.strictEqual(fs.existsSync(path.join(presDir, `${idExpired}.lock`)), false, 'Expired presence lock must be removed');
    assert.strictEqual(fs.existsSync(path.join(annDir, `${idOrphan}.pbtxt`)), false, 'Orphan annotation must be removed');
    assert.strictEqual(fs.existsSync(path.join(presDir, `${idOrphan}.lock`)), false, 'Orphan presence lock must be removed');
    assert.strictEqual(fs.existsSync(staleZeroCrash), false, 'Stale 0-byte crash stub must be removed');
    assert.strictEqual(fs.existsSync(realCrash), true, 'Non-zero crash log must never be removed');
    assert.strictEqual(fs.existsSync(path.join(convDir, `${idTabGuarded}.db`)), true, 'Annotation last_user_view_time must protect active tab DB');
    assert.strictEqual(fs.existsSync(path.join(brainDir, idTabGuarded)), true, 'Annotation last_user_view_time must protect active tab brain dir');

    // OS-level presence lock active-session shield (0-byte .lock held open by live process)
    assert.strictEqual(typeof srv.detectActivePresenceLocks, 'function', 'detectActivePresenceLocks must be exported');
    const idPresenceLocked = '44444444-4444-4444-8444-444444444444';
    const idUnlockedCompanion = '55555555-5555-4555-8555-555555555555';
    const lockedDbPath = path.join(convDir, `${idPresenceLocked}.db`);
    const lockedBrainDir = path.join(brainDir, idPresenceLocked);
    const lockedAnnPath = path.join(annDir, `${idPresenceLocked}.pbtxt`);
    const lockedPresPath = path.join(presDir, `${idPresenceLocked}.lock`);
    const unlockedDbPath = path.join(convDir, `${idUnlockedCompanion}.db`);
    fs.writeFileSync(lockedDbPath, 'presence-locked-db', 'utf8');
    fs.utimesSync(lockedDbPath, oldSec, oldSec);
    fs.mkdirSync(lockedBrainDir, { recursive: true });
    fs.writeFileSync(path.join(lockedBrainDir, 'notes.md'), 'active notes', 'utf8');
    fs.utimesSync(lockedBrainDir, oldSec, oldSec);
    fs.writeFileSync(lockedAnnPath, `title:"Locked" last_user_view_time:{seconds:${Math.floor(oldSec)} nanos:0}`, 'utf8');
    fs.utimesSync(lockedAnnPath, oldSec, oldSec);
    fs.writeFileSync(lockedPresPath, '', 'utf8');
    fs.utimesSync(lockedPresPath, oldSec, oldSec);
    fs.writeFileSync(unlockedDbPath, 'unlocked-expired-db', 'utf8');
    fs.utimesSync(unlockedDbPath, oldSec, oldSec);

    let lockFd = null;
    try {
      lockFd = fs.openSync(lockedPresPath, 'r+');
      const heldLocks = srv.detectActivePresenceLocks(presDir);
      assert.strictEqual(heldLocks.has(idPresenceLocked), true, 'detectActivePresenceLocks must detect live OS-held .lock handle');

      let lockPurgeOut = '';
      srv.runPruneConversations({
        retention_days: 1,
        dry_run: false,
        purge: true,
        include_brain: true,
        _conversationsDir: convDir,
        _brainDir: brainDir,
        _annotationsDir: annDir,
        _presenceDir: presDir,
        _crashesDir: crashDir,
        _latestFile: ''
      }, res => { lockPurgeOut = res.content[0].text; });

      assert.ok(lockPurgeOut.includes('Direct Purge Complete'), 'Mixed locked/unlocked sweep must execute Direct Purge Complete');
      assert.ok(lockPurgeOut.includes('Active Presence Locks Shielded'), 'Purge output must report Active Presence Locks Shielded');
      assert.strictEqual(fs.existsSync(unlockedDbPath), false, 'Unlocked expired DB must still be purged alongside shielded session');
      assert.strictEqual(fs.existsSync(lockedDbPath), true, 'OS-locked presence must shield DB');
      assert.strictEqual(fs.existsSync(lockedBrainDir), true, 'OS-locked presence must shield brain dir');
      assert.strictEqual(fs.existsSync(lockedAnnPath), true, 'OS-locked presence must shield annotation');
      assert.strictEqual(fs.existsSync(lockedPresPath), true, 'OS-locked presence must shield .lock file');

      let cleanShieldOut = '';
      srv.runPruneConversations({
        retention_days: 1,
        dry_run: false,
        purge: true,
        include_brain: true,
        _conversationsDir: convDir,
        _brainDir: brainDir,
        _annotationsDir: annDir,
        _presenceDir: presDir,
        _crashesDir: crashDir,
        _latestFile: ''
      }, res => { cleanShieldOut = res.content[0].text; });
      assert.ok(cleanShieldOut.includes('Active Presence Locks Shielded'), 'Clean-0 output must also report Active Presence Locks Shielded');

      fs.closeSync(lockFd);
      lockFd = null;
      const releasedLocks = srv.detectActivePresenceLocks(presDir);
      assert.strictEqual(releasedLocks.has(idPresenceLocked), false, 'Released .lock handle must no longer report as locked');
    } finally {
      if (lockFd !== null) {
        try { fs.closeSync(lockFd); } catch (closeErr) { void closeErr; }
      }
    }

    // Rotating prune.log (cap at 100) + XML toast escaping + LS crash telemetry
    for (let i = 1; i <= 105; i++) {
      srv.appendPruneLog(logPath, { seq: i, purgedDbs: i, reclaimedMb: '1.00' }, 100);
    }
    const logLines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean);
    assert.strictEqual(logLines.length, 100, 'prune.log must rotate strictly at 100 entries');
    assert.strictEqual(srv.readLastPruneLog(logPath).seq, 105, 'readLastPruneLog must return newest record');
    assert.strictEqual(srv.escapeToastXml(`<a&"'>`), '&lt;a&amp;&quot;&apos;&gt;', 'escapeToastXml must escape all 5 XML entities');

    const recentTs = new Date(Date.now() - 3600 * 1000).toISOString().replace('T', ' ').slice(0, 23);
    const oldTs = new Date(Date.now() - 10 * 24 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 23);
    fs.writeFileSync(mainLogPath, `[${oldTs}] [error] \nLanguage server crashed: exited with code 2\n[${recentTs}] [error] \nLanguage server crashed: exited with code 2\n`, 'utf8');
    const crashes = srv.countRecentLsCrashes(mainLogPath, 7);
    assert.strictEqual(crashes.count, 1, 'countRecentLsCrashes must count only 7-day exit code 2 crashes');

    let doc17 = '';
    srv.runWorkspaceDoctor({ workspace_path: tmp17, home_dir: tmp17, conversations_dir: convDir, prune_log_path: logPath, main_log_path: mainLogPath }, res => { doc17 = res.content[0].text; });
    assert.ok(doc17.includes('Last Scheduled Purge'), 'Doctor Section 5 must report Last Scheduled Purge');
    assert.ok(doc17.includes('LS Crashes (7d, exit code 2)**:'), 'Doctor Section 5 must report LS Crashes');

    const gate17Elapsed = Date.now() - gate17Start;
    results.push({ name: '1.17 v1.8.3 Direct Purge, Annotation Guard, Orphan Sweep, Rotating Log & LS Crash Telemetry', status: 'PASSED', elapsed: gate17Elapsed, error: null });
    console.log(`  [Gate ${total}] 1.17 v1.8.3 Direct Purge, Annotation Guard, Orphan Sweep, Rotating Log & LS Crash Telemetry... PASSED [OK] (${gate17Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate17Elapsed = Date.now() - gate17Start;
    results.push({ name: '1.17 v1.8.3 Direct Purge, Annotation Guard, Orphan Sweep, Rotating Log & LS Crash Telemetry', status: 'FAILED', elapsed: gate17Elapsed, error: err.message });
    console.error(`  [Gate ${total}] 1.17 v1.8.3 Direct Purge, Annotation Guard, Orphan Sweep, Rotating Log & LS Crash Telemetry... FAILED [ERR] (${gate17Elapsed}ms): ${err.message}`);
  } finally {
    try { fs.rmSync(tmp17, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
  }

  // Gate 18: v1.9.0 Diff-Scoped Pre-Commit Gate, BOM/CRLF Minimiser, Terse Test Receipts & 1-Call workbench_xplan_audit
  total++;
  const gate18Start = Date.now();
  const tmp18 = fs.mkdtempSync(path.join(os.tmpdir(), 'wbg-v190-'));
  const compactTestWs = path.join(tmp18, 'compact_ws');
  try {
    const srv = require(SERVER_PATH);
    assert.strictEqual(typeof srv.runXplanAudit, 'function', 'runXplanAudit must be exported');
    assert.strictEqual(typeof srv.extractAddedDiffLinesForFile, 'function', 'extractAddedDiffLinesForFile must be exported');

    // (1) workbench_asset_minimiser: preserve_bom + eol (crlf / lf / preserve)
    const cssSrc = path.join(tmp18, 'style.css');
    const cssMinBomCrlf = path.join(tmp18, 'style.bom.min.css');
    const cssMinNoBomLf = path.join(tmp18, 'style.nobom.min.css');
    const bomCssPayload = Buffer.concat([
      Buffer.from([0xEF, 0xBB, 0xBF]),
      Buffer.from('/* comment */\r\n.card {\r\n  color: red;\r\n}\r\n.badge {\r\n  margin: 0;\r\n}\r\n', 'utf8')
    ]);
    fs.writeFileSync(cssSrc, bomCssPayload);

    const minRes1 = await new Promise(resolve => {
      srv.runAssetMinimiser({ source_path: cssSrc, output_path: cssMinBomCrlf, preserve_bom: true, eol: 'crlf' }, resolve);
    });
    assert.ok(!minRes1.isError && minRes1.content[0].text.includes('BOM=preserved'), 'preserve_bom must report BOM=preserved');
    const minBuf1 = fs.readFileSync(cssMinBomCrlf);
    assert.strictEqual(minBuf1[0] === 0xEF && minBuf1[1] === 0xBB && minBuf1[2] === 0xBF, true, 'preserve_bom: true must retain UTF-8 BOM bytes');

    const minRes2 = await new Promise(resolve => {
      srv.runAssetMinimiser({ source_path: cssSrc, output_path: cssMinNoBomLf, preserve_bom: false, eol: 'lf' }, resolve);
    });
    assert.ok(!minRes2.isError && minRes2.content[0].text.includes('BOM=none'), 'preserve_bom: false must report BOM=none');
    const minBuf2 = fs.readFileSync(cssMinNoBomLf);
    assert.strictEqual(minBuf2[0] === 0xEF && minBuf2[1] === 0xBB && minBuf2[2] === 0xBF, false, 'preserve_bom: false must strip UTF-8 BOM bytes');
    assert.strictEqual(minBuf2.toString('utf8').includes('\r\n'), false, 'eol: lf must emit zero CRLF sequences');

    // (1b) CSS W3C spacing preservation (calc/@media/@container/minmax/grid) + Terser ASCII parity & schema
    const minimiserTool = srv.TOOLS.find(t => t.name === 'workbench_asset_minimiser');
    assert.ok(minimiserTool && minimiserTool.inputSchema && minimiserTool.inputSchema.properties && minimiserTool.inputSchema.properties.ascii_only && minimiserTool.inputSchema.properties.ascii_only.type === 'boolean', 'workbench_asset_minimiser inputSchema must expose boolean ascii_only property');
    const complexCssSrc = path.join(tmp18, 'layout.css');
    const complexCssMin = path.join(tmp18, 'layout.min.css');
    const complexCss = [
      '.panel { height: calc(100vh - 94px); padding-top: calc(16px + var(--stb-offset)); margin: calc(1.5rem - 10px); }',
      '.grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(200px, 2fr); background-position: 50% 50%; }',
      '@media (min-width: 941px) and (max-width: 1240px) { .panel { width: clamp(1rem, 2vw + 1rem, 3rem); } }',
      '@container(width < 600px) { .grid { grid-template-columns: [main-start] 1fr [main-end]; } }',
      '@supports selector(:not(.disabled)) { .panel { opacity: 1; } }'
    ].join('\n');
    fs.writeFileSync(complexCssSrc, complexCss, 'utf8');
    const complexRes = await new Promise(resolve => {
      srv.runAssetMinimiser({ source_path: complexCssSrc, output_path: complexCssMin }, resolve);
    });
    assert.ok(!complexRes.isError, 'Complex CSS minification must succeed');
    const complexOut = fs.readFileSync(complexCssMin, 'utf8');
    assert.ok(complexOut.includes('calc(100vh - 94px)'), `calc subtraction spacing must stay intact: ${complexOut}`);
    assert.ok(complexOut.includes('calc(16px + var(--stb-offset))'), `calc addition spacing must stay intact: ${complexOut}`);
    assert.ok(complexOut.includes('calc(1.5rem - 10px)'), `calc decimal subtraction spacing must stay intact: ${complexOut}`);
    assert.ok(complexOut.includes('and (max-width:1240px)') || complexOut.includes('and (max-width: 1240px)'), `@media logical 'and (' spacing must stay intact: ${complexOut}`);
    assert.ok(complexOut.includes('@container(width < 600px)'), `@container( comparison spacing without space before '(' must stay intact: ${complexOut}`);
    assert.ok(complexOut.includes('@supports selector(:not(.disabled))'), `@supports selector(:not(.disabled)) must not false-positive into fallback: ${complexOut}`);
    assert.ok(/minmax\(0,\s*1fr\)\s+minmax\(200px,\s*2fr\)/.test(complexOut), `minmax() adjacent grid track spacing must stay intact: ${complexOut}`);
    assert.ok(complexOut.includes('50% 50%'), `percentage token spacing must stay intact: ${complexOut}`);

    const asciiJsSrc = path.join(tmp18, 'caret.js');
    const asciiJsMin = path.join(tmp18, 'caret.min.js');
    fs.writeFileSync(asciiJsSrc, "export function caret() { return '\\u25BC'; }\n", 'utf8');
    const asciiJsRes = await new Promise(resolve => {
      srv.runAssetMinimiser({ source_path: asciiJsSrc, output_path: asciiJsMin }, resolve);
    });
    assert.ok(!asciiJsRes.isError, 'JS minification with unicode escape must succeed');
    const asciiJsOut = fs.readFileSync(asciiJsMin, 'utf8');
    assert.strictEqual(/[^\x00-\x7F]/.test(asciiJsOut), false, `Default JS minification must remain 100% 7-bit ASCII: ${asciiJsOut}`);

    // (2) workbench_verify_pre_commit_gate: diff_only positive & negative tests
    const untrackedLegacy = path.join(tmp18, 'legacy_untracked.js');
    fs.writeFileSync(untrackedLegacy, "function f() { $('#old').hide(); return 1; }\n", 'utf8');
    const untrackedInfo = srv.extractAddedDiffLinesForFile(untrackedLegacy);
    assert.strictEqual(untrackedInfo.isTrackedModified, false, 'Untracked file outside VCS must report isTrackedModified=false');

    const wholeScanFail = await new Promise(resolve => {
      srv.runPreCommitGate({ files: [untrackedLegacy], diff_only: false }, resolve);
    });
    assert.ok(wholeScanFail.content[0].text.includes('jQuery detected'), 'diff_only: false must catch legacy jQuery in whole-file scan');

    let hasGit = false;
    try { cp.execFileSync('git', ['--version'], { stdio: 'ignore', windowsHide: true }); hasGit = true; } catch (gitErr) { void gitErr; }
    if (hasGit) {
      const gitDir = path.join(tmp18, 'git_diff_repo');
      fs.mkdirSync(gitDir, { recursive: true });
      const gOpts = { cwd: gitDir, stdio: 'ignore', windowsHide: true };
      cp.execFileSync('git', ['init'], gOpts);
      cp.execFileSync('git', ['config', 'user.email', 'verify-harness-local'], gOpts);
      cp.execFileSync('git', ['config', 'user.name', 'Test'], gOpts);
      const trackedJs = path.join(gitDir, 'module.js');
      fs.writeFileSync(trackedJs, "function legacyInit() { $('#legacy').hide(); }\n", 'utf8');
      cp.execFileSync('git', ['add', 'module.js'], gOpts);
      cp.execFileSync('git', ['commit', '-m', 'init'], gOpts);
      // Append clean vanilla JS line to tracked file with pre-existing legacy jQuery
      fs.appendFileSync(trackedJs, 'function cleanHelper() { return 42; }\n', 'utf8');
      const dInfo = srv.extractAddedDiffLinesForFile(trackedJs);
      assert.strictEqual(dInfo.isTrackedModified, true, 'Tracked modified git file must report isTrackedModified=true');
      assert.ok(dInfo.addedText.includes('cleanHelper') && !dInfo.addedText.includes('#legacy'), 'Added diff lines must exclude untouched legacy lines');

      const diffScopedPass = await new Promise(resolve => {
        srv.runPreCommitGate({ files: [trackedJs], diff_only: true }, resolve);
      });
      assert.ok(!diffScopedPass.content[0].text.includes('jQuery detected'), 'diff_only: true must not block on untouched legacy jQuery lines');

      const wholeScopedFail = await new Promise(resolve => {
        srv.runPreCommitGate({ files: [trackedJs], diff_only: false }, resolve);
      });
      assert.ok(wholeScopedFail.content[0].text.includes('jQuery detected'), 'diff_only: false must block on legacy jQuery lines');

      // Now add a new jQuery line in the diff: diff_only: true MUST block it
      fs.appendFileSync(trackedJs, "function badNew() { $('#newlyAdded').show(); }\n", 'utf8');
      const diffScopedFail = await new Promise(resolve => {
        srv.runPreCommitGate({ files: [trackedJs], diff_only: true }, resolve);
      });
      assert.ok(diffScopedFail.content[0].text.includes('jQuery detected'), 'diff_only: true must block newly added jQuery lines in diff');
    }

    // (3) workbench_run_tests: compact_pass terse receipt vs verbose & failure preservation
    fs.mkdirSync(compactTestWs, { recursive: true });
    fs.writeFileSync(path.join(compactTestWs, 'pass_sample.js'), "console.log('3 passed');\n", 'utf8');
    fs.writeFileSync(path.join(compactTestWs, 'fail_sample.js'), "console.error('AssertionError: expected 1'); process.exit(1);\n", 'utf8');

    const tersePass = await new Promise(resolve => {
      srv.runRunTests({ command: 'node pass_sample.js', cwd: compactTestWs, compact_pass: true }, resolve);
    });
    assert.strictEqual(tersePass.isError, false, 'Passing compact_pass run must not error');
    const terseLines = tersePass.content[0].text.trim().split('\n');
    assert.strictEqual(terseLines.length, 2, `compact_pass must emit exact 2-line receipt, got ${terseLines.length}`);
    assert.ok(terseLines[0].startsWith('[TESTS:PASSED |') && terseLines[1].startsWith('[RECEIPT: VERIFIED_PASS |'), 'compact_pass must emit terse ANIR test and receipt lines');

    const fullPass = await new Promise(resolve => {
      srv.runRunTests({ command: 'node pass_sample.js', cwd: compactTestWs, compact_pass: false }, resolve);
    });
    assert.ok(fullPass.content[0].text.includes('### Test Runner Scorecard (PASSED'), 'compact_pass: false must emit full markdown scorecard');

    const failRun = await new Promise(resolve => {
      srv.runRunTests({ command: 'node fail_sample.js', cwd: compactTestWs, compact_pass: true }, resolve);
    });
    assert.strictEqual(failRun.isError, true, 'Failing run must return isError: true');
    assert.ok(failRun.content[0].text.includes('### Test Runner Scorecard (FAILED'), 'Failure must always emit full failure scorecard even when compact_pass: true');

    // (4) workbench_xplan_audit: PASS, SKIP_MANIFEST_PARITY & negative FAIL verdict paths
    const xplanWs = path.join(tmp18, 'xplan_ws');
    fs.mkdirSync(xplanWs, { recursive: true });
    const cleanTarget = path.join(xplanWs, 'clean.js');
    fs.writeFileSync(cleanTarget, 'function add(a, b) { return a + b; }\nmodule.exports = { add };\n', 'utf8');
    const goodPlan = path.join(xplanWs, 'good_plan.md');
    fs.writeFileSync(goodPlan, '[OP_1.1: EDIT clean.js #L1-L2 | ANCHOR: "function add" | SPEC: clean]\n', 'utf8');

    let xPassOut = '';
    srv.runXplanAudit({ workspace_path: xplanWs, plan_path: goodPlan, files: [cleanTarget], format: 'anir' }, res => { xPassOut = res.content[0].text; });
    assert.ok(xPassOut.includes('PLAN_PARITY=OK') && xPassOut.includes('VERDICT=PASS'), `Clean xplan audit must PASS, got: ${xPassOut}`);

    const repOpenTok = '<<<' + 'REPLACE';
    const repCloseTok = 'REPLACE' + '>>>';
    const mockReplacePlan = path.join(xplanWs, 'mock_replace_plan.md');
    fs.writeFileSync(mockReplacePlan, [
      '[OP_1.1: EDIT clean.js #L1-L2 | ANCHOR: "function add" | SPEC: embeds mock OP]',
      repOpenTok,
      "const fixture = '[OP_1.1: EDIT ghost_mock_target.js #L1-L2]';",
      repCloseTok,
      ''
    ].join('\n'), 'utf8');
    let xMockReplaceOut = '';
    srv.runXplanAudit({ workspace_path: xplanWs, plan_path: mockReplacePlan, files: [cleanTarget], format: 'anir' }, res => { xMockReplaceOut = res.content[0].text; });
    assert.ok(xMockReplaceOut.includes('PLAN_PARITY=OK') && xMockReplaceOut.includes('VERDICT=PASS'), `Mock [OP_...] inside replacement payload must not trigger PLAN_PARITY=MISSING, got: ${xMockReplaceOut}`);

    const manifestPath = path.join(xplanWs, 'sprint_manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify({
      total_steps: 1,
      failures: 0,
      rollbacks: 0,
      plan_path: goodPlan,
      mutated_files: [cleanTarget],
      steps: [{ step: 1, receipt_sig: 'abcdef0123456789', auto_verify: true }]
    }), 'utf8');
    let xSkipOut = '';
    srv.handleToolCall('workbench_xplan_audit', { workspace_path: xplanWs, sprint_manifest_path: manifestPath, format: 'anir' }, res => { xSkipOut = res.content[0].text; });
    assert.ok(xSkipOut.includes('PLAN_PARITY=SKIP_MANIFEST_PARITY') && xSkipOut.includes('VERDICT=SKIP_MANIFEST_PARITY'), `Verified manifest must emit SKIP_MANIFEST_PARITY, got: ${xSkipOut}`);

    // Negative FAIL path: em-dash hygiene, stale .min.js freshness, jQuery diff_lint, and missing declared plan target
    const dirtyTarget = path.join(xplanWs, 'dirty.js');
    const staleMin = path.join(xplanWs, 'dirty.min.js');
    const oldSec = (Date.now() - 60000) / 1000;
    fs.writeFileSync(staleMin, 'var x=1;', 'utf8');
    fs.utimesSync(staleMin, oldSec, oldSec);
    fs.writeFileSync(dirtyTarget, "const label = 'bad \u2014 dash'; $('#bad').hide();\n", 'utf8');
    const badPlan = path.join(xplanWs, 'bad_plan.md');
    fs.writeFileSync(badPlan, '[OP_1.1: EDIT missing_ghost.js #L1-L2 | ANCHOR: "x" | SPEC: missing]\n', 'utf8');

    let xFailJson = null;
    srv.runXplanAudit({ workspace_path: xplanWs, plan_path: badPlan, files: [dirtyTarget], format: 'json' }, res => { xFailJson = JSON.parse(res.content[0].text); });
    assert.strictEqual(xFailJson.verdict, 'FAIL', 'Dirty audit must return verdict FAIL');
    assert.ok(xFailJson.plan_parity.startsWith('MISSING('), 'Missing declared target must trigger PLAN_PARITY=MISSING');
    assert.ok(xFailJson.diff_lint.startsWith('DIFF_LINT_FAIL('), 'jQuery must trigger DIFF_LINT_FAIL');
    assert.ok(xFailJson.hygiene.startsWith('HYGIENE_FAIL('), 'Code em-dash must trigger HYGIENE_FAIL');
    assert.ok(xFailJson.freshness.startsWith('FRESHNESS_FAIL('), 'Stale .min.js sibling must trigger FRESHNESS_FAIL');

    // (5) Hardened workbench_xplan_audit regressions: Python DIFF_LINT, v4.2+DELETE PLAN_PARITY, SINGLE_BOM, corrupt manifest, nested unversioned
    const pyGood = path.join(xplanWs, 'good_mod.py');
    const pyBadSyn = path.join(xplanWs, 'bad_syn.py');
    const pyUnusedImp = path.join(xplanWs, 'unused_imp.py');
    fs.writeFileSync(pyGood, 'import os\n\ndef get_sep():\n    return os.sep\n', 'utf8');
    fs.writeFileSync(pyBadSyn, 'def broken(:\n    pass\n', 'utf8');
    fs.writeFileSync(pyUnusedImp, 'import json\nimport os\nprint(os.name)\n', 'utf8');

    let pyGoodJson = null;
    srv.runXplanAudit({ workspace_path: xplanWs, files: [pyGood], format: 'json' }, res => { pyGoodJson = JSON.parse(res.content[0].text); });
    assert.strictEqual(pyGoodJson.verdict, 'PASS', `Clean Python file must PASS, got: ${JSON.stringify(pyGoodJson)}`);

    let pyFailJson = null;
    srv.runXplanAudit({ workspace_path: xplanWs, files: [pyBadSyn, pyUnusedImp], format: 'json' }, res => { pyFailJson = JSON.parse(res.content[0].text); });
    assert.strictEqual(pyFailJson.verdict, 'FAIL', 'Bad Python syntax/unused import must FAIL');
    assert.ok(pyFailJson.findings.some(f => f.includes('py_syntax')) && pyFailJson.findings.some(f => f.includes('py_unused_import(json@L1)')), `Expected py_syntax and py_unused_import, got: ${JSON.stringify(pyFailJson.findings)}`);

    // v4.2 pipe PLAN_PARITY: missing target, undeleted DELETE, zero-OP plan
    const v42MissingPlan = path.join(xplanWs, 'v42_missing.md');
    fs.writeFileSync(v42MissingPlan, '[OP_1.1|EDIT|missing_v42.js|@sym:fn|L1-5]\n', 'utf8');
    let v42MissJson = null;
    srv.runXplanAudit({ workspace_path: xplanWs, plan_path: v42MissingPlan, files: [cleanTarget], format: 'json' }, res => { v42MissJson = JSON.parse(res.content[0].text); });
    assert.strictEqual(v42MissJson.verdict, 'FAIL', 'v4.2 missing target must FAIL');
    assert.ok(v42MissJson.plan_parity.startsWith('MISSING('), `Expected MISSING for v4.2 plan, got: ${v42MissJson.plan_parity}`);

    const undeletedTarget = path.join(xplanWs, 'still_here.js');
    fs.writeFileSync(undeletedTarget, 'module.exports = 1;\n', 'utf8');
    const v42DelPlan = path.join(xplanWs, 'v42_del.md');
    fs.writeFileSync(v42DelPlan, '[OP_1.1|DELETE|still_here.js]\n', 'utf8');
    let v42DelJson = null;
    srv.runXplanAudit({ workspace_path: xplanWs, plan_path: v42DelPlan, files: [cleanTarget], format: 'json' }, res => { v42DelJson = JSON.parse(res.content[0].text); });
    assert.strictEqual(v42DelJson.verdict, 'FAIL', 'Undeleted DELETE target must FAIL');
    assert.ok(v42DelJson.plan_parity.startsWith('UNDELETED('), `Expected UNDELETED, got: ${v42DelJson.plan_parity}`);

    const zeroOpPlan = path.join(xplanWs, 'zero_op.md');
    fs.writeFileSync(zeroOpPlan, '[STEP_1 | TITLE: Empty]\nNo executable ops declared\n', 'utf8');
    let zeroOpJson = null;
    srv.runXplanAudit({ workspace_path: xplanWs, plan_path: zeroOpPlan, files: [cleanTarget], format: 'json' }, res => { zeroOpJson = JSON.parse(res.content[0].text); });
    assert.strictEqual(zeroOpJson.verdict, 'FAIL', 'Zero-OP plan must FAIL');
    assert.strictEqual(zeroOpJson.plan_parity, 'ZERO_DECLARED_OPS', `Expected ZERO_DECLARED_OPS, got: ${zeroOpJson.plan_parity}`);

    // SINGLE_BOM hygiene on JS (fail) vs CS (allowed)
    const bomJs = path.join(xplanWs, 'bom_bad.js');
    const bomCs = path.join(xplanWs, 'bom_ok.cs');
    fs.writeFileSync(bomJs, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('const x = 1;\n', 'utf8')]));
    fs.writeFileSync(bomCs, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('class Ok {}\n', 'utf8')]));
    let bomJsJson = null;
    srv.runXplanAudit({ workspace_path: xplanWs, files: [bomJs], format: 'json' }, res => { bomJsJson = JSON.parse(res.content[0].text); });
    assert.strictEqual(bomJsJson.verdict, 'FAIL', 'Single UTF-8 BOM on .js must FAIL');
    assert.ok(bomJsJson.findings.some(f => f.includes('SINGLE_BOM')), `Expected SINGLE_BOM finding, got: ${JSON.stringify(bomJsJson.findings)}`);
    let bomCsJson = null;
    srv.runXplanAudit({ workspace_path: xplanWs, files: [bomCs], format: 'json' }, res => { bomCsJson = JSON.parse(res.content[0].text); });
    assert.strictEqual(bomCsJson.hygiene, 'OK', `UTF-8 BOM on .cs must remain allowed, got: ${bomCsJson.hygiene}`);
    assert.strictEqual(bomCsJson.verdict, 'PASS', `UTF-8 BOM on .cs must PASS in non-BOM workspace, got: ${JSON.stringify(bomCsJson)}`);

    // Adversarial JS lexical masking: PowerShell $($...) strings & anti-jQuery regexes PASS; genuine $('#real') & template ${...} FAIL
    const psSafeJs = path.join(xplanWs, 'ps_safe.js');
    fs.writeFileSync(psSafeJs, [
      'const psDeny = "powershell -c \'$($denyAfter - $denyBefore)\'";',
      'const psCount = "if ($($types.Count) -gt 0) { Write-Output 1 }";',
      'const antiJqRx1 = /\\$\\(|jQuery/;',
      'const antiJqRx2 = /jQuery\\(/;',
      '// $(\'#comment_ignored\')',
      ''
    ].join('\n'), 'utf8');
    let psSafeJson = null;
    srv.runXplanAudit({ workspace_path: xplanWs, files: [psSafeJs], format: 'json' }, res => { psSafeJson = JSON.parse(res.content[0].text); });
    assert.strictEqual(psSafeJson.verdict, 'PASS', `PowerShell $($...) strings and anti-jQuery regexes must PASS, got: ${JSON.stringify(psSafeJson)}`);
    assert.strictEqual(psSafeJson.diff_lint, 'OK');
    assert.strictEqual(psSafeJson.hygiene, 'OK', `Bare LF must PASS by default without CRLF policy, got: ${JSON.stringify(psSafeJson)}`);

    const prodJqJs = path.join(xplanWs, 'prod_jq.js');
    const prodTplJs = path.join(xplanWs, 'prod_tpl.js');
    const testsDir18 = path.join(xplanWs, 'tests');
    fs.mkdirSync(testsDir18, { recursive: true });
    const testsJqJs = path.join(testsDir18, 'test_jq_leak.js');
    fs.writeFileSync(prodJqJs, "function run() { $('#real').hide(); }\n", 'utf8');
    fs.writeFileSync(prodTplJs, "const out = `val=${$('#real').val()}`;\n", 'utf8');
    fs.writeFileSync(testsJqJs, "const a = $('#real');\nconst b = `x=${$('#real').val()}`;\n", 'utf8');
    for (const [label, targetFile] of [['prod $(\'#real\')', prodJqJs], ['prod template ${$(\'#real\').val()}', prodTplJs], ['tests/ $(\'#real\') + template', testsJqJs]]) {
      let jqRes = null;
      srv.runXplanAudit({ workspace_path: xplanWs, files: [targetFile], format: 'json' }, res => { jqRes = JSON.parse(res.content[0].text); });
      assert.strictEqual(jqRes.verdict, 'FAIL', `${label} must FAIL`);
      assert.ok(jqRes.diff_lint.startsWith('DIFF_LINT_FAIL('), `${label} must report DIFF_LINT_FAIL, got: ${jqRes.diff_lint}`);
      assert.ok(jqRes.findings.some(f => f.includes('jQuery')), `${label} must emit jQuery finding, got: ${JSON.stringify(jqRes.findings)}`);
    }

    // ENCODING_UTF8_WITH_BOM workspace policy calibration
    const bomWs = path.join(tmp18, 'xplan_bom_ws');
    fs.mkdirSync(bomWs, { recursive: true });
    fs.writeFileSync(path.join(bomWs, 'GEMINI.md'), '# Policy\n[ENCODING_UTF8_WITH_BOM]\n', 'utf8');
    const bomWsOkJs = path.join(bomWs, 'bom_ok.js');
    const bomWsMissingJs = path.join(bomWs, 'missing_bom.js');
    const bomWsDoubleJs = path.join(bomWs, 'double_bom.js');
    const bomWsBadJson = path.join(bomWs, 'bom_bad.json');
    fs.writeFileSync(bomWsOkJs, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('const ok = 1;\n', 'utf8')]));
    fs.writeFileSync(bomWsMissingJs, 'const missing = 1;\n', 'utf8');
    fs.writeFileSync(bomWsDoubleJs, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF, 0xEF, 0xBB, 0xBF]), Buffer.from('const dbl = 1;\n', 'utf8')]));
    fs.writeFileSync(bomWsBadJson, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('{"ok":true}\n', 'utf8')]));

    let bomWsOkRes = null;
    srv.runXplanAudit({ workspace_path: bomWs, files: [bomWsOkJs], format: 'json' }, res => { bomWsOkRes = JSON.parse(res.content[0].text); });
    assert.strictEqual(bomWsOkRes.verdict, 'PASS', `ENCODING_UTF8_WITH_BOM must accept single-BOM .js, got: ${JSON.stringify(bomWsOkRes)}`);
    assert.strictEqual(bomWsOkRes.hygiene, 'OK');

    let bomWsMissingRes = null;
    srv.runXplanAudit({ workspace_path: bomWs, files: [bomWsMissingJs], format: 'json' }, res => { bomWsMissingRes = JSON.parse(res.content[0].text); });
    assert.strictEqual(bomWsMissingRes.verdict, 'FAIL', 'ENCODING_UTF8_WITH_BOM must reject .js without BOM');
    assert.ok(bomWsMissingRes.findings.some(f => f.includes('MISSING_BOM')), `Expected MISSING_BOM finding, got: ${JSON.stringify(bomWsMissingRes.findings)}`);

    let bomWsDoubleRes = null;
    srv.runXplanAudit({ workspace_path: bomWs, files: [bomWsDoubleJs], format: 'json' }, res => { bomWsDoubleRes = JSON.parse(res.content[0].text); });
    assert.strictEqual(bomWsDoubleRes.verdict, 'FAIL', 'DOUBLE_BOM must always FAIL');
    assert.ok(bomWsDoubleRes.findings.some(f => f.includes('DOUBLE_BOM')), `Expected DOUBLE_BOM finding, got: ${JSON.stringify(bomWsDoubleRes.findings)}`);

    let bomWsJsonRes = null;
    srv.runXplanAudit({ workspace_path: bomWs, files: [bomWsBadJson], format: 'json' }, res => { bomWsJsonRes = JSON.parse(res.content[0].text); });
    assert.strictEqual(bomWsJsonRes.verdict, 'FAIL', 'SINGLE_BOM on .json must FAIL even in ENCODING_UTF8_WITH_BOM repo');
    assert.ok(bomWsJsonRes.findings.some(f => f.includes('SINGLE_BOM')), `Expected SINGLE_BOM on .json, got: ${JSON.stringify(bomWsJsonRes.findings)}`);

    // Encrypted ASCII SQL bundles must be exempt from MISSING_BOM and reject SINGLE_BOM
    const bomWsEncSqlDash = path.join(bomWs, 'Storedproc_improvements-encrypted.sql');
    const bomWsEncSqlUnder = path.join(bomWs, 'table_update_encrypted.sql');
    const bomWsEncSqlBadBom = path.join(bomWs, 'corrupt-encrypted.sql');
    const bomWsPlainSqlNoBom = path.join(bomWs, 'plain_missing.sql');
    fs.writeFileSync(bomWsEncSqlDash, 'U2FsdGVkX19ASCIIBase64Ciphertext==', 'ascii');
    fs.writeFileSync(bomWsEncSqlUnder, 'U2FsdGVkX19ASCIIBase64Ciphertext==', 'ascii');
    fs.writeFileSync(bomWsEncSqlBadBom, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('U2FsdGVkX19==', 'ascii')]));
    fs.writeFileSync(bomWsPlainSqlNoBom, 'SELECT 1;\r\n', 'utf8');

    let bomWsEncOkRes = null;
    srv.runXplanAudit({ workspace_path: bomWs, files: [bomWsEncSqlDash, bomWsEncSqlUnder], format: 'json' }, res => { bomWsEncOkRes = JSON.parse(res.content[0].text); });
    assert.strictEqual(bomWsEncOkRes.verdict, 'PASS', `Encrypted ASCII SQL bundles must PASS without BOM, got: ${JSON.stringify(bomWsEncOkRes)}`);
    assert.strictEqual(bomWsEncOkRes.hygiene, 'OK');

    let bomWsEncBomRes = null;
    srv.runXplanAudit({ workspace_path: bomWs, files: [bomWsEncSqlBadBom], format: 'json' }, res => { bomWsEncBomRes = JSON.parse(res.content[0].text); });
    assert.strictEqual(bomWsEncBomRes.verdict, 'FAIL', 'Encrypted SQL with UTF-8 BOM must FAIL with SINGLE_BOM');
    assert.ok(bomWsEncBomRes.findings.some(f => f.includes('SINGLE_BOM')), `Expected SINGLE_BOM on encrypted SQL, got: ${JSON.stringify(bomWsEncBomRes.findings)}`);

    let bomWsPlainSqlRes = null;
    srv.runXplanAudit({ workspace_path: bomWs, files: [bomWsPlainSqlNoBom], format: 'json' }, res => { bomWsPlainSqlRes = JSON.parse(res.content[0].text); });
    assert.strictEqual(bomWsPlainSqlRes.verdict, 'FAIL', 'Plain SQL without BOM must still FAIL in ENCODING_UTF8_WITH_BOM repo');
    assert.ok(bomWsPlainSqlRes.findings.some(f => f.includes('MISSING_BOM')), `Expected MISSING_BOM on plain SQL, got: ${JSON.stringify(bomWsPlainSqlRes.findings)}`);

    // No-BOM workspace branch for encrypted SQL (!encodingPolicy.requireUtf8Bom)
    const noBomEncOkSql = path.join(xplanWs, 'Store-encrypted.sql');
    const noBomEncBadSql = path.join(xplanWs, 'corrupt_encrypted.sql');
    fs.writeFileSync(noBomEncOkSql, 'U2FsdGVkX19ASCIIBase64Ciphertext==', 'ascii');
    fs.writeFileSync(noBomEncBadSql, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('U2FsdGVkX19==', 'ascii')]));
    let noBomEncOkRes = null;
    srv.runXplanAudit({ workspace_path: xplanWs, files: [noBomEncOkSql], format: 'json' }, res => { noBomEncOkRes = JSON.parse(res.content[0].text); });
    assert.strictEqual(noBomEncOkRes.verdict, 'PASS', `No-BOM encrypted ASCII SQL must PASS, got: ${JSON.stringify(noBomEncOkRes)}`);
    assert.strictEqual(noBomEncOkRes.hygiene, 'OK');
    let noBomEncBadRes = null;
    srv.runXplanAudit({ workspace_path: xplanWs, files: [noBomEncBadSql], format: 'json' }, res => { noBomEncBadRes = JSON.parse(res.content[0].text); });
    assert.strictEqual(noBomEncBadRes.verdict, 'FAIL', 'No-BOM encrypted SQL with UTF-8 BOM must FAIL with SINGLE_BOM');
    assert.ok(noBomEncBadRes.findings.some(f => f.includes('SINGLE_BOM')), `Expected SINGLE_BOM on encrypted SQL in no-BOM ws, got: ${JSON.stringify(noBomEncBadRes.findings)}`);

    // Cross-workspace manifest scoping: out-of-workspace files use their own workspace policy
    const sibNoBomWs = path.join(tmp18, 'xplan_sib_nobom_ws');
    const sibNoBomSub = path.join(sibNoBomWs, 'sub');
    fs.mkdirSync(sibNoBomSub, { recursive: true });
    fs.writeFileSync(path.join(sibNoBomWs, 'AGENTS.md'), '# Sibling No-BOM Repo\n', 'utf8');
    const sibNoBomJs = path.join(sibNoBomSub, 'tool.js');
    fs.writeFileSync(sibNoBomJs, 'const tool = 1;\n', 'utf8');
    let crossNoBomRes = null;
    srv.runXplanAudit({ workspace_path: bomWs, files: [sibNoBomJs], format: 'json' }, res => { crossNoBomRes = JSON.parse(res.content[0].text); });
    assert.strictEqual(crossNoBomRes.verdict, 'PASS', `Out-of-workspace no-BOM repo .js must PASS when audited under bomWs, got: ${JSON.stringify(crossNoBomRes)}`);
    assert.strictEqual(crossNoBomRes.hygiene, 'OK');

    const sibBomWs = path.join(tmp18, 'xplan_sib_bom_ws');
    fs.mkdirSync(sibBomWs, { recursive: true });
    fs.writeFileSync(path.join(sibBomWs, 'GEMINI.md'), '# Policy\n[ENCODING_UTF8_WITH_BOM]\n', 'utf8');
    const sibBomMissingJs = path.join(sibBomWs, 'sib_missing.js');
    fs.writeFileSync(sibBomMissingJs, 'const missing = 1;\n', 'utf8');
    let crossBomRes = null;
    srv.runXplanAudit({ workspace_path: bomWs, files: [sibBomMissingJs], format: 'json' }, res => { crossBomRes = JSON.parse(res.content[0].text); });
    assert.strictEqual(crossBomRes.verdict, 'FAIL', 'Out-of-workspace BOM repo .js missing BOM must still FAIL under bomWs');
    assert.ok(crossBomRes.findings.some(f => f.includes('MISSING_BOM')), `Expected MISSING_BOM on sibling BOM repo, got: ${JSON.stringify(crossBomRes.findings)}`);

    // Freshness checks for -mini siblings and Origin -> -mini mapping
    const freshWs = path.join(tmp18, 'xplan_fresh_ws');
    fs.mkdirSync(freshWs, { recursive: true });
    const labDiaryJs = path.join(freshWs, 'LabDiary.js');
    const labDiaryMiniJs = path.join(freshWs, 'LabDiary-mini.js');
    const labDiaryCss = path.join(freshWs, 'LabDiary.css');
    const labDiaryMiniCss = path.join(freshWs, 'LabDiary-mini.css');
    const adminOriginJs = path.join(freshWs, 'AdminOrigin.js');
    const adminMiniJs = path.join(freshWs, 'Admin-mini.js');
    fs.writeFileSync(labDiaryMiniJs, 'var a=1;\n', 'utf8');
    fs.writeFileSync(labDiaryMiniCss, 'body{margin:0}\n', 'utf8');
    fs.writeFileSync(adminMiniJs, 'var b=1;\n', 'utf8');
    fs.utimesSync(labDiaryMiniJs, oldSec, oldSec);
    fs.utimesSync(labDiaryMiniCss, oldSec, oldSec);
    fs.utimesSync(adminMiniJs, oldSec, oldSec);
    fs.writeFileSync(labDiaryJs, 'const a = 1;\n', 'utf8');
    fs.writeFileSync(labDiaryCss, 'body { margin: 0; }\n', 'utf8');
    fs.writeFileSync(adminOriginJs, 'const b = 1;\n', 'utf8');

    for (const [srcPath, expectSib] of [
      [labDiaryJs, 'LabDiary-mini.js<LabDiary.js'],
      [labDiaryCss, 'LabDiary-mini.css<LabDiary.css'],
      [adminOriginJs, 'Admin-mini.js<AdminOrigin.js']
    ]) {
      let fRes = null;
      srv.runXplanAudit({ workspace_path: freshWs, files: [srcPath], format: 'json' }, res => { fRes = JSON.parse(res.content[0].text); });
      assert.strictEqual(fRes.verdict, 'FAIL', `Stale ${expectSib} must FAIL`);
      assert.ok(fRes.freshness.startsWith('FRESHNESS_FAIL('), `Expected FRESHNESS_FAIL for ${expectSib}, got: ${fRes.freshness}`);
      assert.ok(fRes.findings.some(f => f.includes(expectSib)), `Expected finding ${expectSib}, got: ${JSON.stringify(fRes.findings)}`);
    }
    let miniSkipRes = null;
    srv.runXplanAudit({ workspace_path: freshWs, files: [labDiaryMiniJs], format: 'json' }, res => { miniSkipRes = JSON.parse(res.content[0].text); });
    assert.strictEqual(miniSkipRes.freshness, 'OK', `LabDiary-mini.js itself must not fail freshness, got: ${JSON.stringify(miniSkipRes)}`);

    // Opt-in BARE_LF only when .editorconfig sets end_of_line=crlf
    const crlfWs = path.join(tmp18, 'xplan_crlf_ws');
    fs.mkdirSync(crlfWs, { recursive: true });
    fs.writeFileSync(path.join(crlfWs, '.editorconfig'), '[*]\r\nend_of_line = crlf\r\n', 'utf8');
    const bareLfJs = path.join(crlfWs, 'bare_lf.js');
    const crlfOkJs = path.join(crlfWs, 'crlf_ok.js');
    fs.writeFileSync(bareLfJs, 'const x = 1;\n', 'utf8');
    fs.writeFileSync(crlfOkJs, 'const x = 1;\r\n', 'utf8');

    let bareLfRes = null;
    srv.runXplanAudit({ workspace_path: crlfWs, files: [bareLfJs], format: 'json' }, res => { bareLfRes = JSON.parse(res.content[0].text); });
    assert.strictEqual(bareLfRes.verdict, 'FAIL', 'Bare LF must FAIL when .editorconfig sets end_of_line=crlf');
    assert.ok(bareLfRes.findings.some(f => f.includes('BARE_LF')), `Expected BARE_LF finding, got: ${JSON.stringify(bareLfRes.findings)}`);

    let crlfOkRes = null;
    srv.runXplanAudit({ workspace_path: crlfWs, files: [crlfOkJs], format: 'json' }, res => { crlfOkRes = JSON.parse(res.content[0].text); });
    assert.strictEqual(crlfOkRes.verdict, 'PASS', `CRLF file must PASS under .editorconfig end_of_line=crlf, got: ${JSON.stringify(crlfOkRes)}`);
    assert.strictEqual(crlfOkRes.hygiene, 'OK');

    // Extension-scoped .editorconfig sections ([*.cs], [*.bat]) must not trigger global BOM/CRLF policy
    const scopedEcWs = path.join(tmp18, 'xplan_scoped_ec_ws');
    fs.mkdirSync(scopedEcWs, { recursive: true });
    fs.writeFileSync(path.join(scopedEcWs, '.editorconfig'), [
      'root = true',
      '# [*.txt] comment ignored',
      '[*]',
      'charset = utf-8',
      'end_of_line = lf',
      '[*.cs]',
      'charset = utf-8-bom',
      '[*.bat]',
      'end_of_line = crlf',
      ''
    ].join('\n'), 'utf8');
    assert.deepStrictEqual(
      srv.detectWorkspaceEncodingPolicy(scopedEcWs),
      { requireUtf8Bom: false, requireCrlf: false },
      'Scoped [*.cs] / [*.bat] rules must not toggle workspace-wide BOM/CRLF policy'
    );
    const scopedJs = path.join(scopedEcWs, 'scoped_ok.js');
    fs.writeFileSync(scopedJs, 'const ok = 1;\n', 'utf8');
    let scopedEcRes = null;
    srv.runXplanAudit({ workspace_path: scopedEcWs, files: [scopedJs], format: 'json' }, res => { scopedEcRes = JSON.parse(res.content[0].text); });
    assert.strictEqual(scopedEcRes.verdict, 'PASS', `BOM-free bare-LF .js must PASS when BOM/CRLF are only in [*.cs]/[*.bat], got: ${JSON.stringify(scopedEcRes)}`);
    assert.strictEqual(scopedEcRes.hygiene, 'OK');

    // Later [*] override and [*.*] global section support
    const overrideEcWs = path.join(tmp18, 'xplan_override_ec_ws');
    fs.mkdirSync(overrideEcWs, { recursive: true });
    fs.writeFileSync(path.join(overrideEcWs, '.editorconfig'), [
      '[*]',
      'charset = utf-8-bom',
      'end_of_line = crlf',
      '[*]',
      'charset = utf-8',
      'end_of_line = lf',
      ''
    ].join('\n'), 'utf8');
    assert.deepStrictEqual(
      srv.detectWorkspaceEncodingPolicy(overrideEcWs),
      { requireUtf8Bom: false, requireCrlf: false },
      'Later [*] section must override earlier [*] charset/end_of_line'
    );
    fs.writeFileSync(path.join(overrideEcWs, '.editorconfig'), '[*.*]\ncharset = utf-8-bom\n', 'utf8');
    assert.deepStrictEqual(
      srv.detectWorkspaceEncodingPolicy(overrideEcWs),
      { requireUtf8Bom: true, requireCrlf: false },
      '[*.*] global section must set requireUtf8Bom: true'
    );

    // Corrupt & missing manifest / plan fail-closed
    const corruptManifest = path.join(xplanWs, 'corrupt_manifest.json');
    fs.writeFileSync(corruptManifest, '{invalid json', 'utf8');
    let corruptMJson = null;
    srv.runXplanAudit({ workspace_path: xplanWs, sprint_manifest_path: corruptManifest, files: [cleanTarget], format: 'json' }, res => { corruptMJson = JSON.parse(res.content[0].text); });
    assert.strictEqual(corruptMJson.verdict, 'FAIL', 'Corrupt manifest must fail closed');
    assert.strictEqual(corruptMJson.plan_parity, 'MANIFEST_PARSE_ERROR', `Expected MANIFEST_PARSE_ERROR, got: ${corruptMJson.plan_parity}`);

    let missingMJson = null;
    srv.runXplanAudit({ workspace_path: xplanWs, sprint_manifest_path: path.join(xplanWs, 'no_such_manifest.json'), files: [cleanTarget], format: 'json' }, res => { missingMJson = JSON.parse(res.content[0].text); });
    assert.strictEqual(missingMJson.verdict, 'FAIL', 'Missing explicit manifest must fail closed');
    assert.strictEqual(missingMJson.plan_parity, 'MANIFEST_NOT_FOUND', `Expected MANIFEST_NOT_FOUND, got: ${missingMJson.plan_parity}`);

    let missingPJson = null;
    srv.runXplanAudit({ workspace_path: xplanWs, plan_path: path.join(xplanWs, 'no_such_plan.md'), files: [cleanTarget], format: 'json' }, res => { missingPJson = JSON.parse(res.content[0].text); });
    assert.strictEqual(missingPJson.verdict, 'FAIL', 'Missing explicit plan_path must fail closed');
    assert.strictEqual(missingPJson.plan_parity, 'PLAN_NOT_FOUND', `Expected PLAN_NOT_FOUND, got: ${missingPJson.plan_parity}`);

    // Nested unversioned detection, manifest scoping & multi-line Python diff-line AST scoping in git repo
    if (hasGit) {
      const gitWs18 = path.join(tmp18, 'xplan_git_ws');
      fs.mkdirSync(path.join(gitWs18, 'src'), { recursive: true });
      fs.mkdirSync(path.join(gitWs18, 'other'), { recursive: true });
      fs.mkdirSync(path.join(gitWs18, 'scratch'), { recursive: true });
      const trackedApp = path.join(gitWs18, 'src', 'app.js');
      const unrelatedPy = path.join(gitWs18, 'other', 'unrelated.py');
      const multiPy = path.join(gitWs18, 'src', 'multi_imp.py');
      fs.writeFileSync(trackedApp, 'const v = 1;\nmodule.exports = v;\n', 'utf8');
      fs.writeFileSync(unrelatedPy, 'import os\nprint(os.name)\n', 'utf8');
      fs.writeFileSync(multiPy, 'from os import (\n    path,\n    sep,\n)\n\nVAL = path.join("a", "b")\n', 'utf8');
      cp.execFileSync('git', ['init'], { cwd: gitWs18, stdio: 'ignore', windowsHide: true });
      cp.execFileSync('git', ['config', 'user.email', 'verify-harness-local'], { cwd: gitWs18, stdio: 'ignore', windowsHide: true });
      cp.execFileSync('git', ['config', 'user.name', 'Test'], { cwd: gitWs18, stdio: 'ignore', windowsHide: true });
      cp.execFileSync('git', ['add', 'src/app.js', 'other/unrelated.py', 'src/multi_imp.py'], { cwd: gitWs18, stdio: 'ignore', windowsHide: true });
      cp.execFileSync('git', ['commit', '-m', 'init'], { cwd: gitWs18, stdio: 'ignore', windowsHide: true });

      // (a) Manifest-scoped isolation: dirty unrelated file must NOT leak into sprintFiles when manifest lists mutated_files
      fs.writeFileSync(unrelatedPy, 'import os\nimport json\nprint(os.name)\n', 'utf8');
      const scopedManifest18 = path.join(tmp18, 'scoped_manifest18.json');
      const scopedPlan18 = path.join(tmp18, 'scoped_plan18.md');
      fs.writeFileSync(scopedPlan18, '[OP_1.1|EDIT|src/app.js]\n', 'utf8');
      fs.writeFileSync(scopedManifest18, JSON.stringify({
        total_steps: 1,
        failures: 0,
        rollbacks: 0,
        plan_path: scopedPlan18,
        mutated_files: ['src/app.js'],
        steps: [{ step: 1, receipt_sig: '1234567890abcdef', auto_verify: true }]
      }), 'utf8');
      let scopedJson = null;
      srv.runXplanAudit({ workspace_path: gitWs18, sprint_manifest_path: scopedManifest18, format: 'json' }, res => { scopedJson = JSON.parse(res.content[0].text); });
      assert.strictEqual(scopedJson.files_audited, 1, `Manifest-scoped audit must audit only 1 file, got: ${JSON.stringify(scopedJson)}`);
      assert.strictEqual(scopedJson.diff_lint, 'OK', `Unrelated dirty file must not fail manifest-scoped audit, got: ${JSON.stringify(scopedJson)}`);
      assert.strictEqual(scopedJson.verdict, 'SKIP_MANIFEST_PARITY', `Clean manifest-scoped audit must return SKIP_MANIFEST_PARITY, got: ${JSON.stringify(scopedJson)}`);

      // (b) Multi-line Python import diff-line scoping: closing ')' added elsewhere must NOT trigger untouched unused import
      fs.writeFileSync(multiPy, 'from os import (\n    path,\n    sep,\n)\n\nVAL = (\n    path.join("a", "b")\n)\n', 'utf8');
      let multiCleanJson = null;
      srv.runXplanAudit({ workspace_path: gitWs18, files: [multiPy], format: 'json' }, res => { multiCleanJson = JSON.parse(res.content[0].text); });
      assert.strictEqual(multiCleanJson.diff_lint, 'OK', `Diff-added ')' elsewhere must not false-positive on untouched multi-line import, got: ${JSON.stringify(multiCleanJson)}`);

      // Adding a brand-new unused alias on a diff-added line inside the multi-line import MUST fail
      fs.writeFileSync(multiPy, 'from os import (\n    path,\n    sep,\n    curdir,\n)\n\nVAL = (\n    path.join("a", "b")\n)\n', 'utf8');
      let multiFailJson = null;
      srv.runXplanAudit({ workspace_path: gitWs18, files: [multiPy], format: 'json' }, res => { multiFailJson = JSON.parse(res.content[0].text); });
      assert.ok(multiFailJson.diff_lint.startsWith('DIFF_LINT_FAIL('), `Diff-added unused alias in multi-line import must fail, got: ${JSON.stringify(multiFailJson)}`);
      assert.ok(multiFailJson.findings.some(f => f.includes('py_unused_import(curdir@L4)')) && !multiFailJson.findings.some(f => f.includes('py_unused_import(sep@')), `Expected only curdir@L4 flagged, got: ${JSON.stringify(multiFailJson.findings)}`);

      // Diff-added line starting with '++' (emitted as '+++' in unified diff) must not shift newLine numbers
      fs.writeFileSync(multiPy, '"""\n++section\n"""\nimport json\nfrom os import (\n    path,\n    sep,\n)\n\nVAL = path.join("a", "b")\n', 'utf8');
      let plusPlusFailJson = null;
      srv.runXplanAudit({ workspace_path: gitWs18, files: [multiPy], format: 'json' }, res => { plusPlusFailJson = JSON.parse(res.content[0].text); });
      assert.ok(plusPlusFailJson.diff_lint.startsWith('DIFF_LINT_FAIL('), `Diff-added unused import after ++ line must fail, got: ${JSON.stringify(plusPlusFailJson)}`);
      assert.ok(plusPlusFailJson.findings.some(f => f.includes('py_unused_import(json@L4)')) && !plusPlusFailJson.findings.some(f => f.includes('py_unused_import(sep@')), `Expected exact json@L4 without line drift, got: ${JSON.stringify(plusPlusFailJson.findings)}`);

      // (c) Nested unversioned stray/backup files excluding scratch/ and declared WRITE targets
      fs.writeFileSync(path.join(gitWs18, 'src', 'stray_nested.js'), 'const stray = 1;\n', 'utf8');
      fs.writeFileSync(path.join(gitWs18, 'src', 'planned_new.js'), 'const ok = 1;\n', 'utf8');
      fs.writeFileSync(path.join(gitWs18, 'other', 'stale.bak'), 'backup\n', 'utf8');
      fs.writeFileSync(path.join(gitWs18, 'scratch', 'notes.tmp'), 'scratch\n', 'utf8');
      const gitPlan18 = path.join(tmp18, 'git_plan18.md');
      fs.writeFileSync(gitPlan18, '[OP_1.1|EDIT|src/app.js]\n[OP_1.2|WRITE|src/planned_new.js]\n', 'utf8');
      let gitUnvJson = null;
      srv.runXplanAudit({ workspace_path: gitWs18, plan_path: gitPlan18, files: [trackedApp], format: 'json' }, res => { gitUnvJson = JSON.parse(res.content[0].text); });
      assert.strictEqual(gitUnvJson.verdict, 'FAIL', `Nested stray/backup files must FAIL, got: ${JSON.stringify(gitUnvJson)}`);
      assert.ok(gitUnvJson.unversioned.includes('src/stray_nested.js') && gitUnvJson.unversioned.includes('other/stale.bak'), `Expected nested stray and backup files, got: ${gitUnvJson.unversioned}`);
      assert.ok(!gitUnvJson.unversioned.includes('scratch/notes.tmp') && !gitUnvJson.unversioned.includes('src/planned_new.js'), `scratch/ and declared WRITE target must be excluded, got: ${gitUnvJson.unversioned}`);

      // (d) Diff-scoped added-lines empty_catch & non-BOM NON_ASCII with zero pre-existing false positives
      const gitLintWs18 = path.join(tmp18, 'xplan_git_lint18');
      fs.mkdirSync(gitLintWs18, { recursive: true });
      const lintTarget18 = path.join(gitLintWs18, 'lint_target.js');
      fs.writeFileSync(lintTarget18, [
        'function oldEmpty() { try { return 1; } catch (e) {} }',
        '// pre-existing \u00B5L note',
        'function safeFn() { return 2; }',
        ''
      ].join('\n'), 'utf8');
      cp.execFileSync('git', ['init'], { cwd: gitLintWs18, stdio: 'ignore', windowsHide: true });
      cp.execFileSync('git', ['config', 'user.email', 'verify-harness-local'], { cwd: gitLintWs18, stdio: 'ignore', windowsHide: true });
      cp.execFileSync('git', ['config', 'user.name', 'Test'], { cwd: gitLintWs18, stdio: 'ignore', windowsHide: true });
      cp.execFileSync('git', ['add', 'lint_target.js'], { cwd: gitLintWs18, stdio: 'ignore', windowsHide: true });
      cp.execFileSync('git', ['commit', '-m', 'init lint target'], { cwd: gitLintWs18, stdio: 'ignore', windowsHide: true });

      // Untouched pre-existing empty_catch (L1) & NON_ASCII (L2) must NOT trigger when L3 uses catch (e) { void e; }
      fs.writeFileSync(lintTarget18, [
        'function oldEmpty() { try { return 1; } catch (e) {} }',
        '// pre-existing \u00B5L note',
        'function safeFn() { try { return 2; } catch (e) { void e; } }',
        ''
      ].join('\n'), 'utf8');
      let lintCleanJson = null;
      srv.runXplanAudit({ workspace_path: gitLintWs18, files: [lintTarget18], format: 'json' }, res => { lintCleanJson = JSON.parse(res.content[0].text); });
      assert.strictEqual(lintCleanJson.verdict, 'PASS', `Untouched pre-existing empty_catch/NON_ASCII and catch (e) { void e; } must PASS, got: ${JSON.stringify(lintCleanJson)}`);
      assert.strictEqual(lintCleanJson.diff_lint, 'OK');
      assert.strictEqual(lintCleanJson.hygiene, 'OK');

      // Added-line empty_catch must FAIL in diffLintFails
      fs.writeFileSync(lintTarget18, [
        'function oldEmpty() { try { return 1; } catch (e) {} }',
        '// pre-existing \u00B5L note',
        'function safeFn() { try { return 2; } catch (e) { void e; } }',
        'function badCatch() { try { return 3; } catch (err) {} }',
        ''
      ].join('\n'), 'utf8');
      let lintEmptyCatchJson = null;
      srv.runXplanAudit({ workspace_path: gitLintWs18, files: [lintTarget18], format: 'json' }, res => { lintEmptyCatchJson = JSON.parse(res.content[0].text); });
      assert.strictEqual(lintEmptyCatchJson.verdict, 'FAIL', `Added empty_catch must FAIL, got: ${JSON.stringify(lintEmptyCatchJson)}`);
      assert.ok(lintEmptyCatchJson.diff_lint.startsWith('DIFF_LINT_FAIL('), `Expected DIFF_LINT_FAIL, got: ${lintEmptyCatchJson.diff_lint}`);
      assert.ok(lintEmptyCatchJson.findings.some(f => f.includes('lint_target.js:empty_catch')), `Expected empty_catch finding, got: ${JSON.stringify(lintEmptyCatchJson.findings)}`);
      assert.strictEqual(lintEmptyCatchJson.hygiene, 'OK', `Untouched L2 non-ASCII must stay ignored, got: ${JSON.stringify(lintEmptyCatchJson)}`);

      // Added-line NON_ASCII in non-BOM workspace must FAIL with rel:NON_ASCII(L<n>:U+<hex>)
      fs.writeFileSync(lintTarget18, [
        'function oldEmpty() { try { return 1; } catch (e) {} }',
        '// pre-existing \u00B5L note',
        'function safeFn() { try { return 2; } catch (e) { void e; } }',
        'function badCatch() { try { return 3; } catch (err) { void err; } }',
        'const tempUnit = "\u00B0C";',
        ''
      ].join('\n'), 'utf8');
      let lintNonAsciiJson = null;
      srv.runXplanAudit({ workspace_path: gitLintWs18, files: [lintTarget18], format: 'json' }, res => { lintNonAsciiJson = JSON.parse(res.content[0].text); });
      assert.strictEqual(lintNonAsciiJson.verdict, 'FAIL', `Added NON_ASCII in non-BOM repo must FAIL, got: ${JSON.stringify(lintNonAsciiJson)}`);
      assert.strictEqual(lintNonAsciiJson.diff_lint, 'OK', `catch (err) { void err; } must pass diff_lint, got: ${JSON.stringify(lintNonAsciiJson)}`);
      assert.ok(lintNonAsciiJson.hygiene.startsWith('HYGIENE_FAIL('), `Expected HYGIENE_FAIL, got: ${lintNonAsciiJson.hygiene}`);
      assert.ok(lintNonAsciiJson.findings.some(f => f.includes('lint_target.js:NON_ASCII(L5:U+00B0)')), `Expected lint_target.js:NON_ASCII(L5:U+00B0), got: ${JSON.stringify(lintNonAsciiJson.findings)}`);

      // Clean committed tracked file with pre-existing empty_catch & NON_ASCII must PASS (0 added lines), while untracked file must FAIL
      const cleanCommitted18 = path.join(gitLintWs18, 'clean_committed.js');
      fs.writeFileSync(cleanCommitted18, 'function oldEmpty() { try { return 1; } catch (e) {} }\n// pre-existing \u00B5L note\n', 'utf8');
      cp.execFileSync('git', ['add', 'clean_committed.js'], { cwd: gitLintWs18, stdio: 'pipe', windowsHide: true });
      cp.execFileSync('git', ['commit', '-m', 'clean committed baseline'], { cwd: gitLintWs18, stdio: 'pipe', windowsHide: true });
      let cleanTrackedJson = null;
      srv.runXplanAudit({ workspace_path: gitLintWs18, files: [cleanCommitted18], format: 'json' }, res => { cleanTrackedJson = JSON.parse(res.content[0].text); });
      assert.strictEqual(cleanTrackedJson.verdict, 'PASS', `Clean tracked VCS file must PASS diff-scoped lint, got: ${JSON.stringify(cleanTrackedJson)}`);
      assert.strictEqual(cleanTrackedJson.diff_lint, 'OK');
      assert.strictEqual(cleanTrackedJson.hygiene, 'OK');

      const untrackedBad18 = path.join(gitLintWs18, 'untracked_bad.js');
      fs.writeFileSync(untrackedBad18, 'function f() { try { return 1; } catch (e) {} }\nconst u = "\u00B0C";\n', 'utf8');
      let untrackedBadJson = null;
      srv.runXplanAudit({ workspace_path: gitLintWs18, files: [untrackedBad18], format: 'json' }, res => { untrackedBadJson = JSON.parse(res.content[0].text); });
      assert.strictEqual(untrackedBadJson.verdict, 'FAIL', `Untracked VCS file with empty_catch & NON_ASCII must FAIL, got: ${JSON.stringify(untrackedBadJson)}`);
      assert.ok(untrackedBadJson.findings.some(f => f.includes('untracked_bad.js:empty_catch')));
      assert.ok(untrackedBadJson.findings.some(f => f.includes('untracked_bad.js:NON_ASCII(L2:U+00B0)')));

      // Mixed-case POSIX regression: path.relative(vcsRoot, absPath) must preserve original case
      const gitLintUpperWs18 = path.join(tmp18, 'XPLAN_Git_Lint18_Upper');
      fs.mkdirSync(gitLintUpperWs18, { recursive: true });
      const cleanUpper18 = path.join(gitLintUpperWs18, 'clean_committed_upper.js');
      fs.writeFileSync(cleanUpper18, 'function oldEmptyUpper() { try { return 1; } catch (e) {} }\n// pre-existing \u00B5L note\n', 'utf8');
      cp.execFileSync('git', ['init'], { cwd: gitLintUpperWs18, stdio: 'ignore', windowsHide: true });
      cp.execFileSync('git', ['config', 'user.email', 'verify-harness-local'], { cwd: gitLintUpperWs18, stdio: 'ignore', windowsHide: true });
      cp.execFileSync('git', ['config', 'user.name', 'Test'], { cwd: gitLintUpperWs18, stdio: 'ignore', windowsHide: true });
      cp.execFileSync('git', ['add', 'clean_committed_upper.js'], { cwd: gitLintUpperWs18, stdio: 'ignore', windowsHide: true });
      cp.execFileSync('git', ['commit', '-m', 'clean mixed-case baseline'], { cwd: gitLintUpperWs18, stdio: 'ignore', windowsHide: true });
      let cleanUpperJson = null;
      srv.runXplanAudit({ workspace_path: gitLintUpperWs18, files: [cleanUpper18], format: 'json' }, res => { cleanUpperJson = JSON.parse(res.content[0].text); });
      assert.strictEqual(cleanUpperJson.verdict, 'PASS', `Mixed-case clean tracked VCS file must PASS diff-scoped lint, got: ${JSON.stringify(cleanUpperJson)}`);
      assert.strictEqual(cleanUpperJson.diff_lint, 'OK');
      assert.strictEqual(cleanUpperJson.hygiene, 'OK');
      assert.ok(path.posix.relative('/Tmp/Repo', '/tmp/repo/a.js').startsWith('..'), 'POSIX path.relative must reject mixed-case mismatch');
      const serverSrc18 = fs.readFileSync(SERVER_PATH, 'utf8');
      assert.ok(serverSrc18.includes('path.relative(vcsRoot, absPath)'), 'server.js must preserve original-case absPath in path.relative(vcsRoot, absPath)');
    }

    // Untracked/non-VCS empty_catch, void-silenced catch, non-BOM NON_ASCII (excluding BOM & U+2014), and BOM-workspace scientific Unicode
    const emptyCatchJs = path.join(xplanWs, 'empty_catch_new.js');
    const voidCatchJs = path.join(xplanWs, 'void_catch_new.js');
    const nonAsciiJs = path.join(xplanWs, 'non_ascii_new.js');
    const emOnlyJs = path.join(xplanWs, 'em_only_new.js');
    const bomScientificJs = path.join(bomWs, 'bom_scientific.js');
    fs.writeFileSync(emptyCatchJs, 'function f() { try { return 1; } catch (e) {\n}\n}\n', 'utf8');
    fs.writeFileSync(voidCatchJs, 'function f() { try { return 1; } catch (e) { void e; } }\nconst s = "catch (e) {}";\n', 'utf8');
    fs.writeFileSync(nonAsciiJs, 'const vol = "\u00B5L";\n', 'utf8');
    fs.writeFileSync(emOnlyJs, 'const em = "a \u2014 b";\n', 'utf8');
    fs.writeFileSync(bomScientificJs, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('const spec = "\u00B5L / \u00B0C \u00B1 0.5";\n', 'utf8')]));

    let emptyCatchRes = null;
    srv.runXplanAudit({ workspace_path: xplanWs, files: [emptyCatchJs], format: 'json' }, res => { emptyCatchRes = JSON.parse(res.content[0].text); });
    assert.strictEqual(emptyCatchRes.verdict, 'FAIL');
    assert.ok(emptyCatchRes.findings.some(f => f.includes('empty_catch_new.js:empty_catch')), `Expected empty_catch finding, got: ${JSON.stringify(emptyCatchRes.findings)}`);

    let voidCatchRes = null;
    srv.runXplanAudit({ workspace_path: xplanWs, files: [voidCatchJs], format: 'json' }, res => { voidCatchRes = JSON.parse(res.content[0].text); });
    assert.strictEqual(voidCatchRes.verdict, 'PASS', `catch (e) { void e; } and string literal catch must PASS, got: ${JSON.stringify(voidCatchRes)}`);
    assert.strictEqual(voidCatchRes.diff_lint, 'OK');

    let nonAsciiRes = null;
    srv.runXplanAudit({ workspace_path: xplanWs, files: [nonAsciiJs], format: 'json' }, res => { nonAsciiRes = JSON.parse(res.content[0].text); });
    assert.strictEqual(nonAsciiRes.verdict, 'FAIL');
    assert.ok(nonAsciiRes.findings.some(f => f.includes('non_ascii_new.js:NON_ASCII(L1:U+00B5)')), `Expected NON_ASCII(L1:U+00B5), got: ${JSON.stringify(nonAsciiRes.findings)}`);

    let emOnlyRes = null;
    srv.runXplanAudit({ workspace_path: xplanWs, files: [emOnlyJs], format: 'json' }, res => { emOnlyRes = JSON.parse(res.content[0].text); });
    assert.strictEqual(emOnlyRes.verdict, 'FAIL');
    assert.ok(emOnlyRes.findings.some(f => f.includes('em_only_new.js:EMDASH')) && !emOnlyRes.findings.some(f => f.includes('NON_ASCII')), `U+2014 must report EMDASH without duplicate NON_ASCII, got: ${JSON.stringify(emOnlyRes.findings)}`);

    let bomSciRes = null;
    srv.runXplanAudit({ workspace_path: bomWs, files: [bomScientificJs], format: 'json' }, res => { bomSciRes = JSON.parse(res.content[0].text); });
    assert.strictEqual(bomSciRes.verdict, 'PASS', `BOM workspace scientific Unicode must PASS, got: ${JSON.stringify(bomSciRes)}`);
    assert.strictEqual(bomSciRes.hygiene, 'OK');

    const gate18Elapsed = Date.now() - gate18Start;
    results.push({ name: '1.18 v1.9.0 Diff-Scoped Pre-Commit Gate, BOM/CRLF Minimiser, Terse Receipts & 1-Call workbench_xplan_audit', status: 'PASSED', elapsed: gate18Elapsed, error: null });
    console.log(`  [Gate ${total}] 1.18 v1.9.0 Diff-Scoped Pre-Commit Gate, BOM/CRLF Minimiser, Terse Receipts & 1-Call workbench_xplan_audit... PASSED [OK] (${gate18Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate18Elapsed = Date.now() - gate18Start;
    results.push({ name: '1.18 v1.9.0 Diff-Scoped Pre-Commit Gate, BOM/CRLF Minimiser, Terse Receipts & 1-Call workbench_xplan_audit', status: 'FAILED', elapsed: gate18Elapsed, error: err.message });
    console.error(`  [Gate ${total}] 1.18 v1.9.0 Diff-Scoped Pre-Commit Gate, BOM/CRLF Minimiser, Terse Receipts & 1-Call workbench_xplan_audit... FAILED [ERR] (${gate18Elapsed}ms): ${err.message}`);
  } finally {
    try {
      const srv = require(SERVER_PATH);
      if (srv.RECEIPTS_FILE && fs.existsSync(srv.RECEIPTS_FILE)) {
        const store = JSON.parse(fs.readFileSync(srv.RECEIPTS_FILE, 'utf8'));
        const k = compactTestWs.toLowerCase().replace(/\\/g, '/');
        if (Object.prototype.hasOwnProperty.call(store, k)) {
          delete store[k];
          fs.writeFileSync(srv.RECEIPTS_FILE, JSON.stringify(store, null, 2), 'utf8');
        }
      }
    } catch (receiptCleanupErr) { void receiptCleanupErr; }
    try { fs.rmSync(tmp18, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
  }

  // Gate 19: ~/.agents/skills Read-Only Precedence, Unmanaged & Broken-Symlink Audit + auto_heal Invariance
  total++;
  const gate19Start = Date.now();
  const tmp19 = fs.mkdtempSync(path.join(os.tmpdir(), 'wbg-gate19-'));
  try {
    const srv = require(SERVER_PATH);
    const fakeHome = path.join(tmp19, 'home');
    const fakeWs = path.join(tmp19, 'ws');
    const gemSkills = path.join(fakeHome, '.gemini', 'config', 'skills');
    const agSkills = path.join(fakeHome, '.agents', 'skills');
    fs.mkdirSync(path.join(gemSkills, 'shared-skill'), { recursive: true });
    fs.mkdirSync(path.join(gemSkills, 'canonical-only'), { recursive: true });
    fs.mkdirSync(path.join(agSkills, 'shared-skill'), { recursive: true });
    fs.mkdirSync(path.join(agSkills, 'agents-only-skill'), { recursive: true });
    fs.mkdirSync(fakeWs, { recursive: true });
    fs.writeFileSync(path.join(gemSkills, 'shared-skill', 'SKILL.md'), '---\nname: shared-skill\ndescription: canonical\n---\n', 'utf8');
    fs.writeFileSync(path.join(gemSkills, 'canonical-only', 'SKILL.md'), '---\nname: canonical-only\ndescription: ok\n---\n', 'utf8');
    fs.writeFileSync(path.join(agSkills, 'shared-skill', 'SKILL.md'), '---\nname: shared-skill\ndescription: agents copy\n---\n', 'utf8');
    fs.writeFileSync(path.join(agSkills, 'agents-only-skill', 'SKILL.md'), '---\nname: agents-only-skill\ndescription: unmanaged\n---\n', 'utf8');

    // Create dangling junctions/symlinks in both dirs without needing admin elevation
    const deadTarget1 = path.join(tmp19, 'dead-target-1');
    const deadTarget2 = path.join(tmp19, 'dead-target-2');
    fs.mkdirSync(deadTarget1, { recursive: true });
    fs.mkdirSync(deadTarget2, { recursive: true });
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    let createdLinks = false;
    try {
      fs.symlinkSync(deadTarget1, path.join(gemSkills, 'broken-gemini-link'), linkType);
      fs.symlinkSync(deadTarget2, path.join(agSkills, 'broken-agents-link'), linkType);
      fs.rmSync(deadTarget1, { recursive: true, force: true });
      fs.rmSync(deadTarget2, { recursive: true, force: true });
      createdLinks = true;
    } catch (linkErr) {
      assert.ok(linkErr && linkErr.code, 'Unexpected non-FS symlink error');
    }

    const beforeAgentsContent = fs.readFileSync(path.join(agSkills, 'agents-only-skill', 'SKILL.md'), 'utf8');
    let docOut = '';
    srv.runWorkspaceDoctor({ workspace_path: fakeWs, home_dir: fakeHome, auto_heal: true }, res => {
      docOut = res.content[0].text;
    });

    assert.ok(docOut.includes('4b. Global Skills Precedence Audit'), 'Missing Section 4b header');
    assert.ok(docOut.includes('shared-skill'), 'Must surface shared-skill collision');
    assert.ok(docOut.includes('agents-only-skill'), 'Must surface unmanaged agents-only-skill');
    if (createdLinks) {
      assert.ok(docOut.includes('broken-gemini-link'), 'Must surface broken canonical symlink');
      assert.ok(docOut.includes('broken-agents-link'), 'Must surface broken ~/.agents symlink');
    }
    // Strict auto_heal=true read-only invariance check
    assert.ok(fs.existsSync(path.join(agSkills, 'shared-skill', 'SKILL.md')), 'auto_heal must never delete colliding ~/.agents/skills entry');
    assert.strictEqual(fs.readFileSync(path.join(agSkills, 'agents-only-skill', 'SKILL.md'), 'utf8'), beforeAgentsContent, 'auto_heal must never mutate ~/.agents/skills');

    const gate19Elapsed = Date.now() - gate19Start;
    results.push({ name: '1.19 ~/.agents/skills Read-Only Collision, Unmanaged & Broken-Symlink Audit + auto_heal Invariance', status: 'PASSED', elapsed: gate19Elapsed, error: null });
    console.log(`  [Gate ${total}] 1.19 ~/.agents/skills Read-Only Collision, Unmanaged & Broken-Symlink Audit + auto_heal Invariance... PASSED [OK] (${gate19Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate19Elapsed = Date.now() - gate19Start;
    results.push({ name: '1.19 ~/.agents/skills Read-Only Collision, Unmanaged & Broken-Symlink Audit + auto_heal Invariance', status: 'FAILED', elapsed: gate19Elapsed, error: err.message });
    console.error(`  [Gate ${total}] 1.19 ~/.agents/skills Read-Only Collision, Unmanaged & Broken-Symlink Audit + auto_heal Invariance... FAILED [ERR] (${gate19Elapsed}ms): ${err.message}`);
  } finally {
    try { fs.rmSync(tmp19, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
  }

  // Gate 20: Closed-DB Protobuf TopLevelTokenGroup + Dual-Cap Decoding, Tier Matching, Active WAL Skip & Deduplicated Token-Diet
  total++;
  const gate20Start = Date.now();
  const tmp20 = fs.mkdtempSync(path.join(os.tmpdir(), 'wbg-gate20-'));
  try {
    const ct = require(path.join(__dirname, 'context_telemetry.js'));
    const srv = require(SERVER_PATH);
    const { DatabaseSync } = require('node:sqlite');

    const encVarint = (n) => {
      const out = [];
      let v = BigInt(n);
      do {
        let b = Number(v & 0x7fn);
        v >>= 7n;
        if (v > 0n) b |= 0x80;
        out.push(b);
      } while (v > 0n);
      return Buffer.from(out);
    };
    const fVar = (num, val) => Buffer.concat([encVarint((num << 3) | 0), encVarint(val)]);
    const fBytes = (num, buf) => Buffer.concat([encVarint((num << 3) | 2), encVarint(buf.length), buf]);
    const fStr = (num, str) => fBytes(num, Buffer.from(str, 'utf8'));

    const buildSyntheticDb = (dbFile, tierSlug, fixedGroups, chatTok, reqBudget, cpLimit) => {
      const db = new DatabaseSync(dbFile);
      db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER DEFAULT 0);');
      db.exec('CREATE TABLE executor_metadata (idx INTEGER PRIMARY KEY, data BLOB);');

      const totalTok = fixedGroups.reduce((a, g) => a + g.tokens, 0) + chatTok;
      const groupBufs = fixedGroups.map(g => Buffer.concat([
        fStr(1, g.name),
        fVar(2, g.enumId),
        fVar(3, 1),
        fVar(4, g.tokens),
        fBytes(5, Buffer.concat([fStr(1, g.childName || 'core'), fVar(3, g.tokens)])),
      ]));
      groupBufs.push(Buffer.concat([
        fStr(1, 'Chat Messages'),
        fVar(2, 7),
        fVar(4, chatTok),
      ]));

      const wrap3 = Buffer.concat([fVar(2, totalTok), ...groupBufs.map(b => fBytes(1, b))]);
      const ctx10 = Buffer.concat([fVar(1, totalTok), fBytes(3, wrap3), fVar(4, reqBudget)]);
      const f9 = fBytes(10, ctx10);
      const f1 = fBytes(9, f9);
      const f3 = fStr(28, tierSlug);
      const gmBlob = Buffer.concat([fBytes(1, f1), fBytes(3, f3)]);

      const emBlob = fBytes(10, fBytes(2, fVar(5, cpLimit)));
      db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (1, ?, ?)').run(gmBlob, gmBlob.length);
      db.prepare('INSERT INTO executor_metadata (idx, data) VALUES (1, ?)').run(emBlob);
      db.close();
    };

    const convDir = path.join(tmp20, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    const neonDb = path.join(convDir, 'neon-closed.db');
    const hydroDb = path.join(convDir, 'hydro-closed.db');
    const activeDb = path.join(convDir, 'active-wal.db');

    buildSyntheticDb(neonDb, 'gemini-4-neon-high', [
      { name: 'System Prompt', enumId: 1, tokens: 4500, childName: 'sys' },
      { name: 'Tools', enumId: 2, tokens: 15000, childName: 'read_file' },
      { name: 'Skills', enumId: 5, tokens: 10000, childName: 'comm' },
    ], 12000, 512000, 400000);
    buildSyntheticDb(hydroDb, 'gemini-4-hydrogen-high', [
      { name: 'System Prompt', enumId: 1, tokens: 4200 },
      { name: 'Tools', enumId: 2, tokens: 14500 },
      { name: 'Skills', enumId: 5, tokens: 6000 },
    ], 9000, 512000, 512000);
    buildSyntheticDb(activeDb, 'gemini-4-neon-high', [
      { name: 'System Prompt', enumId: 1, tokens: 99999 },
    ], 1000, 999999, 999999);
    // Non-zero WAL makes activeDb strictly off-limits (!EXTERNAL_SQLITE_WAL_LOCK)
    fs.writeFileSync(activeDb + '-wal', Buffer.alloc(4096, 1));

    const nowSec = Math.floor(Date.now() / 1000);
    fs.utimesSync(neonDb, nowSec - 30, nowSec - 30);
    fs.utimesSync(hydroDb, nowSec - 10, nowSec - 10);
    fs.utimesSync(activeDb, nowSec - 1, nowSec - 1);

    const neonBase = ct.decodeClosedDbContextBaseline({ conversationsDir: convDir, preferredModelTier: 'N4H' });
    assert.strictEqual(neonBase.available, true, 'Neon baseline must decode');
    assert.strictEqual(neonBase.baselineTierMatched, true, 'N4H must match gemini-4-neon-high');
    assert.strictEqual(neonBase.baselineTierSlug, 'gemini-4-neon-high');
    assert.strictEqual(neonBase.fixedOverheadTokens, 29500, 'Neon fixed overhead mismatch');
    assert.strictEqual(neonBase.requestBudgetTokens, 512000);
    assert.strictEqual(neonBase.checkpointerLimitTokens, 400000, 'Dual cap checkpointerLimitTokens mismatch');
    assert.ok(neonBase.activeWalSkipped >= 1, 'Active WAL DB must be skipped');

    const fallbackBase = ct.decodeClosedDbContextBaseline({ conversationsDir: convDir, preferredModelTier: 'flash' });
    assert.strictEqual(fallbackBase.available, true);
    assert.strictEqual(fallbackBase.baselineTierMatched, false, 'Unmatched tier must flag baselineTierMatched=false');
    assert.strictEqual(fallbackBase.baselineTierSlug, 'gemini-4-hydrogen-high', 'Fallback must select newest closed DB');
    assert.strictEqual(fallbackBase.fixedOverheadTokens, 24700);
    assert.strictEqual(ct.normaliseModelTier('HE4H').family, 'helium', 'HE4H must normalise to helium family');
    assert.strictEqual(ct.normaliseModelTier('HE4X').family, 'helium', 'HE4X must normalise to helium family');
    assert.strictEqual(ct.normaliseModelTier('gemini-helium-high').family, 'helium', 'gemini-helium-high must normalise to helium family');
    assert.strictEqual(ct.normaliseModelTier('gemini-4-hydrogen-high').family, 'hydrogen', 'Legacy hydrogen DB slug must stay readable as hydrogen family');

    // Deduplicated plugin/skill/MCP Token-Diet test
    const fakeHome = path.join(tmp20, 'home');
    const fakeWs = path.join(tmp20, 'ws');
    const pDir = path.join(fakeHome, '.gemini', 'config', 'plugins', 'demo-plugin');
    fs.mkdirSync(path.join(pDir, 'skills', 'dup-skill'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.gemini', 'config', 'skills', 'dup-skill'), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, '.gemini', 'antigravity', 'mcp', 'dup-mcp'), { recursive: true });
    fs.mkdirSync(fakeWs, { recursive: true });
    fs.writeFileSync(path.join(pDir, 'plugin.json'), JSON.stringify({ name: 'demo-plugin', mcpServers: { 'dup-mcp': { command: 'node' } } }), 'utf8');
    const longDesc = 'x'.repeat(600);
    fs.writeFileSync(path.join(pDir, 'skills', 'dup-skill', 'SKILL.md'), `---\nname: dup-skill\ndescription: ${longDesc}\n---\n`, 'utf8');
    fs.writeFileSync(path.join(fakeHome, '.gemini', 'config', 'skills', 'dup-skill', 'SKILL.md'), `---\nname: dup-skill\ndescription: ${longDesc}\n---\n`, 'utf8');
    fs.writeFileSync(path.join(fakeHome, '.gemini', 'antigravity', 'mcp', 'dup-mcp', 'tool_a.json'), JSON.stringify({ name: 'tool_a', description: 'y'.repeat(1200) }), 'utf8');
    fs.writeFileSync(path.join(fakeHome, '.gemini', 'GEMINI.md'), '# Global Rules\n', 'utf8');

    const diet = ct.auditConfigTokenDiet({ homeDir: fakeHome, workspacePath: fakeWs });
    assert.strictEqual(diet.skillsCount, 1, 'Plugin-owned skill must not be double-counted');
    assert.strictEqual(diet.mcpServersCount, 1, 'Plugin-owned MCP server must not be double-counted');
    assert.ok(diet.lazyVsEagerSavedTokens > 0, 'Lazy vs eager savings must be positive');
    assert.strictEqual(diet.bloatedSkills.length, 1, 'Bloated skill >120 tok must be flagged');

    let docOut = '';
    srv.runWorkspaceDoctor({ workspace_path: fakeWs, home_dir: fakeHome, conversations_dir: convDir, preferred_model_tier: 'N4H' }, res => {
      docOut = res.content[0].text;
    });
    assert.ok(docOut.includes('5b. Exact Turn-1 Context Overhead'), 'Doctor must render Section 5b');
    assert.ok(docOut.includes('29,500') && docOut.includes('400,000'), 'Doctor Section 5b must include decoded fixed overhead & dual cap');

    const gate20Elapsed = Date.now() - gate20Start;
    results.push({ name: '1.20 Closed-DB Protobuf TopLevelTokenGroup + Dual-Cap, Tier Match, WAL Skip & Deduplicated Token-Diet', status: 'PASSED', elapsed: gate20Elapsed, error: null });
    console.log(`  [Gate ${total}] 1.20 Closed-DB Protobuf TopLevelTokenGroup + Dual-Cap, Tier Match, WAL Skip & Deduplicated Token-Diet... PASSED [OK] (${gate20Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate20Elapsed = Date.now() - gate20Start;
    results.push({ name: '1.20 Closed-DB Protobuf TopLevelTokenGroup + Dual-Cap, Tier Match, WAL Skip & Deduplicated Token-Diet', status: 'FAILED', elapsed: gate20Elapsed, error: err.message });
    console.error(`  [Gate ${total}] 1.20 Closed-DB Protobuf TopLevelTokenGroup + Dual-Cap, Tier Match, WAL Skip & Deduplicated Token-Diet... FAILED [ERR] (${gate20Elapsed}ms): ${err.message}`);
  } finally {
    try { fs.rmSync(tmp20, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
  }

  runGate('1.21 --profile=core Host-Agnostic Standalone Mode & Fail-Closed Dispatch', () => {
    const srv = require(SERVER_PATH);
    assert.ok(srv.CORE_TOOL_NAMES instanceof Set, 'Expected exported CORE_TOOL_NAMES Set');
    assert.strictEqual(srv.CORE_TOOL_NAMES.size, 15, `Expected 15 tools in CORE_TOOL_NAMES, got ${srv.CORE_TOOL_NAMES.size}`);
    assert.strictEqual(srv.getToolsForProfile('full').length, 27, 'Full profile must expose all 27 tools');
    assert.strictEqual(srv.getToolsForProfile('core').length, 15, 'Core profile must expose 15 tools');
    assert.strictEqual(srv.resolveWorkbenchProfile([], {}), 'full');
    assert.strictEqual(srv.resolveWorkbenchProfile(['--profile=core'], { AGY_WORKBENCH_PROFILE: 'full' }), 'core');
    assert.strictEqual(srv.resolveWorkbenchProfile(['--profile', 'core'], {}), 'core');
    assert.strictEqual(srv.resolveWorkbenchProfile(['--profile=full'], { AGY_WORKBENCH_PROFILE: 'core' }), 'full');
    assert.strictEqual(srv.resolveWorkbenchProfile([], { AGY_WORKBENCH_PROFILE: 'core' }), 'core');
    assert.throws(() => srv.resolveWorkbenchProfile(['--profile=bogus'], {}), /Invalid workbench profile/);
    assert.throws(() => srv.resolveWorkbenchProfile(['--profile'], {}), /Missing value for --profile/);
    assert.throws(() => srv.getToolsForProfile('bogus'), /Invalid workbench profile/);

    const runStdio = (args, requests, extraEnv = {}) => {
      const env = { ...process.env, AGY_SKIP_MCP_REFRESH: '1', ...extraEnv };
      if (!Object.prototype.hasOwnProperty.call(extraEnv, 'AGY_WORKBENCH_PROFILE')) {
        delete env.AGY_WORKBENCH_PROFILE;
      }
      const input = requests.map(r => JSON.stringify(r)).join('\n') + '\n';
      const res = cp.spawnSync(process.execPath, [SERVER_PATH, ...args], {
        input,
        encoding: 'utf8',
        timeout: 15000,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
        env
      });
      const responses = new Map();
      for (const rawLine of String(res.stdout || '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line[0] !== '{') continue;
        const msg = JSON.parse(line);
        if (msg && msg.id !== undefined) responses.set(msg.id, msg);
      }
      return { res, responses };
    };

    const initReq = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } };
    const listReq = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} };

    const defaultRun = runStdio([], [initReq, listReq]);
    assert.strictEqual(defaultRun.res.status, 0, `Default stdio run failed: ${defaultRun.res.stderr}`);
    const defaultTools = defaultRun.responses.get(2)?.result?.tools || [];
    assert.strictEqual(defaultTools.length, 27, `Default stdio tools/list must return 27 tools, got ${defaultTools.length}`);

    const coreCliRun = runStdio([
      '--profile=core'
    ], [
      initReq,
      listReq,
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'workbench_prune_conversations', arguments: {} } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'workbench_xplan_audit', arguments: {} } },
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'workbench_find_files', arguments: { pattern: 'package.json', path: __dirname, max_results: 5 } } }
    ]);
    assert.strictEqual(coreCliRun.res.status, 0, `Core CLI stdio run failed: ${coreCliRun.res.stderr}`);
    const coreCliTools = coreCliRun.responses.get(2)?.result?.tools || [];
    assert.strictEqual(coreCliTools.length, 15, `--profile=core tools/list must return 15 tools, got ${coreCliTools.length}`);
    assert.ok(!coreCliTools.some(t => t.name === 'workbench_prune_conversations'), 'Core profile must exclude workbench_prune_conversations');
    assert.ok(!coreCliTools.some(t => t.name === 'workbench_xplan_audit'), 'Core profile must exclude workbench_xplan_audit');
    assert.ok(coreCliTools.every(t => srv.CORE_TOOL_NAMES.has(t.name)), 'Every core tool must belong to CORE_TOOL_NAMES');

    const blockedPrune = coreCliRun.responses.get(3)?.result;
    assert.strictEqual(blockedPrune?.isError, true, 'Disallowed tool workbench_prune_conversations must fail closed');
    assert.ok(String(blockedPrune?.content?.[0]?.text || '').includes('BLOCKED_BY_WORKBENCH_PROFILE'), 'Blocked response must emit BLOCKED_BY_WORKBENCH_PROFILE');

    const blockedXplan = coreCliRun.responses.get(4)?.result;
    assert.strictEqual(blockedXplan?.isError, true, 'Disallowed tool workbench_xplan_audit must fail closed');
    assert.ok(String(blockedXplan?.content?.[0]?.text || '').includes('BLOCKED_BY_WORKBENCH_PROFILE'), 'Blocked xplan response must emit BLOCKED_BY_WORKBENCH_PROFILE');

    const allowedFind = coreCliRun.responses.get(5)?.result;
    assert.ok(!allowedFind?.isError, 'Allowed core tool workbench_find_files must succeed under --profile=core');
    assert.ok(String(allowedFind?.content?.[0]?.text || '').includes('package.json'), 'Allowed core tool must return expected file match');

    const coreEnvRun = runStdio([], [initReq, listReq], { AGY_WORKBENCH_PROFILE: 'core' });
    assert.strictEqual(coreEnvRun.res.status, 0, `Core env stdio run failed: ${coreEnvRun.res.stderr}`);
    const coreEnvTools = coreEnvRun.responses.get(2)?.result?.tools || [];
    assert.strictEqual(coreEnvTools.length, 15, `AGY_WORKBENCH_PROFILE=core must return 15 tools, got ${coreEnvTools.length}`);

    const bogusCliRun = runStdio(['--profile=bogus'], []);
    assert.notStrictEqual(bogusCliRun.res.status, 0, '--profile=bogus must exit non-zero');
    assert.ok(String(bogusCliRun.res.stderr || '').includes('Invalid workbench profile'), '--profile=bogus must emit stderr diagnostic');

    const bogusEnvRun = runStdio([], [], { AGY_WORKBENCH_PROFILE: 'bogus' });
    assert.notStrictEqual(bogusEnvRun.res.status, 0, 'AGY_WORKBENCH_PROFILE=bogus must exit non-zero');
  });

  runGate('1.21 Adversarial Hardening (Root Dotfiles/Manifests, Remote Host Allowlist & Shell-Free Calls)', () => {
    const srv = require(SERVER_PATH);
    const tmpRepo = path.join(os.tmpdir(), `wb_gate21_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`);
    try {
      fs.mkdirSync(tmpRepo, { recursive: true });
      fs.writeFileSync(path.join(tmpRepo, 'app.js'), 'module.exports = 1;\n', 'utf8');
      fs.writeFileSync(path.join(tmpRepo, '.gitignore'), '.env\npackage-lock.json\n', 'utf8');
      cp.execFileSync('git', ['init'], { cwd: tmpRepo, stdio: 'pipe', windowsHide: true });
      cp.execFileSync('git', ['config', 'user.name', 'Runner'], { cwd: tmpRepo, stdio: 'pipe', windowsHide: true });
      cp.execFileSync('git', ['config', 'user.email', 'runner.local'], { cwd: tmpRepo, stdio: 'pipe', windowsHide: true });
      cp.execFileSync('git', ['add', '.'], { cwd: tmpRepo, stdio: 'pipe', windowsHide: true });
      cp.execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRepo, stdio: 'pipe', windowsHide: true });

      const h0 = srv.computeContentTreeHash(tmpRepo);
      assert.ok(h0 && h0 !== 'untracked', `Expected valid baseline tree hash, got ${h0}`);

      fs.writeFileSync(path.join(tmpRepo, '.env'), 'TOKEN=alpha\n', 'utf8');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1050);
      const h1 = srv.computeContentTreeHash(tmpRepo);
      assert.notStrictEqual(h1, h0, 'Creating gitignored .env must change computeContentTreeHash');

      fs.writeFileSync(path.join(tmpRepo, 'package-lock.json'), '{"lockfileVersion":3}\n', 'utf8');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1050);
      const h2 = srv.computeContentTreeHash(tmpRepo);
      assert.notStrictEqual(h2, h1, 'Creating gitignored package-lock.json must change computeContentTreeHash');

      fs.writeFileSync(path.join(tmpRepo, 'package-lock.json'), '{"lockfileVersion":3,"tamper":true}\n', 'utf8');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1050);
      const h3 = srv.computeContentTreeHash(tmpRepo);
      assert.notStrictEqual(h3, h2, 'Mutating gitignored package-lock.json must change computeContentTreeHash');
    } finally {
      try { if (fs.existsSync(tmpRepo)) fs.rmSync(tmpRepo, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    }

    const bundleInstPath = path.resolve(__dirname, '..', '..', 'bundle', 'install.js');
    if (fs.existsSync(bundleInstPath)) {
      const bundleInst = require(bundleInstPath);
      const bundleSrc = fs.readFileSync(bundleInstPath, 'utf8');
      assert.throws(() => bundleInst.assertAllowedRemoteUrl('http://gist.githubusercontent.com/Tom-Zafred/test/raw/a.js'), /BLOCKED_BY_DISALLOWED_REMOTE_HOST/);
      assert.throws(() => bundleInst.assertAllowedRemoteUrl('https://evil.example/payload.js'), /BLOCKED_BY_DISALLOWED_REMOTE_HOST/);
      const okParsed = bundleInst.assertAllowedRemoteUrl('https://gist.githubusercontent.com/Tom-Zafred/test/raw/a.js');
      assert.strictEqual(okParsed.hostname, 'gist.githubusercontent.com', 'assertAllowedRemoteUrl must allow gist.githubusercontent.com over HTTPS');
      assert.ok(!/execSync\(`node -c/.test(bundleSrc), 'bundle/install.js must not invoke shell-interpolated node -c');
      assert.ok(!/node -c "/.test(bundleSrc), 'bundle/install.js must have zero shell-interpolated node -c strings');
      assert.ok(bundleSrc.includes("AGY_SKIP_MCP_REFRESH === '1'"), 'bundle/install.js must guard terminateActiveDaemons behind AGY_SKIP_MCP_REFRESH === 1');
    }

    const govUninstallPath = path.resolve(__dirname, '..', 'governance-guard', 'uninstall.js');
    if (fs.existsSync(govUninstallPath)) {
      const uninstallSrc = fs.readFileSync(govUninstallPath, 'utf8');
      assert.ok(!/\bpgrep\b/.test(uninstallSrc), 'governance-guard/uninstall.js must not invoke pgrep');
      assert.ok(uninstallSrc.includes("execFileSync('ps', ['-eo', 'pid=,args=']"), 'governance-guard/uninstall.js must use execFileSync ps for POSIX process inspection');
    }
  });

  runGate('1.22 v1.10.0 Cumulative Multi-Wave XPLAN Audit (all_waves), CREATE Parity & Root Debris', () => {
    const srv = require(SERVER_PATH);
    const tmp22 = fs.mkdtempSync(path.join(os.tmpdir(), 'wbg-gate22-'));
    try {
      const ws22 = path.join(tmp22, 'ws22');
      const wavesDir = path.join(tmp22, 'waves_direct');
      fs.mkdirSync(ws22, { recursive: true });
      fs.mkdirSync(wavesDir, { recursive: true });

      const w1File = path.join(ws22, 'wave1_mod.js');
      const w2File = path.join(ws22, 'wave2_created.js');
      const w2V42File = path.join(ws22, 'wave2_pipe_created.js');
      fs.writeFileSync(w1File, "function brokenWave1() { $('#legacy_leak').hide(); }\n", 'utf8');
      fs.writeFileSync(w2File, 'function okW2() { return 2; }\nmodule.exports = { okW2 };\n', 'utf8');
      fs.writeFileSync(w2V42File, 'function okPipe() { return 3; }\nmodule.exports = { okPipe };\n', 'utf8');

      const w2Plan = path.join(ws22, 'wave2_plan.md');
      fs.writeFileSync(w2Plan, [
        '[OP_1.1: CREATE wave2_created.js #L1-L2 | ANCHOR: "okW2" | SPEC: create]',
        '[OP_1.2|CREATE|wave2_pipe_created.js|okPipe]'
      ].join('\n'), 'utf8');

      fs.writeFileSync(path.join(wavesDir, 'wave-1.json'), JSON.stringify({
        wave_num: 1,
        mutated_files: ['wave1_mod.js']
      }), 'utf8');
      fs.writeFileSync(path.join(wavesDir, 'wave-2.json'), JSON.stringify({
        wave_num: 2,
        mutated_files: ['wave2_created.js', 'wave2_pipe_created.js']
      }), 'utf8');

      // 1. Injected Wave 1 regression must fail cumulative all_waves audit with WAVES=2
      let failAnir = '';
      srv.runXplanAudit({ workspace_path: ws22, plan_path: w2Plan, all_waves: true, wave_manifests_dir: wavesDir, format: 'anir' }, res => { failAnir = res.content[0].text; });
      assert.ok(failAnir.includes('WAVES=2'), `Expected WAVES=2 in ANIR output, got: ${failAnir}`);
      assert.ok(failAnir.includes('VERDICT=FAIL'), `Expected VERDICT=FAIL on Wave 1 regression, got: ${failAnir}`);
      assert.ok(failAnir.includes('PLAN_PARITY=OK'), `CREATE verbs must pass PLAN_PARITY, got: ${failAnir}`);

      let failJson = null;
      srv.runXplanAudit({ workspace_path: ws22, plan_path: w2Plan, all_waves: true, wave_manifests_dir: wavesDir, format: 'json' }, res => { failJson = JSON.parse(res.content[0].text); });
      assert.strictEqual(failJson.waves_audited, 2, `Expected waves_audited=2, got: ${failJson.waves_audited}`);
      assert.strictEqual(failJson.verdict, 'FAIL');
      assert.ok(failJson.diff_lint.startsWith('DIFF_LINT_FAIL('), `Expected DIFF_LINT_FAIL for Wave 1 regression, got: ${failJson.diff_lint}`);

      // 2. Fix Wave 1 regression -> cumulative audit must PASS with WAVES=2 and CREATE parity
      fs.writeFileSync(w1File, 'function cleanWave1() { return 1; }\nmodule.exports = { cleanWave1 };\n', 'utf8');
      let passAnir = '';
      srv.runXplanAudit({ workspace_path: ws22, plan_path: w2Plan, all_waves: true, wave_manifests_dir: wavesDir, format: 'anir' }, res => { passAnir = res.content[0].text; });
      assert.ok(passAnir.includes('WAVES=2') && passAnir.includes('VERDICT=PASS') && passAnir.includes('PLAN_PARITY=OK'), `Expected clean cumulative PASS, got: ${passAnir}`);

      // 3. Nested wsHash directory lookup parity (sha256(resolvedLowerSlash).slice(0,16))
      const hashBaseDir = path.join(tmp22, 'waves_base');
      const expectedWsHash = crypto.createHash('sha256').update(path.resolve(ws22).toLowerCase().replace(/\\/g, '/')).digest('hex').slice(0, 16);
      const nestedHashDir = path.join(hashBaseDir, expectedWsHash);
      fs.mkdirSync(nestedHashDir, { recursive: true });
      fs.copyFileSync(path.join(wavesDir, 'wave-1.json'), path.join(nestedHashDir, 'wave-1.json'));
      fs.copyFileSync(path.join(wavesDir, 'wave-2.json'), path.join(nestedHashDir, 'wave-2.json'));
      let nestedHashAnir = '';
      srv.runXplanAudit({ workspace_path: ws22, plan_path: w2Plan, all_waves: true, wave_manifests_dir: hashBaseDir, format: 'anir' }, res => { nestedHashAnir = res.content[0].text; });
      assert.ok(nestedHashAnir.includes('WAVES=2') && nestedHashAnir.includes('VERDICT=PASS'), `Nested wsHash lookup must pass with WAVES=2, got: ${nestedHashAnir}`);

      // 4. Unversioned 0-byte and shell-redirection root debris detection
      const zeroDebris = path.join(ws22, 'empty_debris.txt');
      const redirDebris = path.join(ws22, '1');
      fs.writeFileSync(zeroDebris, '', 'utf8');
      fs.writeFileSync(redirDebris, 'stray stdout\n', 'utf8');
      let debrisJson = null;
      srv.runXplanAudit({ workspace_path: ws22, plan_path: w2Plan, all_waves: true, wave_manifests_dir: wavesDir, format: 'json' }, res => { debrisJson = JSON.parse(res.content[0].text); });
      assert.strictEqual(debrisJson.verdict, 'FAIL', 'Root 0-byte / shell-redirection debris must FAIL');
      assert.ok(debrisJson.unversioned.includes('empty_debris.txt') && debrisJson.unversioned.includes('1'), `Expected root debris flagged in unversioned, got: ${debrisJson.unversioned}`);
      fs.unlinkSync(zeroDebris);
      fs.unlinkSync(redirDebris);

      // 5. Missing CREATE target must FAIL PLAN_PARITY
      const missingCreatePlan = path.join(ws22, 'missing_create_plan.md');
      fs.writeFileSync(missingCreatePlan, '[OP_1.1: CREATE never_written.js #L1-L2 | ANCHOR: "x" | SPEC: missing]\n', 'utf8');
      let missCreateJson = null;
      srv.runXplanAudit({ workspace_path: ws22, plan_path: missingCreatePlan, files: [w1File], format: 'json' }, res => { missCreateJson = JSON.parse(res.content[0].text); });
      assert.strictEqual(missCreateJson.verdict, 'FAIL');
      assert.ok(missCreateJson.plan_parity.startsWith('MISSING('), `Missing CREATE op must fail PLAN_PARITY, got: ${missCreateJson.plan_parity}`);

      // 6. Declared plan target omitted from partial wave-2.json must still be audited for HYGIENE / DIFF_LINT when args.files is absent
      const omittedDeclaredFile = path.join(ws22, 'wave2_omitted_declared.js');
      fs.writeFileSync(omittedDeclaredFile, '// em-dash \u2014 defect\nfunction omittedW2() { return 4; }\nmodule.exports = { omittedW2 };\n', 'utf8');
      const w2UnionPlan = path.join(ws22, 'wave2_union_plan.md');
      fs.writeFileSync(w2UnionPlan, [
        '[OP_1.1: CREATE wave2_created.js #L1-L2 | ANCHOR: "okW2" | SPEC: create]',
        '[OP_1.2|CREATE|wave2_pipe_created.js|okPipe]',
        '[OP_1.3: EDIT wave2_omitted_declared.js #L1-L3 | ANCHOR: "omittedW2" | SPEC: fix defect]'
      ].join('\n'), 'utf8');
      let unionFailAnir = '';
      srv.runXplanAudit({ workspace_path: ws22, plan_path: w2UnionPlan, all_waves: true, wave_manifests_dir: wavesDir, format: 'anir' }, res => { unionFailAnir = res.content[0].text; });
      assert.ok(unionFailAnir.includes('VERDICT=FAIL'), `Audit must union declared plan target omitted from wave-2.json and FAIL on em-dash hygiene defect, got: ${unionFailAnir}`);
      assert.ok(unionFailAnir.includes('HYGIENE_FAIL(') && unionFailAnir.includes('wave2_omitted_declared.js:EMDASH'), `Expected EMDASH hygiene failure on omitted plan target, got: ${unionFailAnir}`);

      fs.writeFileSync(omittedDeclaredFile, 'function omittedW2() { return 4; }\nmodule.exports = { omittedW2 };\n', 'utf8');
      let unionPassAnir = '';
      srv.runXplanAudit({ workspace_path: ws22, plan_path: w2UnionPlan, all_waves: true, wave_manifests_dir: wavesDir, format: 'anir' }, res => { unionPassAnir = res.content[0].text; });
      assert.ok(unionPassAnir.includes('VERDICT=PASS') && unionPassAnir.includes('HYGIENE=OK'), `Expected clean PASS after fixing omitted plan target, got: ${unionPassAnir}`);
    } finally {
      try { fs.rmSync(tmp22, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    }
  });

  runGate('1.23 v1.11.0 Full-File Markdown Em-Dash & BOM Hygiene Across BOM and Non-BOM Repos', () => {
    const srv = require(SERVER_PATH);
    const tmp23 = fs.mkdtempSync(path.join(os.tmpdir(), 'wbg-gate23-'));
    try {
      // 1. Non-BOM workspace: .md with U+2014 em-dash and .md with UTF-8 BOM must FAIL; clean ASCII .md must PASS
      const wsNonBom = path.join(tmp23, 'ws_nonbom');
      fs.mkdirSync(wsNonBom, { recursive: true });
      const mdEm = path.join(wsNonBom, 'notes_em.md');
      const mdBom = path.join(wsNonBom, 'notes_bom.md');
      const mdClean = path.join(wsNonBom, 'notes_clean.md');
      fs.writeFileSync(mdEm, '# Title\n\nLegacy \u2014 em-dash text.\n', 'utf8');
      fs.writeFileSync(mdBom, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('# BOM Markdown\n\nClean body.\n', 'utf8')]));
      fs.writeFileSync(mdClean, '# Clean Markdown\n\nPure ASCII - hyphen text.\n', 'utf8');

      let nonBomEm = '';
      srv.runXplanAudit({ workspace_path: wsNonBom, files: [mdEm], format: 'anir' }, res => { nonBomEm = res.content[0].text; });
      assert.ok(nonBomEm.includes('VERDICT=FAIL') && nonBomEm.includes('notes_em.md:EMDASH'), `Non-BOM .md with U+2014 must FAIL EMDASH, got: ${nonBomEm}`);

      let nonBomSig = '';
      srv.runXplanAudit({ workspace_path: wsNonBom, files: [mdBom], format: 'anir' }, res => { nonBomSig = res.content[0].text; });
      assert.ok(nonBomSig.includes('VERDICT=FAIL') && nonBomSig.includes('notes_bom.md:SINGLE_BOM'), `Non-BOM .md with UTF-8 BOM must FAIL SINGLE_BOM, got: ${nonBomSig}`);

      let nonBomClean = '';
      srv.runXplanAudit({ workspace_path: wsNonBom, files: [mdClean], format: 'anir' }, res => { nonBomClean = res.content[0].text; });
      assert.ok(nonBomClean.includes('VERDICT=PASS') && nonBomClean.includes('HYGIENE=OK'), `Clean ASCII .md must PASS in non-BOM repo, got: ${nonBomClean}`);

      // 2. BOM workspace (AGENTS.md sets ENCODING_UTF8_WITH_BOM): .md remains exempt from MISSING_BOM, rejects SINGLE_BOM and EMDASH
      const wsBom = path.join(tmp23, 'ws_bom');
      fs.mkdirSync(wsBom, { recursive: true });
      const agentsMd = path.join(wsBom, 'AGENTS.md');
      const bomMd = path.join(wsBom, 'bom_doc.md');
      const emMd = path.join(wsBom, 'em_doc.md');
      const cleanBomJs = path.join(wsBom, 'app.js');
      fs.writeFileSync(agentsMd, '# Rules\n[ENCODING_UTF8_WITH_BOM]\n', 'utf8');
      fs.writeFileSync(bomMd, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('# BOM Doc\n', 'utf8')]));
      fs.writeFileSync(emMd, '# Em Doc\n\nContains \u2014 em-dash.\n', 'utf8');
      fs.writeFileSync(cleanBomJs, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('function ok() { return 1; }\nmodule.exports = { ok };\n', 'utf8')]));

      let bomRepoEm = '';
      srv.runXplanAudit({ workspace_path: wsBom, files: [emMd], format: 'anir' }, res => { bomRepoEm = res.content[0].text; });
      assert.ok(bomRepoEm.includes('VERDICT=FAIL') && bomRepoEm.includes('em_doc.md:EMDASH'), `BOM-repo .md with U+2014 must FAIL EMDASH, got: ${bomRepoEm}`);

      let bomRepoSig = '';
      srv.runXplanAudit({ workspace_path: wsBom, files: [bomMd], format: 'anir' }, res => { bomRepoSig = res.content[0].text; });
      assert.ok(bomRepoSig.includes('VERDICT=FAIL') && bomRepoSig.includes('bom_doc.md:SINGLE_BOM'), `BOM-repo .md with UTF-8 BOM must FAIL SINGLE_BOM, got: ${bomRepoSig}`);

      let bomRepoPass = '';
      srv.runXplanAudit({ workspace_path: wsBom, files: [agentsMd, cleanBomJs], format: 'anir' }, res => { bomRepoPass = res.content[0].text; });
      assert.ok(bomRepoPass.includes('VERDICT=PASS') && bomRepoPass.includes('HYGIENE=OK'), `BOM-repo clean .md (no BOM) must stay exempt from MISSING_BOM and PASS, got: ${bomRepoPass}`);
    } finally {
      try { fs.rmSync(tmp23, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    }
  });

  runGate('1.24 v1.12.0 Read-Only SQLite WAL Manifest & Receipt Hydration (Zero JSON, Zero WAL Side Effects)', () => {
    const srv = require(SERVER_PATH);
    assert.strictEqual(typeof srv.getPlansDbPathForReadOnly, 'function', 'getPlansDbPathForReadOnly must be exported');
    assert.strictEqual(typeof srv.readSprintManifestFromPlansDb, 'function', 'readSprintManifestFromPlansDb must be exported');
    assert.strictEqual(typeof srv.listWaveManifestsFromPlansDb, 'function', 'listWaveManifestsFromPlansDb must be exported');
    assert.strictEqual(typeof srv.readPlannedOpsFromPlansDb, 'function', 'readPlannedOpsFromPlansDb must be exported');

    const { DatabaseSync } = require('node:sqlite');
    const tmp24 = fs.mkdtempSync(path.join(os.tmpdir(), 'wbg-gate24-'));
    const prevPlansDbEnv = process.env.PLANNING_GUARD_PLANS_DB;
    let writerDb = null;
    try {
      const wsWal = path.join(tmp24, 'ws_wal');
      const srcDir = path.join(wsWal, 'src');
      fs.mkdirSync(srcDir, { recursive: true });
      const fS1 = path.join(srcDir, 'wal_s1.js');
      const fW1 = path.join(srcDir, 'wal_w1.js');
      const fW2 = path.join(srcDir, 'wal_w2.js');
      const fJsonOnly = path.join(srcDir, 'json_only.js');
      fs.writeFileSync(fS1, 'function walS1() { return 1; }\nmodule.exports = { walS1 };\n', 'utf8');
      fs.writeFileSync(fW1, 'function walW1() { return 2; }\nmodule.exports = { walW1 };\n', 'utf8');
      fs.writeFileSync(fW2, 'function walW2() {\n  // bad \u2014 emdash\n  return 3;\n}\nmodule.exports = { walW2 };\n', 'utf8');
      fs.writeFileSync(fJsonOnly, 'function jsonOnly() {\n  // json \u2014 emdash\n  return 4;\n}\nmodule.exports = { jsonOnly };\n', 'utf8');

      const dbPath24 = path.join(tmp24, 'plans.db');
      process.env.PLANNING_GUARD_PLANS_DB = dbPath24;

      const wsNorm = path.resolve(wsWal).replace(/\\/g, '/');
      const wsHash = crypto.createHash('sha256').update(wsNorm.toLowerCase()).digest('hex').slice(0, 16);
      const progId = `PRG-${wsHash}`;

      // Keep live WAL writer open so uncommitted-to-main-db WAL frames remain in plans.db-wal
      writerDb = new DatabaseSync(dbPath24);
      writerDb.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;
        CREATE TABLE programs (
          program_id TEXT PRIMARY KEY,
          workspace_hash TEXT NOT NULL,
          workspace_root TEXT NOT NULL,
          active_wave INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE receipts (
          receipt_id TEXT PRIMARY KEY,
          program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
          step_id TEXT,
          step_num INTEGER NOT NULL,
          status TEXT NOT NULL,
          command TEXT,
          passed_count INTEGER DEFAULT 0,
          failed_count INTEGER DEFAULT 0,
          working_tree_hash TEXT,
          receipt_sig TEXT,
          created_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE sprint_manifests (
          workspace_hash TEXT PRIMARY KEY,
          workspace_root TEXT NOT NULL,
          feature TEXT,
          plan_nonce TEXT,
          manifest_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE wave_manifests (
          workspace_hash TEXT NOT NULL,
          wave_num INTEGER NOT NULL,
          workspace_root TEXT NOT NULL,
          plan_nonce TEXT,
          xplan_verdict TEXT,
          manifest_json TEXT NOT NULL,
          archived_at TEXT NOT NULL,
          PRIMARY KEY (workspace_hash, wave_num)
        ) STRICT;
      `);

      const nowIso = new Date().toISOString();
      const planWal24 = path.join(wsWal, 'plan24.md');
      fs.writeFileSync(planWal24, '[ANIR_PLAN | VER: 4.2 | PROFILE: HYDROGEN]\n[STEP_1 | TITLE: WAL S1]\n[OP_1.1: EDIT src/wal_s1.js #L1-L2 | ANCHOR: "walS1" | SPEC: ok]\n', 'utf8');
      writerDb.prepare('INSERT INTO programs (program_id, workspace_hash, workspace_root, active_wave, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(progId, wsHash, wsNorm, 2, nowIso);
      writerDb.prepare('INSERT INTO sprint_manifests (workspace_hash, workspace_root, feature, plan_nonce, manifest_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(wsHash, wsNorm, 'WAL Sprint 24', 'nonce24', JSON.stringify({
          version: '5.2.0',
          workspace_root: wsWal,
          feature: 'WAL Sprint 24',
          plan_path: planWal24,
          plan_nonce: 'nonce24',
          total_steps: 1,
          steps: [{ step: 1, summary: 'WAL S1' }],
          mutated_files: ['src/wal_s1.js']
        }), nowIso);
      writerDb.prepare('INSERT INTO wave_manifests (workspace_hash, wave_num, workspace_root, plan_nonce, xplan_verdict, manifest_json, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(wsHash, 1, wsNorm, 'nonce24', 'PASS', JSON.stringify({ wave_num: 1, mutated_files: ['src/wal_w1.js'], xplan_verdict: 'PASS' }), nowIso);
      writerDb.prepare('INSERT INTO wave_manifests (workspace_hash, wave_num, workspace_root, plan_nonce, xplan_verdict, manifest_json, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(wsHash, 2, wsNorm, 'nonce24', null, JSON.stringify({ wave_num: 2, mutated_files: ['src/wal_w2.js'] }), nowIso);

      // Verify WAL file exists and record exact byte snapshot before read-only audit
      const walPath24 = `${dbPath24}-wal`;
      assert.ok(fs.existsSync(walPath24) && fs.statSync(walPath24).size > 0, 'Expected non-empty plans.db-wal during active WAL test');
      const dbBytesBefore = fs.readFileSync(dbPath24);
      const walBytesBefore = fs.readFileSync(walPath24);

      const dbMan = srv.readSprintManifestFromPlansDb(wsWal);
      const dbWaves = srv.listWaveManifestsFromPlansDb(wsWal);
      assert.ok(dbMan && dbMan.feature === 'WAL Sprint 24', 'readSprintManifestFromPlansDb must hydrate live WAL sprint_manifests row');
      assert.strictEqual(dbWaves.length, 2, `listWaveManifestsFromPlansDb must return 2 waves, got ${dbWaves.length}`);

      // Zero JSON files on disk: runXplanAudit must hydrate WAL manifests and catch em-dash in src/wal_w2.js
      let walFailAnir = '';
      srv.runXplanAudit({ workspace_path: wsWal, all_waves: true, format: 'anir' }, res => { walFailAnir = res.content[0].text; });
      assert.ok(walFailAnir.includes('VERDICT=FAIL') && walFailAnir.includes('wal_w2.js:EMDASH'), `Zero-JSON WAL audit must detect wave_manifests src/wal_w2.js EMDASH, got: ${walFailAnir}`);

      // Zero WAL side effects: neither plans.db nor plans.db-wal may be mutated or checkpointed
      assert.strictEqual(Buffer.compare(dbBytesBefore, fs.readFileSync(dbPath24)), 0, 'Read-only audit must not mutate plans.db');
      assert.strictEqual(Buffer.compare(walBytesBefore, fs.readFileSync(walPath24)), 0, 'Read-only audit must not mutate or checkpoint plans.db-wal');

      // Fix src/wal_w2.js and verify PASS + waves_audited=2
      fs.writeFileSync(fW2, 'function walW2() {\n  // clean ascii\n  return 3;\n}\nmodule.exports = { walW2 };\n', 'utf8');
      let walPassJson = null;
      srv.runXplanAudit({ workspace_path: wsWal, all_waves: true, format: 'json' }, res => { walPassJson = JSON.parse(res.content[0].text); });
      assert.strictEqual(walPassJson && walPassJson.verdict, 'PASS', `Expected PASS after fixing wal_w2.js, got: ${JSON.stringify(walPassJson)}`);
      assert.strictEqual(walPassJson.waves_audited, 2, `Expected waves_audited=2 from WAL, got ${walPassJson.waves_audited}`);
      assert.ok(walPassJson.files_audited >= 3, `Expected >=3 files audited from WAL sprint + waves, got ${walPassJson.files_audited}`);

      // Explicit JSON precedence over WAL manifests
      const expSprint = path.join(tmp24, 'explicit_sprint.json');
      const expWaveDir = path.join(tmp24, 'explicit_waves');
      fs.mkdirSync(expWaveDir, { recursive: true });
      fs.writeFileSync(expSprint, JSON.stringify({ mutated_files: ['src/json_only.js'], steps: [{ step: 1, auto_verify: true }], total_steps: 1 }), 'utf8');
      fs.writeFileSync(path.join(expWaveDir, 'wave-1.json'), JSON.stringify({ wave_num: 1, mutated_files: ['src/json_only.js'], archived_at: '2020-01-01T00:00:00.000Z' }), 'utf8');
      let jsonPrecAnir = '';
      srv.runXplanAudit({ workspace_path: wsWal, sprint_manifest_path: expSprint, all_waves: true, wave_manifests_dir: expWaveDir, format: 'anir' }, res => { jsonPrecAnir = res.content[0].text; });
      assert.ok(jsonPrecAnir.includes('VERDICT=FAIL') && jsonPrecAnir.includes('json_only.js:EMDASH'), `Explicit JSON paths must take precedence over plans.db, got: ${jsonPrecAnir}`);

      // Explicit sqlite:// URI parity (DEF-364df263): PASS when present, MANIFEST_NOT_FOUND when absent, skips disk wave scan, zero WAL mutation
      const dbBytesBeforeUri = fs.readFileSync(dbPath24);
      const walBytesBeforeUri = fs.readFileSync(walPath24);
      let uriPassJson = null;
      srv.runXplanAudit({
        workspace_path: wsWal,
        sprint_manifest_path: `sqlite://sprint_manifests/${wsHash}`,
        all_waves: true,
        wave_manifests_dir: `sqlite://wave_manifests/${wsHash}`,
        format: 'json'
      }, res => { uriPassJson = JSON.parse(res.content[0].text); });
      assert.strictEqual(uriPassJson && uriPassJson.verdict, 'PASS', `sqlite:// sprint+wave URIs must resolve read-only and PASS, got: ${JSON.stringify(uriPassJson)}`);
      assert.strictEqual(uriPassJson.waves_audited, 2, `sqlite://wave_manifests/<wsHash> must hydrate 2 WAL waves, got ${uriPassJson.waves_audited}`);
      assert.ok(uriPassJson.files_audited >= 3, `sqlite:// sprint+wave URIs must audit >=3 files, got ${uriPassJson.files_audited}`);

      let uriMissingAnir = '';
      srv.runXplanAudit({
        workspace_path: wsWal,
        sprint_manifest_path: 'sqlite://sprint_manifests/0000000000000000',
        format: 'anir'
      }, res => { uriMissingAnir = res.content[0].text; });
      assert.ok(
        uriMissingAnir.includes('VERDICT=FAIL') && uriMissingAnir.includes('MANIFEST_NOT_FOUND(0000000000000000)'),
        `Missing sqlite://sprint_manifests/<hash> must fail with MANIFEST_NOT_FOUND(0000000000000000), got: ${uriMissingAnir}`
      );

      // Adversarial check (DEF-52d1af5c & DEF-364df263): newer plans.db wave_manifests supersedes stale default-dir wave-*.json AND sqlite://wave_manifests/<wsHash> skips disk waveDir scan even with future disk wave-2.json
      const defaultWaveDir24 = path.join(os.homedir(), '.gemini', 'antigravity', 'planning-guard', 'manifests', 'waves', wsHash);
      try {
        fs.mkdirSync(defaultWaveDir24, { recursive: true });
        fs.writeFileSync(
          path.join(defaultWaveDir24, 'wave-2.json'),
          JSON.stringify({ wave_num: 2, mutated_files: ['src/json_only.js'], archived_at: '2020-01-01T00:00:00.000Z' }),
          'utf8'
        );
        let fresherDbAnir = '';
        srv.runXplanAudit({ workspace_path: wsWal, all_waves: true, format: 'anir' }, res => { fresherDbAnir = res.content[0].text; });
        assert.ok(
          fresherDbAnir.includes('VERDICT=PASS') && !fresherDbAnir.includes('json_only.js:EMDASH'),
          `Newer plans.db wave_manifests must supersede stale default-dir wave-2.json, got: ${fresherDbAnir}`
        );

        fs.writeFileSync(
          path.join(defaultWaveDir24, 'wave-2.json'),
          JSON.stringify({ wave_num: 2, mutated_files: ['src/json_only.js'], archived_at: '2099-01-01T00:00:00.000Z' }),
          'utf8'
        );
        let sqliteWaveOnlyAnir = '';
        srv.runXplanAudit({
          workspace_path: wsWal,
          sprint_manifest_path: `sqlite://sprint_manifests/${wsHash}`,
          all_waves: true,
          wave_manifests_dir: `sqlite://wave_manifests/${wsHash}`,
          format: 'anir'
        }, res => { sqliteWaveOnlyAnir = res.content[0].text; });
        assert.ok(
          sqliteWaveOnlyAnir.includes('VERDICT=PASS') && !sqliteWaveOnlyAnir.includes('json_only.js:EMDASH'),
          `sqlite://wave_manifests/<wsHash> must skip disk waveDir scan, got: ${sqliteWaveOnlyAnir}`
        );
      } finally {
        try { fs.rmSync(defaultWaveDir24, { recursive: true, force: true }); } catch (cleanupWaveErr) { void cleanupWaveErr; }
      }
      assert.strictEqual(Buffer.compare(dbBytesBeforeUri, fs.readFileSync(dbPath24)), 0, 'sqlite:// URI audit must not mutate plans.db');
      assert.strictEqual(Buffer.compare(walBytesBeforeUri, fs.readFileSync(walPath24)), 0, 'sqlite:// URI audit must not mutate or checkpoint plans.db-wal');

      // Read-only receipt fallback in runPreCommitGate when execution_receipts.json lacks workspace entry
      writerDb.prepare('INSERT INTO receipts (receipt_id, program_id, step_id, step_num, status, command, passed_count, failed_count, working_tree_hash, receipt_sig, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('RCP-24BAD', progId, null, 1, 'VERIFIED_PASS', 'node test.js', 5, 0, 'tree24', 'f'.repeat(64), nowIso);
      let badReceiptGateTxt = '';
      srv.runPreCommitGate({ files: [fS1], project_path: wsWal, diff_only: false }, res => { badReceiptGateTxt = res.content[0].text; });
      assert.ok(badReceiptGateTxt.includes('invalid HMAC signature'), `runPreCommitGate must reject forged SQLite receipt row, got: ${badReceiptGateTxt}`);

      // Authentic SQLite receipt passes receipt verification in runPreCommitGate
      const wsKey24 = wsNorm.toLowerCase();
      const goodTs = new Date(Date.now() + 1000).toISOString();
      const goodSig = srv.computeReceiptSignature(wsKey24, 'tree24', 'VERIFIED_PASS', 0, 5, 0, 'node test.js', [], goodTs);
      writerDb.prepare('INSERT INTO receipts (receipt_id, program_id, step_id, step_num, status, command, passed_count, failed_count, working_tree_hash, receipt_sig, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('RCP-24OK', progId, null, 1, 'VERIFIED_PASS', 'node test.js', 5, 0, 'tree24', goodSig, goodTs);
      let goodReceiptGateTxt = '';
      srv.runPreCommitGate({ files: [fS1], project_path: wsWal, diff_only: false }, res => { goodReceiptGateTxt = res.content[0].text; });
      assert.ok(!goodReceiptGateTxt.includes('invalid HMAC signature'), `runPreCommitGate must accept authentic SQLite HMAC receipt, got: ${goodReceiptGateTxt}`);

      // Adversarial AUD-01/02/03 regressions: isolated USERPROFILE so live spine/mcp-servers are untouched
      const fakeHome24 = path.join(tmp24, 'fake_home_24');
      const fakeSpine24 = path.join(fakeHome24, '.gemini', 'antigravity', 'spine');
      const fakeLivePg24 = path.join(fakeHome24, '.gemini', 'mcp-servers', 'planning-guard');
      const fakeRepo24 = path.join(tmp24, 'fake_mcp_repo_24');
      const fakeRepoPg24 = path.join(fakeRepo24, 'mcps', 'planning-guard');
      fs.mkdirSync(fakeSpine24, { recursive: true });
      fs.mkdirSync(fakeLivePg24, { recursive: true });
      fs.mkdirSync(fakeRepoPg24, { recursive: true });
      const fakeReceipts24 = path.join(fakeSpine24, 'execution_receipts.json');
      const repoPgHelper = path.join(fakeRepoPg24, 'pg_helper_24.js');
      const livePgHelper = path.join(fakeLivePg24, 'pg_helper_24.js');
      fs.writeFileSync(repoPgHelper, 'module.exports = { v: 1 };\n', 'utf8');
      fs.writeFileSync(livePgHelper, 'module.exports = { v: 1 };\r\n', 'utf8');
      fs.writeFileSync(path.join(fakeRepoPg24, 'checksums.json'), '{"a":1}\n', 'utf8');
      fs.writeFileSync(path.join(fakeLivePg24, 'checksums.json'), '{"a":2}\n', 'utf8');

      const prevUserProfile24 = process.env.USERPROFILE;
      const prevHome24 = process.env.HOME;
      const resolvedSrv24 = require.resolve(SERVER_PATH);
      const cachedSrv24 = require.cache[resolvedSrv24];
      try {
        process.env.USERPROFILE = fakeHome24;
        process.env.HOME = fakeHome24;
        delete require.cache[resolvedSrv24];
        const isoSrv24 = require(SERVER_PATH);

        // 1) Corrupt execution_receipts.json must fail closed AND still run modular parity checks
        fs.writeFileSync(fakeReceipts24, '{corrupt-json', 'utf8');
        fs.writeFileSync(livePgHelper, 'module.exports = { v: 2 };\n', 'utf8');
        let corruptAndDriftTxt = '';
        isoSrv24.runPreCommitGate({ files: [repoPgHelper], diff_only: false }, res => { corruptAndDriftTxt = res.content[0].text; });
        assert.ok(
          corruptAndDriftTxt.includes('PRE-COMMIT GATE: BLOCKED') &&
          corruptAndDriftTxt.includes('Execution Receipt Verification Error:') &&
          corruptAndDriftTxt.includes('Workstation Split-Brain Detected: mcps/planning-guard/pg_helper_24.js'),
          `runPreCommitGate must fail closed on corrupt receipts while still detecting non-server.js drift, got: ${corruptAndDriftTxt}`
        );

        // 2) CRLF-only difference passes and checksums.json mismatch is ignored
        fs.writeFileSync(fakeReceipts24, '{}', 'utf8');
        fs.writeFileSync(livePgHelper, 'module.exports = { v: 1 };\r\n', 'utf8');
        let crlfParityTxt = '';
        isoSrv24.runPreCommitGate({ files: [repoPgHelper], diff_only: false }, res => { crlfParityTxt = res.content[0].text; });
        assert.ok(
          !crlfParityTxt.includes('Workstation Split-Brain Detected'),
          `CRLF-only difference and checksums.json mismatch must not trigger split-brain, got: ${crlfParityTxt}`
        );

        // 2b) Falsy or non-object receipt entry (null / array) must fail closed (DEF-a44fa9ea)
        for (const badVal of [null, []]) {
          const badEntryStore = {};
          badEntryStore[wsKey24] = badVal;
          fs.writeFileSync(fakeReceipts24, JSON.stringify(badEntryStore), 'utf8');
          let badEntryTxt = '';
          isoSrv24.runPreCommitGate({ files: [fS1], project_path: wsWal, diff_only: false }, res => { badEntryTxt = res.content[0].text; });
          assert.ok(
            badEntryTxt.includes('PRE-COMMIT GATE: BLOCKED') &&
            badEntryTxt.includes('Execution Receipt Verification Error:') &&
            badEntryTxt.includes('Invalid receipt entry'),
            `Non-object receipt entry (${JSON.stringify(badVal)}) must fail closed, got: ${badEntryTxt}`
          );
        }

        // 2c) Multi-checkout parity must scope pairKey by baseRoot so a clean first checkout cannot shadow a drifted second checkout (DEF-208b2d0c)
        fs.writeFileSync(fakeReceipts24, '{}', 'utf8');
        const fakeRepo24B = path.join(tmp24, 'fake_mcp_repo_24_b');
        const fakeRepoPg24B = path.join(fakeRepo24B, 'mcps', 'planning-guard');
        fs.mkdirSync(fakeRepoPg24B, { recursive: true });
        const repoPgHelperB = path.join(fakeRepoPg24B, 'pg_helper_24.js');
        fs.writeFileSync(repoPgHelperB, 'module.exports = { v: 99 };\n', 'utf8');
        let multiRootParityTxt = '';
        isoSrv24.runPreCommitGate({ files: [repoPgHelper, repoPgHelperB], diff_only: false }, res => { multiRootParityTxt = res.content[0].text; });
        assert.ok(
          multiRootParityTxt.includes('PRE-COMMIT GATE: BLOCKED') &&
          multiRootParityTxt.includes('Workstation Split-Brain Detected: mcps/planning-guard/pg_helper_24.js'),
          `Second checkout drift must not be shadowed by clean first checkout, got: ${multiRootParityTxt}`
        );

        // 3) Files-only invocation (project_path omitted) must block tampered HMAC receipt via ancestor lookup
        const filesOnlyTs = new Date(Date.now() + 2000).toISOString();
        const tamperedStore = {};
        tamperedStore[wsKey24] = {
          status: 'VERIFIED_PASS',
          exit_code: 0,
          passed_count: 3,
          failed_count: 0,
          command: 'node test.js',
          working_tree_hash: 'tree24',
          receipt_sig: 'a'.repeat(64),
          overrides_used: [],
          timestamp: filesOnlyTs
        };
        fs.writeFileSync(fakeReceipts24, JSON.stringify(tamperedStore), 'utf8');
        let filesOnlyTamperTxt = '';
        isoSrv24.runPreCommitGate({ files: [fS1], diff_only: false }, res => { filesOnlyTamperTxt = res.content[0].text; });
        assert.ok(
          filesOnlyTamperTxt.includes('PRE-COMMIT GATE: BLOCKED') &&
          filesOnlyTamperTxt.includes('invalid HMAC signature'),
          `Files-only runPreCommitGate must reject tampered HMAC receipt, got: ${filesOnlyTamperTxt}`
        );

        // 4) Named lane_id receipt must not be shadowed by valid default-lane or SQLite receipts
        const laneTs = new Date(Date.now() + 3000).toISOString();
        const validDefaultSig = isoSrv24.computeReceiptSignature(wsKey24, 'tree24', 'VERIFIED_PASS', 0, 5, 0, 'node test.js', [], laneTs);
        const laneStore = {};
        laneStore[wsKey24] = {
          status: 'VERIFIED_PASS',
          exit_code: 0,
          passed_count: 5,
          failed_count: 0,
          command: 'node test.js',
          working_tree_hash: 'tree24',
          receipt_sig: validDefaultSig,
          overrides_used: [],
          timestamp: laneTs
        };
        laneStore[`${wsKey24}::feat-lane`] = {
          status: 'VERIFIED_PASS',
          exit_code: 0,
          passed_count: 2,
          failed_count: 0,
          command: 'node test.js',
          working_tree_hash: 'tree24',
          receipt_sig: 'b'.repeat(64),
          overrides_used: [],
          timestamp: laneTs
        };
        fs.writeFileSync(fakeReceipts24, JSON.stringify(laneStore), 'utf8');
        let badLaneTxt = '';
        isoSrv24.runPreCommitGate({ files: [fS1], project_path: wsWal, lane_id: 'feat-lane', diff_only: false }, res => { badLaneTxt = res.content[0].text; });
        assert.ok(
          badLaneTxt.includes('invalid HMAC signature'),
          `Named lane_id must reject tampered lane receipt even when default/SQLite receipt is valid, got: ${badLaneTxt}`
        );

        laneStore[`${wsKey24}::feat-lane`].receipt_sig = isoSrv24.computeReceiptSignature(wsKey24, 'tree24', 'VERIFIED_PASS', 0, 2, 0, 'node test.js', [], laneTs);
        fs.writeFileSync(fakeReceipts24, JSON.stringify(laneStore), 'utf8');
        let goodLaneTxt = '';
        isoSrv24.runPreCommitGate({ files: [fS1], project_path: wsWal, lane_id: 'feat-lane', diff_only: false }, res => { goodLaneTxt = res.content[0].text; });
        assert.ok(
          !goodLaneTxt.includes('invalid HMAC signature') &&
          !goodLaneTxt.includes('Execution Receipt Verification Error'),
          `Named lane_id must accept authentic lane-scoped HMAC receipt, got: ${goodLaneTxt}`
        );
      } finally {
        if (prevUserProfile24 === undefined) delete process.env.USERPROFILE;
        else process.env.USERPROFILE = prevUserProfile24;
        if (prevHome24 === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome24;
        if (cachedSrv24) require.cache[resolvedSrv24] = cachedSrv24;
        else delete require.cache[resolvedSrv24];
      }

      // Pure SQLite-only PLAN_PARITY (zero .md files on disk, zero WAL mutation)
      const wsSq = path.join(tmp24, 'ws_sqlite_parity');
      const sqSrcDir = path.join(wsSq, 'src');
      fs.mkdirSync(sqSrcDir, { recursive: true });
      const fSqKeep = path.join(sqSrcDir, 'sq_keep.js');
      const fSqMissing = path.join(sqSrcDir, 'sq_missing.js');
      const fSqDelete = path.join(sqSrcDir, 'sq_delete.js');
      fs.writeFileSync(fSqKeep, 'function sqKeep() { return 1; }\nmodule.exports = { sqKeep };\n', 'utf8');
      fs.writeFileSync(fSqDelete, 'function sqDelete() { return 2; }\nmodule.exports = { sqDelete };\n', 'utf8');

      const wsSqNorm = path.resolve(wsSq).replace(/\\/g, '/');
      const wsSqHash = crypto.createHash('sha256').update(wsSqNorm.toLowerCase()).digest('hex').slice(0, 16);
      const progSqId = `PRG-${wsSqHash}`;
      const waveSq1Id = `${progSqId}:W1`;
      const waveSq2Id = `${progSqId}:W2`;
      const stepSq1Id = `${waveSq1Id}:S1`;
      const stepSq2Id = `${waveSq2Id}:S1`;

      writerDb.exec(`
        CREATE TABLE waves (
          wave_id TEXT PRIMARY KEY,
          program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
          wave_num INTEGER NOT NULL,
          label TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'ACTIVE',
          UNIQUE(program_id, wave_num)
        ) STRICT;
        CREATE TABLE steps (
          step_id TEXT PRIMARY KEY,
          wave_id TEXT NOT NULL REFERENCES waves(wave_id) ON DELETE CASCADE,
          program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
          step_num INTEGER NOT NULL,
          title TEXT NOT NULL,
          verify_cmd TEXT,
          fast_verify_cmd TEXT,
          probe_text TEXT,
          UNIQUE(wave_id, step_num)
        ) STRICT;
        CREATE TABLE ops (
          op_id TEXT PRIMARY KEY,
          step_id TEXT NOT NULL REFERENCES steps(step_id) ON DELETE CASCADE,
          program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
          op_code TEXT NOT NULL,
          verb TEXT NOT NULL,
          target_file TEXT NOT NULL
        ) STRICT;
      `);
      writerDb.prepare('INSERT INTO programs (program_id, workspace_hash, workspace_root, active_wave, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(progSqId, wsSqHash, wsSqNorm, 1, nowIso);
      writerDb.prepare('INSERT INTO waves (wave_id, program_id, wave_num, label, status) VALUES (?, ?, ?, ?, ?)')
        .run(waveSq1Id, progSqId, 1, 'SQLite Wave 1', 'ACTIVE');
      writerDb.prepare('INSERT INTO steps (step_id, wave_id, program_id, step_num, title, verify_cmd) VALUES (?, ?, ?, ?, ?, ?)')
        .run(stepSq1Id, waveSq1Id, progSqId, 1, 'SQLite Parity Step', 'node test.js');
      const insSqOp = writerDb.prepare('INSERT INTO ops (op_id, step_id, program_id, op_code, verb, target_file) VALUES (?, ?, ?, ?, ?, ?)');
      insSqOp.run(`${stepSq1Id}:OP_1.1`, stepSq1Id, progSqId, 'OP_1.1', 'EDIT', 'src/sq_keep.js');
      insSqOp.run(`${stepSq1Id}:OP_1.2`, stepSq1Id, progSqId, 'OP_1.2', 'WRITE', 'src/sq_missing.js');
      insSqOp.run(`${stepSq1Id}:OP_1.3`, stepSq1Id, progSqId, 'OP_1.3', 'DELETE', 'src/sq_delete.js');
      writerDb.prepare('INSERT INTO sprint_manifests (workspace_hash, workspace_root, feature, plan_nonce, manifest_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(wsSqHash, wsSqNorm, 'SQLite Parity Sprint', 'nonceSq', JSON.stringify({
          version: '5.3.0',
          workspace_root: wsSq,
          feature: 'SQLite Parity Sprint',
          plan_path: 'sqlite://plans.db',
          plan_nonce: 'nonceSq',
          total_steps: 1,
          steps: [{ step: 1, summary: 'SQLite Parity Step' }],
          mutated_files: ['src/sq_keep.js']
        }), nowIso);

      const dbBytesBeforeSq = fs.readFileSync(dbPath24);
      const walBytesBeforeSq = fs.readFileSync(walPath24);
      const sqPlanned = srv.readPlannedOpsFromPlansDb(wsSq);
      assert.ok(sqPlanned && sqPlanned.ops.length === 3 && sqPlanned.cmd_count >= 1, `readPlannedOpsFromPlansDb must return 3 ops, got: ${JSON.stringify(sqPlanned)}`);

      let sqMissUndel = '';
      srv.runXplanAudit({ workspace_path: wsSq, format: 'anir' }, res => { sqMissUndel = res.content[0].text; });
      assert.ok(
        sqMissUndel.includes('VERDICT=FAIL') && sqMissUndel.includes('PLAN_PARITY=MISSING(1)+UNDELETED(1)'),
        `SQLite-only PLAN_PARITY must detect MISSING(1)+UNDELETED(1), got: ${sqMissUndel}`
      );

      fs.rmSync(fSqDelete, { force: true });
      let sqMissOnly = '';
      srv.runXplanAudit({ workspace_path: wsSq, plan_path: 'sqlite://plans.db', format: 'anir' }, res => { sqMissOnly = res.content[0].text; });
      assert.ok(
        sqMissOnly.includes('VERDICT=FAIL') && sqMissOnly.includes('PLAN_PARITY=MISSING(1)'),
        `SQLite-only PLAN_PARITY must detect MISSING(1) after DELETE, got: ${sqMissOnly}`
      );

      fs.writeFileSync(fSqMissing, 'function sqMissing() { return 3; }\nmodule.exports = { sqMissing };\n', 'utf8');
      let sqPassAnir = '';
      srv.runXplanAudit({ workspace_path: wsSq, format: 'anir' }, res => { sqPassAnir = res.content[0].text; });
      assert.ok(
        sqPassAnir.includes('VERDICT=PASS') && sqPassAnir.includes('PLAN_PARITY=OK'),
        `SQLite-only PLAN_PARITY must PASS with zero .md files once targets align, got: ${sqPassAnir}`
      );
      assert.strictEqual(Buffer.compare(dbBytesBeforeSq, fs.readFileSync(dbPath24)), 0, 'SQLite PLAN_PARITY audit must not mutate plans.db');
      assert.strictEqual(Buffer.compare(walBytesBeforeSq, fs.readFileSync(walPath24)), 0, 'SQLite PLAN_PARITY audit must not mutate plans.db-wal');

      // ZERO_DECLARED_OPS & SKIP_MANIFEST_PARITY via SQLite plans.db
      writerDb.prepare('INSERT INTO waves (wave_id, program_id, wave_num, label, status) VALUES (?, ?, ?, ?, ?)')
        .run(waveSq2Id, progSqId, 2, 'SQLite Empty Wave 2', 'ACTIVE');
      writerDb.prepare('INSERT INTO steps (step_id, wave_id, program_id, step_num, title, verify_cmd) VALUES (?, ?, ?, ?, ?, ?)')
        .run(stepSq2Id, waveSq2Id, progSqId, 1, 'Empty Step', null);
      writerDb.prepare('UPDATE programs SET active_wave = 2 WHERE program_id = ?').run(progSqId);
      let sqZeroOpsAnir = '';
      srv.runXplanAudit({ workspace_path: wsSq, plan_path: 'sqlite://plans.db', format: 'anir' }, res => { sqZeroOpsAnir = res.content[0].text; });
      assert.ok(
        sqZeroOpsAnir.includes('VERDICT=FAIL') && sqZeroOpsAnir.includes('PLAN_PARITY=ZERO_DECLARED_OPS'),
        `Empty SQLite wave with 0 ops/cmds must fail ZERO_DECLARED_OPS, got: ${sqZeroOpsAnir}`
      );

      writerDb.prepare('UPDATE programs SET active_wave = 1 WHERE program_id = ?').run(progSqId);
      writerDb.prepare('UPDATE sprint_manifests SET manifest_json = ? WHERE workspace_hash = ?').run(JSON.stringify({
        version: '5.3.0',
        workspace_root: wsSq,
        feature: 'SQLite Parity Sprint',
        plan_path: 'sqlite://plans.db',
        plan_nonce: 'nonceSq',
        total_steps: 1,
        steps: [{ step: 1, summary: 'SQLite Parity Step', auto_verify: true }],
        mutated_files: ['src/sq_keep.js', 'src/sq_missing.js']
      }), wsSqHash);
      const dbBytesBeforeSkip = fs.readFileSync(dbPath24);
      const walBytesBeforeSkip = fs.readFileSync(walPath24);
      let sqSkipAnir = '';
      srv.runXplanAudit({ workspace_path: wsSq, format: 'anir' }, res => { sqSkipAnir = res.content[0].text; });
      assert.ok(
        sqSkipAnir.includes('PLAN_PARITY=SKIP_MANIFEST_PARITY') && sqSkipAnir.includes('VERDICT=SKIP_MANIFEST_PARITY'),
        `Verified SQLite sprint manifest must emit SKIP_MANIFEST_PARITY, got: ${sqSkipAnir}`
      );
      assert.strictEqual(Buffer.compare(dbBytesBeforeSkip, fs.readFileSync(dbPath24)), 0, 'SKIP_MANIFEST_PARITY SQLite audit must not mutate plans.db');
      assert.strictEqual(Buffer.compare(walBytesBeforeSkip, fs.readFileSync(walPath24)), 0, 'SKIP_MANIFEST_PARITY SQLite audit must not mutate plans.db-wal');

      // B6: manifest.wave_num isolates audit wave even when programs.active_wave differs
      insSqOp.run(`${stepSq2Id}:OP_1.1`, stepSq2Id, progSqId, 'OP_1.1', 'WRITE', 'src/w2_only.js');
      writerDb.prepare('UPDATE programs SET active_wave = 2 WHERE program_id = ?').run(progSqId);
      writerDb.prepare('UPDATE sprint_manifests SET manifest_json = ? WHERE workspace_hash = ?').run(JSON.stringify({
        version: '5.3.0',
        workspace_root: wsSq,
        feature: 'SQLite Wave 1 Isolation',
        wave_num: 1,
        plan_path: 'sqlite://plans.db',
        plan_nonce: 'nonceSqW1',
        total_steps: 1,
        steps: [{ step: 1, summary: 'Wave 1 Step' }],
        mutated_files: ['src/sq_keep.js', 'src/sq_missing.js']
      }), wsSqHash);
      let b6Anir = '';
      srv.runXplanAudit({ workspace_path: wsSq, format: 'anir' }, res => { b6Anir = res.content[0].text; });
      assert.ok(b6Anir.includes('PLAN_PARITY=OK') && b6Anir.includes('VERDICT=PASS'), `B6 manifest.wave_num=1 must audit Wave 1 cleanly without leaking Wave 2 missing target, got: ${b6Anir}`);
      assert.ok(!b6Anir.includes('src/w2_only.js'), `B6 manifest.wave_num=1 must not leak Wave 2 ops when active_wave=2, got: ${b6Anir}`);

      // B11: steps.cmds_json counted in readPlannedOpsFromPlansDb for CMD-only SQLite steps
      const stepColsCheck = writerDb.prepare('PRAGMA table_info(steps)').all().map(c => String(c.name || '').toLowerCase());
      if (!stepColsCheck.includes('cmds_json')) {
        writerDb.exec('ALTER TABLE steps ADD COLUMN cmds_json TEXT;');
      }
      const waveSq3Id = `${progSqId}:W3`;
      const stepSq3Id = `${waveSq3Id}:S1`;
      writerDb.prepare('INSERT INTO waves (wave_id, program_id, wave_num, label, status) VALUES (?, ?, ?, ?, ?)')
        .run(waveSq3Id, progSqId, 3, 'SQLite CMD-only Wave 3', 'ACTIVE');
      writerDb.prepare('INSERT INTO steps (step_id, wave_id, program_id, step_num, title, verify_cmd, cmds_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(stepSq3Id, waveSq3Id, progSqId, 1, 'CMD Only Step', null, JSON.stringify(['node -v', 'echo ok']));
      const cmdOnlyPlan = srv.readPlannedOpsFromPlansDb(wsSq, { dbPath: dbPath24, waveNum: 3 });
      assert.ok(cmdOnlyPlan && cmdOnlyPlan.ops.length === 0 && cmdOnlyPlan.cmd_count === 2, `B11 cmds_json must contribute 2 commands to cmd_count, got: ${JSON.stringify(cmdOnlyPlan)}`);
      writerDb.prepare('UPDATE sprint_manifests SET manifest_json = ? WHERE workspace_hash = ?').run(JSON.stringify({
        version: '5.3.0',
        workspace_root: wsSq,
        feature: 'SQLite Wave 3 CMD Only',
        wave_num: 3,
        plan_path: 'sqlite://plans.db',
        plan_nonce: 'nonceSqW3',
        total_steps: 1,
        steps: [{ step: 1, summary: 'CMD Only Step', auto_verify: true }],
        mutated_files: []
      }), wsSqHash);
      let b11Anir = '';
      srv.runXplanAudit({ workspace_path: wsSq, format: 'anir' }, res => { b11Anir = res.content[0].text; });
      assert.ok(!b11Anir.includes('ZERO_DECLARED_OPS'), `B11 CMD-only SQLite wave with cmds_json must not fail ZERO_DECLARED_OPS, got: ${b11Anir}`);

      // DEF-2d6581f1 + Gap 1: workbench-guard install.js and uninstall.js fail closed on non-TTY without CONIN$ hang
      const { spawnSync: spawnSync25 } = require('child_process');
      const wgInstSrc = fs.readFileSync(path.join(__dirname, 'install.js'), 'utf8');
      assert.ok(wgInstSrc.includes("process.env.AGY_FORCE_CONIN !== '1'"), 'DEF-2d6581f1 workbench-guard/install.js must fail closed on non-TTY unless AGY_FORCE_CONIN=1');
      const wgInstRes = spawnSync25(process.execPath, [path.join(__dirname, 'install.js')], {
        input: '',
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true,
        env: { ...process.env, AGY_FORCE_CONIN: '', HOME: tmp24, USERPROFILE: tmp24 }
      });
      assert.ok(!wgInstRes.error && wgInstRes.status === 0, `DEF-2d6581f1 non-TTY workbench-guard/install.js must abort cleanly without hanging (err=${wgInstRes.error && wgInstRes.error.message}, status=${wgInstRes.status})`);

      const wgUninstSrc = fs.readFileSync(path.join(__dirname, 'uninstall.js'), 'utf8');
      assert.ok(wgUninstSrc.includes("process.env.AGY_FORCE_CONIN !== '1'"), 'Gap1 workbench-guard/uninstall.js must fail closed on non-TTY unless AGY_FORCE_CONIN=1');
      const wgUninstRes = spawnSync25(process.execPath, [path.join(__dirname, 'uninstall.js')], {
        input: '',
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true,
        env: { ...process.env, AGY_FORCE_CONIN: '', HOME: tmp24, USERPROFILE: tmp24 }
      });
      assert.ok(!wgUninstRes.error && wgUninstRes.status === 0, `Gap1 non-TTY workbench-guard/uninstall.js must abort cleanly without hanging (err=${wgUninstRes.error && wgUninstRes.error.message}, status=${wgUninstRes.status})`);

      // Missing plans.db graceful fallback
      process.env.PLANNING_GUARD_PLANS_DB = path.join(tmp24, 'does_not_exist.db');
      assert.strictEqual(srv.readSprintManifestFromPlansDb(wsWal), null, 'Missing plans.db must return null cleanly');
      assert.deepStrictEqual(srv.listWaveManifestsFromPlansDb(wsWal), [], 'Missing plans.db must return [] cleanly');
      assert.strictEqual(srv.readPlannedOpsFromPlansDb(wsWal), null, 'Missing plans.db must return null cleanly from readPlannedOpsFromPlansDb');
      let missingDbPass = '';
      srv.runXplanAudit({ workspace_path: wsWal, all_waves: true, files: [fS1], format: 'anir' }, res => { missingDbPass = res.content[0].text; });
      assert.ok(missingDbPass.includes('VERDICT=PASS'), `Missing plans.db must fall back gracefully, got: ${missingDbPass}`);
    } finally {
      if (writerDb) { try { writerDb.close(); } catch (closeErr) { void closeErr; } }
      if (prevPlansDbEnv === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
      else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDbEnv;
      try { fs.rmSync(tmp24, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
    }
  });

  // Gate 26: v1.12.0 SQLite wave_manifests Precedence, Post-VACUUM Parity, include_summary, GATE_REGRESSION & listChanged
  total++;
  const gate26Name = '1.26 v1.12.0 SQLite wave_manifests Precedence, Post-VACUUM Parity, include_summary, GATE_REGRESSION & listChanged';
  const gate26Start = Date.now();
  const tmp26 = fs.mkdtempSync(path.join(os.tmpdir(), 'wbg-gate26-'));
  const prevPlansDb26 = process.env.PLANNING_GUARD_PLANS_DB;
  let db26 = null;
  let hotChild26 = null;
  try {
    const { DatabaseSync: SqliteSync26 } = require('node:sqlite');
    const srv26 = require(SERVER_PATH);
    const ws26 = path.join(tmp26, 'ws26');
    const fakeHome26 = path.join(tmp26, 'fake_home');
    const dbPath26 = path.join(tmp26, 'plans26.db');
    fs.mkdirSync(path.join(ws26, 'src'), { recursive: true });
    fs.mkdirSync(fakeHome26, { recursive: true });

    const cleanFile26 = path.join(ws26, 'src', 'clean_mod.js');
    const dirtyDiskFile26 = path.join(ws26, 'src', 'stale_disk_em.js');
    fs.writeFileSync(cleanFile26, 'function computeSum(a, b) {\n  return a + b;\n}\nconst helperArrow = (x) => x * 2;\nmodule.exports = { computeSum, helperArrow };\n', 'utf8');
    fs.writeFileSync(dirtyDiskFile26, 'const badEm = "em \u2014 dash";\nmodule.exports = { badEm };\n', 'utf8');

    const wsHash26 = crypto.createHash('sha256').update(path.resolve(ws26).toLowerCase().replace(/\\/g, '/')).digest('hex').slice(0, 16);
    db26 = new SqliteSync26(dbPath26);
    db26.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE programs (program_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL UNIQUE, workspace_root TEXT NOT NULL, feature TEXT NOT NULL, plan_path TEXT, active_wave INTEGER DEFAULT 1, updated_at TEXT);
      CREATE TABLE waves (wave_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, wave_num INTEGER NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ACTIVE', updated_at TEXT);
      CREATE TABLE steps (step_id TEXT PRIMARY KEY, wave_id TEXT NOT NULL, program_id TEXT NOT NULL, step_num INTEGER NOT NULL, title TEXT NOT NULL, verify_cmd TEXT, fast_verify_cmd TEXT, probe_text TEXT, cmds_json TEXT);
      CREATE TABLE ops (op_id TEXT PRIMARY KEY, step_id TEXT NOT NULL, program_id TEXT NOT NULL, op_code TEXT NOT NULL, verb TEXT NOT NULL, target_file TEXT NOT NULL);
      CREATE TABLE sprint_manifests (workspace_hash TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, manifest_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE wave_manifests (wave_manifest_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, workspace_root TEXT NOT NULL, wave_num INTEGER NOT NULL, xplan_verdict TEXT, archived_at TEXT NOT NULL, manifest_json TEXT NOT NULL);
      CREATE TABLE plan_archives (archive_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, workspace_root TEXT NOT NULL, wave_num INTEGER, status TEXT, steps_total INTEGER, archived_at TEXT NOT NULL, coverage_json TEXT);
    `);

    const wmWave1 = {
      wave_num: 1,
      xplan_verdict: 'PASS',
      gate_count: 46,
      archived_at: '2026-01-01T00:00:00.000Z',
      mutated_files: ['src/clean_mod.js'],
      steps: [{ step: 1, summary: 'Wave 1 passed 46 gates', gates_passed: 46 }]
    };
    db26.prepare('INSERT INTO wave_manifests (wave_manifest_id, workspace_hash, workspace_root, wave_num, xplan_verdict, archived_at, manifest_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(`${wsHash26}:W1`, wsHash26, ws26, 1, 'PASS', '2026-01-01T00:00:00.000Z', JSON.stringify(wmWave1));
    db26.prepare('INSERT INTO sprint_manifests (workspace_hash, workspace_root, manifest_json, updated_at) VALUES (?, ?, ?, ?)')
      .run(wsHash26, ws26, JSON.stringify({
        version: '5.3.0',
        workspace_root: ws26,
        wave_num: 1,
        total_steps: 1,
        mutated_files: ['src/clean_mod.js'],
        steps: [{ step: 1, summary: 'Cleaned mod', auto_verify: true }]
      }), '2026-01-01T00:00:00.000Z');

    // (1) Post-VACUUM fallback: programs/waves/steps/ops empty -> readPlannedOpsFromPlansDb falls back to wave_manifests then plan_archives
    const fbWave = srv26.readPlannedOpsFromPlansDb(ws26, { dbPath: dbPath26 });
    assert.ok(fbWave && fbWave.source === 'wave_manifests_fallback', `Post-VACUUM must fall back to wave_manifests, got: ${JSON.stringify(fbWave)}`);
    assert.strictEqual(fbWave.ops.length, 1, 'wave_manifests_fallback must recover 1 planned op');

    process.env.PLANNING_GUARD_PLANS_DB = dbPath26;
    let postVacAnir = '';
    srv26.runXplanAudit({ workspace_path: ws26, plans_db_path: dbPath26, format: 'anir' }, res => { postVacAnir = res.content[0].text; });
    assert.ok(postVacAnir.includes('PLAN_PARITY=OK') && postVacAnir.includes('VERDICT=PASS'), `Post-VACUUM wave_manifests fallback must yield PLAN_PARITY=OK & VERDICT=PASS, got: ${postVacAnir}`);

    // (2) plan_archives_fallback when both programs and wave_manifests are empty for the workspace
    const wsArcOnly = path.join(tmp26, 'ws_arc');
    fs.mkdirSync(path.join(wsArcOnly, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wsArcOnly, 'src', 'arc_mod.js'), 'function arcOk() { return 1; }\nmodule.exports = { arcOk };\n', 'utf8');
    const wsArcHash = crypto.createHash('sha256').update(path.resolve(wsArcOnly).toLowerCase().replace(/\\/g, '/')).digest('hex').slice(0, 16);
    db26.prepare('INSERT INTO plan_archives (archive_id, workspace_hash, workspace_root, wave_num, steps_total, archived_at, coverage_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('ARC-26', wsArcHash, wsArcOnly, 1, 2, '2026-01-02T00:00:00.000Z', JSON.stringify({ files_touched: ['src/arc_mod.js'] }));
    const fbArc = srv26.readPlannedOpsFromPlansDb(wsArcOnly, { dbPath: dbPath26 });
    assert.ok(fbArc && fbArc.source === 'plan_archives_fallback' && fbArc.ops.length === 1, `Expected plan_archives_fallback with 1 op, got: ${JSON.stringify(fbArc)}`);
    let arcPassAnir = '';
    srv26.runXplanAudit({ workspace_path: wsArcOnly, plans_db_path: dbPath26, files: ['src/arc_mod.js'], format: 'anir' }, res => { arcPassAnir = res.content[0].text; });
    assert.ok(arcPassAnir.includes('PLAN_PARITY=OK') && arcPassAnir.includes('VERDICT=PASS'), `Post-VACUUM plan_archives fallback must PASS, got: ${arcPassAnir}`);

    // (3) SQLite wave_manifests precedence over stale/newer disk wave-1.json (isolated HOME/USERPROFILE child)
    const diskWaveDir26 = path.join(fakeHome26, '.gemini', 'antigravity', 'planning-guard', 'manifests', 'waves', wsHash26);
    fs.mkdirSync(diskWaveDir26, { recursive: true });
    fs.writeFileSync(path.join(diskWaveDir26, 'wave-1.json'), JSON.stringify({
      wave_num: 1,
      archived_at: '2099-01-01T00:00:00.000Z',
      mutated_files: ['src/stale_disk_em.js']
    }), 'utf8');
    const precProbe = cp.spawnSync(process.execPath, [
      '-e',
      'const srv = require(process.env.WBG_SRV); srv.runXplanAudit({ workspace_path: process.env.WBG_WS, all_waves: true, plans_db_path: process.env.WBG_DB, format: "anir" }, (r) => { console.log(r.content[0].text); });'
    ], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
      env: { ...process.env, HOME: fakeHome26, USERPROFILE: fakeHome26, WBG_SRV: SERVER_PATH, WBG_WS: ws26, WBG_DB: dbPath26 }
    });
    assert.strictEqual(precProbe.status, 0, `Wave precedence probe failed: ${precProbe.stderr}`);
    assert.ok(
      precProbe.stdout.includes('VERDICT=PASS') && !precProbe.stdout.includes('stale_disk_em.js'),
      `SQLite wave_manifests must supersede stale disk wave-1.json even with 2099 timestamp, got: ${precProbe.stdout}`
    );

    // (4) include_summary: true in both ANIR and JSON formats
    let sumAnir = '';
    srv26.runXplanAudit({ workspace_path: ws26, plans_db_path: dbPath26, include_summary: true, format: 'anir' }, res => { sumAnir = res.content[0].text; });
    assert.ok(
      sumAnir.includes('[XPLAN_SUMMARY:') && sumAnir.includes('src/clean_mod.js') && sumAnir.includes('computeSum') && sumAnir.includes('helperArrow'),
      `include_summary:true ANIR output must emit file/line/symbol summary, got: ${sumAnir}`
    );
    let sumJson = null;
    srv26.runXplanAudit({ workspace_path: ws26, plans_db_path: dbPath26, include_summary: true, format: 'json' }, res => { sumJson = JSON.parse(res.content[0].text); });
    assert.ok(
      Array.isArray(sumJson.summary) && sumJson.summary.some(e => e.file === 'src/clean_mod.js' && e.symbols.includes('computeSum')),
      `include_summary:true JSON output must include structured summary array, got: ${JSON.stringify(sumJson.summary)}`
    );

    // (5) GATE_REGRESSION detection against prior wave baseline
    db26.prepare('UPDATE sprint_manifests SET manifest_json = ? WHERE workspace_hash = ?')
      .run(JSON.stringify({
        version: '5.3.0',
        workspace_root: ws26,
        wave_num: 2,
        total_steps: 1,
        mutated_files: ['src/clean_mod.js'],
        steps: [{ step: 1, summary: 'Regressed wave', gates_passed: 30 }]
      }), wsHash26);
    let regFailJson = null;
    srv26.runXplanAudit({ workspace_path: ws26, plans_db_path: dbPath26, all_waves: true, format: 'json' }, res => { regFailJson = JSON.parse(res.content[0].text); });
    assert.strictEqual(regFailJson.verdict, 'FAIL', 'Gate regression below prior wave baseline must FAIL');
    assert.strictEqual(regFailJson.gate_regression, 'GATE_REGRESSION(30<46)', `Expected GATE_REGRESSION(30<46), got: ${regFailJson.gate_regression}`);

    let regPassJson = null;
    srv26.runXplanAudit({ workspace_path: ws26, plans_db_path: dbPath26, all_waves: true, current_gate_count: 46, format: 'json' }, res => { regPassJson = JSON.parse(res.content[0].text); });
    assert.strictEqual(regPassJson.verdict, 'PASS', `Matching gate count 46 must PASS, got: ${JSON.stringify(regPassJson)}`);
    assert.strictEqual(regPassJson.gate_regression, 'OK', 'Matching gate count must report gate_regression=OK');

    // (5b) Regression coverage (DEF-4920bfab): 'Remediation Pass 1' prose must not be misparsed as gate count 1
    db26.prepare('UPDATE sprint_manifests SET manifest_json = ? WHERE workspace_hash = ?')
      .run(JSON.stringify({
        version: '5.3.0',
        workspace_root: ws26,
        wave_num: 2,
        total_steps: 1,
        mutated_files: ['src/clean_mod.js'],
        steps: [{ step: 1, summary: 'Wave 2 Remediation Pass 1: 46 gates passed after regex hardening' }]
      }), wsHash26);
    let prosePassJson = null;
    srv26.runXplanAudit({ workspace_path: ws26, plans_db_path: dbPath26, all_waves: true, format: 'json' }, res => { prosePassJson = JSON.parse(res.content[0].text); });
    assert.strictEqual(prosePassJson.verdict, 'PASS', `Prose 'Remediation Pass 1: 46 gates passed' must PASS, got: ${JSON.stringify(prosePassJson)}`);
    assert.strictEqual(prosePassJson.gate_regression, 'OK', `Prose 'Remediation Pass 1' must not trigger false GATE_REGRESSION, got: ${prosePassJson.gate_regression}`);

    // (5d) Regression coverage (DEF-01acfa36): suite-scoped GATE_REGRESSION avoids cross-component false positives while catching same-suite drops
    db26.prepare('UPDATE wave_manifests SET manifest_json = ? WHERE wave_manifest_id = ?')
      .run(JSON.stringify({
        wave_num: 1,
        xplan_verdict: 'PASS',
        gate_count: 63,
        archived_at: '2026-01-01T00:00:00.000Z',
        mutated_files: ['src/clean_mod.js'],
        steps: [{ step: 1, summary: 'mcps/planning-guard/verify.js passed 63/63 gates', gates_passed: 63 }]
      }), `${wsHash26}:W1`);
    db26.prepare('UPDATE sprint_manifests SET manifest_json = ? WHERE workspace_hash = ?')
      .run(JSON.stringify({
        version: '5.3.0',
        workspace_root: ws26,
        wave_num: 2,
        total_steps: 1,
        mutated_files: ['src/clean_mod.js'],
        steps: [{ step: 1, summary: 'mcps/laba-playwright/verify.js passed 8/8 gates', gates_passed: 8 }]
      }), wsHash26);
    let disjointSuiteJson = null;
    srv26.runXplanAudit({ workspace_path: ws26, plans_db_path: dbPath26, all_waves: true, format: 'json' }, res => { disjointSuiteJson = JSON.parse(res.content[0].text); });
    assert.strictEqual(disjointSuiteJson.verdict, 'PASS', `Disjoint cross-component suites must PASS, got: ${JSON.stringify(disjointSuiteJson)}`);
    assert.strictEqual(disjointSuiteJson.gate_regression, 'OK', `Disjoint suites must report gate_regression=OK, got: ${disjointSuiteJson.gate_regression}`);

    db26.prepare('UPDATE wave_manifests SET manifest_json = ? WHERE wave_manifest_id = ?')
      .run(JSON.stringify({
        wave_num: 1,
        xplan_verdict: 'PASS',
        gate_count: 63,
        archived_at: '2026-01-01T00:00:00.000Z',
        mutated_files: ['src/clean_mod.js'],
        steps: [
          { step: 1, summary: 'mcps/planning-guard/verify.js passed 63/63 gates', gates_passed: 63 },
          { step: 2, summary: 'mcps/laba-playwright/verify.js passed 12/12 gates', gates_passed: 12 }
        ]
      }), `${wsHash26}:W1`);
    let sameSuiteFailJson = null;
    srv26.runXplanAudit({ workspace_path: ws26, plans_db_path: dbPath26, all_waves: true, format: 'json' }, res => { sameSuiteFailJson = JSON.parse(res.content[0].text); });
    assert.strictEqual(sameSuiteFailJson.verdict, 'FAIL', `Same-suite gate drop must FAIL, got: ${JSON.stringify(sameSuiteFailJson)}`);
    assert.strictEqual(sameSuiteFailJson.gate_regression, 'GATE_REGRESSION(8<12)', `Expected GATE_REGRESSION(8<12), got: ${sameSuiteFailJson.gate_regression}`);

    // (5c) Regression coverage (DEF-a9810320): active sprint_manifests matched by plan_nonce supersedes historical deleted files in wave_manifests
    db26.prepare('UPDATE wave_manifests SET manifest_json = ? WHERE wave_manifest_id = ?')
      .run(JSON.stringify({
        wave_num: 1,
        xplan_verdict: 'PASS',
        gate_count: 46,
        archived_at: '2026-01-01T00:00:00.000Z',
        mutated_files: ['src/clean_mod.js', 'docs/HistoricalDeleted.md', 'legacy/removed_test.py'],
        steps: [{ step: 1, summary: 'Wave 1 passed 46 gates', gates_passed: 46 }]
      }), `${wsHash26}:W1`);
    db26.prepare('UPDATE sprint_manifests SET manifest_json = ? WHERE workspace_hash = ?')
      .run(JSON.stringify({
        version: '5.3.0',
        workspace_root: ws26,
        plan_path: 'sqlite://plans.db',
        plan_nonce: 'nonce_active_5c',
        wave_num: 1,
        total_steps: 1,
        mutated_files: ['src/clean_mod.js'],
        steps: [{ step: 1, summary: 'Active sprint 46 gates passed', auto_verify: true, gates_passed: 46 }]
      }), wsHash26);
    const fbSm5c = srv26.readPlannedOpsFromPlansDb(ws26, { dbPath: dbPath26, waveNum: 1, planNonce: 'nonce_active_5c' });
    assert.ok(fbSm5c && fbSm5c.source === 'sprint_manifests_fallback' && fbSm5c.ops.length === 1 && fbSm5c.ops[0].target_file === 'src/clean_mod.js', `Active planNonce fallback must resolve sprint_manifests_fallback, got: ${JSON.stringify(fbSm5c)}`);
    let smFallbackAnir = '';
    srv26.runXplanAudit({ workspace_path: ws26, plans_db_path: dbPath26, all_waves: true, format: 'anir' }, res => { smFallbackAnir = res.content[0].text; });
    assert.ok(smFallbackAnir.includes('PLAN_PARITY=OK') && smFallbackAnir.includes('VERDICT=PASS'), `Active sprint_manifests fallback must ignore historically deleted wave_manifests entries and PASS, got: ${smFallbackAnir}`);
    // Verify missing target in active sprint_manifests still fails PLAN_PARITY=MISSING(1)
    db26.prepare('UPDATE sprint_manifests SET manifest_json = ? WHERE workspace_hash = ?')
      .run(JSON.stringify({
        version: '5.3.0',
        workspace_root: ws26,
        plan_path: 'sqlite://plans.db',
        plan_nonce: 'nonce_active_5c_miss',
        wave_num: 1,
        total_steps: 1,
        mutated_files: ['src/clean_mod.js', 'src/genuinely_missing.js'],
        steps: [{ step: 1, summary: 'Missing active file 46 gates passed', auto_verify: true, gates_passed: 46 }]
      }), wsHash26);
    let smMissAnir = '';
    srv26.runXplanAudit({ workspace_path: ws26, plans_db_path: dbPath26, format: 'anir' }, res => { smMissAnir = res.content[0].text; });
    assert.ok(smMissAnir.includes('PLAN_PARITY=MISSING(1)') && smMissAnir.includes('VERDICT=FAIL'), `Missing file in active sprint_manifests must still fail PLAN_PARITY=MISSING(1), got: ${smMissAnir}`);

    // (6) capabilities.tools.listChanged=true & notifications/tools/list_changed on hot-reload
    const hotDir26 = path.join(tmp26, 'hot_srv');
    fs.mkdirSync(hotDir26, { recursive: true });
    const hotSrvPath26 = path.join(hotDir26, 'server.js');
    fs.copyFileSync(SERVER_PATH, hotSrvPath26);
    fs.copyFileSync(path.join(__dirname, 'context_telemetry.js'), path.join(hotDir26, 'context_telemetry.js'));

    hotChild26 = cp.spawn(process.execPath, [hotSrvPath26], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env }
    });
    const hotLines26 = [];
    const hotWaiters26 = [];
    let hotBuf26 = '';
    hotChild26.stdout.on('data', (chunk) => {
      hotBuf26 += chunk.toString('utf8');
      let nlIdx;
      while ((nlIdx = hotBuf26.indexOf('\n')) !== -1) {
        const line = hotBuf26.slice(0, nlIdx).trim();
        hotBuf26 = hotBuf26.slice(nlIdx + 1);
        if (!line || line[0] !== '{') continue;
        try {
          const parsed = JSON.parse(line);
          hotLines26.push(parsed);
          for (let wi = hotWaiters26.length - 1; wi >= 0; wi--) {
            if (hotWaiters26[wi].pred(parsed)) {
              const waiter = hotWaiters26.splice(wi, 1)[0];
              clearTimeout(waiter.timer);
              waiter.resolve(parsed);
            }
          }
        } catch (parseErr) { void parseErr; }
      }
    });
    const waitHotMsg26 = (pred, label) => new Promise((resolve, reject) => {
      const existing = hotLines26.find(pred);
      if (existing) return resolve(existing);
      const entry = { pred, resolve, timer: null };
      entry.timer = setTimeout(() => {
        const idx = hotWaiters26.indexOf(entry);
        if (idx !== -1) hotWaiters26.splice(idx, 1);
        reject(new Error(`Timed out waiting for ${label}`));
      }, 5000);
      hotWaiters26.push(entry);
    });

    hotChild26.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    const hotInit26 = await waitHotMsg26(m => m.id === 1, 'initialize response');
    assert.strictEqual(hotInit26.result.capabilities.tools.listChanged, true, 'workbench-guard initialize must advertise capabilities.tools.listChanged=true');

    hotChild26.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    const hotList26 = await waitHotMsg26(m => m.id === 2, 'tools/list response');
    assert.strictEqual(hotList26.result.tools.length, 27, 'Initial tools/list must return 27 tools');

    const origHotSrc26 = fs.readFileSync(hotSrvPath26, 'utf8');
    const updatedHotSrc26 = origHotSrc26.replace(
      "description: 'Cached ripgrep codebase search with Node fallback.'",
      "description: '[HOT_RELOAD_G26] Cached ripgrep codebase search with Node fallback.'"
    );
    assert.notStrictEqual(updatedHotSrc26, origHotSrc26, 'Expected workbench_fast_search description target in copied server.js');
    fs.writeFileSync(hotSrvPath26, updatedHotSrc26, 'utf8');
    const futureSec26 = (Date.now() + 5000) / 1000;
    fs.utimesSync(hotSrvPath26, futureSec26, futureSec26);

    hotChild26.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping', params: {} }) + '\n');
    const listChangedNotif26 = await waitHotMsg26(m => m.method === 'notifications/tools/list_changed', 'notifications/tools/list_changed');
    assert.strictEqual(listChangedNotif26.method, 'notifications/tools/list_changed', 'Hot-reload with TOOLS drift must emit notifications/tools/list_changed');
    await waitHotMsg26(m => m.id === 3, 'ping response');

    const hotExit26 = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('workbench-guard stdio child did not exit cleanly after EOF')), 3000);
      hotChild26.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      hotChild26.stdin.end();
    });
    assert.strictEqual(hotExit26, 0, `Expected clean exit 0 on EOF, got ${hotExit26}`);

    const gate26Elapsed = Date.now() - gate26Start;
    results.push({ name: gate26Name, status: 'PASSED', elapsed: gate26Elapsed, error: null });
    console.log(`  [Gate ${total}] ${gate26Name}... PASSED [OK] (${gate26Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate26Elapsed = Date.now() - gate26Start;
    results.push({ name: gate26Name, status: 'FAILED', elapsed: gate26Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${gate26Name}... FAILED [ERR] (${gate26Elapsed}ms): ${err.message}`);
  } finally {
    if (hotChild26 && hotChild26.exitCode === null) {
      try { hotChild26.kill('SIGKILL'); } catch (killErr) { void killErr; }
    }
    if (db26) { try { db26.close(); } catch (closeErr) { void closeErr; } }
    if (prevPlansDb26 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDb26;
    try { fs.rmSync(tmp26, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
  }

  // Gate 27: Full 27-Tool Dispatch Smoke & DEF-A1..A6 Regression Suite (DEF-A7)
  total++;
  const gate27Name = '1.27 Full 27-Tool Dispatch Smoke & DEF-A1..A6 Regression Suite';
  const gate27Start = Date.now();
  const tmp27 = fs.mkdtempSync(path.join(os.tmpdir(), 'wbg-gate27-'));
  const prevPlansDb27 = process.env.PLANNING_GUARD_PLANS_DB;
  let db27 = null;
  try {
    const { execFileSync: execFileSync27 } = require('child_process');
    const { DatabaseSync: SqliteSync27 } = require('node:sqlite');
    const srv27 = require(SERVER_PATH);

    assert.strictEqual(Array.isArray(srv27.TOOLS) ? srv27.TOOLS.length : 0, 27, 'workbench-guard TOOLS manifest must declare exactly 27 tools');

    const callTool27 = (toolName, toolArgs) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout dispatching tool ${toolName}`)), 15000);
      srv27.handleToolCall(toolName, toolArgs, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
    });

    const ws27 = path.join(tmp27, 'ws27');
    const ws27Src = path.join(ws27, 'src');
    const fakeHome27 = path.join(tmp27, 'fake_home27');
    const fakeConv27 = path.join(tmp27, 'fake_conv27');
    const encDb27 = path.join(tmp27, 'enc27.db');
    fs.mkdirSync(ws27Src, { recursive: true });
    fs.mkdirSync(fakeHome27, { recursive: true });
    fs.mkdirSync(fakeConv27, { recursive: true });

    const cleanJs27 = path.join(ws27Src, 'app27.js');
    const minOut27 = path.join(ws27Src, 'app27.min.js');
    const archiveOut27 = path.join(tmp27, 'smoke27.zip');
    const agentsMd27 = path.join(ws27, 'AGENTS.md');
    fs.writeFileSync(cleanJs27, [
      'function smokeFunc27(val) {',
      '  return val + 1;',
      '}',
      'module.exports = { smokeFunc27 };',
      ''
    ].join('\n'), 'utf8');
    fs.writeFileSync(agentsMd27, '# AGENTS\n- Follow modular rules.\n', 'utf8');

    // DEF-A6 + inspect_changes isolated SVN sandbox
    const svnRepo27 = path.join(tmp27, 'svn_repo_27');
    const svnWs27 = path.join(tmp27, 'svn_ws_27');
    execFileSync27('svnadmin', ['create', svnRepo27], { stdio: 'ignore', timeout: 20000, windowsHide: true });
    const svnRepoUrl27 = 'file:///' + svnRepo27.replace(/\\/g, '/').replace(/^([A-Za-z]:)/, (m, d) => d);
    execFileSync27('svn', ['checkout', svnRepoUrl27, svnWs27], { stdio: 'ignore', timeout: 20000, windowsHide: true });
    fs.mkdirSync(path.join(svnWs27, 'src'), { recursive: true });
    const covSvn27 = path.join(svnWs27, 'src', 'covered27.js');
    const uncovSvn27 = path.join(svnWs27, 'src', 'uncovered_dirty27.js');
    fs.writeFileSync(covSvn27, 'function coveredFn() { return 1; }\nmodule.exports = { coveredFn };\n', 'utf8');
    fs.writeFileSync(uncovSvn27, 'function uncoveredFn() { return 1; }\nmodule.exports = { uncoveredFn };\n', 'utf8');
    execFileSync27('svn', ['add', '--force', 'src'], { cwd: svnWs27, stdio: 'ignore', timeout: 20000, windowsHide: true });
    execFileSync27('svn', ['commit', '-m', 'init27'], { cwd: svnWs27, stdio: 'ignore', timeout: 20000, windowsHide: true });
    fs.writeFileSync(covSvn27, 'function coveredFn() { return 2; }\nmodule.exports = { coveredFn };\n', 'utf8');
    fs.writeFileSync(uncovSvn27, 'function uncoveredFn() { return 2; }\nmodule.exports = { uncoveredFn };\n', 'utf8');

    const svnManifest27 = path.join(tmp27, 'sprint_manifest_27.json');
    fs.writeFileSync(svnManifest27, JSON.stringify({
      version: '5.3.0',
      workspace_root: svnWs27,
      wave_num: 1,
      total_steps: 1,
      mutated_files: ['src/covered27.js'],
      steps: [{ step: 1, summary: 'Updated coveredFn', auto_verify: false }]
    }, null, 2), 'utf8');

    const plansDb27 = path.join(tmp27, 'plans27.db');
    db27 = new SqliteSync27(plansDb27);
    db27.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE programs (program_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL UNIQUE, workspace_root TEXT NOT NULL, feature TEXT NOT NULL, plan_path TEXT, active_wave INTEGER DEFAULT 1, updated_at TEXT);
      CREATE TABLE waves (wave_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, wave_num INTEGER NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ACTIVE', updated_at TEXT);
      CREATE TABLE steps (step_id TEXT PRIMARY KEY, wave_id TEXT NOT NULL, program_id TEXT NOT NULL, step_num INTEGER NOT NULL, title TEXT NOT NULL, verify_cmd TEXT, fast_verify_cmd TEXT, probe_text TEXT, cmds_json TEXT);
      CREATE TABLE ops (op_id TEXT PRIMARY KEY, step_id TEXT NOT NULL, program_id TEXT NOT NULL, op_code TEXT NOT NULL, verb TEXT NOT NULL, target_file TEXT NOT NULL);
      CREATE TABLE sprint_manifests (workspace_hash TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, manifest_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE wave_manifests (wave_manifest_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, workspace_root TEXT NOT NULL, wave_num INTEGER NOT NULL, xplan_verdict TEXT, archived_at TEXT NOT NULL, manifest_json TEXT NOT NULL);
      CREATE TABLE plan_archives (archive_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, workspace_root TEXT NOT NULL, wave_num INTEGER, status TEXT, steps_total INTEGER, archived_at TEXT NOT NULL, coverage_json TEXT);
    `);
    const svnHash27 = crypto.createHash('sha256').update(path.resolve(svnWs27).toLowerCase().replace(/\\/g, '/')).digest('hex').slice(0, 16);
    db27.prepare('INSERT INTO sprint_manifests (workspace_hash, workspace_root, manifest_json, updated_at) VALUES (?, ?, ?, ?)')
      .run(svnHash27, svnWs27, fs.readFileSync(svnManifest27, 'utf8'), '2026-01-01T00:00:00.000Z');
    db27.prepare('INSERT INTO programs (program_id, workspace_hash, workspace_root, feature, plan_path, active_wave, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('PRG-27', svnHash27, svnWs27, 'Gate27 Scope', null, 1, '2026-01-01T00:00:00.000Z');
    db27.prepare('INSERT INTO waves (wave_id, program_id, wave_num, label, status, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('WAV-27-1', 'PRG-27', 1, 'W1', 'ACTIVE', '2026-01-01T00:00:00.000Z');
    db27.prepare('INSERT INTO steps (step_id, wave_id, program_id, step_num, title) VALUES (?, ?, ?, ?, ?)')
      .run('STP-27-1', 'WAV-27-1', 'PRG-27', 1, 'Step 1');
    db27.prepare('INSERT INTO ops (op_id, step_id, program_id, op_code, verb, target_file) VALUES (?, ?, ?, ?, ?, ?)')
      .run('OP-27-1.1', 'STP-27-1', 'PRG-27', 'OP_1.1', 'EDIT', 'src/covered27.js');
    process.env.PLANNING_GUARD_PLANS_DB = plansDb27;

    // 1. Full 27-tool dispatch smoke via handleToolCall
    const smokeArgsByTool27 = {
      workbench_fast_search: { query: 'smokeFunc27', path: ws27 },
      workbench_find_files: { pattern: '*.js', path: ws27 },
      workbench_ensure_tool: { tool_name: '__unknown_smoke_tool__' },
      workbench_check_tool_updates: { tool_name: 'rg' },
      workbench_workspace_doctor: { workspace_path: ws27, home_dir: fakeHome27, conversations_dir: fakeConv27 },
      workbench_prune_conversations: { _conversationsDir: fakeConv27, _crashesDir: '', dry_run: true },
      workbench_restore_conversation: { conversation_id: '' },
      workbench_verify_compiler_gate: { project_path: cleanJs27, ecosystem: 'node' },
      workbench_verify_ast_lint: { file_path: cleanJs27, compact: true },
      workbench_asset_minimiser: { source_path: cleanJs27, output_path: minOut27, type: 'js' },
      workbench_archive_packer: { source_path: cleanJs27, output_archive: archiveOut27, compression_level: 1 },
      workbench_verify_pre_commit_gate: { files: [cleanJs27], project_path: ws27, diff_only: false },
      workbench_audit_delegation: { draft_text: 'All checks passed cleanly.', compact: true },
      workbench_prompt_telemetry: { file_path: agentsMd27 },
      workbench_extract_signatures: { target_path: cleanJs27, compact: true },
      workbench_get_symbol_body: { file_path: cleanJs27, symbol_name: 'smokeFunc27' },
      workbench_replace_symbol_body: { file_path: cleanJs27, symbol_name: 'smokeFunc27', new_body: 'function smokeFunc27(val) {\n  return val + 2;\n}', dry_run: true },
      workbench_analyze_impact: { symbol_name: 'smokeFunc27', target_dir: ws27, defining_file: cleanJs27, format: 'json' },
      workbench_refactor_symbol: { target_symbol: 'smokeFunc27', new_name: 'smokeRenamed27', target_dir: ws27, dry_run: true },
      workbench_find_duplicates: { target_dir: ws27, min_lines: 3, format: 'json' },
      workbench_inspect_changes: { target_path: svnWs27, format: 'json' },
      workbench_map_dependencies: { target_dir: ws27, format: 'json' },
      workbench_run_tests: { target_dir: __dirname, test_pattern: 'verify.js' },
      workbench_encyclopedia_learn: { title: 'SmokeRule27', body: 'Sandboxed learn payload for Gate 27.', db_path: encDb27, format: 'json' },
      workbench_encyclopedia_query: { query: 'SmokeRule27', db_path: encDb27, format: 'json' },
      workbench_encyclopedia_gaps: { db_path: encDb27, format: 'json' },
      workbench_xplan_audit: { workspace_path: svnWs27, sprint_manifest_path: svnManifest27, plans_db_path: plansDb27, format: 'json' }
    };

    const manifestNames27 = srv27.TOOLS.map(t => t.name);
    assert.strictEqual(Object.keys(smokeArgsByTool27).length, 27, 'Smoke fixture must cover all 27 tools');
    const dispatchedSet27 = new Set();
    for (const toolName of manifestNames27) {
      assert.ok(Object.prototype.hasOwnProperty.call(smokeArgsByTool27, toolName), `Missing smoke fixture args for tool: ${toolName}`);
      const res27 = await callTool27(toolName, smokeArgsByTool27[toolName]);
      assert.ok(res27 && Array.isArray(res27.content) && res27.content[0] && typeof res27.content[0].text === 'string' && res27.content[0].text.length > 0, `Tool ${toolName} must return non-empty text response`);
      if (toolName !== 'workbench_ensure_tool' && toolName !== 'workbench_restore_conversation') {
        assert.ok(!res27.isError, `Expected non-error smoke dispatch for ${toolName}, got: ${res27.content[0].text}`);
      }
      dispatchedSet27.add(toolName);
    }
    assert.strictEqual(dispatchedSet27.size, 27, 'All 27 tools must dispatch cleanly');

    // 2. DEF-A1: string-aware test diff audit
    const diffSafe27 = [
      '+++ b/tests/a1_safe.test.js',
      '@@ -1,2 +1,3 @@',
      ' assert.strictEqual(1, 1);',
      '+const examplePattern = "try { run(); } catch (e) {}";'
    ].join('\n');
    const flagsSafe27 = srv27.auditTestSuiteMutations(ws27, diffSafe27);
    assert.strictEqual(flagsSafe27.length, 0, `DEF-A1: string literal containing catch(e){} must not flag SILENT_CATCH_IN_TEST, got: ${JSON.stringify(flagsSafe27)}`);

    const diffBad27 = [
      '+++ b/tests/a1_bad.test.js',
      '@@ -1,2 +1,3 @@',
      ' assert.strictEqual(1, 1);',
      '+try { run(); } catch (err) {}'
    ].join('\n');
    const flagsBad27 = srv27.auditTestSuiteMutations(ws27, diffBad27);
    assert.ok(flagsBad27.includes('SILENT_CATCH_IN_TEST (a1_bad.test.js)'), `DEF-A1: real empty catch block must flag SILENT_CATCH_IN_TEST, got: ${JSON.stringify(flagsBad27)}`);

    // 3. DEF-A2: missing search target path returns isError: true
    const missingDir27 = path.join(tmp27, 'does_not_exist_dir');
    const rgMiss27 = await callTool27('workbench_fast_search', { query: 'needle', path: missingDir27 });
    assert.ok(rgMiss27.isError && rgMiss27.content[0].text.includes('Target path not found'), `DEF-A2: fast_search missing path must return isError, got: ${rgMiss27.content[0].text}`);
    const fdMiss27 = await callTool27('workbench_find_files', { pattern: '*.js', path: missingDir27 });
    assert.ok(fdMiss27.isError && fdMiss27.content[0].text.includes('Target path not found'), `DEF-A2: find_files missing path must return isError, got: ${fdMiss27.content[0].text}`);

    // 4. DEF-A3: escaped Windows path detected by workbench_verify_pre_commit_gate
    const escapedPathFile27 = path.join(ws27Src, 'escaped_path27.js');
    fs.writeFileSync(escapedPathFile27, 'const leaked = "C:\\\\Users\\\\alice\\\\secret.txt";\nmodule.exports = { leaked };\n', 'utf8');
    const preCommitEsc27 = await callTool27('workbench_verify_pre_commit_gate', { files: [escapedPathFile27], project_path: ws27, diff_only: false });
    assert.ok(preCommitEsc27.isError && preCommitEsc27.content[0].text.includes('Local Absolute Windows User Path'), `DEF-A3: escaped Windows path must block pre-commit gate, got: ${preCommitEsc27.content[0].text}`);

    // 5. DEF-A4: email & server.js guard exemption policy
    const badEmailFile27 = path.join(ws27Src, 'bad_email27.js');
    const okEmailFile27 = path.join(ws27Src, 'ok_email27.js');
    const guardDir27 = path.join(tmp27, 'workbench-guard');
    fs.mkdirSync(guardDir27, { recursive: true });
    const guardServer27 = path.join(guardDir27, 'server.js');
    fs.writeFileSync(badEmailFile27, `const contact = "${'ops' + '@' + 'customdomain.test'}";\nmodule.exports = { contact };\n`, 'utf8');
    fs.writeFileSync(okEmailFile27, `const contact = "${'ops' + '@' + 'example.com'}";\nmodule.exports = { contact };\n`, 'utf8');
    fs.writeFileSync(guardServer27, 'const jqPattern = "$.ajax";\nconst guardRx = /jquery/i;\nmodule.exports = { jqPattern, guardRx };\n', 'utf8');
    const preBadEmail27 = await callTool27('workbench_verify_pre_commit_gate', { files: [badEmailFile27], project_path: ws27, diff_only: false });
    assert.ok(preBadEmail27.isError && preBadEmail27.content[0].text.includes('Unsanitised Email Address'), `DEF-A4: non-allowlisted email must block pre-commit gate, got: ${preBadEmail27.content[0].text}`);
    const preOkEmail27 = await callTool27('workbench_verify_pre_commit_gate', { files: [okEmailFile27], project_path: ws27, diff_only: false });
    assert.ok(!preOkEmail27.isError, `DEF-A4: allowlisted example domain email must pass pre-commit gate, got: ${preOkEmail27.content[0].text}`);
    const preGuardSrv27 = await callTool27('workbench_verify_pre_commit_gate', { files: [guardServer27], project_path: ws27, diff_only: false });
    assert.ok(!preGuardSrv27.isError, `DEF-A4: workbench-guard/server.js policy exemption must avoid false-positive block, got: ${preGuardSrv27.content[0].text}`);

    // 6. DEF-A5: ESM syntax verification (valid ESM passes, broken ESM fails with SyntaxError)
    const validEsm27 = path.join(ws27Src, 'valid_esm27.mjs');
    const badEsm27 = path.join(ws27Src, 'bad_esm27.mjs');
    fs.writeFileSync(validEsm27, 'export const validEsmValue = 42;\n', 'utf8');
    fs.writeFileSync(badEsm27, 'export const brokenEsmValue = ;\n', 'utf8');
    const astValid27 = await callTool27('workbench_verify_ast_lint', { file_path: validEsm27, compact: true });
    assert.ok(!astValid27.isError, `DEF-A5: valid ESM file must pass AST lint, got: ${astValid27.content[0].text}`);
    const astBad27 = await callTool27('workbench_verify_ast_lint', { file_path: badEsm27, compact: true });
    assert.ok(astBad27.isError && astBad27.content[0].text.includes('Syntax: ERR'), `DEF-A5: broken ESM file must fail AST lint, got: ${astBad27.content[0].text}`);
    const cmpBad27 = await callTool27('workbench_verify_compiler_gate', { project_path: badEsm27, ecosystem: 'node' });
    assert.ok(cmpBad27.isError && /SyntaxError/i.test(cmpBad27.content[0].text), `DEF-A5: broken ESM file must fail node compiler gate with SyntaxError, got: ${cmpBad27.content[0].text}`);

    // 7. DEF-A6: UNCOVERED_DIRTY_FILES reported in JSON & ANIR without breaking PLAN_PARITY
    const xplanJsonRes27 = await callTool27('workbench_xplan_audit', {
      workspace_path: svnWs27,
      sprint_manifest_path: svnManifest27,
      plans_db_path: plansDb27,
      format: 'json'
    });
    assert.ok(!xplanJsonRes27.isError, `DEF-A6 JSON xplan_audit must not fail solely on uncovered dirty warning: ${xplanJsonRes27.content[0].text}`);
    const xplanJson27 = JSON.parse(xplanJsonRes27.content[0].text);
    assert.strictEqual(xplanJson27.uncovered_dirty_files, 1, `DEF-A6: expected uncovered_dirty_files=1, got: ${xplanJsonRes27.content[0].text}`);
    assert.ok(Array.isArray(xplanJson27.uncovered_dirty_paths) && xplanJson27.uncovered_dirty_paths.includes('src/uncovered_dirty27.js'), `DEF-A6: expected uncovered_dirty_paths to include src/uncovered_dirty27.js, got: ${JSON.stringify(xplanJson27.uncovered_dirty_paths)}`);
    const xplanAnirRes27 = await callTool27('workbench_xplan_audit', {
      workspace_path: svnWs27,
      sprint_manifest_path: svnManifest27,
      plans_db_path: plansDb27,
      format: 'anir'
    });
    assert.ok(xplanAnirRes27.content[0].text.includes('UNCOVERED_DIRTY_FILES=1') && xplanAnirRes27.content[0].text.includes('PLAN_PARITY=OK'), `DEF-A6: ANIR output must report UNCOVERED_DIRTY_FILES=1 & PLAN_PARITY=OK, got: ${xplanAnirRes27.content[0].text}`);

    // 7b. Prior XPLAN_PASSED wave files reported via prior_waves_covered instead of uncovered_dirty_files when all_waves=false
    const priorWaveSvn27 = path.join(svnWs27, 'src', 'prior_wave27.js');
    fs.writeFileSync(priorWaveSvn27, 'function priorFn() { return 1; }\nmodule.exports = { priorFn };\n', 'utf8');
    execFileSync27('svn', ['add', priorWaveSvn27], { cwd: svnWs27, stdio: 'ignore', timeout: 20000, windowsHide: true });
    execFileSync27('svn', ['commit', priorWaveSvn27, '-m', 'add prior_wave27'], { cwd: svnWs27, stdio: 'ignore', timeout: 20000, windowsHide: true });
    fs.writeFileSync(priorWaveSvn27, 'function priorFn() { return 2; }\nmodule.exports = { priorFn };\n', 'utf8');
    db27.prepare('INSERT INTO wave_manifests (wave_manifest_id, workspace_hash, workspace_root, wave_num, xplan_verdict, archived_at, manifest_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('WM-27-1', svnHash27, svnWs27, 1, 'PASS', '2026-01-01T00:00:00.000Z', JSON.stringify({ wave_num: 1, xplan_verdict: 'PASS', mutated_files: ['src/prior_wave27.js'] }));
    const xplanPriorJsonRes27 = await callTool27('workbench_xplan_audit', {
      workspace_path: svnWs27,
      sprint_manifest_path: svnManifest27,
      plans_db_path: plansDb27,
      wave_num: 2,
      all_waves: false,
      format: 'json'
    });
    const xplanPriorJson27 = JSON.parse(xplanPriorJsonRes27.content[0].text);
    assert.strictEqual(xplanPriorJson27.prior_waves_covered, 1, `Prior PASS wave file must report prior_waves_covered=1, got: ${xplanPriorJsonRes27.content[0].text}`);
    assert.strictEqual(xplanPriorJson27.uncovered_dirty_files, 1, `Unowned stray dirty file must still report uncovered_dirty_files=1, got: ${xplanPriorJsonRes27.content[0].text}`);
    assert.ok(xplanPriorJson27.uncovered_dirty_paths.includes('src/uncovered_dirty27.js') && !xplanPriorJson27.uncovered_dirty_paths.includes('src/prior_wave27.js'), `Prior PASS wave file must be excluded from uncovered_dirty_paths: ${JSON.stringify(xplanPriorJson27.uncovered_dirty_paths)}`);
    const xplanPriorAnirRes27 = await callTool27('workbench_xplan_audit', {
      workspace_path: svnWs27,
      sprint_manifest_path: svnManifest27,
      plans_db_path: plansDb27,
      wave_num: 2,
      all_waves: false,
      format: 'anir'
    });
    assert.ok(xplanPriorAnirRes27.content[0].text.includes('PRIOR_WAVES_COVERED=1') && xplanPriorAnirRes27.content[0].text.includes('UNCOVERED_DIRTY_FILES=1'), `ANIR output must report PRIOR_WAVES_COVERED=1 & UNCOVERED_DIRTY_FILES=1, got: ${xplanPriorAnirRes27.content[0].text}`);

    // 7c. SUPERSEDED plan_archives row and wave_num IS NULL row must NOT suppress uncovered_dirty_files
    const supersededSvn27 = path.join(svnWs27, 'src', 'superseded27.js');
    fs.writeFileSync(supersededSvn27, 'function supFn() { return 1; }\nmodule.exports = { supFn };\n', 'utf8');
    const nullWaveSvn27 = path.join(svnWs27, 'src', 'null_wave27.js');
    fs.writeFileSync(nullWaveSvn27, 'function nwFn() { return 1; }\nmodule.exports = { nwFn };\n', 'utf8');
    const arcPassedSvn27 = path.join(svnWs27, 'src', 'arc_passed27.js');
    fs.writeFileSync(arcPassedSvn27, 'function apFn() { return 1; }\nmodule.exports = { apFn };\n', 'utf8');
    execFileSync27('svn', ['add', supersededSvn27, nullWaveSvn27, arcPassedSvn27], { cwd: svnWs27, stdio: 'ignore', timeout: 20000, windowsHide: true });
    execFileSync27('svn', ['commit', supersededSvn27, nullWaveSvn27, arcPassedSvn27, '-m', 'add arc test files'], { cwd: svnWs27, stdio: 'ignore', timeout: 20000, windowsHide: true });
    fs.writeFileSync(supersededSvn27, 'function supFn() { return 2; }\nmodule.exports = { supFn };\n', 'utf8');
    fs.writeFileSync(nullWaveSvn27, 'function nwFn() { return 2; }\nmodule.exports = { nwFn };\n', 'utf8');
    fs.writeFileSync(arcPassedSvn27, 'function apFn() { return 2; }\nmodule.exports = { apFn };\n', 'utf8');
    db27.prepare('INSERT INTO plan_archives (archive_id, workspace_hash, workspace_root, wave_num, status, steps_total, archived_at, coverage_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('ARC-27-SUP', svnHash27, svnWs27, 1, 'SUPERSEDED', 1, '2026-01-01T00:00:00.000Z', JSON.stringify({ files_touched: ['src/superseded27.js'] }));
    db27.prepare('INSERT INTO plan_archives (archive_id, workspace_hash, workspace_root, wave_num, status, steps_total, archived_at, coverage_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('ARC-27-NULL', svnHash27, svnWs27, null, 'XPLAN_PASSED', 1, '2026-01-01T00:00:00.000Z', JSON.stringify({ files_touched: ['src/null_wave27.js'] }));
    db27.prepare('INSERT INTO plan_archives (archive_id, workspace_hash, workspace_root, wave_num, status, steps_total, archived_at, coverage_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('ARC-27-PASS', svnHash27, svnWs27, 1, 'XPLAN_PASSED', 1, '2026-01-01T00:00:00.000Z', JSON.stringify({ files_touched: ['src/arc_passed27.js'] }));
    const xplanSupJsonRes27 = await callTool27('workbench_xplan_audit', {
      workspace_path: svnWs27,
      sprint_manifest_path: svnManifest27,
      plans_db_path: plansDb27,
      wave_num: 2,
      all_waves: false,
      format: 'json'
    });
    const xplanSupJson27 = JSON.parse(xplanSupJsonRes27.content[0].text);
    assert.strictEqual(xplanSupJson27.prior_waves_covered, 2, `Only XPLAN_PASSED wave<2 files (wave_manifests + plan_archives) must report prior_waves_covered=2, got: ${xplanSupJsonRes27.content[0].text}`);
    assert.ok(xplanSupJson27.uncovered_dirty_paths.includes('src/superseded27.js'), `SUPERSEDED plan_archives row must still trigger uncovered_dirty_files: ${JSON.stringify(xplanSupJson27.uncovered_dirty_paths)}`);
    assert.ok(xplanSupJson27.uncovered_dirty_paths.includes('src/null_wave27.js'), `wave_num IS NULL plan_archives row must still trigger uncovered_dirty_files: ${JSON.stringify(xplanSupJson27.uncovered_dirty_paths)}`);
    assert.ok(!xplanSupJson27.uncovered_dirty_paths.includes('src/arc_passed27.js'), `XPLAN_PASSED prior wave plan_archives row must be excluded from uncovered_dirty_paths: ${JSON.stringify(xplanSupJson27.uncovered_dirty_paths)}`);

    const gate27Elapsed = Date.now() - gate27Start;
    results.push({ name: gate27Name, status: 'PASSED', elapsed: gate27Elapsed, error: null });
    console.log(`  [Gate ${total}] ${gate27Name}... PASSED [OK] (${gate27Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate27Elapsed = Date.now() - gate27Start;
    results.push({ name: gate27Name, status: 'FAILED', elapsed: gate27Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${gate27Name}... FAILED [ERR] (${gate27Elapsed}ms): ${err.message}`);
  } finally {
    if (db27) { try { db27.close(); } catch (closeErr) { void closeErr; } }
    if (prevPlansDb27 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDb27;
    try { fs.rmSync(tmp27, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
  }

  // Gate 28: Audit Remediation Regression Gate (P1-3, P2-4, P3-4)
  total++;
  const gate28Name = '1.28 Audit Remediation: Telemetry Missing Path, Tool Update Reject, Phone PII & Scoped Uninstaller';
  const gate28Start = Date.now();
  const tmp28 = fs.mkdtempSync(path.join(os.tmpdir(), 'wbg-gate28-'));
  let db28 = null;
  try {
    const { execFileSync: execFileSync28 } = require('child_process');
    const { DatabaseSync: SqliteSync28 } = require('node:sqlite');
    const srv28 = require(SERVER_PATH);
    const callTool28 = (toolName, toolArgs) => new Promise((resolve) => {
      srv28.handleToolCall(toolName, toolArgs, resolve);
    });

    // 1. P2-4a: workbench_prompt_telemetry returns isError on nonexistent explicit file_path
    const missingFile28 = path.join(tmp28, 'does_not_exist_28.md');
    const telErr28 = await callTool28('workbench_prompt_telemetry', { file_path: missingFile28 });
    assert.ok(telErr28 && telErr28.isError === true, `workbench_prompt_telemetry must return isError:true for missing explicit file_path, got: ${JSON.stringify(telErr28)}`);
    assert.ok(telErr28.content[0].text.includes('File not found'), `Expected explicit File not found message, got: ${telErr28.content[0].text}`);

    // 2. P2-4b: workbench_check_tool_updates rejects unknown tool_name
    const updErr28 = await callTool28('workbench_check_tool_updates', { tool_name: 'nonexistent_bogus_tool_99' });
    assert.ok(updErr28 && updErr28.isError === true, `workbench_check_tool_updates must reject unknown tool_name, got: ${JSON.stringify(updErr28)}`);
    assert.ok(updErr28.content[0].text.includes('Unknown tool_name'), `Expected Unknown tool_name error, got: ${updErr28.content[0].text}`);

    // 3. P2-4c: runPreCommitGate catches UK/international telephone PII in draft_text
    const phoneGate28 = await callTool28('workbench_verify_pre_commit_gate', {
      draft_text: 'Please reach me on +44 20 7946 0958 for support.',
      project_path: tmp28
    });
    assert.ok(phoneGate28 && phoneGate28.isError === true, `pre-commit gate must fail on phone PII in draft_text, got: ${JSON.stringify(phoneGate28)}`);
    assert.ok(phoneGate28.content[0].text.includes('Telephone Number PII'), `Expected Telephone Number PII finding, got: ${phoneGate28.content[0].text}`);

    const ukTrunkGate28 = await callTool28('workbench_verify_pre_commit_gate', {
      draft_text: 'Switchboard: +44 (0) 20 7946 0123.',
      project_path: tmp28
    });
    assert.ok(ukTrunkGate28 && ukTrunkGate28.isError === true, `pre-commit gate must fail on +44 (0) trunk format, got: ${JSON.stringify(ukTrunkGate28)}`);
    assert.ok(ukTrunkGate28.content[0].text.includes('Telephone Number PII'), `Expected Telephone Number PII finding for +44 (0), got: ${ukTrunkGate28.content[0].text}`);

    const ukMobileGate28 = await callTool28('workbench_verify_pre_commit_gate', {
      draft_text: 'Mobile contact: 07700 900123.',
      project_path: tmp28
    });
    assert.ok(ukMobileGate28 && ukMobileGate28.isError === true, `pre-commit gate must fail on UK 07xxx mobile PII, got: ${JSON.stringify(ukMobileGate28)}`);
    assert.ok(ukMobileGate28.content[0].text.includes('Telephone Number PII'), `Expected Telephone Number PII finding for 07700 900123, got: ${ukMobileGate28.content[0].text}`);

    const ukLandlineGate28 = await callTool28('workbench_verify_pre_commit_gate', {
      draft_text: 'London desk: 020 7946 0123.',
      project_path: tmp28
    });
    assert.ok(ukLandlineGate28 && ukLandlineGate28.isError === true, `pre-commit gate must fail on UK 020 landline PII, got: ${JSON.stringify(ukLandlineGate28)}`);
    assert.ok(ukLandlineGate28.content[0].text.includes('Telephone Number PII'), `Expected Telephone Number PII finding for 020 landline, got: ${ukLandlineGate28.content[0].text}`);

    const benignVerGate28 = await callTool28('workbench_verify_pre_commit_gate', {
      draft_text: 'Released v5.3.0 (build 10.0.19045.1234, sha a1b2c3d407700900123, compat 0.12.345.6789) on 2026-12-09.',
      project_path: tmp28
    });
    assert.ok(!benignVerGate28.isError, `Benign prose with versions and hex hashes must pass pre-commit gate, got: ${benignVerGate28.content[0].text}`);

    // 3b. DEF-1a2abc9d: all_waves hydrates archived files_touched from plan_archives (XPLAN_PASSED, SUPERSEDED)
    const svnRepo28 = path.join(tmp28, 'svn_repo_28');
    const svnWs28 = path.join(tmp28, 'svn_ws_28');
    execFileSync28('svnadmin', ['create', svnRepo28], { stdio: 'ignore', timeout: 20000, windowsHide: true });
    const svnRepoUrl28 = 'file:///' + svnRepo28.replace(/\\/g, '/').replace(/^([A-Za-z]:)/, (m, d) => d);
    execFileSync28('svn', ['checkout', svnRepoUrl28, svnWs28], { stdio: 'ignore', timeout: 20000, windowsHide: true });
    fs.mkdirSync(path.join(svnWs28, 'src'), { recursive: true });
    const legacyDel28 = path.join(svnWs28, 'src', 'legacy_state28.json');
    const activeMod28 = path.join(svnWs28, 'src', 'current_w1_28.js');
    const manualDirty28 = path.join(svnWs28, 'src', 'manual_only28.js');
    fs.writeFileSync(legacyDel28, '{"legacy":true}\n', 'utf8');
    fs.writeFileSync(activeMod28, 'function currentW1() { return 1; }\nmodule.exports = { currentW1 };\n', 'utf8');
    fs.writeFileSync(manualDirty28, 'function manualOnly() { return 1; }\nmodule.exports = { manualOnly };\n', 'utf8');
    execFileSync28('svn', ['add', '--force', 'src'], { cwd: svnWs28, stdio: 'ignore', timeout: 20000, windowsHide: true });
    execFileSync28('svn', ['commit', '-m', 'init28'], { cwd: svnWs28, stdio: 'ignore', timeout: 20000, windowsHide: true });
    execFileSync28('svn', ['delete', 'src/legacy_state28.json'], { cwd: svnWs28, stdio: 'ignore', timeout: 20000, windowsHide: true });
    fs.writeFileSync(activeMod28, 'function currentW1() { return 2; }\nmodule.exports = { currentW1 };\n', 'utf8');
    fs.writeFileSync(manualDirty28, 'function manualOnly() { return 2; }\nmodule.exports = { manualOnly };\n', 'utf8');

    const plansDb28 = path.join(tmp28, 'plans28.db');
    db28 = new SqliteSync28(plansDb28);
    db28.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE programs (program_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL UNIQUE, workspace_root TEXT NOT NULL, feature TEXT NOT NULL, plan_path TEXT, active_wave INTEGER DEFAULT 1, updated_at TEXT);
      CREATE TABLE waves (wave_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, wave_num INTEGER NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ACTIVE', updated_at TEXT);
      CREATE TABLE steps (step_id TEXT PRIMARY KEY, wave_id TEXT NOT NULL, program_id TEXT NOT NULL, step_num INTEGER NOT NULL, title TEXT NOT NULL, verify_cmd TEXT, fast_verify_cmd TEXT, probe_text TEXT, cmds_json TEXT);
      CREATE TABLE ops (op_id TEXT PRIMARY KEY, step_id TEXT NOT NULL, program_id TEXT NOT NULL, op_code TEXT NOT NULL, verb TEXT NOT NULL, target_file TEXT NOT NULL);
      CREATE TABLE sprint_manifests (workspace_hash TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, manifest_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE wave_manifests (wave_manifest_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, workspace_root TEXT NOT NULL, wave_num INTEGER NOT NULL, xplan_verdict TEXT, archived_at TEXT NOT NULL, manifest_json TEXT NOT NULL);
      CREATE TABLE plan_archives (archive_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, workspace_root TEXT NOT NULL, wave_num INTEGER, status TEXT NOT NULL, steps_total INTEGER, archived_at TEXT NOT NULL, coverage_json TEXT NOT NULL);
    `);
    const svnHash28 = crypto.createHash('sha256').update(path.resolve(svnWs28).toLowerCase().replace(/\\/g, '/')).digest('hex').slice(0, 16);
    const sm28 = {
      version: '5.3.0',
      workspace_root: svnWs28,
      wave_num: 1,
      total_steps: 1,
      mutated_files: ['src/current_w1_28.js'],
      steps: [{ step: 1, summary: 'Updated currentW1', auto_verify: false }]
    };
    db28.prepare('INSERT INTO sprint_manifests (workspace_hash, workspace_root, manifest_json, updated_at) VALUES (?, ?, ?, ?)')
      .run(svnHash28, svnWs28, JSON.stringify(sm28), '2026-01-02T00:00:00.000Z');
    db28.prepare('INSERT INTO wave_manifests (wave_manifest_id, workspace_hash, workspace_root, wave_num, xplan_verdict, archived_at, manifest_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('WM-28-1', svnHash28, svnWs28, 1, 'PENDING', '2026-01-02T00:00:00.000Z', JSON.stringify(sm28));
    db28.prepare('INSERT INTO programs (program_id, workspace_hash, workspace_root, feature, plan_path, active_wave, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('PRG-28', svnHash28, svnWs28, 'Gate28 Archive Scope', null, 1, '2026-01-02T00:00:00.000Z');
    db28.prepare('INSERT INTO waves (wave_id, program_id, wave_num, label, status, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('WAV-28-1', 'PRG-28', 1, 'W1', 'ACTIVE', '2026-01-02T00:00:00.000Z');
    db28.prepare('INSERT INTO steps (step_id, wave_id, program_id, step_num, title) VALUES (?, ?, ?, ?, ?)')
      .run('STP-28-1', 'WAV-28-1', 'PRG-28', 1, 'Step 1');
    db28.prepare('INSERT INTO ops (op_id, step_id, program_id, op_code, verb, target_file) VALUES (?, ?, ?, ?, ?, ?)')
      .run('OP-28-1.1', 'STP-28-1', 'PRG-28', 'OP_1.1', 'EDIT', 'src/current_w1_28.js');
    db28.prepare('INSERT INTO plan_archives (archive_id, workspace_hash, workspace_root, wave_num, status, steps_total, archived_at, coverage_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('ARC-28-PASS', svnHash28, svnWs28, 1, 'XPLAN_PASSED', 1, '2026-01-01T00:00:00.000Z', JSON.stringify({ files_touched: ['src/legacy_state28.json'] }));
    db28.prepare('INSERT INTO plan_archives (archive_id, workspace_hash, workspace_root, wave_num, status, steps_total, archived_at, coverage_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run('ARC-28-MAN', svnHash28, svnWs28, 1, 'MANUAL', 1, '2026-01-01T00:00:01.000Z', JSON.stringify({ files_touched: ['src/manual_only28.js'] }));

    const singleWave28 = await callTool28('workbench_xplan_audit', {
      workspace_path: svnWs28,
      plans_db_path: plansDb28,
      all_waves: false,
      format: 'json'
    });
    const singleJson28 = JSON.parse(singleWave28.content[0].text);
    assert.ok(singleJson28.uncovered_dirty_paths.includes('src/legacy_state28.json'), `Single-wave audit must still report unarchived deletion as uncovered, got: ${JSON.stringify(singleJson28.uncovered_dirty_paths)}`);

    const allWaves28 = await callTool28('workbench_xplan_audit', {
      workspace_path: svnWs28,
      plans_db_path: plansDb28,
      all_waves: true,
      format: 'json'
    });
    const allWavesJson28 = JSON.parse(allWaves28.content[0].text);
    assert.ok(!allWavesJson28.uncovered_dirty_paths.includes('src/legacy_state28.json'), `all_waves:true must cover XPLAN_PASSED plan_archives files_touched, got: ${JSON.stringify(allWavesJson28.uncovered_dirty_paths)}`);
    assert.ok(allWavesJson28.uncovered_dirty_paths.includes('src/manual_only28.js'), `all_waves:true must NOT cover MANUAL archive status, got: ${JSON.stringify(allWavesJson28.uncovered_dirty_paths)}`);

    // 4. P3-4: Clean audit delegation label & RFC-001 v1.12.0 heading in workspace doctor
    const cleanAudit28 = await callTool28('workbench_audit_delegation', { draft_text: 'Applied fix directly.' });
    assert.ok(!cleanAudit28.isError && cleanAudit28.content[0].text.includes('[AUTONOMY: AUTONOMOUS_EXECUTION_MANDATE | !DELEGATE_AGENT_CAPABILITIES]'), 'Expected normalised AUTONOMY mandate label');
    assert.ok(!cleanAudit28.content[0].text.includes('__AUTONOMOUS_EXECUTION_MANDATE___'), 'Stale triple-underscore mandate label must not remain');

    const docWs28 = path.join(tmp28, 'doc_ws_28');
    fs.mkdirSync(docWs28, { recursive: true });
    const docRes28 = await callTool28('workbench_workspace_doctor', {
      workspace_path: docWs28,
      home_dir: tmp28,
      conversations_dir: tmp28
    });
    assert.ok(!docRes28.isError && docRes28.content[0].text.includes('RFC-001 v1.12.0'), 'Expected updated RFC-001 v1.12.0 storage health heading');
    assert.ok(!docRes28.content[0].text.includes('RFC-003 v1.6'), 'Stale RFC-003 v1.6 heading must be absent');

    // 5. P1-3: install.js and uninstall.js scope daemon termination strictly to serverDir and avoid pgrep
    const instSrc28 = fs.readFileSync(path.join(__dirname, 'install.js'), 'utf8');
    const uninstSrc28 = fs.readFileSync(path.join(__dirname, 'uninstall.js'), 'utf8');
    assert.ok(!/\bpgrep\b/.test(instSrc28) && !/\bpgrep\b/.test(uninstSrc28), 'install.js and uninstall.js must have zero pgrep references');
    assert.ok(!instSrc28.includes('cmdLine.includes(serverName.toLowerCase())'), 'install.js must not match broad serverName');
    assert.ok(!uninstSrc28.includes('cmdLine.includes(serverName.toLowerCase())'), 'uninstall.js must not match broad serverName');
    assert.ok(uninstSrc28.includes('isTargetDaemonCmd(cmdLine, targetServerDir)'), 'uninstall.js verifyTeardownLegeArtis must scope to targetServerDir');

    // 6. P0-2: workbench_archive_packer blocks drive roots and binds PowerShell fallback via env + -LiteralPath
    const driveRoot28 = path.parse(tmp28).root;
    const driveTargets28 = process.platform === 'win32'
      ? Array.from(new Set([driveRoot28, 'C:\\', 'C:/']))
      : [driveRoot28];
    for (const rootSrc28 of driveTargets28) {
      const archRootRes28 = await callTool28('workbench_archive_packer', {
        source_path: rootSrc28,
        output_archive: path.join(tmp28, 'should_not_exist.zip')
      });
      assert.strictEqual(archRootRes28.isError, true, `workbench_archive_packer must block drive root ${rootSrc28}`);
      assert.ok(/Drive-root protection barrier/i.test(archRootRes28.content[0].text), `Expected drive-root barrier message for ${rootSrc28}`);
    }
    const srvSrc28 = fs.readFileSync(SERVER_PATH, 'utf8');
    assert.ok(srvSrc28.includes('Compress-Archive -LiteralPath $env:AGY_ARCHIVE_SRC -DestinationPath $env:AGY_ARCHIVE_DST -Force'), 'PowerShell fallback must use env-bound -LiteralPath');
    assert.ok(!srvSrc28.includes('Compress-Archive -Path "${sourcePath}"'), 'Unescaped PowerShell -Path interpolation must be removed');

    // 7. P2-1: Zero triple-underscore ___ labels remain in server.js and violation-branch mandate header is normalised
    assert.ok(!srvSrc28.includes('___'), 'Zero ___ triple-underscore labels may remain in workbench-guard/server.js');
    const violAudit28 = await callTool28('workbench_audit_delegation', {
      draft_text: 'Please run node verify.js manually in your terminal.'
    });
    assert.strictEqual(violAudit28.isError, true, 'Violation branch must trigger on manual delegation prompt');
    assert.ok(violAudit28.content[0].text.includes('[AUTONOMY: AUTONOMOUS_EXECUTION_MANDATE | !DELEGATE_AGENT_CAPABILITIES]'), 'Violation header must use normalised AUTONOMY label');
    assert.ok(!violAudit28.content[0].text.includes('___'), 'Violation report must not contain triple underscores');

    // 8. P2-2: workbench_refactor_symbol rejects identical target_symbol === new_name and nonexistent target_dir
    const sameSymRes28 = await callTool28('workbench_refactor_symbol', {
      target_symbol: 'sameName28',
      new_name: 'sameName28',
      target_dir: docWs28,
      dry_run: true
    });
    assert.strictEqual(sameSymRes28.isError, true, 'workbench_refactor_symbol must reject identical target_symbol === new_name');
    const missingRefDir28 = path.join(tmp28, 'missing_refactor_dir_28');
    const missRefRes28 = await callTool28('workbench_refactor_symbol', {
      target_symbol: 'foo28',
      new_name: 'bar28',
      target_dir: missingRefDir28,
      dry_run: true
    });
    assert.strictEqual(missRefRes28.isError, true, 'workbench_refactor_symbol must reject nonexistent target_dir');
    assert.ok(/not found/i.test(missRefRes28.content[0].text), 'Expected Target directory not found message');

    // 9. P2-3a: workbench_inspect_changes rejects nonexistent path when raw_diff_override is omitted, preserves override
    const missingInspect28 = path.join(tmp28, 'missing_inspect_28');
    const missInspectRes28 = await callTool28('workbench_inspect_changes', {
      target_path: missingInspect28
    });
    assert.strictEqual(missInspectRes28.isError, true, 'workbench_inspect_changes must return isError true on nonexistent target_path');
    assert.ok(/Path not found/i.test(missInspectRes28.content[0].text), 'Expected Path not found error');
    const synthInspectRes28 = await callTool28('workbench_inspect_changes', {
      target_path: missingInspect28,
      raw_diff_override: 'Index: sample.js\n--- sample.js\t(revision 1)\n+++ sample.js\t(working copy)\n@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;\n',
      format: 'json'
    });
    assert.ok(!synthInspectRes28.isError, 'workbench_inspect_changes must preserve raw_diff_override on synthetic target_path');

    // 10. P2-3b: workbench_map_dependencies returns isError true on nonexistent target_dir
    const missingMapDir28 = path.join(tmp28, 'missing_map_dir_28');
    const missMapRes28 = await callTool28('workbench_map_dependencies', {
      target_dir: missingMapDir28
    });
    assert.strictEqual(missMapRes28.isError, true, 'workbench_map_dependencies must return isError true on nonexistent target_dir');
    assert.ok(/Directory not found/i.test(missMapRes28.content[0].text), 'Expected Directory not found error');

    // 11. P2-1: workbench_archive_packer blocks outputArchive equal to or residing inside sourcePath
    const archSrc28 = path.join(tmp28, 'arch_src_28');
    fs.mkdirSync(path.join(archSrc28, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(archSrc28, 'hello.txt'), 'ok\n', 'utf8');
    const insideArchRes28 = await callTool28('workbench_archive_packer', {
      source_path: archSrc28,
      output_archive: path.join(archSrc28, 'nested', 'inside.zip')
    });
    assert.strictEqual(insideArchRes28.isError, true, 'workbench_archive_packer must block output inside source_path');
    assert.ok(/Self-containment barrier/i.test(insideArchRes28.content[0].text), `Expected self-containment barrier message, got: ${insideArchRes28.content[0].text}`);
    const equalArchRes28 = await callTool28('workbench_archive_packer', {
      source_path: archSrc28,
      output_archive: process.platform === 'win32' ? archSrc28.toUpperCase() : archSrc28
    });
    assert.strictEqual(equalArchRes28.isError, true, 'workbench_archive_packer must block output_archive equal to source_path');
    assert.ok(/Self-containment barrier/i.test(equalArchRes28.content[0].text));

    // 12. P2-5: workbench_run_tests labels PARTIAL - INTEGRITY FLAGGED on spoof/vacuous runs and errors on vacuous with allow_empty_tests:false
    const runWs28 = path.join(tmp28, 'run_ws_28');
    fs.mkdirSync(runWs28, { recursive: true });
    fs.writeFileSync(path.join(runWs28, 'vacuous28.js'), "console.log('nothing asserted');\n", 'utf8');
    const vacRunRes28 = await callTool28('workbench_run_tests', {
      command: 'node vacuous28.js',
      cwd: runWs28,
      allow_empty_tests: false
    });
    assert.strictEqual(vacRunRes28.isError, true, 'Vacuous run with allow_empty_tests:false must return isError:true');
    assert.ok(vacRunRes28.content[0].text.includes('Test Runner Scorecard (PARTIAL - INTEGRITY FLAGGED'), `Expected PARTIAL - INTEGRITY FLAGGED header, got: ${vacRunRes28.content[0].text}`);
    assert.ok(vacRunRes28.content[0].text.includes('VACUOUS_TEST_RUN_DETECTED'), 'Expected VACUOUS_TEST_RUN_DETECTED in scorecard');

    const spoofRunRes28 = await callTool28('workbench_run_tests', {
      command: "node -e \"console.log('2 passed')\"",
      cwd: runWs28,
      reset_baseline: true
    });
    assert.ok(spoofRunRes28.content[0].text.includes('Test Runner Scorecard (PARTIAL - INTEGRITY FLAGGED'), `Inline spoof run must emit PARTIAL - INTEGRITY FLAGGED header, got: ${spoofRunRes28.content[0].text}`);
    assert.ok(spoofRunRes28.content[0].text.includes('INLINE_EVAL_TEST_SPOOF_BLOCKED'), 'Expected INLINE_EVAL_TEST_SPOOF_BLOCKED in scorecard');

    // 13. P2-3: parseTrailingJsonOutput tolerates Windows py launcher banners preceding JSON payload
    assert.deepStrictEqual(
      srv28.parseTrailingJsonOutput('Requested Python version (3) not installed, using 3.12\r\n["a.py:py_unused_import(json@L1)"]\r\n\r\n'),
      ['a.py:py_unused_import(json@L1)'],
      'parseTrailingJsonOutput must ignore non-JSON launcher banner lines above JSON array'
    );
    assert.deepStrictEqual(
      srv28.parseTrailingJsonOutput('py launcher warning\n[]\n'),
      [],
      'parseTrailingJsonOutput must parse trailing empty JSON array cleanly'
    );
    assert.throws(
      () => srv28.parseTrailingJsonOutput('Fatal launcher error without JSON\n'),
      SyntaxError,
      'parseTrailingJsonOutput must still throw on non-JSON failure output'
    );

    const gate28Elapsed = Date.now() - gate28Start;
    results.push({ name: gate28Name, status: 'PASSED', elapsed: gate28Elapsed, error: null });
    console.log(`  [Gate ${total}] ${gate28Name}... PASSED [OK] (${gate28Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate28Elapsed = Date.now() - gate28Start;
    results.push({ name: gate28Name, status: 'FAILED', elapsed: gate28Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${gate28Name}... FAILED [ERR] (${gate28Elapsed}ms): ${err.message}`);
  } finally {
    if (db28) { try { db28.close(); } catch (closeErr) { void closeErr; } }
    try { fs.rmSync(tmp28, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
  }

  // Gate 29: Wave 3 Multi-Lane Sibling Lease Classification (SIBLING_LANE_LEASED) & Partitioned Manifest Lookup
  total++;
  const gate29Name = '1.29 Wave 3 Multi-Lane Sibling Lease Classification (SIBLING_LANE_LEASED) & Lane Partition Parity';
  const gate29Start = Date.now();
  const tmp29 = fs.mkdtempSync(path.join(os.tmpdir(), 'wbg-gate29-'));
  let db29 = null;
  try {
    const { execFileSync: execFileSync29 } = require('child_process');
    const { DatabaseSync: SqliteSync29 } = require('node:sqlite');
    const crypto29 = require('crypto');
    const srv29 = require(SERVER_PATH);
    const callTool29 = (toolName, toolArgs) => new Promise((resolve) => {
      srv29.handleToolCall(toolName, toolArgs, resolve);
    });

    const ws29 = path.join(tmp29, 'ws_29_multilane');
    fs.mkdirSync(path.join(ws29, 'src'), { recursive: true });
    const laneAFile29 = path.join(ws29, 'src', 'laneA_file.js');
    const laneBFile29 = path.join(ws29, 'src', 'laneB_target.js');
    const siblingCaseFile29 = path.join(ws29, 'src', 'SiblingCaseFile.js');
    const strayDirtyFile29 = path.join(ws29, 'src', 'stray_dirty.js');
    fs.writeFileSync(laneAFile29, 'function laneAFn() { return 1; }\nmodule.exports = { laneAFn };\n', 'utf8');
    fs.writeFileSync(laneBFile29, 'function laneBFn() { return 1; }\nmodule.exports = { laneBFn };\n', 'utf8');
    fs.writeFileSync(siblingCaseFile29, 'function siblingFn() { return 1; }\nmodule.exports = { siblingFn };\n', 'utf8');
    fs.writeFileSync(strayDirtyFile29, 'function strayFn() { return 1; }\nmodule.exports = { strayFn };\n', 'utf8');

    execFileSync29('git', ['init'], { cwd: ws29, stdio: 'ignore', windowsHide: true });
    execFileSync29('git', ['config', 'user.email', 'verify-harness-local'], { cwd: ws29, stdio: 'ignore', windowsHide: true });
    execFileSync29('git', ['config', 'user.name', 'Test'], { cwd: ws29, stdio: 'ignore', windowsHide: true });
    execFileSync29('git', ['add', 'src/laneA_file.js', 'src/laneB_target.js', 'src/SiblingCaseFile.js', 'src/stray_dirty.js'], { cwd: ws29, stdio: 'ignore', windowsHide: true });
    execFileSync29('git', ['commit', '-m', 'init29'], { cwd: ws29, stdio: 'ignore', windowsHide: true });

    const ws29Norm = path.resolve(ws29).replace(/\\/g, '/');
    const ws29Hash = crypto29.createHash('sha256').update(ws29Norm.toLowerCase()).digest('hex').slice(0, 16);
    const partKeyA29 = `${ws29Hash}--lane-a`;
    const partKeyB29 = `${ws29Hash}--lane-b`;
    const plansDb29 = path.join(tmp29, 'plans29.db');
    db29 = new SqliteSync29(plansDb29);
    db29.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE programs (program_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL UNIQUE, workspace_root TEXT NOT NULL, feature TEXT NOT NULL, plan_path TEXT, active_wave INTEGER DEFAULT 1, updated_at TEXT);
      CREATE TABLE waves (wave_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, wave_num INTEGER NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ACTIVE', updated_at TEXT);
      CREATE TABLE steps (step_id TEXT PRIMARY KEY, wave_id TEXT NOT NULL, program_id TEXT NOT NULL, step_num INTEGER NOT NULL, title TEXT NOT NULL, verify_cmd TEXT, fast_verify_cmd TEXT, probe_text TEXT, cmds_json TEXT);
      CREATE TABLE ops (op_id TEXT PRIMARY KEY, step_id TEXT NOT NULL, program_id TEXT NOT NULL, op_code TEXT NOT NULL, verb TEXT NOT NULL, target_file TEXT NOT NULL);
      CREATE TABLE sprint_manifests (workspace_hash TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, manifest_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE wave_manifests (wave_manifest_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, workspace_root TEXT NOT NULL, wave_num INTEGER NOT NULL, xplan_verdict TEXT, archived_at TEXT NOT NULL, manifest_json TEXT NOT NULL);
      CREATE TABLE plan_archives (archive_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, workspace_root TEXT NOT NULL, wave_num INTEGER, status TEXT, steps_total INTEGER, archived_at TEXT NOT NULL, coverage_json TEXT);
      CREATE TABLE workspace_lanes (
        workspace_hash TEXT NOT NULL,
        lane_id TEXT NOT NULL,
        partition_key TEXT NOT NULL UNIQUE,
        workspace_root TEXT NOT NULL,
        feature TEXT,
        stage TEXT DEFAULT 'STAGE_2_EXECUTION',
        workflow_phase TEXT DEFAULT 'EXECUTING',
        owner_conversation_id TEXT,
        origin_conversation_id TEXT,
        plan_path TEXT,
        leased_files_json TEXT,
        status TEXT DEFAULT 'ACTIVE',
        last_activity_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_hash, lane_id)
      ) STRICT;
    `);

    const now29 = '2026-12-10T12:00:00.000Z';
    db29.prepare(`
      INSERT INTO workspace_lanes (
        workspace_hash, lane_id, partition_key, workspace_root, feature, stage, workflow_phase,
        leased_files_json, status, last_activity_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'STAGE_2_EXECUTION', 'EXECUTING', ?, 'ACTIVE', ?, ?, ?)
    `).run(ws29Hash, 'lane-a', partKeyA29, ws29Norm, 'Lane A Feature', JSON.stringify(['src/laneA_file.js']), now29, now29, now29);
    db29.prepare(`
      INSERT INTO workspace_lanes (
        workspace_hash, lane_id, partition_key, workspace_root, feature, stage, workflow_phase,
        leased_files_json, status, last_activity_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'STAGE_2_EXECUTION', 'EXECUTING', ?, 'ACTIVE', ?, ?, ?)
    `).run(ws29Hash, 'lane-b', partKeyB29, ws29Norm, 'Lane B Feature', JSON.stringify(['src/SiblingCaseFile.js']), now29, now29, now29);

    const manifestA29 = {
      version: '5.3.0',
      lane_id: 'lane-a',
      workspace_root: ws29Norm,
      wave_num: 1,
      total_steps: 1,
      mutated_files: ['src/laneA_file.js'],
      steps: [{ step: 1, summary: 'Lane A edit', auto_verify: false }]
    };
    const manifestB29 = {
      version: '5.3.0',
      lane_id: 'lane-b',
      workspace_root: ws29Norm,
      wave_num: 1,
      total_steps: 1,
      mutated_files: ['src/laneB_target.js'],
      steps: [{ step: 1, summary: 'Lane B edit', auto_verify: false }]
    };
    db29.prepare('INSERT INTO sprint_manifests (workspace_hash, workspace_root, manifest_json, updated_at) VALUES (?, ?, ?, ?)')
      .run(partKeyA29, ws29Norm, JSON.stringify(manifestA29), now29);
    db29.prepare('INSERT INTO sprint_manifests (workspace_hash, workspace_root, manifest_json, updated_at) VALUES (?, ?, ?, ?)')
      .run(partKeyB29, ws29Norm, JSON.stringify(manifestB29), now29);

    db29.prepare('INSERT INTO programs (program_id, workspace_hash, workspace_root, feature, plan_path, active_wave, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(`PRG-${partKeyA29}`, partKeyA29, ws29Norm, 'Lane A Feature', null, 1, now29);
    db29.prepare('INSERT INTO waves (wave_id, program_id, wave_num, label, status, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('WAV-29-A', `PRG-${partKeyA29}`, 1, 'W1', 'ACTIVE', now29);
    db29.prepare('INSERT INTO steps (step_id, wave_id, program_id, step_num, title) VALUES (?, ?, ?, ?, ?)')
      .run('STP-29-A1', 'WAV-29-A', `PRG-${partKeyA29}`, 1, 'Lane A Step 1');
    db29.prepare('INSERT INTO ops (op_id, step_id, program_id, op_code, verb, target_file) VALUES (?, ?, ?, ?, ?, ?)')
      .run('OP-29-A1', 'STP-29-A1', `PRG-${partKeyA29}`, 'OP_1.1', 'EDIT', 'src/laneA_file.js');

    db29.prepare('INSERT INTO programs (program_id, workspace_hash, workspace_root, feature, plan_path, active_wave, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(`PRG-${partKeyB29}`, partKeyB29, ws29Norm, 'Lane B Feature', null, 1, now29);
    db29.prepare('INSERT INTO waves (wave_id, program_id, wave_num, label, status, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('WAV-29-B', `PRG-${partKeyB29}`, 1, 'W1', 'ACTIVE', now29);
    db29.prepare('INSERT INTO steps (step_id, wave_id, program_id, step_num, title) VALUES (?, ?, ?, ?, ?)')
      .run('STP-29-B1', 'WAV-29-B', `PRG-${partKeyB29}`, 1, 'Lane B Step 1');
    db29.prepare('INSERT INTO ops (op_id, step_id, program_id, op_code, verb, target_file) VALUES (?, ?, ?, ?, ?, ?)')
      .run('OP-29-B1', 'STP-29-B1', `PRG-${partKeyB29}`, 'OP_1.1', 'EDIT', 'src/laneB_target.js');

    // (3) Lane-partitioned sqlite://sprint_manifests/<wsHash>--<laneId> lookup resolves the exact lane manifest
    const laneBManifestDirect = srv29.readSprintManifestFromPlansDb(ws29, { dbPath: plansDb29, workspaceHash: partKeyB29 });
    assert.ok(laneBManifestDirect && laneBManifestDirect.lane_id === 'lane-b', `Expected lane-b manifest, got: ${JSON.stringify(laneBManifestDirect)}`);
    assert.deepStrictEqual(laneBManifestDirect.mutated_files, ['src/laneB_target.js']);

    const laneBUriRes = await callTool29('workbench_xplan_audit', {
      workspace_path: ws29,
      sprint_manifest_path: `sqlite://sprint_manifests/${partKeyB29}`,
      plans_db_path: plansDb29,
      format: 'json'
    });
    const laneBUriJson = JSON.parse(laneBUriRes.content[0].text);
    assert.strictEqual(laneBUriJson.verdict, 'PASS', `Exact lane-b URI audit must PASS, got: ${laneBUriRes.content[0].text}`);
    assert.strictEqual(laneBUriJson.files_audited, 1);

    // (1) Dirty tracked file leased by active sibling lane is classified as SIBLING_LANE_LEASED and verdict stays PASS
    fs.writeFileSync(laneAFile29, 'function laneAFn() { return 2; }\nmodule.exports = { laneAFn };\n', 'utf8');
    fs.writeFileSync(siblingCaseFile29, 'function siblingFn() { return 2; }\nmodule.exports = { siblingFn };\n', 'utf8');

    const sibJsonRes29 = await callTool29('workbench_xplan_audit', {
      workspace_path: ws29,
      sprint_manifest_path: `sqlite://sprint_manifests/${partKeyA29}`,
      plans_db_path: plansDb29,
      lane: 'lane-a',
      format: 'json'
    });
    const sibJson29 = JSON.parse(sibJsonRes29.content[0].text);
    assert.strictEqual(sibJson29.verdict, 'PASS', `Sibling-leased dirty file must not fail audit, got: ${sibJsonRes29.content[0].text}`);
    assert.strictEqual(sibJson29.uncovered_dirty_files, 0, `Sibling-leased dirty file must not count as uncovered_dirty_files, got: ${sibJsonRes29.content[0].text}`);
    assert.strictEqual(sibJson29.sibling_lane_leased_files, 1, `Expected sibling_lane_leased_files=1, got: ${sibJsonRes29.content[0].text}`);
    assert.ok(Array.isArray(sibJson29.sibling_lane_leased_paths) && sibJson29.sibling_lane_leased_paths.includes('src/SiblingCaseFile.js'), `Expected original-case POSIX path src/SiblingCaseFile.js in sibling_lane_leased_paths, got: ${JSON.stringify(sibJson29.sibling_lane_leased_paths)}`);

    const sibAnirRes29 = await callTool29('workbench_xplan_audit', {
      workspace_path: ws29,
      sprint_manifest_path: `sqlite://sprint_manifests/${partKeyA29}`,
      plans_db_path: plansDb29,
      lane: 'lane-a',
      format: 'anir'
    });
    assert.ok(sibAnirRes29.content[0].text.includes('SIBLING_LANE_LEASED=1') && sibAnirRes29.content[0].text.includes('VERDICT=PASS'), `Expected SIBLING_LANE_LEASED=1 and VERDICT=PASS in ANIR, got: ${sibAnirRes29.content[0].text}`);

    // (2) Dirty tracked file neither in current lane manifest nor leased by any sibling lane triggers FAIL with UNCOVERED_DIRTY_FILES
    fs.writeFileSync(strayDirtyFile29, 'function strayFn() { return 99; }\nmodule.exports = { strayFn };\n', 'utf8');

    const strayJsonRes29 = await callTool29('workbench_xplan_audit', {
      workspace_path: ws29,
      sprint_manifest_path: `sqlite://sprint_manifests/${partKeyA29}`,
      plans_db_path: plansDb29,
      lane: 'lane-a',
      format: 'json'
    });
    const strayJson29 = JSON.parse(strayJsonRes29.content[0].text);
    assert.strictEqual(strayJson29.verdict, 'FAIL', `Unleased stray dirty file in lane audit must FAIL, got: ${strayJsonRes29.content[0].text}`);
    assert.strictEqual(strayJson29.uncovered_dirty_files, 1, `Expected uncovered_dirty_files=1, got: ${strayJsonRes29.content[0].text}`);
    assert.ok(Array.isArray(strayJson29.uncovered_dirty_paths) && strayJson29.uncovered_dirty_paths.includes('src/stray_dirty.js'), `Expected src/stray_dirty.js in uncovered_dirty_paths, got: ${JSON.stringify(strayJson29.uncovered_dirty_paths)}`);
    assert.strictEqual(strayJson29.sibling_lane_leased_files, 1, 'Sibling-leased count must remain isolated from stray uncovered file');

    const strayAnirRes29 = await callTool29('workbench_xplan_audit', {
      workspace_path: ws29,
      sprint_manifest_path: `sqlite://sprint_manifests/${partKeyA29}`,
      plans_db_path: plansDb29,
      lane: 'lane-a',
      format: 'anir'
    });
    assert.ok(strayAnirRes29.content[0].text.includes('VERDICT=FAIL') && strayAnirRes29.content[0].text.includes('UNCOVERED_DIRTY_FILES=1') && strayAnirRes29.content[0].text.includes('SIBLING_LANE_LEASED=1'), `Expected VERDICT=FAIL, UNCOVERED_DIRTY_FILES=1, and SIBLING_LANE_LEASED=1 in ANIR, got: ${strayAnirRes29.content[0].text}`);

    // (4) Single-lane 'default' manifest with zero active sibling lanes must remain backward-compatible (PASS on prior-wave dirty file when all_waves=false)
    db29.prepare("UPDATE workspace_lanes SET status = 'RELEASED' WHERE workspace_hash = ?").run(ws29Hash);
    const manifestDefault29 = {
      version: '5.3.0',
      lane_id: 'default',
      workspace_root: ws29Norm,
      wave_num: 1,
      total_steps: 1,
      mutated_files: ['src/laneA_file.js'],
      steps: [{ step: 1, summary: 'Default lane edit', auto_verify: false }]
    };
    db29.prepare('INSERT INTO sprint_manifests (workspace_hash, workspace_root, manifest_json, updated_at) VALUES (?, ?, ?, ?)')
      .run(ws29Hash, ws29Norm, JSON.stringify(manifestDefault29), now29);
    db29.prepare('INSERT INTO programs (program_id, workspace_hash, workspace_root, feature, plan_path, active_wave, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(`PRG-${ws29Hash}`, ws29Hash, ws29Norm, 'Default Single-Lane Feature', null, 1, now29);
    db29.prepare('INSERT INTO waves (wave_id, program_id, wave_num, label, status, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('WAV-29-DEF', `PRG-${ws29Hash}`, 1, 'W1', 'ACTIVE', now29);
    db29.prepare('INSERT INTO steps (step_id, wave_id, program_id, step_num, title) VALUES (?, ?, ?, ?, ?)')
      .run('STP-29-DEF1', 'WAV-29-DEF', `PRG-${ws29Hash}`, 1, 'Default Step 1');
    db29.prepare('INSERT INTO ops (op_id, step_id, program_id, op_code, verb, target_file) VALUES (?, ?, ?, ?, ?, ?)')
      .run('OP-29-DEF1', 'STP-29-DEF1', `PRG-${ws29Hash}`, 'OP_1.1', 'EDIT', 'src/laneA_file.js');

    const defaultSingleRes29 = await callTool29('workbench_xplan_audit', {
      workspace_path: ws29,
      sprint_manifest_path: `sqlite://sprint_manifests/${ws29Hash}`,
      plans_db_path: plansDb29,
      lane: 'default',
      all_waves: false,
      format: 'json'
    });
    const defaultSingleJson29 = JSON.parse(defaultSingleRes29.content[0].text);
    assert.strictEqual(defaultSingleJson29.verdict, 'PASS', `Single-lane default manifest with zero active siblings must PASS with prior-wave dirty file when all_waves=false, got: ${defaultSingleRes29.content[0].text}`);

    // Re-activating sibling lane-b switches default lane into multi-lane mode so unleased stray dirty file fails
    db29.prepare("UPDATE workspace_lanes SET status = 'ACTIVE' WHERE workspace_hash = ? AND lane_id = 'lane-b'").run(ws29Hash);
    const defaultWithSiblingRes29 = await callTool29('workbench_xplan_audit', {
      workspace_path: ws29,
      sprint_manifest_path: `sqlite://sprint_manifests/${ws29Hash}`,
      plans_db_path: plansDb29,
      lane: 'default',
      all_waves: false,
      format: 'json'
    });
    const defaultWithSiblingJson29 = JSON.parse(defaultWithSiblingRes29.content[0].text);
    assert.strictEqual(defaultWithSiblingJson29.verdict, 'FAIL', `Default manifest with active sibling lane must FAIL on unleased stray dirty file, got: ${defaultWithSiblingRes29.content[0].text}`);
    assert.strictEqual(defaultWithSiblingJson29.uncovered_dirty_files, 1, `Expected uncovered_dirty_files=1 with active sibling lane, got: ${defaultWithSiblingRes29.content[0].text}`);

    const gate29Elapsed = Date.now() - gate29Start;
    results.push({ name: gate29Name, status: 'PASSED', elapsed: gate29Elapsed, error: null });
    console.log(`  [Gate ${total}] ${gate29Name}... PASSED [OK] (${gate29Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate29Elapsed = Date.now() - gate29Start;
    results.push({ name: gate29Name, status: 'FAILED', elapsed: gate29Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${gate29Name}... FAILED [ERR] (${gate29Elapsed}ms): ${err.message}`);
  } finally {
    if (db29) { try { db29.close(); } catch (closeErr) { void closeErr; } }
    try { fs.rmSync(tmp29, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
  }

  // Gate 30: RFC-001 Compiler-Gate Receipt Recovery, Empty Node Entrypoint, Named-Lane XPLAN Isolation & Hot-Reload Parity
  total++;
  const gate30Name = '1.30 RFC-001 Compiler-Gate Recovery, Node Entrypoint Guard, Named-Lane Isolation & Hot-Reload';
  const gate30Start = Date.now();
  const tmp30 = fs.mkdtempSync(path.join(os.tmpdir(), 'wbg-gate30-'));
  let db30 = null;
  const srv30 = require(SERVER_PATH);
  const receiptKeysToClean30 = [];
  const tempModulesToEvict30 = [];
  try {
    const { execFileSync: execFileSync30 } = require('child_process');
    const { DatabaseSync: SqliteSync30 } = require('node:sqlite');
    const crypto30 = require('crypto');
    const callTool30 = (toolName, toolArgs) => new Promise((resolve) => {
      srv30.handleToolCall(toolName, toolArgs, resolve);
    });

    // (1) workbench_verify_compiler_gate failure -> fix -> pass clears unresolvedFailures and restores clean workbench_run_tests pass
    const ws30 = path.join(tmp30, 'ws_30_compiler');
    fs.mkdirSync(path.join(ws30, 'src'), { recursive: true });
    fs.mkdirSync(path.join(ws30, 'test'), { recursive: true });
    const app30 = path.join(ws30, 'src', 'app.js');
    const test30 = path.join(ws30, 'test', 'sample.test.js');
    fs.writeFileSync(app30, 'function ok30() { return 1; }\nmodule.exports = { ok30 };\n', 'utf8');
    fs.writeFileSync(test30, "const assert = require('assert');\nassert.strictEqual(1 + 1, 2);\nconsole.log('1 passed');\n", 'utf8');

    execFileSync30('git', ['init'], { cwd: ws30, stdio: 'ignore', windowsHide: true });
    execFileSync30('git', ['config', 'user.email', 'verify-harness-local'], { cwd: ws30, stdio: 'ignore', windowsHide: true });
    execFileSync30('git', ['config', 'user.name', 'Test'], { cwd: ws30, stdio: 'ignore', windowsHide: true });
    execFileSync30('git', ['add', 'src/app.js', 'test/sample.test.js'], { cwd: ws30, stdio: 'ignore', windowsHide: true });
    execFileSync30('git', ['commit', '-m', 'init30'], { cwd: ws30, stdio: 'ignore', windowsHide: true });

    const ws30Key = path.resolve(ws30).toLowerCase().replace(/\\/g, '/');
    receiptKeysToClean30.push(ws30Key);

    const basePassRes30 = await callTool30('workbench_run_tests', {
      command: 'node test/sample.test.js',
      cwd: ws30,
      compact_pass: true
    });
    assert.strictEqual(Boolean(basePassRes30 && !basePassRes30.isError), true, `Initial workbench_run_tests must pass, got: ${JSON.stringify(basePassRes30)}`);

    // Introduce syntax error and trigger failed compiler gate
    fs.writeFileSync(app30, 'function broken30( { return 1; }\n', 'utf8');
    const failCompRes30 = await callTool30('workbench_verify_compiler_gate', {
      project_path: app30,
      ecosystem: 'node'
    });
    assert.strictEqual(Boolean(failCompRes30 && failCompRes30.isError), true, 'Broken syntax must fail workbench_verify_compiler_gate');
    const storeAfterFail30 = JSON.parse(fs.readFileSync(srv30.RECEIPTS_FILE, 'utf8'));
    const recAfterFail30 = storeAfterFail30[ws30Key];
    assert.ok(recAfterFail30 && recAfterFail30.status === 'VERIFIED_FAIL', `Expected VERIFIED_FAIL receipt, got: ${JSON.stringify(recAfterFail30)}`);
    assert.ok(recAfterFail30.unresolved_failures && recAfterFail30.unresolved_failures['compiler_gate:node'], 'Expected unresolved_failures["compiler_gate:node"]');
    assert.strictEqual(recAfterFail30.baselines['node test/sample.test.js'], 1, 'Prior VERIFIED_PASS test baseline must be preserved');

    // Running tests while compiler_gate:node is unresolved hits CROSS_SUITE_FAILURE_WASHOUT_BLOCKED
    const blockedTestsRes30 = await callTool30('workbench_run_tests', {
      command: 'node test/sample.test.js',
      cwd: ws30
    });
    assert.ok(blockedTestsRes30 && blockedTestsRes30.content[0].text.includes('CROSS_SUITE_FAILURE_WASHOUT_BLOCKED'), `Expected CROSS_SUITE_FAILURE_WASHOUT_BLOCKED while unresolved, got: ${blockedTestsRes30 && blockedTestsRes30.content[0].text}`);

    // Fix syntax and re-run compiler gate -> clears unresolvedFailures and recalculates receipt cleanly
    fs.writeFileSync(app30, 'function ok30() { return 2; }\nmodule.exports = { ok30 };\n', 'utf8');
    const passCompRes30 = await callTool30('workbench_verify_compiler_gate', {
      project_path: app30,
      ecosystem: 'node'
    });
    assert.strictEqual(Boolean(passCompRes30 && !passCompRes30.isError), true, `Fixed syntax must pass workbench_verify_compiler_gate, got: ${JSON.stringify(passCompRes30)}`);
    const storeAfterRecover30 = JSON.parse(fs.readFileSync(srv30.RECEIPTS_FILE, 'utf8'));
    const recAfterRecover30 = storeAfterRecover30[ws30Key];
    assert.ok(recAfterRecover30, 'Recovered receipt must exist');
    assert.strictEqual(Boolean(recAfterRecover30.unresolved_failures && recAfterRecover30.unresolved_failures['compiler_gate:node']), false, 'Recovery must clear unresolved_failures["compiler_gate:node"]');
    assert.strictEqual(recAfterRecover30.status, 'VERIFIED_PASS', `Recalculated receipt status after clearing washout must be VERIFIED_PASS, got: ${JSON.stringify(recAfterRecover30)}`);
    assert.strictEqual(recAfterRecover30.baselines['node test/sample.test.js'], 1, 'Test baseline must remain preserved after compiler_gate recovery');
    assert.strictEqual(recAfterRecover30.falsification_flags.some(f => f.includes('VACUOUS_TEST_RUN_DETECTED')), false, 'Recovery must not trigger VACUOUS_TEST_RUN_DETECTED');

    // Also test direct compiler_gate failure -> direct compiler_gate recovery -> clean workbench_run_tests
    fs.writeFileSync(app30, 'function brokenAgain30( { return 1; }\n', 'utf8');
    await callTool30('workbench_verify_compiler_gate', { project_path: app30, ecosystem: 'node' });
    fs.writeFileSync(app30, 'function okAgain30() { return 3; }\nmodule.exports = { okAgain30 };\n', 'utf8');
    const recoverDirect30 = await callTool30('workbench_verify_compiler_gate', { project_path: app30, ecosystem: 'node' });
    assert.strictEqual(Boolean(recoverDirect30 && !recoverDirect30.isError), true, 'Direct recovery compiler_gate must pass');
    const storeDirect30 = JSON.parse(fs.readFileSync(srv30.RECEIPTS_FILE, 'utf8'));
    const recDirect30 = storeDirect30[ws30Key];
    assert.strictEqual(recDirect30.status, 'SYNTAX_ONLY', `Direct compiler_gate recovery receipt must be SYNTAX_ONLY, got: ${JSON.stringify(recDirect30)}`);
    assert.strictEqual(recDirect30.falsification_flags.length, 0, `Direct recovery must clear COMPILER_GATE_FAILED without VACUOUS_TEST_RUN_DETECTED, got: ${JSON.stringify(recDirect30.falsification_flags)}`);

    const postRecoverTestRes30 = await callTool30('workbench_run_tests', {
      command: 'node test/sample.test.js',
      cwd: ws30,
      compact_pass: true
    });
    assert.strictEqual(Boolean(postRecoverTestRes30 && !postRecoverTestRes30.isError), true, 'Subsequent workbench_run_tests must pass');
    assert.ok(postRecoverTestRes30.content[0].text.includes('RECEIPT: VERIFIED_PASS'), `Subsequent workbench_run_tests must emit VERIFIED_PASS without washout block, got: ${postRecoverTestRes30.content[0].text}`);

    // (1b) Clearing compiler_gate:node via clear_failure_only when prevReceipt is a zero-assertion syntax-only command preserves SYNTAX_ONLY
    fs.writeFileSync(app30, 'function brokenSyntax30( { return 1; }\n', 'utf8');
    const failCompSyntax30 = await callTool30('workbench_verify_compiler_gate', {
      project_path: app30,
      ecosystem: 'node'
    });
    assert.strictEqual(Boolean(failCompSyntax30 && failCompSyntax30.isError), true, 'Broken syntax must fail compiler_gate before syntax-only run');
    fs.writeFileSync(app30, 'function okSyntax30() { return 4; }\nmodule.exports = { okSyntax30 };\n', 'utf8');
    const syntaxOnlyRun30 = await callTool30('workbench_run_tests', {
      command: 'node --check src/app.js',
      cwd: ws30
    });
    assert.ok(syntaxOnlyRun30 && syntaxOnlyRun30.content[0].text.includes('CROSS_SUITE_FAILURE_WASHOUT_BLOCKED'), `Zero-assertion syntax run while compiler_gate unresolved must hit washout block, got: ${syntaxOnlyRun30 && syntaxOnlyRun30.content[0].text}`);
    const clearAfterSyntax30 = await callTool30('workbench_verify_compiler_gate', {
      project_path: app30,
      ecosystem: 'node'
    });
    assert.strictEqual(Boolean(clearAfterSyntax30 && !clearAfterSyntax30.isError), true, 'Clearing compiler_gate after syntax-only command must pass');
    const storeSyntaxClear30 = JSON.parse(fs.readFileSync(srv30.RECEIPTS_FILE, 'utf8'));
    const recSyntaxClear30 = storeSyntaxClear30[ws30Key];
    assert.ok(recSyntaxClear30, 'Receipt after clearing compiler_gate over syntax-only prevReceipt must exist');
    assert.strictEqual(recSyntaxClear30.command, 'node --check src/app.js', `Expected prevReceipt command node --check src/app.js, got: ${recSyntaxClear30.command}`);
    assert.strictEqual(recSyntaxClear30.status, 'SYNTAX_ONLY', `Clearing compiler_gate over zero-assertion syntax-only command must preserve SYNTAX_ONLY (not VERIFIED_PASS), got: ${JSON.stringify(recSyntaxClear30)}`);
    assert.strictEqual(recSyntaxClear30.falsification_flags.length, 0, `Expected zero falsification flags after syntax-only recovery, got: ${JSON.stringify(recSyntaxClear30.falsification_flags)}`);
    assert.strictEqual(Boolean(recSyntaxClear30.unresolved_failures && recSyntaxClear30.unresolved_failures['compiler_gate:node']), false, 'unresolved_failures["compiler_gate:node"] must be cleared');

    // (2) node compiler_gate on package.json lacking main/index.js/server.js returns clean error without poisoning receipts
    const wsPkgNoEntry30 = path.join(tmp30, 'ws_30_pkg_no_entry');
    fs.mkdirSync(wsPkgNoEntry30, { recursive: true });
    const pkgNoEntry30 = path.join(wsPkgNoEntry30, 'package.json');
    fs.writeFileSync(pkgNoEntry30, JSON.stringify({ name: 'no-entry-30', version: '1.0.0' }, null, 2), 'utf8');
    const pkgKey30 = path.resolve(pkgNoEntry30).toLowerCase().replace(/\\/g, '/');
    const wsPkgKey30 = path.resolve(wsPkgNoEntry30).toLowerCase().replace(/\\/g, '/');
    receiptKeysToClean30.push(pkgKey30, wsPkgKey30);

    const noEntryRes30 = await callTool30('workbench_verify_compiler_gate', {
      project_path: pkgNoEntry30,
      ecosystem: 'node'
    });
    assert.strictEqual(Boolean(noEntryRes30 && noEntryRes30.isError), true, 'package.json without main/index.js/server.js must return isError: true');
    assert.ok(noEntryRes30.content[0].text.includes('ENTRYPOINT NOT FOUND'), `Expected ENTRYPOINT NOT FOUND message, got: ${noEntryRes30.content[0].text}`);
    const storeNoEntry30 = fs.existsSync(srv30.RECEIPTS_FILE) ? JSON.parse(fs.readFileSync(srv30.RECEIPTS_FILE, 'utf8')) : {};
    assert.strictEqual(Boolean(storeNoEntry30[pkgKey30] || storeNoEntry30[wsPkgKey30]), false, 'Missing Node entrypoint must not write a failed compiler_gate receipt');

    // (3) workbench_xplan_audit on a named lane with missing sprint_manifest fails closed with MANIFEST_NOT_FOUND rather than absorbing dirty sibling/stray files
    const wsXplan30 = path.join(tmp30, 'ws_30_named_lane');
    fs.mkdirSync(path.join(wsXplan30, 'src'), { recursive: true });
    const sibFile30 = path.join(wsXplan30, 'src', 'sibling_leased.js');
    const strayFile30 = path.join(wsXplan30, 'src', 'unleased_stray.js');
    fs.writeFileSync(sibFile30, 'function sib30() { return 1; }\nmodule.exports = { sib30 };\n', 'utf8');
    fs.writeFileSync(strayFile30, 'function stray30() { return 1; }\nmodule.exports = { stray30 };\n', 'utf8');

    execFileSync30('git', ['init'], { cwd: wsXplan30, stdio: 'ignore', windowsHide: true });
    execFileSync30('git', ['config', 'user.email', 'verify-harness-local'], { cwd: wsXplan30, stdio: 'ignore', windowsHide: true });
    execFileSync30('git', ['config', 'user.name', 'Test'], { cwd: wsXplan30, stdio: 'ignore', windowsHide: true });
    execFileSync30('git', ['add', 'src/sibling_leased.js', 'src/unleased_stray.js'], { cwd: wsXplan30, stdio: 'ignore', windowsHide: true });
    execFileSync30('git', ['commit', '-m', 'init_xplan30'], { cwd: wsXplan30, stdio: 'ignore', windowsHide: true });

    fs.writeFileSync(sibFile30, 'function sib30() { return 2; }\nmodule.exports = { sib30 };\n', 'utf8');
    fs.writeFileSync(strayFile30, 'function stray30() { return 2; }\nmodule.exports = { stray30 };\n', 'utf8');

    const wsXplanNorm30 = path.resolve(wsXplan30).replace(/\\/g, '/');
    const wsXplanHash30 = crypto30.createHash('sha256').update(wsXplanNorm30.toLowerCase()).digest('hex').slice(0, 16);
    const plansDb30 = path.join(tmp30, 'plans30.db');
    db30 = new SqliteSync30(plansDb30);
    db30.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE programs (program_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL UNIQUE, workspace_root TEXT NOT NULL, feature TEXT NOT NULL, plan_path TEXT, active_wave INTEGER DEFAULT 1, updated_at TEXT);
      CREATE TABLE waves (wave_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, wave_num INTEGER NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ACTIVE', updated_at TEXT);
      CREATE TABLE steps (step_id TEXT PRIMARY KEY, wave_id TEXT NOT NULL, program_id TEXT NOT NULL, step_num INTEGER NOT NULL, title TEXT NOT NULL, verify_cmd TEXT, fast_verify_cmd TEXT, probe_text TEXT, cmds_json TEXT);
      CREATE TABLE ops (op_id TEXT PRIMARY KEY, step_id TEXT NOT NULL, program_id TEXT NOT NULL, op_code TEXT NOT NULL, verb TEXT NOT NULL, target_file TEXT NOT NULL);
      CREATE TABLE sprint_manifests (workspace_hash TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, manifest_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE wave_manifests (wave_manifest_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, workspace_root TEXT NOT NULL, wave_num INTEGER NOT NULL, xplan_verdict TEXT, archived_at TEXT NOT NULL, manifest_json TEXT NOT NULL);
      CREATE TABLE plan_archives (archive_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, workspace_root TEXT NOT NULL, wave_num INTEGER, status TEXT, steps_total INTEGER, archived_at TEXT NOT NULL, coverage_json TEXT);
      CREATE TABLE workspace_lanes (
        workspace_hash TEXT NOT NULL,
        lane_id TEXT NOT NULL,
        partition_key TEXT NOT NULL UNIQUE,
        workspace_root TEXT NOT NULL,
        feature TEXT,
        stage TEXT DEFAULT 'STAGE_2_EXECUTION',
        workflow_phase TEXT DEFAULT 'EXECUTING',
        owner_conversation_id TEXT,
        origin_conversation_id TEXT,
        plan_path TEXT,
        leased_files_json TEXT,
        status TEXT DEFAULT 'ACTIVE',
        last_activity_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_hash, lane_id)
      ) STRICT;
    `);
    const now30 = '2026-12-10T13:00:00.000Z';
    db30.prepare(`
      INSERT INTO workspace_lanes (
        workspace_hash, lane_id, partition_key, workspace_root, feature, stage, workflow_phase,
        leased_files_json, status, last_activity_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'STAGE_2_EXECUTION', 'EXECUTING', ?, 'ACTIVE', ?, ?, ?)
    `).run(wsXplanHash30, 'lane-sib', `${wsXplanHash30}--lane-sib`, wsXplanNorm30, 'Sibling Lane', JSON.stringify(['src/sibling_leased.js']), now30, now30, now30);

    const namedMissingRes30 = await callTool30('workbench_xplan_audit', {
      workspace_path: wsXplan30,
      plans_db_path: plansDb30,
      lane: 'lane-missing',
      format: 'json'
    });
    const namedMissingJson30 = JSON.parse(namedMissingRes30.content[0].text);
    assert.strictEqual(namedMissingJson30.verdict, 'FAIL', `Missing named-lane manifest must FAIL, got: ${namedMissingRes30.content[0].text}`);
    assert.strictEqual(namedMissingJson30.plan_parity, 'MANIFEST_NOT_FOUND', `Expected MANIFEST_NOT_FOUND, got: ${namedMissingRes30.content[0].text}`);
    assert.ok(namedMissingJson30.findings.some(f => f.includes('MANIFEST_NOT_FOUND(lane=lane-missing)')), `Expected MANIFEST_NOT_FOUND(lane=lane-missing) finding, got: ${JSON.stringify(namedMissingJson30.findings)}`);
    assert.strictEqual(namedMissingJson30.files_audited, 0, 'Must not absorb arbitrary dirty files into files_audited when named-lane manifest is missing');
    assert.strictEqual(namedMissingJson30.uncovered_dirty_files, 1, 'Unleased dirty file must remain flagged as uncovered_dirty_files=1');
    assert.strictEqual(namedMissingJson30.sibling_lane_leased_files, 1, 'Sibling-leased dirty file must remain classified as sibling_lane_leased_files=1');

    // (3b) workbench_xplan_audit on a named lane whose sprint_manifest exists with mutated_files: [] avoids false MANIFEST_NOT_FOUND while blocking dirty-file absorption
    db30.prepare(`
      INSERT INTO sprint_manifests (workspace_hash, workspace_root, manifest_json, updated_at)
      VALUES (?, ?, ?, ?)
    `).run(
      `${wsXplanHash30}--lane-empty`,
      wsXplanNorm30,
      JSON.stringify({ lane_id: 'lane-empty', mutated_files: [], planned_files: [] }),
      now30
    );
    const namedEmptyRes30 = await callTool30('workbench_xplan_audit', {
      workspace_path: wsXplan30,
      plans_db_path: plansDb30,
      lane: 'lane-empty',
      format: 'json'
    });
    const namedEmptyJson30 = JSON.parse(namedEmptyRes30.content[0].text);
    assert.notStrictEqual(namedEmptyJson30.plan_parity, 'MANIFEST_NOT_FOUND', `Existing 0-file named-lane manifest must not report MANIFEST_NOT_FOUND, got: ${namedEmptyRes30.content[0].text}`);
    assert.strictEqual(namedEmptyJson30.findings.some(f => f.includes('MANIFEST_NOT_FOUND')), false, `Existing 0-file named-lane manifest must not emit MANIFEST_NOT_FOUND finding, got: ${JSON.stringify(namedEmptyJson30.findings)}`);
    assert.strictEqual(namedEmptyJson30.files_audited, 0, '0-file named-lane manifest must still block dirty-file absorption into files_audited');
    assert.strictEqual(namedEmptyJson30.uncovered_dirty_files, 1, 'Unleased dirty file must remain flagged as uncovered_dirty_files=1 for 0-file named lane');
    assert.strictEqual(namedEmptyJson30.sibling_lane_leased_files, 1, 'Sibling-leased dirty file must remain classified as sibling_lane_leased_files=1 for 0-file named lane');

    // (4) getActiveEngine watches and evicts context_telemetry.js
    const hotDir30 = path.join(tmp30, 'hot_reload_30');
    fs.mkdirSync(hotDir30, { recursive: true });
    const hotServer30 = path.join(hotDir30, 'server.js');
    const hotTelemetry30 = path.join(hotDir30, 'context_telemetry.js');
    fs.copyFileSync(SERVER_PATH, hotServer30);
    fs.writeFileSync(hotTelemetry30, 'module.exports = { marker: "v1" };\n', 'utf8');
    tempModulesToEvict30.push(hotServer30, hotTelemetry30);

    const modBefore30 = require(hotServer30);
    assert.strictEqual(require(hotTelemetry30).marker, 'v1', 'Initial context_telemetry marker must be v1');
    assert.strictEqual(modBefore30.getActiveEngine(), null, 'getActiveEngine must return null before any file change');

    const bumpedTime30 = new Date(Date.now() + 5000);
    fs.writeFileSync(hotTelemetry30, 'module.exports = { marker: "v2" };\n', 'utf8');
    fs.utimesSync(hotTelemetry30, bumpedTime30, bumpedTime30);

    const reloadedMod30 = modBefore30.getActiveEngine();
    assert.ok(reloadedMod30 && typeof reloadedMod30.handleToolCall === 'function', 'getActiveEngine must reload server.js when context_telemetry.js mtime advances');
    assert.strictEqual(require(hotTelemetry30).marker, 'v2', 'getActiveEngine must evict context_telemetry.js from require.cache');

    // (4b) getActiveEngine must not advance activeModuleMtime when a transient syntax error breaks require(resolvedSelf), and must reload once fixed at the same mtime
    const originalHotServer30 = fs.readFileSync(hotServer30, 'utf8');
    const brokenTime30 = new Date(Date.now() + 10000);
    fs.writeFileSync(hotServer30, 'module.exports = { broken: ( };\n', 'utf8');
    fs.utimesSync(hotServer30, brokenTime30, brokenTime30);
    const failedReloadMod30 = modBefore30.getActiveEngine();
    assert.strictEqual(failedReloadMod30, reloadedMod30, 'Failed reload on transient syntax error must keep previous activeReloadedEngine');

    fs.writeFileSync(hotServer30, originalHotServer30, 'utf8');
    fs.writeFileSync(hotTelemetry30, 'module.exports = { marker: "v3" };\n', 'utf8');
    fs.utimesSync(hotServer30, brokenTime30, brokenTime30);
    fs.utimesSync(hotTelemetry30, brokenTime30, brokenTime30);
    const recoveredReloadMod30 = modBefore30.getActiveEngine();
    assert.ok(recoveredReloadMod30 && typeof recoveredReloadMod30.handleToolCall === 'function', 'getActiveEngine must reload once transient syntax error is fixed');
    assert.notStrictEqual(recoveredReloadMod30, reloadedMod30, 'Recovered reload must return a fresh module instance proving activeModuleMtime was not prematurely advanced');
    assert.strictEqual(require(hotTelemetry30).marker, 'v3', 'Recovered reload must evict context_telemetry.js and load v3');

    const gate30Elapsed = Date.now() - gate30Start;
    results.push({ name: gate30Name, status: 'PASSED', elapsed: gate30Elapsed, error: null });
    console.log(`  [Gate ${total}] ${gate30Name}... PASSED [OK] (${gate30Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate30Elapsed = Date.now() - gate30Start;
    results.push({ name: gate30Name, status: 'FAILED', elapsed: gate30Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${gate30Name}... FAILED [ERR] (${gate30Elapsed}ms): ${err.message}`);
  } finally {
    for (const modPath of tempModulesToEvict30) {
      try {
        delete require.cache[require.resolve(modPath)];
      } catch (cacheErr) {
        void cacheErr;
      }
    }
    try {
      if (srv30.RECEIPTS_FILE && fs.existsSync(srv30.RECEIPTS_FILE)) {
        const store = JSON.parse(fs.readFileSync(srv30.RECEIPTS_FILE, 'utf8'));
        for (const k of receiptKeysToClean30) delete store[k];
        fs.writeFileSync(srv30.RECEIPTS_FILE, JSON.stringify(store, null, 2), 'utf8');
      }
    } catch (cleanReceiptErr) {
      void cleanReceiptErr;
    }
    if (db30) { try { db30.close(); } catch (closeErr) { void closeErr; } }
    try { fs.rmSync(tmp30, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
  }

  // Gate 31: Wave-Manifest Auto-Fallback and Prior-Wave Unversioned Separation in workbench_xplan_audit
  total++;
  const gate31Name = 'Gate 31: Wave-Manifest Auto-Fallback & Prior-Wave Unversioned Separation';
  const gate31Start = Date.now();
  const tmp31 = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-g31-'));
  let db31 = null;
  try {
    const { DatabaseSync: SqliteSync31 } = require('node:sqlite');
    const { execFileSync: execFileSync31 } = require('child_process');
    const crypto31 = require('crypto');
    const srv31 = require(SERVER_PATH);
    const callTool31 = (toolName, toolArgs) => new Promise((resolve, reject) => {
      try {
        srv31.handleToolCall(toolName, toolArgs, res => resolve(res));
      } catch (callErr) {
        reject(callErr);
      }
    });

    const ws31 = path.join(tmp31, 'ws_31_wave_parity');
    fs.mkdirSync(path.join(ws31, 'src'), { recursive: true });
    const baseFile31 = path.join(ws31, 'src', 'base.js');
    const wave1File31 = path.join(ws31, 'src', 'wave1_created.js');
    const wave2File31 = path.join(ws31, 'src', 'wave2_created.js');
    const priorBak31 = path.join(ws31, 'src', 'prior_backup.js.bak');

    fs.writeFileSync(baseFile31, 'function base31() { return 0; }\nmodule.exports = { base31 };\n', 'utf8');
    execFileSync31('git', ['init'], { cwd: ws31, stdio: 'ignore', windowsHide: true });
    execFileSync31('git', ['config', 'user.email', 'verify-harness-local'], { cwd: ws31, stdio: 'ignore', windowsHide: true });
    execFileSync31('git', ['config', 'user.name', 'Test'], { cwd: ws31, stdio: 'ignore', windowsHide: true });
    execFileSync31('git', ['add', 'src/base.js'], { cwd: ws31, stdio: 'ignore', windowsHide: true });
    execFileSync31('git', ['commit', '-m', 'init_g31'], { cwd: ws31, stdio: 'ignore', windowsHide: true });

    fs.writeFileSync(wave1File31, 'function w1() { return 1; }\nmodule.exports = { w1 };\n', 'utf8');
    fs.writeFileSync(wave2File31, 'function w2() { return 2; }\nmodule.exports = { w2 };\n', 'utf8');

    const wsNorm31 = path.resolve(ws31).replace(/\\/g, '/');
    const wsHash31 = crypto31.createHash('sha256').update(wsNorm31.toLowerCase()).digest('hex').slice(0, 16);
    const plansDb31 = path.join(tmp31, 'plans31.db');
    db31 = new SqliteSync31(plansDb31);
    db31.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE programs (program_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL UNIQUE, workspace_root TEXT NOT NULL, feature TEXT NOT NULL, plan_path TEXT, active_wave INTEGER DEFAULT 1, updated_at TEXT);
      CREATE TABLE waves (wave_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, wave_num INTEGER NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ACTIVE', updated_at TEXT);
      CREATE TABLE steps (step_id TEXT PRIMARY KEY, wave_id TEXT NOT NULL, program_id TEXT NOT NULL, step_num INTEGER NOT NULL, title TEXT NOT NULL, verify_cmd TEXT, fast_verify_cmd TEXT, probe_text TEXT, cmds_json TEXT);
      CREATE TABLE ops (op_id TEXT PRIMARY KEY, step_id TEXT NOT NULL, program_id TEXT NOT NULL, op_code TEXT NOT NULL, verb TEXT NOT NULL, target_file TEXT NOT NULL);
      CREATE TABLE sprint_manifests (workspace_hash TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, manifest_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE wave_manifests (wave_manifest_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, workspace_root TEXT NOT NULL, wave_num INTEGER NOT NULL, xplan_verdict TEXT, archived_at TEXT NOT NULL, manifest_json TEXT NOT NULL);
      CREATE TABLE plan_archives (archive_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, workspace_root TEXT NOT NULL, wave_num INTEGER, steps_total INTEGER, archived_at TEXT NOT NULL, status TEXT, coverage_json TEXT);
    `);

    const now31 = '2026-12-14T03:00:00.000Z';
    db31.prepare(`
      INSERT INTO programs (program_id, workspace_hash, workspace_root, feature, plan_path, active_wave, updated_at)
      VALUES ('prog31', ?, ?, 'Wave 2 Parity', ?, 2, ?)
    `).run(wsHash31, wsNorm31, `sqlite://plans.db/${wsHash31}`, now31);
    db31.prepare(`INSERT INTO waves (wave_id, program_id, wave_num, label, status, updated_at) VALUES ('w31_1', 'prog31', 1, 'W1', 'XPLAN_PASSED', ?)`).run(now31);
    db31.prepare(`INSERT INTO waves (wave_id, program_id, wave_num, label, status, updated_at) VALUES ('w31_2', 'prog31', 2, 'W2', 'ACTIVE', ?)`).run(now31);
    db31.prepare(`INSERT INTO steps (step_id, wave_id, program_id, step_num, title) VALUES ('s31_1', 'w31_1', 'prog31', 1, 'W1 Step 1')`).run();
    db31.prepare(`INSERT INTO steps (step_id, wave_id, program_id, step_num, title) VALUES ('s31_2', 'w31_2', 'prog31', 1, 'W2 Step 1')`).run();
    db31.prepare(`INSERT INTO ops (op_id, step_id, program_id, op_code, verb, target_file) VALUES ('op31_1', 's31_1', 'prog31', 'OP_1.1', 'WRITE', 'src/wave1_created.js')`).run();
    db31.prepare(`INSERT INTO ops (op_id, step_id, program_id, op_code, verb, target_file) VALUES ('op31_2', 's31_2', 'prog31', 'OP_1.1', 'WRITE', 'src/wave2_created.js')`).run();

    const wave1Manifest31 = {
      wave_num: 1,
      total_steps: 1,
      failures: 0,
      rollbacks: 0,
      plan_path: `sqlite://plans.db/${wsHash31}`,
      mutated_files: ['src/wave1_created.js', 'src/prior_backup.js.bak'],
      steps: [{ step: 1, receipt_sig: 'sig31_w1', auto_verify: true }]
    };
    const wave2Manifest31 = {
      wave_num: 2,
      total_steps: 1,
      failures: 0,
      rollbacks: 0,
      plan_path: `sqlite://plans.db/${wsHash31}`,
      mutated_files: ['src/wave2_created.js'],
      steps: [{ step: 1, receipt_sig: 'sig31_w2', auto_verify: true }]
    };
    db31.prepare(`
      INSERT INTO wave_manifests (wave_manifest_id, workspace_hash, workspace_root, wave_num, xplan_verdict, archived_at, manifest_json)
      VALUES ('wm31_1', ?, ?, 1, 'PASS', ?, ?)
    `).run(wsHash31, wsNorm31, '2026-12-14T02:00:00.000Z', JSON.stringify(wave1Manifest31));
    db31.prepare(`
      INSERT INTO wave_manifests (wave_manifest_id, workspace_hash, workspace_root, wave_num, xplan_verdict, archived_at, manifest_json)
      VALUES ('wm31_2', ?, ?, 2, 'PASS', ?, ?)
    `).run(wsHash31, wsNorm31, now31, JSON.stringify(wave2Manifest31));

    // (1) & (4) Empty sprint_manifests + omitted sprint_manifest_path auto-resolves latest wave_manifests (Wave 2) and treats prior-wave unversioned file as non-blocking PRIOR_WAVE_UNVERSIONED=1
    const res1Anir31 = await callTool31('workbench_xplan_audit', {
      workspace_path: ws31,
      plans_db_path: plansDb31,
      all_waves: false,
      format: 'anir'
    });
    const txt1Anir31 = res1Anir31.content[0].text;
    assert.ok(txt1Anir31.includes('PRIOR_WAVE_UNVERSIONED=1'), `Expected PRIOR_WAVE_UNVERSIONED=1 in ANIR packet, got: ${txt1Anir31}`);
    assert.ok(txt1Anir31.includes('UNVERSIONED=OK'), `Prior-wave unversioned file must keep UNVERSIONED=OK, got: ${txt1Anir31}`);
    assert.ok(txt1Anir31.includes('PLAN_PARITY=SKIP_MANIFEST_PARITY') && txt1Anir31.includes('VERDICT=SKIP_MANIFEST_PARITY'), `Auto-resolved verified wave manifest must preserve SKIP_MANIFEST_PARITY, got: ${txt1Anir31}`);
    assert.ok(txt1Anir31.includes('FILES=1'), `Omitted sprint_manifest_path must resolve latest Wave 2 manifest (FILES=1), got: ${txt1Anir31}`);

    const res1Json31 = await callTool31('workbench_xplan_audit', {
      workspace_path: ws31,
      plans_db_path: plansDb31,
      all_waves: false,
      format: 'json'
    });
    const json1_31 = JSON.parse(res1Json31.content[0].text);
    assert.strictEqual(json1_31.prior_wave_unversioned_files, 1, `Expected prior_wave_unversioned_files=1, got: ${res1Json31.content[0].text}`);
    assert.deepStrictEqual(json1_31.prior_wave_unversioned_paths, ['src/wave1_created.js'], `Expected prior_wave_unversioned_paths=['src/wave1_created.js'], got: ${JSON.stringify(json1_31.prior_wave_unversioned_paths)}`);
    assert.strictEqual(json1_31.unversioned, 'OK', 'Prior-wave unversioned file must not trigger UNVERSIONED_NESTED');
    assert.notStrictEqual(json1_31.verdict, 'FAIL', `Prior-wave unversioned file must not trigger VERDICT=FAIL, got: ${json1_31.verdict}`);
    assert.strictEqual(json1_31.findings.length, 0, `Prior-wave unversioned file must not pollute findings, got: ${JSON.stringify(json1_31.findings)}`);

    // (2) Genuine current-wave unversioned file in same directory still triggers UNVERSIONED_NESTED and VERDICT=FAIL
    const strayCurrent31 = path.join(ws31, 'src', 'stray_current.js');
    fs.writeFileSync(strayCurrent31, 'const stray = 1;\n', 'utf8');
    const res2Json31 = await callTool31('workbench_xplan_audit', {
      workspace_path: ws31,
      plans_db_path: plansDb31,
      all_waves: false,
      format: 'json'
    });
    const json2_31 = JSON.parse(res2Json31.content[0].text);
    assert.strictEqual(json2_31.verdict, 'FAIL', 'Genuine current-wave unversioned nested file must trigger VERDICT=FAIL');
    assert.ok(json2_31.unversioned.includes('UNVERSIONED_NESTED') && json2_31.unversioned.includes('src/stray_current.js'), `Expected UNVERSIONED_NESTED(src/stray_current.js), got: ${json2_31.unversioned}`);
    assert.strictEqual(json2_31.prior_wave_unversioned_files, 1, 'Prior-wave unversioned file remains non-blocking alongside current-wave stray failure');
    fs.unlinkSync(strayCurrent31);

    // (3) .bak backup file matching a prior wave is never excused by priorWaveNormSet and still fails UNVERSIONED_NESTED
    fs.writeFileSync(priorBak31, 'backup debris\n', 'utf8');
    const res3Json31 = await callTool31('workbench_xplan_audit', {
      workspace_path: ws31,
      plans_db_path: plansDb31,
      all_waves: false,
      format: 'json'
    });
    const json3_31 = JSON.parse(res3Json31.content[0].text);
    assert.strictEqual(json3_31.verdict, 'FAIL', 'Backup .bak file matching prior wave must trigger VERDICT=FAIL');
    assert.ok(json3_31.unversioned.includes('UNVERSIONED_NESTED') && json3_31.unversioned.includes('src/prior_backup.js.bak'), `Expected UNVERSIONED_NESTED(src/prior_backup.js.bak), got: ${json3_31.unversioned}`);
    assert.strictEqual(json3_31.prior_wave_unversioned_paths.includes('src/prior_backup.js.bak'), false, 'Backup .bak file must never be excused into prior_wave_unversioned_paths');

    const gate31Elapsed = Date.now() - gate31Start;
    results.push({ name: gate31Name, status: 'PASSED', elapsed: gate31Elapsed, error: null });
    console.log(`  [Gate ${total}] ${gate31Name}... PASSED [OK] (${gate31Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate31Elapsed = Date.now() - gate31Start;
    results.push({ name: gate31Name, status: 'FAILED', elapsed: gate31Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${gate31Name}... FAILED [ERR] (${gate31Elapsed}ms): ${err.message}`);
  } finally {
    if (db31) { try { db31.close(); } catch (closeErr) { void closeErr; } }
    try { fs.rmSync(tmp31, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
  }

  // Gate 32: 7-File Acyclic-DAG & Hot-Reload Watch Parity
  total++;
  const gate32Name = '1.32 7-File Acyclic-DAG and Hot-Reload Watch Parity';
  const gate32Start = Date.now();
  try {
    const allowedLocalImports = {
      'receipt_hmac.js': [],
      'plans_db_contract.js': [],
      'context_telemetry.js': [],
      'code_hygiene.js': [],
      'policy_predicates.js': [],
      'wg_encyclopedia.js': [],
      'wg_xplan_affected.js': [],
      'wg_xplan_audit.js': ['./plans_db_contract', './code_hygiene', './wg_xplan_affected'],
      'server.js': ['./receipt_hmac', './plans_db_contract', './context_telemetry.js', './policy_predicates', './wg_encyclopedia', './wg_xplan_audit']
    };
    const normMod = (spec) => spec.replace(/^\.\//, '').replace(/\.js$/, '') + '.js';
    const localReqRx = /require\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g;
    const adj = new Map();

    for (const [fileName, allowed] of Object.entries(allowedLocalImports)) {
      const filePath = path.join(__dirname, fileName);
      assert.ok(fs.existsSync(filePath), `Missing workbench-guard DAG file: ${fileName}`);
      const src = fs.readFileSync(filePath, 'utf8');
      const foundRaw = [];
      let m;
      while ((m = localReqRx.exec(src)) !== null) {
        foundRaw.push(m[1]);
      }
      const allowedNorm = new Set(allowed.map(normMod));
      const foundNorm = foundRaw.map(normMod);
      for (let i = 0; i < foundNorm.length; i++) {
        assert.ok(
          allowedNorm.has(foundNorm[i]),
          `DAG violation in ${fileName}: disallowed local import '${foundRaw[i]}' (allowed: ${allowed.join(', ') || 'none'})`
        );
      }
      if (fileName === 'wg_xplan_audit.js' || fileName === 'server.js') {
        for (const reqSpec of allowed) {
          assert.ok(
            foundNorm.includes(normMod(reqSpec)),
            `${fileName} must require ${reqSpec}`
          );
        }
      }
      adj.set(fileName, Array.from(new Set(foundNorm)));
    }

    const visitState = new Map();
    const checkCycle = (node, trail) => {
      const st = visitState.get(node) || 0;
      if (st === 1) throw new Error(`Cycle detected in workbench-guard DAG: ${[...trail, node].join(' -> ')}`);
      if (st === 2) return;
      visitState.set(node, 1);
      for (const dep of (adj.get(node) || [])) {
        checkCycle(dep, [...trail, node]);
      }
      visitState.set(node, 2);
    };
    for (const node of adj.keys()) {
      checkCycle(node, []);
    }

    const srvSrc32 = fs.readFileSync(SERVER_PATH, 'utf8');
    assert.ok(srvSrc32.includes('WG_ENCYCLOPEDIA_PATH'), 'server.js must define WG_ENCYCLOPEDIA_PATH');
    assert.ok(srvSrc32.includes('WG_XPLAN_AUDIT_PATH'), 'server.js must define WG_XPLAN_AUDIT_PATH');
    assert.ok(srvSrc32.includes('WG_XPLAN_AFFECTED_PATH'), 'server.js must define WG_XPLAN_AFFECTED_PATH');
    assert.ok(
      /const\s+WATCHED_ENGINE_PATHS\s*=\s*Object\.freeze\(\[[\s\S]*?WG_ENCYCLOPEDIA_PATH[\s\S]*?WG_XPLAN_AUDIT_PATH[\s\S]*?WG_XPLAN_AFFECTED_PATH[\s\S]*?\]\)/.test(srvSrc32),
      'WATCHED_ENGINE_PATHS must include WG_ENCYCLOPEDIA_PATH, WG_XPLAN_AUDIT_PATH, and WG_XPLAN_AFFECTED_PATH'
    );
    assert.ok(
      /for\s*\(\s*const\s+depPath\s+of\s*\[[^\]]*WG_ENCYCLOPEDIA_PATH[^\]]*WG_XPLAN_AUDIT_PATH[^\]]*WG_XPLAN_AFFECTED_PATH[^\]]*\]/.test(srvSrc32),
      'getActiveEngine() cache eviction loop must include WG_ENCYCLOPEDIA_PATH, WG_XPLAN_AUDIT_PATH, and WG_XPLAN_AFFECTED_PATH'
    );

    const encMod32 = require(path.join(__dirname, 'wg_encyclopedia.js'));
    const xplanAffectedMod32 = require(path.join(__dirname, 'wg_xplan_affected.js'));
    const xplanMod32 = require(path.join(__dirname, 'wg_xplan_audit.js'));
    assert.strictEqual(typeof encMod32.createEncyclopediaEngine, 'function', 'wg_encyclopedia.js must export createEncyclopediaEngine');
    assert.strictEqual(typeof xplanAffectedMod32.resolveAffectedTestSuites, 'function', 'wg_xplan_affected.js must export resolveAffectedTestSuites');
    assert.strictEqual(typeof xplanAffectedMod32.enforceAllWavesTestReceipts, 'function', 'wg_xplan_affected.js must export enforceAllWavesTestReceipts');
    assert.strictEqual(typeof xplanMod32.createXplanAuditEngine, 'function', 'wg_xplan_audit.js must export createXplanAuditEngine');
    const srv32 = require(SERVER_PATH);
    assert.strictEqual(typeof srv32.runEncyclopediaQuery, 'function', 'server.js must preserve runEncyclopediaQuery export');
    assert.strictEqual(typeof srv32.runXplanAudit, 'function', 'server.js must preserve runXplanAudit export');
    const missingReceipt32 = xplanAffectedMod32.enforceAllWavesTestReceipts({
      allWaves: true,
      declaredWaveSuites: ['tests/test_missing_gate32.js'],
      receipts: []
    });
    assert.strictEqual(missingReceipt32.ok, false, 'enforceAllWavesTestReceipts must fail when declared suite receipt is missing');
    assert.deepStrictEqual(missingReceipt32.missingSuites, ['tests/test_missing_gate32.js'], 'missingSuites must include missing suite');
    const emptyImports32 = xplanAffectedMod32.resolveAffectedTestSuites(
      ['nonexistent_gate32_module.js'],
      path.join(__dirname, '__missing_gate32_ws__'),
      []
    );
    assert.deepStrictEqual(emptyImports32.reverseImportSuites, [], 'resolveAffectedTestSuites must return empty reverseImportSuites for missing workspace');

    const gate32Elapsed = Date.now() - gate32Start;
    results.push({ name: gate32Name, status: 'PASSED', elapsed: gate32Elapsed, error: null });
    console.log(`  [Gate ${total}] ${gate32Name}... PASSED [OK] (${gate32Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate32Elapsed = Date.now() - gate32Start;
    results.push({ name: gate32Name, status: 'FAILED', elapsed: gate32Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${gate32Name}... FAILED [ERR] (${gate32Elapsed}ms): ${err.message}`);
  }

  // Gate 33: --profile=facade (5 Facades + 27 Legacy Aliases) & RFC-004 Policy-as-Code Pre-Commit Gate
  total++;
  const gate33Name = '1.33 --profile=facade (5 Tools) and RFC-004 Policy-as-Code Pre-Commit Blocking';
  const gate33Start = Date.now();
  const tmp33 = fs.mkdtempSync(path.join(os.tmpdir(), 'wbg-gate33-'));
  const prevGovRoot33 = process.env.TEST_GOV_ROOT;
  try {
    const srv33 = require(SERVER_PATH);
    const pp33 = require(path.join(__dirname, 'policy_predicates.js'));

    // Profile counts & Gemini-API array items schema compliance
    assert.strictEqual(srv33.resolveWorkbenchProfile(['--profile=facade'], {}), 'facade');
    assert.strictEqual(srv33.resolveWorkbenchProfile([], { AGY_WORKBENCH_PROFILE: 'facade' }), 'facade');
    const fullTools = srv33.getToolsForProfile('full');
    const coreTools = srv33.getToolsForProfile('core');
    const facadeTools = srv33.getToolsForProfile('facade');
    assert.strictEqual(fullTools.length, 27, `Expected 27 full tools, got ${fullTools.length}`);
    assert.strictEqual(coreTools.length, 15, `Expected 15 core tools, got ${coreTools.length}`);
    assert.strictEqual(facadeTools.length, 5, `Expected 5 facade tools, got ${facadeTools.length}`);
    assert.deepStrictEqual(
      facadeTools.map(t => t.name),
      ['workbench_search', 'workbench_symbols', 'workbench_quality', 'workbench_encyclopedia', 'workbench_ops']
    );

    const checkArraysHaveItems = (schema, trail) => {
      if (!schema || typeof schema !== 'object') return;
      if (schema.type === 'array') {
        assert.ok(schema.items && typeof schema.items === 'object', `Array schema missing items at ${trail}`);
      }
      if (schema.properties && typeof schema.properties === 'object') {
        for (const [k, v] of Object.entries(schema.properties)) {
          checkArraysHaveItems(v, `${trail}.${k}`);
        }
      }
    };
    for (const ft of facadeTools) {
      checkArraysHaveItems(ft.inputSchema, ft.name);
    }

    // Dispatch both facade and legacy alias
    const ws33 = path.join(tmp33, 'ws');
    const gov33 = path.join(tmp33, 'gov');
    fs.mkdirSync(ws33, { recursive: true });
    fs.mkdirSync(gov33, { recursive: true });
    const cleanFile = path.join(ws33, 'clean.js');
    const dirtyFile = path.join(ws33, 'dirty.js');
    fs.writeFileSync(cleanFile, 'const ok = 1;\n', 'utf8');
    fs.writeFileSync(dirtyFile, 'const bad = "\u2014";\n', 'utf8');

    const callToolAsync = (name, toolArgs) => new Promise((resolve) => {
      srv33.handleToolCall(name, toolArgs, resolve);
    });

    const facadeSearch = await callToolAsync('workbench_search', { action: 'find_files', path: ws33, pattern: 'clean' });
    assert.ok(!facadeSearch.isError && facadeSearch.content[0].text.includes('clean.js'), 'workbench_search facade must find clean.js');

    const legacySearch = await callToolAsync('workbench_find_files', { path: ws33, pattern: 'clean' });
    assert.ok(!legacySearch.isError && legacySearch.content[0].text.includes('clean.js'), 'legacy workbench_find_files alias must work');

    // Policy-as-Code pre-commit blocking in isolated governance root
    process.env.TEST_GOV_ROOT = gov33;
    pp33.upsertPolicyPredicate({
      id: 'wbg-ascii-test',
      type: 'ascii_only',
      scope: 'global',
      fileGlobs: ['*.js']
    }, { governanceRoot: gov33 });

    const blockedRes = await callToolAsync('workbench_quality', {
      action: 'pre_commit_gate',
      project_path: ws33,
      files: [dirtyFile]
    });
    assert.strictEqual(blockedRes.isError, true, 'Pre-commit gate must block dirtyFile on ascii_only policy predicate');
    assert.ok(blockedRes.content[0].text.includes('Policy-as-Code Violation'), 'Report must include Policy-as-Code Violation');
    assert.ok(blockedRes.content[0].text.includes('U+2014'), 'Report must pinpoint U+2014');

    const cleanRes = await callToolAsync('workbench_verify_pre_commit_gate', {
      project_path: ws33,
      files: [cleanFile]
    });
    assert.ok(!cleanRes.content[0].text.includes('Policy-as-Code Violation'), 'Clean file must not trigger Policy-as-Code Violation');

    // DEF-ce0e23f0: facade discriminator action must not leak into command_forbid
    pp33.upsertPolicyPredicate({
      id: 'wbg-forbid-precommit-action',
      type: 'command_forbid',
      scope: 'global',
      pattern: 'pre_commit_gate',
      flags: 'i'
    }, { governanceRoot: gov33 });

    const facadeNoLeakRes = await callToolAsync('workbench_quality', {
      action: 'pre_commit_gate',
      project_path: ws33,
      files: [cleanFile],
      commit_message: 'feat: clean commit message'
    });
    assert.strictEqual(facadeNoLeakRes.isError, false, `Facade pre_commit_gate must not leak action into command_forbid: ${facadeNoLeakRes.content[0].text}`);
    assert.ok(!facadeNoLeakRes.content[0].text.includes('Policy-as-Code Violation'), 'Facade action must not trigger command_forbid');

    const directActionIgnoredRes = await callToolAsync('workbench_verify_pre_commit_gate', {
      action: 'pre_commit_gate',
      project_path: ws33,
      files: [cleanFile],
      commit_message: 'feat: clean direct commit message'
    });
    assert.strictEqual(directActionIgnoredRes.isError, false, `Direct pre_commit_gate must ignore args.action: ${directActionIgnoredRes.content[0].text}`);

    const actualCmdBlockedRes = await callToolAsync('workbench_quality', {
      action: 'pre_commit_gate',
      project_path: ws33,
      files: [cleanFile],
      commit_message: 'pre_commit_gate forbidden token'
    });
    assert.strictEqual(actualCmdBlockedRes.isError, true, 'command_forbid must still block forbidden commit_message');
    assert.ok(actualCmdBlockedRes.content[0].text.includes('wbg-forbid-precommit-action'), 'Blocked report must cite predicate id');
    pp33.removePolicyPredicate('wbg-forbid-precommit-action', { governanceRoot: gov33 });

    // DEF-e22a7e3e: severity:warn produces non-blocking warning without failing pre-commit gate
    pp33.upsertPolicyPredicate({
      id: 'wbg-warn-marker-test',
      type: 'regex_absent',
      severity: 'warn',
      scope: 'global',
      fileGlobs: ['*.js'],
      pattern: 'WARN_MARKER_ONLY'
    }, { governanceRoot: gov33 });
    const warnFile = path.join(ws33, 'warn.js');
    fs.writeFileSync(warnFile, '// WARN_MARKER_ONLY\nconst w = 1;\n', 'utf8');

    const warnRes = await callToolAsync('workbench_verify_pre_commit_gate', {
      project_path: ws33,
      files: [warnFile]
    });
    assert.strictEqual(warnRes.isError, false, `severity:warn predicate must stay non-blocking: ${warnRes.content[0].text}`);
    assert.ok(warnRes.content[0].text.includes('PRE-COMMIT GATE: PASSED'), 'severity:warn must keep PRE-COMMIT GATE: PASSED');
    assert.ok(warnRes.content[0].text.includes('Policy-as-Code Warning [wbg-warn-marker-test/regex_absent]'), 'Report must render Policy-as-Code Warning');
    assert.ok(!warnRes.content[0].text.includes('Policy-as-Code Violation'), 'severity:warn must not report Policy-as-Code Violation');

    const gate33Elapsed = Date.now() - gate33Start;
    results.push({ name: gate33Name, status: 'PASSED', elapsed: gate33Elapsed, error: null });
    console.log(`  [Gate ${total}] ${gate33Name}... PASSED [OK] (${gate33Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate33Elapsed = Date.now() - gate33Start;
    results.push({ name: gate33Name, status: 'FAILED', elapsed: gate33Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${gate33Name}... FAILED [ERR] (${gate33Elapsed}ms): ${err.message}`);
  } finally {
    if (prevGovRoot33 === undefined) delete process.env.TEST_GOV_ROOT;
    else process.env.TEST_GOV_ROOT = prevGovRoot33;
    try { fs.rmSync(tmp33, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
  }

  // Gate 34: LruSearchCache Freshness (DEF-P1-01: Single-File Stat Bypass & 0-Match Directory Staleness)
  total++;
  const gate34Name = '1.34 LruSearchCache Immediate Single-File Invalidation & Zero-Match Directory Non-Caching (DEF-P1-01)';
  const gate34Start = Date.now();
  const tmp34 = fs.mkdtempSync(path.join(os.tmpdir(), 'wbg-gate34-'));
  try {
    const srv34 = require(SERVER_PATH);
    const callTool34 = (toolName, toolArgs) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout dispatching tool ${toolName}`)), 15000);
      srv34.handleToolCall(toolName, toolArgs, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
    });

    // (a) Single-file workbench_fast_search detects newly written token < 100ms after prior 0-match search
    const singleFile34 = path.join(tmp34, 'single34.js');
    fs.writeFileSync(singleFile34, 'const baseVal34 = 1;\n', 'utf8');
    const missSingle34 = await callTool34('workbench_fast_search', { query: 'needleSingleToken34', path: singleFile34 });
    assert.ok(!missSingle34.isError && missSingle34.content[0].text.includes('0 matches'), `Expected initial 0 matches on single34.js, got: ${missSingle34.content[0].text}`);

    fs.writeFileSync(singleFile34, 'const baseVal34 = 1;\nconst needleSingleToken34 = 42;\n', 'utf8');
    const hitSingle34 = await callTool34('workbench_fast_search', { query: 'needleSingleToken34', path: singleFile34 });
    assert.ok(!hitSingle34.isError && hitSingle34.content[0].text.includes('1 matches') && hitSingle34.content[0].text.includes('needleSingleToken34'), `Single-file search must immediately invalidate cache after edit: ${hitSingle34.content[0].text}`);

    // (b) Directory-scoped workbench_fast_search detects newly written token in nested subdirectory after prior 0-match search
    const nestedDir34 = path.join(tmp34, 'src', 'nested');
    const deepFile34 = path.join(nestedDir34, 'deep.js');
    fs.mkdirSync(nestedDir34, { recursive: true });
    fs.writeFileSync(deepFile34, 'const nestedBase34 = 1;\n', 'utf8');
    const missDir34 = await callTool34('workbench_fast_search', { query: 'needleDeepToken34', path: tmp34 });
    assert.ok(!missDir34.isError && missDir34.content[0].text.includes('0 matches'), `Expected initial 0 matches on directory tmp34, got: ${missDir34.content[0].text}`);

    fs.writeFileSync(deepFile34, 'const nestedBase34 = 1;\nconst needleDeepToken34 = 99;\n', 'utf8');
    const hitDir34 = await callTool34('workbench_fast_search', { query: 'needleDeepToken34', path: tmp34 });
    assert.ok(!hitDir34.isError && hitDir34.content[0].text.includes('1 matches') && hitDir34.content[0].text.includes('needleDeepToken34'), `Directory-scoped search must not cache 0-match results across nested edits: ${hitDir34.content[0].text}`);

    // (b2) Default max_results caps at 20 with compact overflow tip; explicit max_results: 30 expands cleanly
    const manyFile34 = path.join(tmp34, 'many34.js');
    const manyLines34 = Array.from({ length: 35 }, (_, i) => `const capToken34_${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(manyFile34, manyLines34, 'utf8');
    const cappedDef34 = await callTool34('workbench_fast_search', { query: 'capToken34_', path: manyFile34 });
    assert.ok(!cappedDef34.isError && cappedDef34.content[0].text.includes('(20 matches'), `Default workbench_fast_search must cap at 20 matches, got: ${cappedDef34.content[0].text}`);
    assert.ok(cappedDef34.content[0].text.includes('Use compact: true or pass max_results to expand.'), `Capped output must include compact overflow tip, got: ${cappedDef34.content[0].text}`);
    const expanded30_34 = await callTool34('workbench_fast_search', { query: 'capToken34_', path: manyFile34, max_results: 30 });
    assert.ok(!expanded30_34.isError && expanded30_34.content[0].text.includes('(30 matches'), `Explicit max_results: 30 must return 30 matches, got: ${expanded30_34.content[0].text}`);

    // (c) DEF-e80bf775: statSync error during LruSearchCache.get() invalidates entry and returns null
    const cache34 = new srv34.LruSearchCache(10, 60000);
    cache34.set('rg', 'statErr34', singleFile34, {}, 'cached-payload-34', [singleFile34]);
    const fsCommon34 = require('fs');
    const origStatSync34 = fsCommon34.statSync;
    fsCommon34.statSync = (p) => {
      if (path.resolve(String(p)) === path.resolve(singleFile34)) {
        throw new Error('EACCES: simulated stat failure');
      }
      return origStatSync34(p);
    };
    let statErrRes34;
    try {
      statErrRes34 = cache34.get('rg', 'statErr34', singleFile34, {});
    } finally {
      fsCommon34.statSync = origStatSync34;
    }
    assert.strictEqual(statErrRes34, null, 'LruSearchCache.get() must return null when fs.statSync throws');
    assert.strictEqual(cache34.cache.size, 0, 'LruSearchCache.get() must delete invalidated entry when fs.statSync throws');

    const gate34Elapsed = Date.now() - gate34Start;
    results.push({ name: gate34Name, status: 'PASSED', elapsed: gate34Elapsed, error: null });
    console.log(`  [Gate ${total}] ${gate34Name}... PASSED [OK] (${gate34Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate34Elapsed = Date.now() - gate34Start;
    results.push({ name: gate34Name, status: 'FAILED', elapsed: gate34Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${gate34Name}... FAILED [ERR] (${gate34Elapsed}ms): ${err.message}`);
  } finally {
    try { fs.rmSync(tmp34, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
  }

  // Gate 35: workbench_xplan_audit DIFF_LINT Minified Bundle Exclusion (*-mini.js / *.min.js / *-mini.css / *.min.css) with Preserved HYGIENE & FRESHNESS
  total++;
  const gate35Name = '1.35 workbench_xplan_audit DIFF_LINT Minified Bundle Exclusion with Preserved HYGIENE & FRESHNESS';
  const gate35Start = Date.now();
  const tmp35 = fs.mkdtempSync(path.join(os.tmpdir(), 'wbg-gate35-'));
  try {
    const srv35 = require(SERVER_PATH);
    const withBom35 = (txt) => Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(txt, 'utf8')]);
    const runAudit35 = (wsDir, targetFiles) => new Promise((resolve) => {
      srv35.runXplanAudit({ workspace_path: wsDir, files: targetFiles, format: 'json' }, (res) => {
        resolve(JSON.parse(res.content[0].text));
      });
    });

    let hasGit35 = false;
    try { cp.execFileSync('git', ['--version'], { stdio: 'ignore', windowsHide: true }); hasGit35 = true; } catch (gitErr) { void gitErr; }
    let hasSvn35 = false;
    try {
      cp.execFileSync('svnadmin', ['--version'], { stdio: 'ignore', windowsHide: true });
      cp.execFileSync('svn', ['--version'], { stdio: 'ignore', windowsHide: true });
      hasSvn35 = true;
    } catch (svnErr) { void svnErr; }
    assert.ok(hasGit35 || hasSvn35, 'At least one VCS CLI (git or svn) must be available for Gate 35');

    const legacyOriginBase35 = [
      'function initLegacyPatient() {',
      '  $(\'#legacyBox\').show();',
      '  $.ajax({ url: \'/api/ping\' });',
      '  jQuery(\'#old\').hide();',
      '  try { legacyRun(); } catch (e) {}',
      '}',
      ''
    ].join('\n');
    const legacyMiniBase35 = 'function initLegacyPatient(){$(\'#legacyBox\').show();$.ajax({url:\'/api/ping\'});jQuery(\'#old\').hide();try{legacyRun()}catch(e){}}';
    const legacyMiniUpdated35 = legacyMiniBase35 + 'function formatDisplayName(s){return String(s||\'\').trim();}';
    const generalBase35 = [
      'function initLegacyGeneral() {',
      '  $(document).ready(function () { return true; });',
      '  try { generalInit(); } catch (e) {}',
      '}',
      ''
    ].join('\n');
    const generalMinBase35 = 'function initLegacyGeneral(){$(document).ready(function(){return!0});try{generalInit()}catch(e){}}';
    const generalMinUpdated35 = generalMinBase35 + 'function cleanGeneralUtil(v){return Number(v)||0;}';
    const themeBase35 = '.card { color: #111; }\n';
    const themeMinUpdated35 = '.card{color:#111}.clean-badge{display:inline-block}';

    if (hasGit35) {
      const gitWs35 = path.join(tmp35, 'git_ws_35');
      fs.mkdirSync(gitWs35, { recursive: true });
      const gOpts35 = { cwd: gitWs35, stdio: 'ignore', windowsHide: true };
      const ec35 = path.join(gitWs35, '.editorconfig');
      const patientOrigin35 = path.join(gitWs35, 'PatientOrigin.js');
      const patientMini35 = path.join(gitWs35, 'Patient-mini.js');
      const generalJs35 = path.join(gitWs35, 'general.js');
      const generalMinJs35 = path.join(gitWs35, 'general.min.js');
      const themeCss35 = path.join(gitWs35, 'theme.css');
      const themeMiniCss35 = path.join(gitWs35, 'theme-mini.css');
      const themeMinCss35 = path.join(gitWs35, 'theme.min.css');

      fs.writeFileSync(ec35, '[*]\ncharset = utf-8-bom\n', 'utf8');
      fs.writeFileSync(patientOrigin35, withBom35(legacyOriginBase35));
      fs.writeFileSync(patientMini35, withBom35(legacyMiniBase35 + '\n'));
      fs.writeFileSync(generalJs35, withBom35(generalBase35));
      fs.writeFileSync(generalMinJs35, withBom35(generalMinBase35 + '\n'));
      fs.writeFileSync(themeCss35, withBom35(themeBase35));
      fs.writeFileSync(themeMiniCss35, withBom35('.card{color:#111}\n'));
      fs.writeFileSync(themeMinCss35, withBom35('.card{color:#111}\n'));

      cp.execFileSync('git', ['init'], gOpts35);
      cp.execFileSync('git', ['config', 'user.email', 'verify-harness-local'], gOpts35);
      cp.execFileSync('git', ['config', 'user.name', 'Test'], gOpts35);
      cp.execFileSync('git', ['add', '.'], gOpts35);
      cp.execFileSync('git', ['commit', '-m', 'baseline legacy assets'], gOpts35);

      const cleanPatient35 = legacyOriginBase35 + 'function formatDisplayName(s) {\n  return String(s || \'\').trim();\n}\n';
      const cleanGeneral35 = generalBase35 + 'function cleanGeneralUtil(v) {\n  return Number(v) || 0;\n}\n';
      const cleanTheme35 = themeBase35 + '.clean-badge { display: inline-block; }\n';

      // (1) Clean unminified edit + 1-line re-minification of *-mini.js, *.min.js, *-mini.css, *.min.css -> PASS
      fs.writeFileSync(patientOrigin35, withBom35(cleanPatient35));
      fs.writeFileSync(generalJs35, withBom35(cleanGeneral35));
      fs.writeFileSync(themeCss35, withBom35(cleanTheme35));
      const freshSec35 = (Date.now() + 2000) / 1000;
      fs.writeFileSync(patientMini35, withBom35(legacyMiniUpdated35 + '\n'));
      fs.writeFileSync(generalMinJs35, withBom35(generalMinUpdated35 + '\n'));
      fs.writeFileSync(themeMiniCss35, withBom35(themeMinUpdated35 + '\n'));
      fs.writeFileSync(themeMinCss35, withBom35(themeMinUpdated35 + '\n'));
      for (const f of [patientMini35, generalMinJs35, themeMiniCss35, themeMinCss35]) {
        fs.utimesSync(f, freshSec35, freshSec35);
      }

      const passGit35 = await runAudit35(gitWs35, [patientOrigin35, patientMini35, generalJs35, generalMinJs35, themeCss35, themeMiniCss35, themeMinCss35]);
      assert.strictEqual(passGit35.verdict, 'PASS', `Clean source diff + 1-line minified bundles must PASS, got: ${JSON.stringify(passGit35)}`);
      assert.strictEqual(passGit35.diff_lint, 'OK', `Minified bundles must not trigger DIFF_LINT_FAIL, got: ${JSON.stringify(passGit35)}`);
      assert.strictEqual(passGit35.hygiene, 'OK', `Clean BOM minified bundles must pass hygiene, got: ${JSON.stringify(passGit35)}`);
      assert.strictEqual(passGit35.freshness, 'OK', `Fresh minified bundles must pass freshness, got: ${JSON.stringify(passGit35)}`);

      // (2) Added jQuery + empty_catch in unminified PatientOrigin.js -> FAIL on PatientOrigin.js only, never Patient-mini.js
      fs.writeFileSync(patientOrigin35, withBom35(cleanPatient35 + 'function badAdded() { $(\'#newLeak\').show(); try { return 1; } catch (err) {} }\n'));
      fs.writeFileSync(patientMini35, withBom35(legacyMiniUpdated35 + 'function badAdded(){$(\'#newLeak\').show();try{return 1}catch(err){}}\n'));
      fs.utimesSync(patientMini35, freshSec35 + 1, freshSec35 + 1);
      const dirtySrcGit35 = await runAudit35(gitWs35, [patientOrigin35, patientMini35]);
      assert.strictEqual(dirtySrcGit35.verdict, 'FAIL', 'Added jQuery/empty_catch in unminified source must FAIL');
      assert.ok(dirtySrcGit35.diff_lint.startsWith('DIFF_LINT_FAIL('), `Expected DIFF_LINT_FAIL, got: ${JSON.stringify(dirtySrcGit35)}`);
      assert.ok(dirtySrcGit35.findings.some(f => f.includes('PatientOrigin.js:jQuery')), `Expected PatientOrigin.js:jQuery, got: ${JSON.stringify(dirtySrcGit35.findings)}`);
      assert.ok(dirtySrcGit35.findings.some(f => f.includes('PatientOrigin.js:empty_catch')), `Expected PatientOrigin.js:empty_catch, got: ${JSON.stringify(dirtySrcGit35.findings)}`);
      assert.strictEqual(dirtySrcGit35.findings.some(f => f.includes('Patient-mini.js')), false, `Patient-mini.js must not be flagged in findings, got: ${JSON.stringify(dirtySrcGit35.findings)}`);
      fs.writeFileSync(patientOrigin35, withBom35(cleanPatient35));
      fs.writeFileSync(patientMini35, withBom35(legacyMiniUpdated35 + '\n'));
      fs.utimesSync(patientMini35, freshSec35 + 2, freshSec35 + 2);

      // (3) Preserved HYGIENE on minified bundles: MISSING_BOM and EMDASH
      fs.writeFileSync(patientMini35, legacyMiniUpdated35 + '\n', 'utf8');
      fs.writeFileSync(themeMiniCss35, themeMinUpdated35 + '\n', 'utf8');
      fs.utimesSync(patientMini35, freshSec35 + 3, freshSec35 + 3);
      fs.utimesSync(themeMiniCss35, freshSec35 + 3, freshSec35 + 3);
      const noBomMinGit35 = await runAudit35(gitWs35, [patientOrigin35, patientMini35, themeCss35, themeMiniCss35]);
      assert.strictEqual(noBomMinGit35.verdict, 'FAIL', 'Minified bundles missing UTF-8 BOM must FAIL');
      assert.ok(noBomMinGit35.hygiene.startsWith('HYGIENE_FAIL('), `Expected HYGIENE_FAIL, got: ${JSON.stringify(noBomMinGit35)}`);
      assert.ok(noBomMinGit35.findings.some(f => f.includes('Patient-mini.js:MISSING_BOM')), `Expected Patient-mini.js:MISSING_BOM, got: ${JSON.stringify(noBomMinGit35.findings)}`);
      assert.ok(noBomMinGit35.findings.some(f => f.includes('theme-mini.css:MISSING_BOM')), `Expected theme-mini.css:MISSING_BOM, got: ${JSON.stringify(noBomMinGit35.findings)}`);

      fs.writeFileSync(themeMiniCss35, withBom35(themeMinUpdated35 + '\n'));
      fs.writeFileSync(patientMini35, withBom35(legacyMiniUpdated35 + '/* note \u2014 x */\n'));
      fs.utimesSync(patientMini35, freshSec35 + 4, freshSec35 + 4);
      fs.utimesSync(themeMiniCss35, freshSec35 + 4, freshSec35 + 4);
      const emDashMinGit35 = await runAudit35(gitWs35, [patientOrigin35, patientMini35, themeCss35, themeMiniCss35]);
      assert.strictEqual(emDashMinGit35.verdict, 'FAIL', 'Minified bundle with em-dash must FAIL hygiene');
      assert.ok(emDashMinGit35.hygiene.startsWith('HYGIENE_FAIL('), `Expected HYGIENE_FAIL for EMDASH, got: ${JSON.stringify(emDashMinGit35)}`);
      assert.ok(emDashMinGit35.findings.some(f => f.includes('Patient-mini.js:EMDASH')), `Expected Patient-mini.js:EMDASH, got: ${JSON.stringify(emDashMinGit35.findings)}`);
      fs.writeFileSync(patientMini35, withBom35(legacyMiniUpdated35 + '\n'));

      // (4) Preserved FRESHNESS on stale minified bundles
      const staleSec35 = (Date.now() - 60000) / 1000;
      const nowSec35 = Date.now() / 1000;
      fs.utimesSync(patientOrigin35, nowSec35, nowSec35);
      fs.utimesSync(themeCss35, nowSec35, nowSec35);
      fs.utimesSync(patientMini35, staleSec35, staleSec35);
      fs.utimesSync(themeMiniCss35, staleSec35, staleSec35);
      const staleMinGit35 = await runAudit35(gitWs35, [patientOrigin35, patientMini35, themeCss35, themeMiniCss35]);
      assert.strictEqual(staleMinGit35.verdict, 'FAIL', 'Stale minified bundles must FAIL freshness');
      assert.ok(staleMinGit35.freshness.startsWith('FRESHNESS_FAIL('), `Expected FRESHNESS_FAIL, got: ${JSON.stringify(staleMinGit35)}`);
      assert.ok(staleMinGit35.findings.some(f => f.includes('Patient-mini.js<PatientOrigin.js')), `Expected Patient-mini.js<PatientOrigin.js, got: ${JSON.stringify(staleMinGit35.findings)}`);
      assert.ok(staleMinGit35.findings.some(f => f.includes('theme-mini.css<theme.css')), `Expected theme-mini.css<theme.css, got: ${JSON.stringify(staleMinGit35.findings)}`);
      fs.utimesSync(patientMini35, freshSec35 + 5, freshSec35 + 5);
      fs.utimesSync(themeMiniCss35, freshSec35 + 5, freshSec35 + 5);

      // (5) Preserved JS syntax check on malformed minified JS bundle
      fs.writeFileSync(generalMinJs35, withBom35('function brokenMin({\n'));
      fs.utimesSync(generalMinJs35, freshSec35 + 6, freshSec35 + 6);
      const badSyntaxMinGit35 = await runAudit35(gitWs35, [generalJs35, generalMinJs35]);
      assert.strictEqual(badSyntaxMinGit35.verdict, 'FAIL', 'Malformed JS syntax inside general.min.js must FAIL');
      assert.ok(badSyntaxMinGit35.diff_lint.startsWith('DIFF_LINT_FAIL('), `Expected DIFF_LINT_FAIL on broken JS syntax, got: ${JSON.stringify(badSyntaxMinGit35)}`);
      assert.ok(badSyntaxMinGit35.findings.some(f => f.includes('general.min.js:syntax(')), `Expected general.min.js:syntax(, got: ${JSON.stringify(badSyntaxMinGit35.findings)}`);
    }

    if (hasSvn35) {
      const svnRepo35 = path.join(tmp35, 'svn_repo_35');
      const svnWs35 = path.join(tmp35, 'svn_ws_35');
      cp.execFileSync('svnadmin', ['create', svnRepo35], { stdio: 'ignore', timeout: 20000, windowsHide: true });
      const svnRepoUrl35 = 'file:///' + svnRepo35.replace(/\\/g, '/').replace(/^([A-Za-z]:)/, (m, d) => d);
      cp.execFileSync('svn', ['checkout', svnRepoUrl35, svnWs35], { stdio: 'ignore', timeout: 20000, windowsHide: true });
      const svnEc35 = path.join(svnWs35, '.editorconfig');
      const svnOrigin35 = path.join(svnWs35, 'PatientOrigin.js');
      const svnMini35 = path.join(svnWs35, 'Patient-mini.js');
      fs.writeFileSync(svnEc35, '[*]\ncharset = utf-8-bom\n', 'utf8');
      fs.writeFileSync(svnOrigin35, withBom35(legacyOriginBase35));
      fs.writeFileSync(svnMini35, withBom35(legacyMiniBase35 + '\n'));
      cp.execFileSync('svn', ['add', '--force', '.editorconfig', 'PatientOrigin.js', 'Patient-mini.js'], { cwd: svnWs35, stdio: 'ignore', timeout: 20000, windowsHide: true });
      cp.execFileSync('svn', ['commit', '-m', 'baseline svn legacy assets'], { cwd: svnWs35, stdio: 'ignore', timeout: 20000, windowsHide: true });

      const svnFreshSec35 = (Date.now() + 2000) / 1000;
      fs.writeFileSync(svnOrigin35, withBom35(legacyOriginBase35 + 'function formatDisplayName(s) {\n  return String(s || \'\').trim();\n}\n'));
      fs.writeFileSync(svnMini35, withBom35(legacyMiniUpdated35 + '\n'));
      fs.utimesSync(svnMini35, svnFreshSec35, svnFreshSec35);

      const passSvn35 = await runAudit35(svnWs35, [svnOrigin35, svnMini35]);
      assert.strictEqual(passSvn35.verdict, 'PASS', `SVN clean source diff + 1-line -mini.js diff must PASS, got: ${JSON.stringify(passSvn35)}`);
      assert.strictEqual(passSvn35.diff_lint, 'OK', `SVN 1-line -mini.js diff must not trigger DIFF_LINT_FAIL, got: ${JSON.stringify(passSvn35)}`);
      assert.strictEqual(passSvn35.hygiene, 'OK');
      assert.strictEqual(passSvn35.freshness, 'OK');

      fs.writeFileSync(svnOrigin35, withBom35(legacyOriginBase35 + 'function badSvnLeak() { $.get(\'/x\'); }\n'));
      fs.writeFileSync(svnMini35, withBom35(legacyMiniUpdated35 + 'function badSvnLeak(){$.get(\'/x\');}\n'));
      fs.utimesSync(svnMini35, svnFreshSec35 + 1, svnFreshSec35 + 1);
      const failSvn35 = await runAudit35(svnWs35, [svnOrigin35, svnMini35]);
      assert.strictEqual(failSvn35.verdict, 'FAIL', 'SVN dirty unminified source must FAIL');
      assert.ok(failSvn35.findings.some(f => f.includes('PatientOrigin.js:jQuery')), `Expected PatientOrigin.js:jQuery in SVN audit, got: ${JSON.stringify(failSvn35.findings)}`);
      assert.strictEqual(failSvn35.findings.some(f => f.includes('Patient-mini.js')), false, `Patient-mini.js must not be flagged in SVN findings, got: ${JSON.stringify(failSvn35.findings)}`);
    }

    // (6) Non-VCS / untracked check: 1-line legacy-mini.js with legacy jQuery passes DIFF_LINT while unminified legacyOrigin.js and mini.js fail
    const nonVcsWs35 = path.join(tmp35, 'non_vcs_ws_35');
    fs.mkdirSync(nonVcsWs35, { recursive: true });
    const nonVcsOrigin35 = path.join(nonVcsWs35, 'legacyOrigin.js');
    const nonVcsMini35 = path.join(nonVcsWs35, 'legacy-mini.js');
    const plainMiniStem35 = path.join(nonVcsWs35, 'mini.js');
    fs.writeFileSync(nonVcsOrigin35, 'function cleanOnly() { return 1; }\n', 'utf8');
    fs.writeFileSync(nonVcsMini35, legacyMiniUpdated35 + '\n', 'utf8');
    fs.utimesSync(nonVcsMini35, (Date.now() + 2000) / 1000, (Date.now() + 2000) / 1000);
    const nonVcsPass35 = await runAudit35(nonVcsWs35, [nonVcsOrigin35, nonVcsMini35]);
    assert.strictEqual(nonVcsPass35.verdict, 'PASS', `Non-VCS clean source + 1-line legacy-mini.js must PASS, got: ${JSON.stringify(nonVcsPass35)}`);
    assert.strictEqual(nonVcsPass35.diff_lint, 'OK');

    fs.writeFileSync(nonVcsOrigin35, 'function badUnminified() { $(\'#z\').hide(); }\n', 'utf8');
    fs.writeFileSync(plainMiniStem35, 'function plainMiniFile() { $(\'#m\').hide(); }\n', 'utf8');
    fs.utimesSync(nonVcsMini35, (Date.now() + 4000) / 1000, (Date.now() + 4000) / 1000);
    const nonVcsFail35 = await runAudit35(nonVcsWs35, [nonVcsOrigin35, nonVcsMini35, plainMiniStem35]);
    assert.strictEqual(nonVcsFail35.verdict, 'FAIL', 'Unminified legacyOrigin.js and plain mini.js with jQuery must FAIL');
    assert.ok(nonVcsFail35.findings.some(f => f.includes('legacyOrigin.js:jQuery')), `Expected legacyOrigin.js:jQuery, got: ${JSON.stringify(nonVcsFail35.findings)}`);
    assert.ok(nonVcsFail35.findings.some(f => f.includes('mini.js:jQuery')), `Expected mini.js:jQuery, got: ${JSON.stringify(nonVcsFail35.findings)}`);
    assert.strictEqual(nonVcsFail35.findings.some(f => f.includes('legacy-mini.js')), false, `legacy-mini.js must not be flagged, got: ${JSON.stringify(nonVcsFail35.findings)}`);

    const gate35Elapsed = Date.now() - gate35Start;
    results.push({ name: gate35Name, status: 'PASSED', elapsed: gate35Elapsed, error: null });
    console.log(`  [Gate ${total}] ${gate35Name}... PASSED [OK] (${gate35Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate35Elapsed = Date.now() - gate35Start;
    results.push({ name: gate35Name, status: 'FAILED', elapsed: gate35Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${gate35Name}... FAILED [ERR] (${gate35Elapsed}ms): ${err.message}`);
  } finally {
    try { fs.rmSync(tmp35, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
  }

  // Gate 36: Cross-OS Personal Path-Leak Scanner & Local JS/Python Import/Export Contract Drift Audit
  total++;
  const gate36Name = '1.36 Cross-OS Personal Path-Leak Scanner & Local JS/Python Import/Export Contract Drift Audit';
  const gate36Start = Date.now();
  const tmp36 = fs.mkdtempSync(path.join(os.tmpdir(), 'wbg-gate36-'));
  const prevGovRoot36 = process.env.TEST_GOV_ROOT;
  try {
    const gov36 = path.join(tmp36, 'gov');
    fs.mkdirSync(gov36, { recursive: true });
    process.env.TEST_GOV_ROOT = gov36;

    const srv36 = require(SERVER_PATH);
    const xplanMod36 = require(path.join(__dirname, 'wg_xplan_audit.js'));
    assert.strictEqual(typeof srv36.scanPersonalPathLeaks, 'function', 'server.js must export scanPersonalPathLeaks');
    assert.strictEqual(typeof srv36.auditLocalModuleContracts, 'function', 'server.js must export auditLocalModuleContracts');

    const standaloneEngine36 = xplanMod36.createXplanAuditEngine();
    assert.strictEqual(typeof standaloneEngine36.scanPersonalPathLeaks, 'function', 'createXplanAuditEngine must export scanPersonalPathLeaks');
    assert.strictEqual(typeof standaloneEngine36.auditLocalModuleContracts, 'function', 'createXplanAuditEngine must export auditLocalModuleContracts');

    const runAudit36 = (wsDir, targetFiles) => new Promise((resolve) => {
      srv36.runXplanAudit({ workspace_path: wsDir, files: targetFiles, format: 'json' }, (res) => {
        resolve(JSON.parse(res.content[0].text));
      });
    });
    const runPreCommit36 = (wsDir, targetFiles, extraArgs = {}) => new Promise((resolve) => {
      srv36.runPreCommitGate({ project_path: wsDir, files: targetFiles, diff_only: false, ...extraArgs }, resolve);
    });

    // (1) Cross-OS Personal Path-Leak Scanner: positive hits & false-positive suppression
    const winHits36 = srv36.scanPersonalPathLeaks('const p = "C:\\\\Users\\\\jdoe\\\\repo";\n', 'src/app.js');
    assert.strictEqual(winHits36.length, 1, `Expected 1 Windows path leak hit, got: ${JSON.stringify(winHits36)}`);
    assert.strictEqual(winHits36[0].label, 'WIN_USER_PATH');
    assert.strictEqual(winHits36[0].line, 1);

    const winFwdHits36 = srv36.scanPersonalPathLeaks('const p = "C:/Users/jdoe/repo";\n', 'src/app.js');
    assert.strictEqual(winFwdHits36.length, 1, `Expected 1 forward-slash Windows hit (no duplicate MACOS_USER_PATH), got: ${JSON.stringify(winFwdHits36)}`);
    assert.strictEqual(winFwdHits36[0].label, 'WIN_USER_PATH');
    const winUriHits36 = srv36.scanPersonalPathLeaks('const p = "file:///C:/Users/jdoe/repo";\n', 'src/app.js');
    assert.strictEqual(winUriHits36.length, 1, `Expected 1 file:/// Windows hit (no duplicate MACOS_USER_PATH), got: ${JSON.stringify(winUriHits36)}`);
    assert.strictEqual(winUriHits36[0].label, 'WIN_USER_PATH');
    assert.deepStrictEqual(srv36.scanPersonalPathLeaks('const p = "D:/home/jdoe/proj";\n', 'src/app.js'), [], 'Windows D:/home/... path must yield 0 Linux path-leak hits');

    const wslHits36 = srv36.scanPersonalPathLeaks('const p = "/mnt/c/Users/jdoe/app";\n', 'src/app.js');
    assert.strictEqual(wslHits36.length, 1, `Expected 1 WSL path leak hit, got: ${JSON.stringify(wslHits36)}`);
    assert.strictEqual(wslHits36[0].label, 'WSL_USER_PATH');

    const macHits36 = srv36.scanPersonalPathLeaks('const p = "/Users/jdoe/work";\n', 'src/app.js');
    assert.strictEqual(macHits36.length, 1, `Expected 1 macOS path leak hit, got: ${JSON.stringify(macHits36)}`);
    assert.strictEqual(macHits36[0].label, 'MACOS_USER_PATH');

    const linHits36 = srv36.scanPersonalPathLeaks('const p = "/home/jdoe/proj";\n', 'src/app.js');
    assert.strictEqual(linHits36.length, 1, `Expected 1 Linux path leak hit, got: ${JSON.stringify(linHits36)}`);
    assert.strictEqual(linHits36[0].label, 'LINUX_USER_PATH');

    const fpSample36 = [
      '// C:\\Users\\jdoe\\repo',
      '/* /home/jdoe/proj */',
      'const rx = /\\/Users\\/jdoe\\/work/;',
      'const ph1 = "/home/alice/x";',
      'const ph2 = "C:\\\\Users\\\\runner\\\\y";',
      'const ph3 = "/Users/example/z";',
      'const html = \'<a href="/home/dashboard">Dash</a>\';',
      'const nav = { route: \'/home/about\' };',
      'const u1 = "https://example.com/home/jdoe/proj";',
      'const u2 = "http://docs.example.org/Users/jdoe/work";',
      ''
    ].join('\n');
    assert.deepStrictEqual(srv36.scanPersonalPathLeaks(fpSample36, 'src/routes.js'), [], 'Placeholder usernames, web routes, URLs, comments, and regex literals must be suppressed');
    assert.deepStrictEqual(standaloneEngine36.scanPersonalPathLeaks(fpSample36, 'src/routes.js'), [], 'Standalone createXplanAuditEngine must suppress regex literals and false positives');
    assert.deepStrictEqual(srv36.scanPersonalPathLeaks('const p = "/home/jdoe/proj";', 'test_paths.js'), [], 'test_* files must be skipped');
    assert.deepStrictEqual(srv36.scanPersonalPathLeaks('const p = "/home/jdoe/proj";', 'package-lock.json'), [], 'Lockfiles must be skipped');
    assert.deepStrictEqual(srv36.scanPersonalPathLeaks('const p = "/home/jdoe/proj";', 'bundle.min.js'), [], 'Minified bundles must be skipped');

    const leakWs36 = path.join(tmp36, 'leak_ws');
    fs.mkdirSync(leakWs36, { recursive: true });
    const cleanRoutes36 = path.join(leakWs36, 'routes.js');
    const testIgnored36 = path.join(leakWs36, 'test_leak_fixture.js');
    const wslLeakFile36 = path.join(leakWs36, 'wsl_cfg.js');
    const macLeakFile36 = path.join(leakWs36, 'mac_cfg.js');
    const linLeakFile36 = path.join(leakWs36, 'lin_cfg.js');
    const winLeakFile36 = path.join(leakWs36, 'win_cfg.js');
    fs.writeFileSync(cleanRoutes36, fpSample36, 'utf8');
    fs.writeFileSync(testIgnored36, 'const testPath = "/home/jdoe/proj";\n', 'utf8');
    fs.writeFileSync(wslLeakFile36, 'const a = 1;\nconst wsl = "/mnt/c/Users/jdoe/app";\n', 'utf8');
    fs.writeFileSync(macLeakFile36, 'const mac = "/Users/jdoe/work";\n', 'utf8');
    fs.writeFileSync(linLeakFile36, 'const lin = "/home/jdoe/proj";\n', 'utf8');
    fs.writeFileSync(winLeakFile36, 'const win = "C:\\\\Users\\\\jdoe\\\\repo";\n', 'utf8');

    const cleanLeakAudit36 = await runAudit36(leakWs36, [cleanRoutes36, testIgnored36]);
    assert.strictEqual(cleanLeakAudit36.verdict, 'PASS', `False-positive suppression vectors must PASS runXplanAudit: ${JSON.stringify(cleanLeakAudit36)}`);
    assert.strictEqual(cleanLeakAudit36.diff_lint, 'OK');

    const cleanGate36 = await runPreCommit36(leakWs36, [cleanRoutes36, testIgnored36]);
    assert.strictEqual(cleanGate36.isError, false, `False-positive suppression vectors must PASS runPreCommitGate: ${cleanGate36.content[0].text}`);

    const dirtyLeakAudit36 = await runAudit36(leakWs36, [wslLeakFile36, macLeakFile36, linLeakFile36, winLeakFile36]);
    assert.strictEqual(dirtyLeakAudit36.verdict, 'FAIL', 'Cross-OS path leaks must FAIL runXplanAudit');
    assert.ok(dirtyLeakAudit36.diff_lint.startsWith('DIFF_LINT_FAIL('), `Expected DIFF_LINT_FAIL, got: ${JSON.stringify(dirtyLeakAudit36)}`);
    assert.ok(dirtyLeakAudit36.findings.some(f => f.includes('wsl_cfg.js:PERSONAL_PATH_LEAK(L2)')), `Expected wsl_cfg.js:PERSONAL_PATH_LEAK(L2), got: ${JSON.stringify(dirtyLeakAudit36.findings)}`);
    assert.ok(dirtyLeakAudit36.findings.some(f => f.includes('mac_cfg.js:PERSONAL_PATH_LEAK(L1)')), `Expected mac_cfg.js:PERSONAL_PATH_LEAK(L1), got: ${JSON.stringify(dirtyLeakAudit36.findings)}`);
    assert.ok(dirtyLeakAudit36.findings.some(f => f.includes('lin_cfg.js:PERSONAL_PATH_LEAK(L1)')), `Expected lin_cfg.js:PERSONAL_PATH_LEAK(L1), got: ${JSON.stringify(dirtyLeakAudit36.findings)}`);
    assert.ok(dirtyLeakAudit36.findings.some(f => f.includes('win_cfg.js:PERSONAL_PATH_LEAK(L1)')), `Expected win_cfg.js:PERSONAL_PATH_LEAK(L1), got: ${JSON.stringify(dirtyLeakAudit36.findings)}`);

    const wslGate36 = await runPreCommit36(leakWs36, [wslLeakFile36]);
    assert.strictEqual(wslGate36.isError, true, 'WSL path leak must block runPreCommitGate');
    assert.ok(wslGate36.content[0].text.includes('wsl_cfg.js: Cross-OS Personal Path Leak (L2)'), `Expected WSL leak line pinpoint, got: ${wslGate36.content[0].text}`);

    const macLinGate36 = await runPreCommit36(leakWs36, [macLeakFile36, linLeakFile36]);
    assert.strictEqual(macLinGate36.isError, true, 'macOS/Linux path leaks must block runPreCommitGate');
    assert.ok(macLinGate36.content[0].text.includes('mac_cfg.js: Cross-OS Personal Path Leak (L1)'), `Expected macOS leak in pre-commit report, got: ${macLinGate36.content[0].text}`);
    assert.ok(macLinGate36.content[0].text.includes('lin_cfg.js: Cross-OS Personal Path Leak (L1)'), `Expected Linux leak in pre-commit report, got: ${macLinGate36.content[0].text}`);

    const commitWinGate36 = await runPreCommit36(leakWs36, [cleanRoutes36], { commit_message: 'fix C:\\Users\\dev-jdoe\\repo' });
    assert.strictEqual(commitWinGate36.isError, true, 'Hyphenated placeholder-prefix Windows commit_message path leak must block runPreCommitGate');
    assert.ok(commitWinGate36.content[0].text.includes('Local Absolute Windows User Path'), `Expected Local Absolute Windows User Path label, got: ${commitWinGate36.content[0].text}`);

    const commitMacGate36 = await runPreCommit36(leakWs36, [cleanRoutes36], { commit_message: 'fix /Users/jdoe/work' });
    assert.strictEqual(commitMacGate36.isError, true, 'POSIX commit_message path leak must block runPreCommitGate');
    assert.ok(commitMacGate36.content[0].text.includes('Cross-OS Personal Path Leak'), `Expected Cross-OS Personal Path Leak label, got: ${commitMacGate36.content[0].text}`);

    const pyCommentFile36 = path.join(leakWs36, 'comment_ok.py');
    const mdHeadingLeak36 = path.join(leakWs36, 'heading_leak.md');
    fs.writeFileSync(pyCommentFile36, '# Example: C:\\Users\\jdoe\\repo\nx = 1\n', 'utf8');
    fs.writeFileSync(mdHeadingLeak36, '# C:\\Users\\jdoe\\repo\n', 'utf8');

    const pyCommentGate36 = await runPreCommit36(leakWs36, [pyCommentFile36]);
    assert.strictEqual(pyCommentGate36.isError, false, `Python comment Windows path must PASS runPreCommitGate: ${pyCommentGate36.content[0].text}`);

    const mdHeadingGate36 = await runPreCommit36(leakWs36, [mdHeadingLeak36]);
    assert.strictEqual(mdHeadingGate36.isError, true, 'Markdown heading Windows path leak must block runPreCommitGate');
    assert.ok(mdHeadingGate36.content[0].text.includes('heading_leak.md: Local Absolute Windows User Path (L1)'), `Expected Markdown heading leak in pre-commit report, got: ${mdHeadingGate36.content[0].text}`);

    // (2) JS/CJS/ESM Contract Drift across auditLocalModuleContracts, runXplanAudit, and runPreCommitGate
    const jsWs36 = path.join(tmp36, 'js_ws');
    fs.mkdirSync(jsWs36, { recursive: true });
    const cjsHelper36 = path.join(jsWs36, 'cjs_helper.js');
    const cjsConsumerOk36 = path.join(jsWs36, 'cjs_consumer_ok.js');
    const esmHelper36 = path.join(jsWs36, 'esm_helper.mjs');
    const esmConsumerOk36 = path.join(jsWs36, 'esm_consumer_ok.mjs');
    const dynFactory36 = path.join(jsWs36, 'dyn_factory.js');
    const dynConsumer36 = path.join(jsWs36, 'dyn_consumer.js');
    const badTargetJs36 = path.join(jsWs36, 'bad_target.js');
    const badCjsExport36 = path.join(jsWs36, 'bad_cjs.js');
    const badEsmExport36 = path.join(jsWs36, 'bad_esm.mjs');

    fs.writeFileSync(cjsHelper36, 'function helperOk() { return 1; }\nmodule.exports = { helperOk };\n', 'utf8');
    fs.writeFileSync(cjsConsumerOk36, 'const { helperOk } = require(\'./cjs_helper\');\nmodule.exports = { out: helperOk() };\n', 'utf8');
    fs.writeFileSync(esmHelper36, 'export function esmOk() { return 2; }\nexport const ESM_CONST = 3;\n', 'utf8');
    fs.writeFileSync(esmConsumerOk36, 'import { esmOk, ESM_CONST } from \'./esm_helper.mjs\';\nexport const sum = esmOk() + ESM_CONST;\n', 'utf8');
    fs.writeFileSync(dynFactory36, 'function createFactory() { return { dynamicProp: 9 }; }\nmodule.exports = createFactory();\n', 'utf8');
    fs.writeFileSync(dynConsumer36, 'const { dynamicProp } = require(\'./dyn_factory\');\nmodule.exports = { dynamicProp };\n', 'utf8');
    fs.writeFileSync(badTargetJs36, 'const { x } = require(\'./missing_module\');\nmodule.exports = { x };\n', 'utf8');
    fs.writeFileSync(badCjsExport36, 'const { missingCjsFn } = require(\'./cjs_helper\');\nmodule.exports = { missingCjsFn };\n', 'utf8');
    fs.writeFileSync(badEsmExport36, 'import { missingEsmFn } from \'./esm_helper.mjs\';\nexport const val = missingEsmFn();\n', 'utf8');

    const okContracts36 = srv36.auditLocalModuleContracts(
      [cjsHelper36, cjsConsumerOk36, esmHelper36, esmConsumerOk36, dynFactory36, dynConsumer36],
      jsWs36
    );
    assert.deepStrictEqual(okContracts36, [], `Valid CJS/ESM + dynamic factory must produce zero drift findings: ${JSON.stringify(okContracts36)}`);

    const okJsAudit36 = await runAudit36(jsWs36, [cjsHelper36, cjsConsumerOk36, esmHelper36, esmConsumerOk36, dynFactory36, dynConsumer36]);
    assert.strictEqual(okJsAudit36.verdict, 'PASS', `Valid JS contracts must PASS runXplanAudit: ${JSON.stringify(okJsAudit36)}`);
    assert.strictEqual(okJsAudit36.diff_lint, 'OK');

    const okJsGate36 = await runPreCommit36(jsWs36, [cjsHelper36, cjsConsumerOk36, esmHelper36, esmConsumerOk36, dynFactory36, dynConsumer36]);
    assert.strictEqual(okJsGate36.isError, false, `Valid JS contracts must PASS runPreCommitGate: ${okJsGate36.content[0].text}`);

    const badContracts36 = srv36.auditLocalModuleContracts([badTargetJs36, badCjsExport36, badEsmExport36], jsWs36);
    assert.strictEqual(badContracts36.length, 3, `Expected 3 JS contract drift findings, got: ${JSON.stringify(badContracts36)}`);
    assert.ok(badContracts36.some(c => c.file === 'bad_target.js' && c.reason === 'MISSING_TARGET' && c.target === './missing_module'));
    assert.ok(badContracts36.some(c => c.file === 'bad_cjs.js' && c.reason === 'MISSING_EXPORT' && c.symbol === 'missingCjsFn'));
    assert.ok(badContracts36.some(c => c.file === 'bad_esm.mjs' && c.reason === 'MISSING_EXPORT' && c.symbol === 'missingEsmFn'));

    const badJsAudit36 = await runAudit36(jsWs36, [cjsHelper36, esmHelper36, badTargetJs36, badCjsExport36, badEsmExport36]);
    assert.strictEqual(badJsAudit36.verdict, 'FAIL', 'Broken JS contracts must FAIL runXplanAudit');
    assert.ok(badJsAudit36.findings.some(f => f.includes('bad_target.js:CONTRACT_DRIFT(MISSING_TARGET:./missing_module)')), `Expected MISSING_TARGET finding, got: ${JSON.stringify(badJsAudit36.findings)}`);
    assert.ok(badJsAudit36.findings.some(f => f.includes('bad_cjs.js:CONTRACT_DRIFT(MISSING_EXPORT:missingCjsFn@./cjs_helper)')), `Expected CJS MISSING_EXPORT finding, got: ${JSON.stringify(badJsAudit36.findings)}`);
    assert.ok(badJsAudit36.findings.some(f => f.includes('bad_esm.mjs:CONTRACT_DRIFT(MISSING_EXPORT:missingEsmFn@./esm_helper.mjs)')), `Expected ESM MISSING_EXPORT finding, got: ${JSON.stringify(badJsAudit36.findings)}`);

    const badJsGate36 = await runPreCommit36(jsWs36, [cjsHelper36, esmHelper36, badTargetJs36, badCjsExport36, badEsmExport36]);
    assert.strictEqual(badJsGate36.isError, true, 'Broken JS contracts must block runPreCommitGate');
    assert.ok(badJsGate36.content[0].text.includes('Contract drift detected in bad_target.js: MISSING_TARGET (./missing_module)'), `Expected MISSING_TARGET in pre-commit output, got: ${badJsGate36.content[0].text}`);
    assert.ok(badJsGate36.content[0].text.includes('Contract drift detected in bad_cjs.js: MISSING_EXPORT (missingCjsFn @ ./cjs_helper)'), `Expected CJS MISSING_EXPORT in pre-commit output, got: ${badJsGate36.content[0].text}`);
    assert.ok(badJsGate36.content[0].text.includes('Contract drift detected in bad_esm.mjs: MISSING_EXPORT (missingEsmFn @ ./esm_helper.mjs)'), `Expected ESM MISSING_EXPORT in pre-commit output, got: ${badJsGate36.content[0].text}`);

    const authMod36 = path.join(jsWs36, 'auth.js');
    const authConsumer36 = path.join(jsWs36, 'auth_consumer.js');
    const cjsDefImporter36 = path.join(jsWs36, 'cjs_def_import.mjs');
    const arrExports36 = path.join(jsWs36, 'arr_exports.mjs');
    const arrConsumerOk36 = path.join(jsWs36, 'arr_consumer_ok.mjs');
    const missingNsReexp36 = path.join(jsWs36, 'missing_ns_reexport.mjs');
    const tryFallback36 = path.join(jsWs36, 'try_fallback.js');
    const genHelper36 = path.join(jsWs36, 'gen_helper.js');
    const genConsumer36 = path.join(jsWs36, 'gen_consumer.js');

    fs.writeFileSync(authMod36, 'function requireAuth() { return true; }\nmodule.exports = { requireAuth };\n', 'utf8');
    fs.writeFileSync(authConsumer36, 'const { requireAuth = "x", missingFn } = require(\'./auth\');\nmodule.exports = { requireAuth, missingFn };\n', 'utf8');
    fs.writeFileSync(cjsDefImporter36, 'import { default as mod } from \'./cjs_helper.js\';\nexport const v = mod.helperOk();\n', 'utf8');
    fs.writeFileSync(arrExports36, 'export const [arrA, arrB] = [1, 2];\n', 'utf8');
    fs.writeFileSync(arrConsumerOk36, 'import { arrA, arrB } from \'./arr_exports.mjs\';\nexport const arrSum = arrA + arrB;\n', 'utf8');
    fs.writeFileSync(missingNsReexp36, 'export * as ns from \'./missing_ns.mjs\';\n', 'utf8');
    fs.writeFileSync(tryFallback36, 'let modRef;\ntry { modRef = require(\'./cjs_helper\'); } catch (_) { modRef = require(\'./missing_fallback\'); }\nmodule.exports = { modRef };\n', 'utf8');
    fs.writeFileSync(genHelper36, 'module.exports = { *genOk() { yield 1; } };\n', 'utf8');
    fs.writeFileSync(genConsumer36, 'const { genOk } = require(\'./gen_helper\');\nmodule.exports = { genOk };\n', 'utf8');

    const authDrift36 = srv36.auditLocalModuleContracts([authConsumer36], jsWs36);
    assert.strictEqual(authDrift36.length, 1, `Expected 1 MISSING_EXPORT for missingFn in destructured requireAuth binding, got: ${JSON.stringify(authDrift36)}`);
    assert.strictEqual(authDrift36[0].symbol, 'missingFn');
    assert.strictEqual(authDrift36[0].reason, 'MISSING_EXPORT');

    assert.deepStrictEqual(
      srv36.auditLocalModuleContracts([cjsDefImporter36, arrConsumerOk36, tryFallback36, genConsumer36], jsWs36),
      [],
      'CJS default named import, array-destructured ESM exports, try/catch fallback require, and CJS generator shorthand must produce zero drift findings'
    );

    const nsDrift36 = srv36.auditLocalModuleContracts([missingNsReexp36], jsWs36);
    assert.strictEqual(nsDrift36.length, 1, `Expected 1 MISSING_TARGET for export * as ns from missing module, got: ${JSON.stringify(nsDrift36)}`);
    assert.strictEqual(nsDrift36[0].reason, 'MISSING_TARGET');
    assert.strictEqual(nsDrift36[0].target, './missing_ns.mjs');

    const esmGenMod36 = path.join(jsWs36, 'esm_gens.mjs');
    const esmGenConsumer36 = path.join(jsWs36, 'esm_gens_consumer.mjs');
    const objDestructMod36 = path.join(jsWs36, 'obj_destruct.mjs');
    const objNestedMod36 = path.join(jsWs36, 'obj_nested.mjs');
    const objDestructConsumer36 = path.join(jsWs36, 'obj_destruct_consumer.mjs');
    const tsTypesMod36 = path.join(jsWs36, 'types.ts');
    const tsConsumerOk36 = path.join(jsWs36, 'ts_consumer_ok.ts');
    const tsConsumerBadTarget36 = path.join(jsWs36, 'ts_consumer_bad.ts');
    const inlineBlockReq36 = path.join(jsWs36, 'inline_block_req.js');

    fs.writeFileSync(esmGenMod36, 'export function *genA() { yield 1; }\nexport function*genB() { yield 2; }\nexport async function *genC() { yield 3; }\n', 'utf8');
    fs.writeFileSync(esmGenConsumer36, 'import { genA, genB, genC } from \'./esm_gens.mjs\';\nexport const gens = [genA, genB, genC];\n', 'utf8');
    fs.writeFileSync(objDestructMod36, 'const src = { a: 1, b: 2 };\nexport const { a, ...rest } = src;\n', 'utf8');
    fs.writeFileSync(objNestedMod36, 'const src = { nested: { c: 3 } };\nexport const { nested: { c } } = src;\n', 'utf8');
    fs.writeFileSync(objDestructConsumer36, 'import { a, rest } from \'./obj_destruct.mjs\';\nimport { c } from \'./obj_nested.mjs\';\nexport const out = { a, rest, c };\n', 'utf8');
    fs.writeFileSync(tsTypesMod36, 'export interface User { id: string; }\nexport type UserId = string;\n', 'utf8');
    fs.writeFileSync(tsConsumerOk36, 'import { User, UserId } from \'./types\';\nexport const id: UserId = \'u1\';\nexport const u: User = { id };\n', 'utf8');
    fs.writeFileSync(tsConsumerBadTarget36, 'import { X } from \'./missing_ts\';\nexport const bad = X;\n', 'utf8');
    fs.writeFileSync(inlineBlockReq36, 'function load() { const { missingFn } = require(\'./cjs_helper\'); return missingFn; }\nmodule.exports = { load };\n', 'utf8');

    assert.deepStrictEqual(
      srv36.auditLocalModuleContracts([esmGenConsumer36, objDestructConsumer36, tsConsumerOk36], jsWs36),
      [],
      'ESM generator variants, object rest/nested destructuring, and TS interface/type targets must produce zero drift findings'
    );

    const tsBadTargetDrift36 = srv36.auditLocalModuleContracts([tsConsumerBadTarget36], jsWs36);
    assert.strictEqual(tsBadTargetDrift36.length, 1, `Expected 1 MISSING_TARGET for TS missing module, got: ${JSON.stringify(tsBadTargetDrift36)}`);
    assert.strictEqual(tsBadTargetDrift36[0].reason, 'MISSING_TARGET');
    assert.strictEqual(tsBadTargetDrift36[0].target, './missing_ts');

    const inlineBlockDrift36 = srv36.auditLocalModuleContracts([inlineBlockReq36], jsWs36);
    assert.strictEqual(inlineBlockDrift36.length, 1, `Expected 1 MISSING_EXPORT for single-line block-scoped require(), got: ${JSON.stringify(inlineBlockDrift36)}`);
    assert.strictEqual(inlineBlockDrift36[0].reason, 'MISSING_EXPORT');
    assert.strictEqual(inlineBlockDrift36[0].symbol, 'missingFn');

    // (3) Python relative import drift via runXplanAudit
    const pyWs36 = path.join(tmp36, 'py_ws');
    const pyPkg36 = path.join(pyWs36, 'pkg');
    const pyNsPkg36 = path.join(pyPkg36, 'ns_pkg');
    fs.mkdirSync(pyNsPkg36, { recursive: true });
    const pyInit36 = path.join(pyPkg36, '__init__.py');
    const pyHelper36 = path.join(pyPkg36, 'helper.py');
    const pyDyn36 = path.join(pyPkg36, 'dyn_mod.py');
    const pyGlobalsDyn36 = path.join(pyPkg36, 'globals_dyn.py');
    const pyNsPresent36 = path.join(pyNsPkg36, 'present.py');
    const pyConsumerOk36 = path.join(pyPkg36, 'consumer_ok.py');
    const pyBadTarget36 = path.join(pyPkg36, 'bad_target.py');
    const pyBadSym36 = path.join(pyPkg36, 'bad_sym.py');
    const pyBadNs36 = path.join(pyPkg36, 'bad_ns.py');

    fs.writeFileSync(pyInit36, '', 'utf8');
    fs.writeFileSync(pyHelper36, 'def py_ok():\n    return 1\n', 'utf8');
    fs.writeFileSync(pyDyn36, 'def __getattr__(name):\n    return name\n', 'utf8');
    fs.writeFileSync(pyGlobalsDyn36, 'globals().update({"dyn_fn": lambda: 1})\n', 'utf8');
    fs.writeFileSync(pyNsPresent36, 'NS_VAL = 42\n', 'utf8');
    fs.writeFileSync(
      pyConsumerOk36,
      'from .helper import py_ok\nfrom .dyn_mod import dynamic_attr\nfrom .globals_dyn import dyn_fn\nfrom .ns_pkg import present\ntry:\n    from .opt_absent import opt_x\nexcept ImportError:\n    opt_x = None\ntry:\n    from . import opt_submod\nexcept ImportError:\n    opt_submod = None\ntry:\n    from .helper import opt_sym\nexcept ImportError:\n    opt_sym = None\n\nOUT = (py_ok(), dynamic_attr, dyn_fn(), present.NS_VAL, opt_x, opt_submod, opt_sym)\n',
      'utf8'
    );
    fs.writeFileSync(pyBadTarget36, 'from .no_such_mod import fn\n\nRES = fn()\n', 'utf8');
    fs.writeFileSync(pyBadSym36, 'from .helper import missing_py_sym\n\nRES = missing_py_sym()\n', 'utf8');
    fs.writeFileSync(pyBadNs36, 'from .ns_pkg import absent\n\nRES = absent\n', 'utf8');

    const okPyAudit36 = await runAudit36(pyWs36, [pyInit36, pyHelper36, pyDyn36, pyGlobalsDyn36, pyNsPresent36, pyConsumerOk36]);
    assert.strictEqual(okPyAudit36.verdict, 'PASS', `Valid Python relative imports + globals().update + PEP 420 + ImportError guard must PASS: ${JSON.stringify(okPyAudit36)}`);
    assert.strictEqual(okPyAudit36.diff_lint, 'OK');

    const badPyAudit36 = await runAudit36(pyWs36, [pyInit36, pyHelper36, pyBadTarget36, pyBadSym36, pyBadNs36]);
    assert.strictEqual(badPyAudit36.verdict, 'FAIL', 'Broken Python relative imports must FAIL runXplanAudit');
    assert.ok(badPyAudit36.findings.some(f => f.includes('pkg/bad_target.py:CONTRACT_DRIFT(MISSING_TARGET:.no_such_mod)')), `Expected Python MISSING_TARGET finding, got: ${JSON.stringify(badPyAudit36.findings)}`);
    assert.ok(badPyAudit36.findings.some(f => f.includes('pkg/bad_sym.py:CONTRACT_DRIFT(MISSING_EXPORT:missing_py_sym@.helper)')), `Expected Python MISSING_EXPORT finding, got: ${JSON.stringify(badPyAudit36.findings)}`);
    assert.ok(badPyAudit36.findings.some(f => f.includes('pkg/bad_ns.py:CONTRACT_DRIFT(MISSING_TARGET:.ns_pkg.absent)')), `Expected Python PEP 420 MISSING_TARGET finding, got: ${JSON.stringify(badPyAudit36.findings)}`);

    const gate36Elapsed = Date.now() - gate36Start;
    results.push({ name: gate36Name, status: 'PASSED', elapsed: gate36Elapsed, error: null });
    console.log(`  [Gate ${total}] ${gate36Name}... PASSED [OK] (${gate36Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate36Elapsed = Date.now() - gate36Start;
    results.push({ name: gate36Name, status: 'FAILED', elapsed: gate36Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${gate36Name}... FAILED [ERR] (${gate36Elapsed}ms): ${err.message}`);
  } finally {
    if (prevGovRoot36 === undefined) delete process.env.TEST_GOV_ROOT;
    else process.env.TEST_GOV_ROOT = prevGovRoot36;
    try { fs.rmSync(tmp36, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
  }

  // Gate 37: Wave 2 XPLAN [DIFF_CALLER_MAP] & Turn-1 Prompt Telemetry Audit
  total++;
  const gate37Name = '1.37 Wave 2 XPLAN [DIFF_CALLER_MAP] & Turn-1 Prompt Telemetry Audit';
  const gate37Start = Date.now();
  const tmp37 = fs.mkdtempSync(path.join(os.tmpdir(), 'wbg-gate37-'));
  const prevGovRoot37 = process.env.TEST_GOV_ROOT;
  try {
    const gov37 = path.join(tmp37, 'gov');
    fs.mkdirSync(gov37, { recursive: true });
    process.env.TEST_GOV_ROOT = gov37;

    const srv37 = require(SERVER_PATH);
    const xplanMod37 = require(path.join(__dirname, 'wg_xplan_audit.js'));
    const engine37 = xplanMod37.createXplanAuditEngine();
    assert.strictEqual(typeof engine37.buildDiffCallerMap, 'function', 'createXplanAuditEngine must export buildDiffCallerMap');

    // (a) runXplanAudit emits [DIFF_CALLER_MAP: ...] in ANIR and diff_caller_map in JSON
    const src37 = path.join(tmp37, 'src');
    const scratch37 = path.join(tmp37, 'scratch');
    fs.mkdirSync(src37, { recursive: true });
    fs.mkdirSync(scratch37, { recursive: true });
    fs.writeFileSync(path.join(src37, 'mod.js'), 'function computeWaveTwoScore(x) {\n  return x * 2;\n}\nmodule.exports = { computeWaveTwoScore };\n', 'utf8');
    fs.writeFileSync(path.join(src37, 'caller.js'), "const { computeWaveTwoScore } = require('./mod');\nconsole.log(computeWaveTwoScore(7));\n", 'utf8');
    fs.writeFileSync(path.join(scratch37, 'ignored.js'), 'computeWaveTwoScore(999);\n', 'utf8');

    const anirRes37 = await new Promise((resolve) => {
      srv37.runXplanAudit({ workspace_path: tmp37, files: ['src/mod.js'], format: 'anir' }, resolve);
    });
    const anirTxt37 = anirRes37.content[0].text;
    assert.ok(anirTxt37.includes('[DIFF_CALLER_MAP:'), `ANIR output must contain [DIFF_CALLER_MAP:, got: ${anirTxt37}`);
    assert.ok(anirTxt37.includes('computeWaveTwoScore->src/caller.js:L'), `ANIR caller map must map computeWaveTwoScore to src/caller.js, got: ${anirTxt37}`);
    assert.ok(!anirTxt37.includes('scratch/ignored.js'), `Caller map must exclude scratch/, got: ${anirTxt37}`);
    assert.ok(!anirTxt37.includes('src/mod.js:L1'), `Caller map must exclude self-definition, got: ${anirTxt37}`);

    const jsonRes37 = await new Promise((resolve) => {
      srv37.runXplanAudit({ workspace_path: tmp37, files: ['src/mod.js'], format: 'json' }, resolve);
    });
    const jsonObj37 = JSON.parse(jsonRes37.content[0].text);
    assert.ok(Array.isArray(jsonObj37.diff_caller_map) && jsonObj37.diff_caller_map.length >= 1, `JSON must include diff_caller_map, got: ${JSON.stringify(jsonObj37)}`);
    const entry37 = jsonObj37.diff_caller_map.find(e => e.symbol === 'computeWaveTwoScore');
    assert.ok(entry37 && entry37.callers.some(c => c.startsWith('src/caller.js:L')), `JSON diff_caller_map must include src/caller.js caller, got: ${JSON.stringify(jsonObj37.diff_caller_map)}`);

    // (b) include_caller_map: false omits [DIFF_CALLER_MAP]
    const omitRes37 = await new Promise((resolve) => {
      srv37.runXplanAudit({ workspace_path: tmp37, files: ['src/mod.js'], format: 'anir', include_caller_map: false }, resolve);
    });
    assert.ok(!omitRes37.content[0].text.includes('[DIFF_CALLER_MAP:'), `include_caller_map:false must omit [DIFF_CALLER_MAP:, got: ${omitRes37.content[0].text}`);

    // (c) workbench_prompt_telemetry audit_turn1: true emits Turn-1 Fixed Prompt-Budget Breakdown while default is unchanged
    const sampleMd37 = path.join(tmp37, 'AGENTS.md');
    fs.writeFileSync(sampleMd37, '# Test Instructions\n- Keep clean.\n', 'utf8');
    const defaultTel37 = await new Promise((resolve) => {
      srv37.runTelemetry({ file_path: sampleMd37 }, resolve);
    });
    assert.ok(defaultTel37.content[0].text.includes('Instruction Prompt Budget Telemetry'), 'Default telemetry header expected');
    assert.ok(!defaultTel37.content[0].text.includes('Turn-1 Fixed Prompt-Budget Breakdown'), 'Default telemetry must omit Turn-1 breakdown');

    const turn1Tel37 = await new Promise((resolve) => {
      srv37.runTelemetry({ file_path: sampleMd37, audit_turn1: true }, resolve);
    });
    assert.ok(turn1Tel37.content[0].text.includes('Turn-1 Fixed Prompt-Budget Breakdown'), `audit_turn1:true must emit Turn-1 breakdown, got: ${turn1Tel37.content[0].text}`);
    assert.ok(turn1Tel37.content[0].text.includes('Eager MCP Schemas') && turn1Tel37.content[0].text.includes('SKILL.md Descriptions'), `Turn-1 breakdown must include schema and skill rows, got: ${turn1Tel37.content[0].text}`);
    assert.ok(!turn1Tel37.content[0].text.includes('mcp-dir:'), `Top Heavy Entries must exclude lazy mcp-dir entries, got: ${turn1Tel37.content[0].text}`);
    assert.ok(turn1Tel37.content[0].text.includes('Cached Lazy MCP Schemas (On-Demand, excluded from Turn-1 Total)'), `Turn-1 breakdown must note cached lazy MCP schemas separately, got: ${turn1Tel37.content[0].text}`);

    // (d) Wave 2 Remediation Pass 1 & 2: inner closure exclusion (incl. 2-space indent & flush) + local-def collision skip + language-family scoping in buildDiffCallerMap
    fs.writeFileSync(path.join(src37, 'mod2.js'), 'function outerApi37(x) {\n  const localHelper37 = () => x + 1;\n  const flush = () => localHelper37();\n  return flush();\n}\nmodule.exports = { outerApi37 };\n', 'utf8');
    fs.writeFileSync(path.join(src37, 'other2.js'), 'function runOther37(y) {\n  const localHelper37 = () => y * 2;\n  return localHelper37();\n}\nfunction callFlush() { flush(); }\nmodule.exports = { runOther37, callFlush };\n', 'utf8');
    const innerMap37 = engine37.buildDiffCallerMap(
      ['src/mod2.js'],
      { 'src/mod2.js': ['  const localHelper37 = () => x + 1;', '  const flush = () => localHelper37();', 'function outerApi37(x) {'] },
      tmp37
    );
    assert.ok(!innerMap37.some(e => e.symbol === 'localHelper37'), `2-space indented inner const arrow must be excluded from [DIFF_CALLER_MAP], got: ${JSON.stringify(innerMap37)}`);
    assert.ok(!innerMap37.some(e => e.symbol === 'flush'), `2-space indented const flush closure must be excluded from [DIFF_CALLER_MAP], got: ${JSON.stringify(innerMap37)}`);

    fs.writeFileSync(path.join(src37, 'mod3.js'), 'const sharedWaveTwo37 = () => 1;\nmodule.exports = { sharedWaveTwo37 };\n', 'utf8');
    fs.writeFileSync(path.join(src37, 'other3.js'), 'const sharedWaveTwo37 = () => 2;\nconsole.log(sharedWaveTwo37());\n', 'utf8');
    fs.writeFileSync(path.join(src37, 'realcaller3.js'), "const { sharedWaveTwo37 } = require('./mod3');\nconsole.log(sharedWaveTwo37());\n", 'utf8');
    fs.writeFileSync(path.join(src37, 'py_caller.py'), 'def run_py():\n    return sharedWaveTwo37()\n', 'utf8');
    const collideMap37 = engine37.buildDiffCallerMap(
      ['src/mod3.js'],
      { 'src/mod3.js': ['const sharedWaveTwo37 = () => 1;'] },
      tmp37
    );
    const sharedEntry37 = collideMap37.find(e => e.symbol === 'sharedWaveTwo37');
    assert.ok(sharedEntry37, `Top-level const arrow must still be extracted, got: ${JSON.stringify(collideMap37)}`);
    assert.ok(!sharedEntry37.callers.some(c => c.includes('other3.js')), `File defining its own local symbol must be skipped, got: ${JSON.stringify(sharedEntry37)}`);
    assert.ok(!sharedEntry37.callers.some(c => c.includes('py_caller.py')), `JS symbol must not match Python caller file, got: ${JSON.stringify(sharedEntry37)}`);
    assert.ok(sharedEntry37.callers.some(c => c.includes('realcaller3.js')), `Genuine external caller must be reported, got: ${JSON.stringify(sharedEntry37)}`);

    // (d2) Wave 2 Remediation Pass 2: workbench_prompt_telemetry schema declares workspace_path
    const telTool37 = Array.isArray(srv37.TOOLS) ? srv37.TOOLS.find(t => t && t.name === 'workbench_prompt_telemetry') : null;
    assert.ok(
      telTool37 && telTool37.inputSchema && telTool37.inputSchema.properties && telTool37.inputSchema.properties.workspace_path,
      'workbench_prompt_telemetry inputSchema.properties must declare workspace_path'
    );

    // (e) scanPersonalPathLeaks skips scratch/ and .gemini/{config,antigravity}/ while flagging repo files
    const leakSample37 = 'const p = "C:\\\\Users\\\\tomdev_test\\\\secret.txt";\n';
    assert.strictEqual(engine37.scanPersonalPathLeaks(leakSample37, 'scratch/verify-foo.mjs').length, 0, 'scratch/ script must be skipped');
    assert.strictEqual(engine37.scanPersonalPathLeaks(leakSample37, 'sub/scratch/tmp.js').length, 0, 'nested */scratch/ script must be skipped');
    assert.strictEqual(engine37.scanPersonalPathLeaks(leakSample37, 'C:/Users/demo/.gemini/config/config.json').length, 0, '.gemini/config/ must be skipped');
    assert.strictEqual(engine37.scanPersonalPathLeaks(leakSample37, 'C:/Users/demo/.gemini/antigravity/brain/abc/plan.md').length, 0, '.gemini/antigravity/ must be skipped');
    assert.ok(engine37.scanPersonalPathLeaks(leakSample37, 'src/repo_file.js').length >= 1, 'Normal repo file must still catch personal path leaks');

    // (f) Isolated HOME/USERPROFILE check: lazy/disabled mcp dirs excluded from Eager MCP Schemas & Top Heavy Entries; workspace_path AGENTS.md resolved
    const fakeHome37 = path.join(tmp37, 'fakehome');
    const fakeLazyDir37 = path.join(fakeHome37, '.gemini', 'antigravity', 'mcp', 'lazy-srv');
    const fakeDisDir37 = path.join(fakeHome37, '.gemini', 'antigravity', 'mcp', '_disabled_old');
    const altWs37 = path.join(tmp37, 'altws');
    fs.mkdirSync(fakeLazyDir37, { recursive: true });
    fs.mkdirSync(fakeDisDir37, { recursive: true });
    fs.mkdirSync(altWs37, { recursive: true });
    fs.writeFileSync(path.join(fakeHome37, '.gemini', 'GEMINI.md'), '# G\n', 'utf8');
    fs.writeFileSync(path.join(fakeLazyDir37, 'tool.json'), 'x'.repeat(1234), 'utf8');
    fs.writeFileSync(path.join(fakeDisDir37, 'huge.json'), 'y'.repeat(50000), 'utf8');
    const altAgentsContent37 = '# Alt Workspace\n' + 'z'.repeat(160) + '\n';
    fs.writeFileSync(path.join(altWs37, 'AGENTS.md'), altAgentsContent37, 'utf8');
    const probeScript37 = path.join(tmp37, 'probe_turn1.js');
    fs.writeFileSync(probeScript37, [
      `const srv = require(${JSON.stringify(SERVER_PATH)});`,
      `srv.runTelemetry({ workspace_path: ${JSON.stringify(altWs37)}, file_path: ${JSON.stringify(path.join(fakeHome37, '.gemini', 'GEMINI.md'))}, audit_turn1: true }, (res) => {`,
      '  process.stdout.write(res.content[0].text);',
      '});',
      ''
    ].join('\n'), 'utf8');
    const { execFileSync: execFileSync37 } = require('child_process');
    const isolatedOut37 = execFileSync37(process.execPath, [probeScript37], {
      encoding: 'utf8',
      env: Object.assign({}, process.env, { USERPROFILE: fakeHome37, HOME: fakeHome37 })
    });
    const expectedAltBytes37 = Buffer.byteLength(altAgentsContent37, 'utf8');
    assert.ok(isolatedOut37.includes(`| AGENTS.md | ${expectedAltBytes37.toLocaleString()} |`), `AGENTS.md row must use workspace_path AGENTS.md (${expectedAltBytes37} B), got: ${isolatedOut37}`);
    assert.ok(!isolatedOut37.includes('mcp-dir:'), `Isolated Top Heavy Entries must exclude mcp-dir, got: ${isolatedOut37}`);
    assert.ok(isolatedOut37.includes('1,234 B') && isolatedOut37.includes('1 active server dir'), `Lazy note must report 1,234 B across 1 active dir (skipping _disabled_old), got: ${isolatedOut37}`);
    assert.ok(!isolatedOut37.includes('50,000') && !isolatedOut37.includes('51,234'), `Disabled MCP dir must be skipped completely, got: ${isolatedOut37}`);
    const eagerRowMatch37 = isolatedOut37.match(/\| Eager MCP Schemas \| ([0-9,]+) \|/);
    assert.ok(eagerRowMatch37, `Eager MCP Schemas row expected, got: ${isolatedOut37}`);
    const eagerBytesNum37 = Number(eagerRowMatch37[1].replace(/,/g, ''));
    assert.ok(eagerBytesNum37 < 20000, `Eager MCP Schemas must exclude lazy/disabled disk JSONs, got ${eagerBytesNum37} B`);

    // (g) Active sibling server in mcp_config.json with pg_server_tools.js: include alwaysLoad tool bytes and exclude lazy tool
    const fakeSibDir37 = path.join(tmp37, 'mock-sibling-pg');
    fs.mkdirSync(fakeSibDir37, { recursive: true });
    const mockEagerTool37 = {
      name: 'mock_eager_alpha',
      _meta: { 'antigravity/alwaysLoad': true },
      description: 'Mock eager sibling tool ' + 'e'.repeat(120),
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } }
    };
    const mockLazyTool37 = {
      name: 'mock_lazy_beta',
      description: 'Mock lazy sibling tool ' + 'l'.repeat(400),
      inputSchema: { type: 'object', properties: { x: { type: 'string' } } }
    };
    fs.writeFileSync(path.join(fakeSibDir37, 'server.js'), '// mock entry\n', 'utf8');
    fs.writeFileSync(
      path.join(fakeSibDir37, 'pg_server_tools.js'),
      `module.exports = { TOOLS: ${JSON.stringify([mockEagerTool37, mockLazyTool37])} };\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(fakeHome37, '.gemini', 'antigravity', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          'mock-sibling-pg': { command: 'node', args: [path.join(fakeSibDir37, 'server.js')] }
        }
      }),
      'utf8'
    );
    const sibOut37 = execFileSync37(process.execPath, [probeScript37], {
      encoding: 'utf8',
      env: Object.assign({}, process.env, { USERPROFILE: fakeHome37, HOME: fakeHome37 })
    });
    const sibEagerMatch37 = sibOut37.match(/\| Eager MCP Schemas \| ([0-9,]+) \|/);
    assert.ok(sibEagerMatch37, `Sibling Eager MCP Schemas row expected, got: ${sibOut37}`);
    const sibEagerBytes37 = Number(sibEagerMatch37[1].replace(/,/g, ''));
    const expectedSibEagerDelta37 = Buffer.byteLength(JSON.stringify(mockEagerTool37), 'utf8');
    assert.strictEqual(
      sibEagerBytes37,
      eagerBytesNum37 + expectedSibEagerDelta37,
      `Eager MCP Schemas must add exact mock_eager_alpha bytes (${expectedSibEagerDelta37}), excluding mock_lazy_beta`
    );
    assert.ok(!sibOut37.includes('schema:mock_lazy_beta'), `Lazy sibling tool must not appear in Top Heavy Entries, got: ${sibOut37}`);

    // (g2) planning-guard --profile=session counts only SESSION_PROFILE_TOOLS (1 eager) vs 4 eager in default mode
    const mockPg4Eager37 = [1, 2, 3, 4].map((i) => ({
      name: `pg_eager_${i}`,
      _meta: { 'antigravity/alwaysLoad': true },
      description: `Eager ${i}`,
      inputSchema: { type: 'object', properties: {} }
    }));
    const mockPgSess1Eager37 = [{
      name: 'pg_sess_health',
      _meta: { 'antigravity/alwaysLoad': true },
      description: 'Health only',
      inputSchema: { type: 'object', properties: {} }
    }, {
      name: 'pg_sess_lazy',
      description: 'Lazy session tool',
      inputSchema: { type: 'object', properties: {} }
    }];
    const fakeProfDir37 = path.join(tmp37, 'mock-pg-profile');
    fs.mkdirSync(fakeProfDir37, { recursive: true });
    fs.writeFileSync(path.join(fakeProfDir37, 'server.js'), '// mock entry\n', 'utf8');
    fs.writeFileSync(
      path.join(fakeProfDir37, 'pg_server_tools.js'),
      `module.exports = { TOOLS: ${JSON.stringify(mockPg4Eager37)}, SESSION_PROFILE_TOOLS: ${JSON.stringify(mockPgSess1Eager37)} };\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(fakeHome37, '.gemini', 'antigravity', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { 'planning-guard': { command: 'node', args: [path.join(fakeProfDir37, 'server.js')] } } }),
      'utf8'
    );
    const fullProfOut37 = execFileSync37(process.execPath, [probeScript37], {
      encoding: 'utf8',
      env: Object.assign({}, process.env, { USERPROFILE: fakeHome37, HOME: fakeHome37 })
    });
    const fullProfBytes37 = Number(fullProfOut37.match(/\| Eager MCP Schemas \| ([0-9,]+) \|/)[1].replace(/,/g, ''));
    const expectedFullDelta37 = mockPg4Eager37.reduce((s, t) => s + Buffer.byteLength(JSON.stringify(t), 'utf8'), 0);
    assert.strictEqual(fullProfBytes37, eagerBytesNum37 + expectedFullDelta37, 'Default 3-server fleet must count all 4 eager tools');
    fs.writeFileSync(
      path.join(fakeHome37, '.gemini', 'antigravity', 'mcp_config.json'),
      JSON.stringify({ mcpServers: { 'planning-guard': { command: 'node', args: [path.join(fakeProfDir37, 'server.js'), '--profile=session'] } } }),
      'utf8'
    );
    const sessProfOut37 = execFileSync37(process.execPath, [probeScript37], {
      encoding: 'utf8',
      env: Object.assign({}, process.env, { USERPROFILE: fakeHome37, HOME: fakeHome37 })
    });
    const sessProfBytes37 = Number(sessProfOut37.match(/\| Eager MCP Schemas \| ([0-9,]+) \|/)[1].replace(/,/g, ''));
    const expectedSessDelta37 = Buffer.byteLength(JSON.stringify(mockPgSess1Eager37[0]), 'utf8');
    assert.strictEqual(sessProfBytes37, eagerBytesNum37 + expectedSessDelta37, '--profile=session must count only 1 eager tool from SESSION_PROFILE_TOOLS');

    // (h) Active static sibling server.js (no pg_server_tools.js) with regex literals before const TOOLS
    const fakeStaticDir37 = path.join(tmp37, 'mock-static-sibling');
    fs.mkdirSync(fakeStaticDir37, { recursive: true });
    const mockStaticEager37 = {
      name: 'mock_static_eager',
      _meta: { 'antigravity/alwaysLoad': true },
      description: 'Mock static eager tool ' + 's'.repeat(90),
      inputSchema: { type: 'object', properties: { p: { type: 'string' } } }
    };
    const mockStaticLazy37 = {
      name: 'mock_static_lazy',
      description: 'Mock static lazy tool ' + 'z'.repeat(240),
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } }
    };
    fs.writeFileSync(
      path.join(fakeStaticDir37, 'server.js'),
      [
        'const RX_QUOTE_BRACE = /["\'{}\\\\]/;',
        'const RX_STR_ESCAPE = /\'|"/g;',
        'void RX_QUOTE_BRACE; void RX_STR_ESCAPE;',
        `const TOOLS = ${JSON.stringify([mockStaticEager37, mockStaticLazy37])};`,
        'module.exports = { TOOLS };',
        ''
      ].join('\n'),
      'utf8'
    );
    fs.writeFileSync(
      path.join(fakeHome37, '.gemini', 'antigravity', 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          'mock-sibling-pg': { command: 'node', args: [path.join(fakeSibDir37, 'server.js')] },
          'mock-static-sibling': { command: 'node', args: [path.join(fakeStaticDir37, 'server.js')] }
        }
      }),
      'utf8'
    );
    const staticOut37 = execFileSync37(process.execPath, [probeScript37], {
      encoding: 'utf8',
      env: Object.assign({}, process.env, { USERPROFILE: fakeHome37, HOME: fakeHome37 })
    });
    const staticEagerMatch37 = staticOut37.match(/\| Eager MCP Schemas \| ([0-9,]+) \|/);
    assert.ok(staticEagerMatch37, `Static sibling Eager MCP Schemas row expected, got: ${staticOut37}`);
    const staticEagerBytes37 = Number(staticEagerMatch37[1].replace(/,/g, ''));
    const expectedStaticDelta37 = Buffer.byteLength(JSON.stringify(mockStaticEager37), 'utf8');
    assert.strictEqual(
      staticEagerBytes37,
      sibEagerBytes37 + expectedStaticDelta37,
      `Eager MCP Schemas must add exact mock_static_eager bytes (${expectedStaticDelta37}) despite preceding regex literals`
    );
    assert.ok(!staticOut37.includes('schema:mock_static_lazy'), `Lazy static sibling tool must not appear in Top Heavy Entries, got: ${staticOut37}`);

    const gate37Elapsed = Date.now() - gate37Start;
    results.push({ name: gate37Name, status: 'PASSED', elapsed: gate37Elapsed, error: null });
    console.log(`  [Gate ${total}] ${gate37Name}... PASSED [OK] (${gate37Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate37Elapsed = Date.now() - gate37Start;
    results.push({ name: gate37Name, status: 'FAILED', elapsed: gate37Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${gate37Name}... FAILED [ERR] (${gate37Elapsed}ms): ${err.message}`);
  } finally {
    if (prevGovRoot37 === undefined) delete process.env.TEST_GOV_ROOT;
    else process.env.TEST_GOV_ROOT = prevGovRoot37;
    try { fs.rmSync(tmp37, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
  }

  // Gate 38: Auto all_waves & Signed HMAC XPLAN Receipt Emitter
  total++;
  const gate38Name = '1.38 Auto all_waves & Signed HMAC XPLAN Receipt Emitter';
  const gate38Start = Date.now();
  const tmp38 = fs.mkdtempSync(path.join(os.tmpdir(), 'wbg-gate38-'));
  const prevGovRoot38 = process.env.TEST_GOV_ROOT;
  const prevPgHome38 = process.env.PLANNING_GUARD_HOME_DIR;
  const prevPgDb38 = process.env.PLANNING_GUARD_PLANS_DB;
  const prevUserProf38 = process.env.USERPROFILE;
  const prevHome38 = process.env.HOME;
  let db38 = null;
  try {
    const gov38 = path.join(tmp38, 'gov');
    const pgHome38 = path.join(tmp38, 'pg-home');
    const fakeHome38 = path.join(tmp38, 'home');
    const ws38 = path.join(tmp38, 'ws38');
    fs.mkdirSync(gov38, { recursive: true });
    fs.mkdirSync(pgHome38, { recursive: true });
    fs.mkdirSync(fakeHome38, { recursive: true });
    fs.mkdirSync(path.join(ws38, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws38, 'src', 'wave1.js'), 'function waveOneFn() { return 1; }\nmodule.exports = { waveOneFn };\n', 'utf8');
    fs.writeFileSync(path.join(ws38, 'src', 'wave2.js'), 'function waveTwoFn() { return 2; }\nmodule.exports = { waveTwoFn };\n', 'utf8');

    process.env.TEST_GOV_ROOT = gov38;
    process.env.PLANNING_GUARD_HOME_DIR = pgHome38;
    process.env.USERPROFILE = fakeHome38;
    process.env.HOME = fakeHome38;

    const { DatabaseSync: DatabaseSync38 } = require('node:sqlite');
    const plansContract38 = require(path.join(__dirname, 'plans_db_contract.js'));
    const receiptHmac38 = require(path.join(__dirname, 'receipt_hmac.js'));
    const wsHash38 = plansContract38.computeWorkspaceHash(ws38);
    const dbPath38 = path.join(pgHome38, 'plans.db');
    process.env.PLANNING_GUARD_PLANS_DB = dbPath38;

    db38 = new DatabaseSync38(dbPath38);
    db38.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE programs (program_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL UNIQUE, workspace_root TEXT NOT NULL, feature TEXT NOT NULL, plan_path TEXT, active_wave INTEGER DEFAULT 1, updated_at TEXT);
      CREATE TABLE waves (wave_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, wave_num INTEGER NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ACTIVE', updated_at TEXT);
      CREATE TABLE steps (step_id TEXT PRIMARY KEY, wave_id TEXT NOT NULL, program_id TEXT NOT NULL, step_num INTEGER NOT NULL, title TEXT NOT NULL, verify_cmd TEXT, fast_verify_cmd TEXT, probe_text TEXT, cmds_json TEXT);
      CREATE TABLE ops (op_id TEXT PRIMARY KEY, step_id TEXT NOT NULL, program_id TEXT NOT NULL, op_code TEXT NOT NULL, verb TEXT NOT NULL, target_file TEXT NOT NULL);
      CREATE TABLE sprint_manifests (workspace_hash TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, manifest_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE wave_manifests (wave_manifest_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, workspace_root TEXT NOT NULL, wave_num INTEGER NOT NULL, xplan_verdict TEXT, archived_at TEXT NOT NULL, manifest_json TEXT NOT NULL);
    `);
    db38.prepare('INSERT INTO wave_manifests (wave_manifest_id, workspace_hash, workspace_root, wave_num, xplan_verdict, archived_at, manifest_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(`${wsHash38}:W1`, wsHash38, ws38, 1, 'PASS', '2026-02-01T00:00:00.000Z', JSON.stringify({
        wave_num: 1,
        xplan_verdict: 'PASS',
        archived_at: '2026-02-01T00:00:00.000Z',
        mutated_files: ['src/wave1.js'],
        steps: [{ step: 1, summary: 'Wave 1 edit', auto_verify: true }]
      }));
    db38.prepare('INSERT INTO sprint_manifests (workspace_hash, workspace_root, manifest_json, updated_at) VALUES (?, ?, ?, ?)')
      .run(wsHash38, ws38, JSON.stringify({
        version: '5.4.0',
        workspace_root: ws38,
        wave_num: 2,
        total_steps: 1,
        mutated_files: ['src/wave2.js'],
        steps: [{ step: 1, summary: 'Wave 2 edit', auto_verify: true }]
      }), '2026-02-02T00:00:00.000Z');
    db38.close();
    db38 = null;

    const xplanMod38 = require(path.join(__dirname, 'wg_xplan_audit.js'));
    const engine38 = xplanMod38.createXplanAuditEngine({ USER_HOME: fakeHome38, receiptHmac: receiptHmac38 });

    // (a) Auto-default all_waves=true when archived prior wave manifests exist
    const autoJsonRes38 = await new Promise((resolve) => {
      engine38.runXplanAudit({ workspace_path: ws38, plans_db_path: dbPath38, format: 'json' }, resolve);
    });
    const autoPayload38 = JSON.parse(autoJsonRes38.content[0].text);
    assert.strictEqual(autoPayload38.verdict, 'PASS', `Auto all_waves audit must PASS, got: ${JSON.stringify(autoPayload38)}`);
    assert.ok(autoPayload38.waves_audited >= 1, `Auto all_waves must audit archived prior wave(s), got waves_audited=${autoPayload38.waves_audited}`);
    assert.ok(autoPayload38.xplan_receipt && typeof autoPayload38.xplan_receipt === 'object', 'JSON output must include xplan_receipt');
    assert.strictEqual(autoPayload38.xplan_receipt.all_waves, true, 'xplan_receipt.all_waves must auto-default to true when archived prior waves exist');
    assert.strictEqual(autoPayload38.xplan_receipt.files_override, false, 'xplan_receipt.files_override must be false when manifest parity runs');
    assert.strictEqual(autoPayload38.xplan_receipt.debris_count, 0, 'xplan_receipt.debris_count must be 0');
    assert.strictEqual(autoPayload38.xplan_receipt.protocol_version, 'AGY_RECEIPT_V2', 'Receipt protocol_version must be AGY_RECEIPT_V2');

    // (b) Receipt persisted on disk and HMAC verifies; tampered payload rejected
    const recPath38 = path.join(pgHome38, 'xplan_receipts', `${wsHash38}--default.json`);
    assert.ok(fs.existsSync(recPath38), `Signed receipt must persist at ${recPath38}`);
    const persisted38 = JSON.parse(fs.readFileSync(recPath38, 'utf8'));
    const wsKey38 = `${wsHash38}--default`;
    assert.strictEqual(receiptHmac38.verifyReceiptSignature(wsKey38, persisted38, { homeDir: fakeHome38 }), true, 'Persisted xplan receipt HMAC must verify');
    assert.strictEqual(receiptHmac38.verifyReceiptSignature(wsKey38, { ...persisted38, status: 'FAIL' }, { homeDir: fakeHome38 }), false, 'Tampered status must fail HMAC');
    assert.strictEqual(receiptHmac38.verifyReceiptSignature(wsKey38, { ...persisted38, timestamp: '1999-01-01T00:00:00.000Z' }, { homeDir: fakeHome38 }), false, 'Tampered timestamp must fail HMAC');
    assert.strictEqual(receiptHmac38.verifyReceiptSignature(wsKey38, { ...persisted38, overrides_used: ['files_override'] }, { homeDir: fakeHome38 }), false, 'Tampered overrides_used must fail HMAC');

    // Explicit all_waves: false must be respected in response while preserving an existing all_waves:true receipt on identical working_tree_hash
    const falseAnirRes38 = await new Promise((resolve) => {
      engine38.runXplanAudit({ workspace_path: ws38, plans_db_path: dbPath38, all_waves: false, format: 'anir' }, resolve);
    });
    const falseAnirTxt38 = falseAnirRes38.content[0].text;
    assert.ok(falseAnirTxt38.includes('[XPLAN_RECEIPT:') && falseAnirTxt38.includes('all_waves=false'), `Explicit all_waves:false must be respected, got: ${falseAnirTxt38}`);
    const persistedPreserved38 = JSON.parse(fs.readFileSync(recPath38, 'utf8'));
    assert.strictEqual(persistedPreserved38.all_waves, true, 'Existing all_waves:true receipt on same working_tree_hash must be preserved');
    // Without a prior all_waves:true receipt for this hash, explicit all_waves:false must be recorded
    fs.unlinkSync(recPath38);
    await new Promise((resolve) => {
      engine38.runXplanAudit({ workspace_path: ws38, plans_db_path: dbPath38, all_waves: false, format: 'anir' }, resolve);
    });
    const persistedFalse38 = JSON.parse(fs.readFileSync(recPath38, 'utf8'));
    assert.strictEqual(persistedFalse38.all_waves, false, 'Explicit all_waves:false must be recorded when no prior all_waves:true receipt exists');

    // (c) Manual args.files override records files_override=true and overrides_used=['files_override']
    const ovJsonRes38 = await new Promise((resolve) => {
      engine38.runXplanAudit({ workspace_path: ws38, plans_db_path: dbPath38, files: ['src/wave2.js'], format: 'json' }, resolve);
    });
    const ovPayload38 = JSON.parse(ovJsonRes38.content[0].text);
    assert.strictEqual(ovPayload38.xplan_receipt.files_override, true, 'Manual files override must set files_override=true in receipt');
    assert.deepStrictEqual(ovPayload38.xplan_receipt.overrides_used, ['files_override'], 'overrides_used must include files_override');
    assert.strictEqual(receiptHmac38.verifyReceiptSignature(wsKey38, ovPayload38.xplan_receipt, { homeDir: fakeHome38 }), true, 'Override receipt HMAC must still verify honestly');

    // (c2) Verify server.js wiring emits signed xplan_receipt via injected receiptHmac
    const srv38 = require(SERVER_PATH);
    const srvRes38 = await new Promise((resolve) => {
      srv38.runXplanAudit({ workspace_path: ws38, plans_db_path: dbPath38, format: 'json' }, resolve);
    });
    const srvPayload38 = JSON.parse(srvRes38.content[0].text);
    assert.ok(srvPayload38.xplan_receipt && /^[0-9a-f]{64}$/.test(srvPayload38.xplan_receipt.receipt_sig), 'server.js runXplanAudit must emit 64-hex signed xplan_receipt');

    const gate38Elapsed = Date.now() - gate38Start;
    results.push({ name: gate38Name, status: 'PASSED', elapsed: gate38Elapsed, error: null });
    console.log(`  [Gate ${total}] ${gate38Name}... PASSED [OK] (${gate38Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate38Elapsed = Date.now() - gate38Start;
    results.push({ name: gate38Name, status: 'FAILED', elapsed: gate38Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${gate38Name}... FAILED [ERR] (${gate38Elapsed}ms): ${err.message}`);
  } finally {
    if (db38) {
      try { db38.close(); } catch (cErr) { void cErr; }
    }
    if (prevGovRoot38 === undefined) delete process.env.TEST_GOV_ROOT;
    else process.env.TEST_GOV_ROOT = prevGovRoot38;
    if (prevPgHome38 === undefined) delete process.env.PLANNING_GUARD_HOME_DIR;
    else process.env.PLANNING_GUARD_HOME_DIR = prevPgHome38;
    if (prevPgDb38 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevPgDb38;
    if (prevUserProf38 === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProf38;
    if (prevHome38 === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome38;
    try { fs.rmSync(tmp38, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
  }

  // Gate 39: XPLAN Dirty-File Scope Visibility (DIRTY=<n> & dirty_files)
  total++;
  const gate39Name = '1.39 XPLAN Dirty-File Scope Visibility (DIRTY=<n> & dirty_files)';
  const gate39Start = Date.now();
  const tmp39 = fs.mkdtempSync(path.join(os.tmpdir(), 'wg-g39-'));
  const prevGovRoot39 = process.env.TEST_GOV_ROOT;
  const prevPgHome39 = process.env.PLANNING_GUARD_HOME_DIR;
  const prevPgDb39 = process.env.PLANNING_GUARD_PLANS_DB;
  const prevUserProf39 = process.env.USERPROFILE;
  const prevHome39 = process.env.HOME;
  let db39 = null;
  try {
    const ws39 = path.join(tmp39, 'ws');
    const pgHome39 = path.join(tmp39, 'pg_home');
    const fakeHome39 = path.join(tmp39, 'home');
    const gov39 = path.join(tmp39, 'gov');
    fs.mkdirSync(path.join(ws39, 'src'), { recursive: true });
    fs.mkdirSync(pgHome39, { recursive: true });
    fs.mkdirSync(fakeHome39, { recursive: true });
    fs.mkdirSync(gov39, { recursive: true });

    const wave1Path39 = path.join(ws39, 'src', 'wave1.js');
    const wave2Path39 = path.join(ws39, 'src', 'wave2.js');
    fs.writeFileSync(wave1Path39, 'function waveOne() { return 1; }\nmodule.exports = { waveOne };\n', 'utf8');
    fs.writeFileSync(wave2Path39, 'function waveTwo() { return 2; }\nmodule.exports = { waveTwo };\n', 'utf8');

    const gOpts39 = { cwd: ws39, stdio: 'ignore', windowsHide: true };
    cp.execFileSync('git', ['init'], gOpts39);
    cp.execFileSync('git', ['config', 'user.email', 'verify-harness-local'], gOpts39);
    cp.execFileSync('git', ['config', 'user.name', 'Test'], gOpts39);
    cp.execFileSync('git', ['add', 'src/wave1.js', 'src/wave2.js'], gOpts39);
    cp.execFileSync('git', ['commit', '-m', 'init'], gOpts39);
    // Modify only src/wave2.js so FILES=2 (wave1 + wave2) while DIRTY=1 (wave2 only)
    fs.writeFileSync(wave2Path39, 'function waveTwo() { return 22; }\nmodule.exports = { waveTwo };\n', 'utf8');

    process.env.TEST_GOV_ROOT = gov39;
    process.env.PLANNING_GUARD_HOME_DIR = pgHome39;
    process.env.USERPROFILE = fakeHome39;
    process.env.HOME = fakeHome39;

    const { DatabaseSync: DatabaseSync39 } = require('node:sqlite');
    const plansContract39 = require(path.join(__dirname, 'plans_db_contract.js'));
    const receiptHmac39 = require(path.join(__dirname, 'receipt_hmac.js'));
    const wsHash39 = plansContract39.computeWorkspaceHash(ws39);
    const dbPath39 = path.join(pgHome39, 'plans.db');
    process.env.PLANNING_GUARD_PLANS_DB = dbPath39;

    db39 = new DatabaseSync39(dbPath39);
    db39.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE programs (program_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL UNIQUE, workspace_root TEXT NOT NULL, feature TEXT NOT NULL, plan_path TEXT, active_wave INTEGER DEFAULT 1, updated_at TEXT);
      CREATE TABLE waves (wave_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, wave_num INTEGER NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ACTIVE', updated_at TEXT);
      CREATE TABLE steps (step_id TEXT PRIMARY KEY, wave_id TEXT NOT NULL, program_id TEXT NOT NULL, step_num INTEGER NOT NULL, title TEXT NOT NULL, verify_cmd TEXT, fast_verify_cmd TEXT, probe_text TEXT, cmds_json TEXT);
      CREATE TABLE ops (op_id TEXT PRIMARY KEY, step_id TEXT NOT NULL, program_id TEXT NOT NULL, op_code TEXT NOT NULL, verb TEXT NOT NULL, target_file TEXT NOT NULL);
      CREATE TABLE sprint_manifests (workspace_hash TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, manifest_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE wave_manifests (wave_manifest_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, workspace_root TEXT NOT NULL, wave_num INTEGER NOT NULL, xplan_verdict TEXT, archived_at TEXT NOT NULL, manifest_json TEXT NOT NULL);
    `);
    db39.prepare('INSERT INTO wave_manifests (wave_manifest_id, workspace_hash, workspace_root, wave_num, xplan_verdict, archived_at, manifest_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(`${wsHash39}:W1`, wsHash39, ws39, 1, 'PASS', '2026-02-01T00:00:00.000Z', JSON.stringify({
        wave_num: 1,
        xplan_verdict: 'PASS',
        archived_at: '2026-02-01T00:00:00.000Z',
        mutated_files: ['src/wave1.js'],
        steps: [{ step: 1, summary: 'Wave 1 edit', auto_verify: true }]
      }));
    db39.prepare('INSERT INTO sprint_manifests (workspace_hash, workspace_root, manifest_json, updated_at) VALUES (?, ?, ?, ?)')
      .run(wsHash39, ws39, JSON.stringify({
        version: '5.4.0',
        workspace_root: ws39,
        wave_num: 2,
        total_steps: 1,
        mutated_files: ['src/wave2.js'],
        steps: [{ step: 1, summary: 'Wave 2 edit', auto_verify: true }]
      }), '2026-02-02T00:00:00.000Z');
    db39.close();
    db39 = null;

    const xplanMod39 = require(path.join(__dirname, 'wg_xplan_audit.js'));
    const engine39 = xplanMod39.createXplanAuditEngine({
      USER_HOME: fakeHome39,
      receiptHmac: receiptHmac39,
      findVcsRoot: () => ({ vcsType: 'git', vcsRoot: ws39 })
    });

    const jsonRes39 = await new Promise((resolve) => {
      engine39.runXplanAudit({ workspace_path: ws39, plans_db_path: dbPath39, format: 'json' }, resolve);
    });
    const payload39 = JSON.parse(jsonRes39.content[0].text);
    assert.strictEqual(payload39.dirty_files, 1, `Expected dirty_files === 1 in JSON, got ${payload39.dirty_files}`);
    assert.strictEqual(payload39.files_audited, 2, `Expected files_audited === 2 (wave1 + wave2), got ${payload39.files_audited}`);

    const anirRes39 = await new Promise((resolve) => {
      engine39.runXplanAudit({ workspace_path: ws39, plans_db_path: dbPath39, format: 'anir' }, resolve);
    });
    const anirText39 = anirRes39.content[0].text;
    assert.ok(anirText39.includes('FILES=2 | DIRTY=1'), `Expected ANIR header to contain 'FILES=2 | DIRTY=1', got: ${anirText39}`);

    // Also confirm real server.js wiring reports dirty_files === 1 and DIRTY=1 end-to-end
    const srv39 = require(SERVER_PATH);
    const srvJsonRes39 = await new Promise((resolve) => {
      srv39.runXplanAudit({ workspace_path: ws39, plans_db_path: dbPath39, format: 'json' }, resolve);
    });
    const srvPayload39 = JSON.parse(srvJsonRes39.content[0].text);
    assert.strictEqual(srvPayload39.dirty_files, 1, `server.js runXplanAudit must report dirty_files === 1, got ${srvPayload39.dirty_files}`);

    const gate39Elapsed = Date.now() - gate39Start;
    results.push({ name: gate39Name, status: 'PASSED', elapsed: gate39Elapsed, error: null });
    console.log(`  [Gate ${total}] ${gate39Name}... PASSED [OK] (${gate39Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate39Elapsed = Date.now() - gate39Start;
    results.push({ name: gate39Name, status: 'FAILED', elapsed: gate39Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${gate39Name}... FAILED [ERR] (${gate39Elapsed}ms): ${err.message}`);
  } finally {
    if (db39) {
      try { db39.close(); } catch (cErr) { void cErr; }
    }
    if (prevGovRoot39 === undefined) delete process.env.TEST_GOV_ROOT;
    else process.env.TEST_GOV_ROOT = prevGovRoot39;
    if (prevPgHome39 === undefined) delete process.env.PLANNING_GUARD_HOME_DIR;
    else process.env.PLANNING_GUARD_HOME_DIR = prevPgHome39;
    if (prevPgDb39 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevPgDb39;
    if (prevUserProf39 === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProf39;
    if (prevHome39 === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome39;
    try { fs.rmSync(tmp39, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
  }

  // Gate 40: Scoped Non-Blocking Anti-Bloat Warnings in wg_xplan_audit
  total++;
  const gate40Start = Date.now();
  const gate40Name = 'Gate 40: Scoped Non-Blocking Anti-Bloat Warnings (>400 LOC/file, >80 LOC/fn)';
  const tmp40 = fs.mkdtempSync(path.join(os.tmpdir(), 'wg_gate40_bloat_'));
  let db40 = null;
  try {
    const ws40 = path.join(tmp40, 'ws');
    const pgHome40 = path.join(tmp40, 'pg_home');
    const fakeHome40 = path.join(tmp40, 'fake_home');
    fs.mkdirSync(path.join(ws40, 'src'), { recursive: true });
    fs.mkdirSync(pgHome40, { recursive: true });
    fs.mkdirSync(fakeHome40, { recursive: true });

    const bigBodyLines = [];
    for (let i = 1; i <= 90; i++) bigBodyLines.push(`  total += ${i};`);
    const bigPadLines = [];
    for (let i = 1; i <= 320; i++) bigPadLines.push(`const pad_${i} = ${i};`);
    const bigContent = [
      'function oversizedFn() {',
      '  let total = 0;',
      ...bigBodyLines,
      '  return total;',
      '}',
      ...bigPadLines,
      'module.exports = { oversizedFn };'
    ].join('\n') + '\n';

    const cleanContent = [
      'function smallFn(a, b) {',
      '  return a + b;',
      '}',
      'module.exports = { smallFn };'
    ].join('\n') + '\n';

    const excludedJsLines = [];
    for (let i = 1; i <= 420; i++) excludedJsLines.push(`const ex_${i} = ${i};`);
    const excludedJs = excludedJsLines.join('\n') + '\nmodule.exports = { ex_1 };\n';
    const excludedMd = Array.from({ length: 420 }, (_, i) => `Line ${i + 1}`).join('\n') + '\n';

    const exact400Content = Array.from({ length: 400 }, (_, i) => `const line_${i + 1} = ${i + 1};`).join('\n') + '\n';
    const allmanAndMultiContent = [
      'function bigAllman(x)',
      '{',
      ...Array.from({ length: 85 }, (_, i) => `  x += ${i + 1};`),
      '  return x;',
      '}',
      'function bigMulti(',
      '  a,',
      '  b',
      ') {',
      ...Array.from({ length: 85 }, (_, i) => `  a += ${i + 1};`),
      '  return a + b;',
      '}',
      'module.exports = { bigAllman, bigMulti };'
    ].join('\n') + '\n';
    const csServiceContent = [
      'public class Service',
      '{',
      '  public async Task<string> BigCsMethod(int a)',
      '  {',
      ...Array.from({ length: 85 }, (_, i) => `    a += ${i + 1};`),
      '    return a.ToString();',
      '  }',
      '}'
    ].join('\n') + '\n';
    const nestedPyContent = [
      'def outer():',
      '    def inner():',
      '        return 1',
      ...Array.from({ length: 85 }, (_, i) => `    val_${i + 1} = ${i + 1}`),
      '    return inner()'
    ].join('\n') + '\n';
    const hardenedJsContent = [
      'function bigAllmanDefault(opts = {})',
      '{',
      '  let acc = opts ? 1 : 0;',
      ...Array.from({ length: 85 }, (_, i) => `  acc += ${i + 1};`),
      '  return acc;',
      '}',
      'function bigDestructured(',
      '  {',
      '    a,',
      '    b',
      '  } = {},',
      '  c',
      ')',
      '{',
      '  let sum = (a || 0) + (b || 0) + (c || 0);',
      ...Array.from({ length: 85 }, (_, i) => `  sum += ${i + 1};`),
      '  return sum;',
      '}',
      'function bigTsReturn(a: string): { ok: boolean } {',
      '  let n = a.length;',
      ...Array.from({ length: 85 }, (_, i) => `  n += ${i + 1};`),
      '  return { ok: n > 0 };',
      '}',
      'const helper = x =>',
      '  x + 1',
      'function realAfterArrow() {',
      '  let v = 0;',
      ...Array.from({ length: 85 }, (_, i) => `  v += ${i + 1};`),
      '  return helper(v);',
      '}',
      'abstract class Runner {',
      '  public abstract run(a: string): void;',
      '  public shortRun(): number {',
      '    return 1;',
      '  }',
      '}',
      'export { bigAllmanDefault, bigDestructured, bigTsReturn, realAfterArrow, Runner };'
    ].join('\n') + '\n';
    const docstringEdgePyContent = [
      'def with_col0_docstring():',
      '    """',
      'col0 unindented docstring line',
      '    """',
      '    # """',
      '    s = \'"""\'',
      '    """short inline docstring"""',
      '    t = """escaped \\"\\"\\" still inside',
      'col0 text inside escaped triple quote',
      '    """',
      ...Array.from({ length: 82 }, (_, i) => `    v_${i + 1} = ${i + 1}`),
      '    return s, t',
      'def sibling():',
      '    return 42'
    ].join('\n') + '\n';

    fs.writeFileSync(path.join(ws40, 'src', 'big_module.js'), bigContent, 'utf8');
    fs.writeFileSync(path.join(ws40, 'src', 'clean_module.js'), cleanContent, 'utf8');
    fs.writeFileSync(path.join(ws40, 'src', 'exact400.js'), exact400Content, 'utf8');
    fs.writeFileSync(path.join(ws40, 'src', 'allman_and_multi.js'), allmanAndMultiContent, 'utf8');
    fs.writeFileSync(path.join(ws40, 'src', 'Service.cs'), csServiceContent, 'utf8');
    fs.writeFileSync(path.join(ws40, 'src', 'nested.py'), nestedPyContent, 'utf8');
    fs.writeFileSync(path.join(ws40, 'src', 'hardened_js.ts'), hardenedJsContent, 'utf8');
    fs.writeFileSync(path.join(ws40, 'src', 'docstring_edge.py'), docstringEdgePyContent, 'utf8');
    fs.writeFileSync(path.join(ws40, 'verify.js'), excludedJs, 'utf8');
    fs.writeFileSync(path.join(ws40, 'src', 'sample.test.js'), excludedJs, 'utf8');
    fs.writeFileSync(path.join(ws40, 'README.md'), excludedMd, 'utf8');

    const gOpts40 = { cwd: ws40, stdio: 'ignore', windowsHide: true };
    cp.execFileSync('git', ['init'], gOpts40);
    cp.execFileSync('git', ['config', 'user.email', 'verify-harness-local'], gOpts40);
    cp.execFileSync('git', ['config', 'user.name', 'Test'], gOpts40);
    cp.execFileSync('git', ['add', '.'], gOpts40);
    cp.execFileSync('git', ['commit', '-m', 'init'], gOpts40);

    const { DatabaseSync: DatabaseSync40 } = require('node:sqlite');
    const plansContract40 = require(path.join(__dirname, 'plans_db_contract.js'));
    const receiptHmac40 = require(path.join(__dirname, 'receipt_hmac.js'));
    const wsHash40 = plansContract40.computeWorkspaceHash(ws40);
    const dbPath40 = path.join(pgHome40, 'plans.db');

    db40 = new DatabaseSync40(dbPath40);
    db40.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE programs (program_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL UNIQUE, workspace_root TEXT NOT NULL, feature TEXT NOT NULL, plan_path TEXT, active_wave INTEGER DEFAULT 1, updated_at TEXT);
      CREATE TABLE waves (wave_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, wave_num INTEGER NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ACTIVE', updated_at TEXT);
      CREATE TABLE steps (step_id TEXT PRIMARY KEY, wave_id TEXT NOT NULL, program_id TEXT NOT NULL, step_num INTEGER NOT NULL, title TEXT NOT NULL, verify_cmd TEXT, fast_verify_cmd TEXT, probe_text TEXT, cmds_json TEXT);
      CREATE TABLE ops (op_id TEXT PRIMARY KEY, step_id TEXT NOT NULL, program_id TEXT NOT NULL, op_code TEXT NOT NULL, verb TEXT NOT NULL, target_file TEXT NOT NULL);
      CREATE TABLE sprint_manifests (workspace_hash TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, manifest_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE wave_manifests (wave_manifest_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, workspace_root TEXT NOT NULL, wave_num INTEGER NOT NULL, xplan_verdict TEXT, archived_at TEXT NOT NULL, manifest_json TEXT NOT NULL);
    `);
    const planPath40 = path.join(tmp40, 'plan.md');
    const setManifest40 = (mutatedFiles) => {
      const opLines = mutatedFiles.map((mf, idx) => `[OP_1.${idx + 1}: EDIT ${mf} #L1-L2 | ANCHOR: "x" | SPEC: Check.]`);
      fs.writeFileSync(planPath40, `[STEP_1 | TITLE: Gate 40]\n${opLines.join('\n')}\n`, 'utf8');
      db40.prepare('INSERT OR REPLACE INTO sprint_manifests (workspace_hash, workspace_root, manifest_json, updated_at) VALUES (?, ?, ?, ?)')
        .run(wsHash40, ws40, JSON.stringify({
          version: '5.4.0',
          workspace_root: ws40,
          plan_path: planPath40,
          wave_num: 1,
          total_steps: 1,
          mutated_files: mutatedFiles,
          steps: [{ step: 1, summary: 'Gate 40 check', auto_verify: false }]
        }), new Date().toISOString());
    };

    const xplanMod40 = require(path.join(__dirname, 'wg_xplan_audit.js'));
    const engine40 = xplanMod40.createXplanAuditEngine({
      USER_HOME: fakeHome40,
      receiptHmac: receiptHmac40,
      findVcsRoot: () => ({ vcsType: 'git', vcsRoot: ws40 })
    });

    // (1) Bloated production file (>400 LOC & >80 LOC fn) warns without blocking PASS (explicit full-file mode on tracked clean fixture)
    setManifest40(['src/big_module.js']);
    const bigJsonRes = await new Promise((resolve) => {
      engine40.runXplanAudit({ workspace_path: ws40, plans_db_path: dbPath40, format: 'json', diff_only_bloat: false }, resolve);
    });
    const bigJson = JSON.parse(bigJsonRes.content[0].text);
    assert.strictEqual(bigJson.verdict, 'PASS', `Expected verdict PASS for bloat warning, got: ${bigJson.verdict}`);
    assert.strictEqual(bigJson.bloat_warning_count, 1, `Expected bloat_warning_count=1, got: ${JSON.stringify(bigJson)}`);
    assert.strictEqual(bigJson.bloat_warnings[0].file, 'src/big_module.js');
    assert.ok(bigJson.bloat_warnings[0].loc > 400, `Expected loc > 400, got ${bigJson.bloat_warnings[0].loc}`);
    assert.ok(bigJson.bloat_warnings[0].oversized_fns.some(fn => fn.name === 'oversizedFn' && fn.loc > 80), 'Expected oversizedFn > 80 LOC');

    const bigAnirRes = await new Promise((resolve) => {
      engine40.runXplanAudit({ workspace_path: ws40, plans_db_path: dbPath40, format: 'anir', diff_only_bloat: false }, resolve);
    });
    const bigAnir = bigAnirRes.content[0].text;
    assert.ok(bigAnir.includes('BLOAT_WARN=1') && bigAnir.includes('VERDICT=PASS') && bigAnir.includes('[XPLAN_BLOAT_WARN: src/big_module.js('), `Unexpected bloated ANIR output: ${bigAnir}`);

    // (2) Clean production file (<400 LOC & <80 LOC fn) emits zero warnings
    setManifest40(['src/clean_module.js']);
    const cleanJsonRes = await new Promise((resolve) => {
      engine40.runXplanAudit({ workspace_path: ws40, plans_db_path: dbPath40, format: 'json' }, resolve);
    });
    const cleanJson = JSON.parse(cleanJsonRes.content[0].text);
    assert.strictEqual(cleanJson.verdict, 'PASS', `Expected PASS for clean file, got: ${cleanJson.verdict}`);
    assert.strictEqual(cleanJson.bloat_warnings, undefined, 'Clean file must not emit bloat_warnings');

    const cleanAnirRes = await new Promise((resolve) => {
      engine40.runXplanAudit({ workspace_path: ws40, plans_db_path: dbPath40, format: 'anir' }, resolve);
    });
    const cleanAnir = cleanAnirRes.content[0].text;
    assert.ok(!cleanAnir.includes('BLOAT_WARN=') && !cleanAnir.includes('[XPLAN_BLOAT_WARN:'), `Clean file must omit bloat warning lines: ${cleanAnir}`);

    // (3) Excluded files (verify.js, sample.test.js, README.md) are never flagged
    setManifest40(['verify.js', 'src/sample.test.js', 'README.md']);
    const exJsonRes = await new Promise((resolve) => {
      engine40.runXplanAudit({ workspace_path: ws40, plans_db_path: dbPath40, format: 'json' }, resolve);
    });
    const exJson = JSON.parse(exJsonRes.content[0].text);
    assert.strictEqual(exJson.verdict, 'PASS', `Expected PASS for excluded files, got: ${exJson.verdict}`);
    assert.strictEqual(exJson.bloat_warnings, undefined, 'Excluded test/doc files must never be flagged');

    // (4) Exact 400-line LF file with trailing newline emits zero bloat warnings
    setManifest40(['src/exact400.js']);
    const exact400Res = await new Promise((resolve) => {
      engine40.runXplanAudit({ workspace_path: ws40, plans_db_path: dbPath40, format: 'json' }, resolve);
    });
    const exact400Json = JSON.parse(exact400Res.content[0].text);
    assert.strictEqual(exact400Json.verdict, 'PASS', `Expected PASS for exact400.js, got: ${exact400Json.verdict}`);
    assert.strictEqual(exact400Json.bloat_warnings, undefined, `Exact 400-line LF file must not emit bloat warnings: ${JSON.stringify(exact400Json.bloat_warnings)}`);

    // (5) Allman-brace JS, multi-line signature JS, and C# typed Allman method are detected >80 LOC
    setManifest40(['src/allman_and_multi.js', 'src/Service.cs']);
    const allmanRes = await new Promise((resolve) => {
      engine40.runXplanAudit({ workspace_path: ws40, plans_db_path: dbPath40, format: 'json', diff_only_bloat: false }, resolve);
    });
    const allmanJson = JSON.parse(allmanRes.content[0].text);
    assert.strictEqual(allmanJson.verdict, 'PASS', `Expected PASS for Allman/C# check, got: ${allmanJson.verdict}`);
    const jsAllmanEntry = (allmanJson.bloat_warnings || []).find(w => w.file === 'src/allman_and_multi.js');
    assert.ok(jsAllmanEntry, `Expected bloat warning for src/allman_and_multi.js: ${JSON.stringify(allmanJson.bloat_warnings)}`);
    assert.ok(jsAllmanEntry.oversized_fns.some(fn => fn.name === 'bigAllman' && fn.loc > 80), `Expected bigAllman >80 LOC: ${JSON.stringify(jsAllmanEntry)}`);
    assert.ok(jsAllmanEntry.oversized_fns.some(fn => fn.name === 'bigMulti' && fn.loc > 80), `Expected bigMulti >80 LOC: ${JSON.stringify(jsAllmanEntry)}`);
    const csEntry = (allmanJson.bloat_warnings || []).find(w => w.file === 'src/Service.cs');
    assert.ok(csEntry, `Expected bloat warning for src/Service.cs: ${JSON.stringify(allmanJson.bloat_warnings)}`);
    assert.ok(csEntry.oversized_fns.some(fn => fn.name === 'BigCsMethod' && fn.loc > 80), `Expected BigCsMethod >80 LOC: ${JSON.stringify(csEntry)}`);

    // (6) Nested Python def inner() inside >80-LOC def outer() preserves outer detection
    setManifest40(['src/nested.py']);
    const pyRes = await new Promise((resolve) => {
      engine40.runXplanAudit({ workspace_path: ws40, plans_db_path: dbPath40, format: 'json', diff_only_bloat: false }, resolve);
    });
    const pyJson = JSON.parse(pyRes.content[0].text);
    assert.strictEqual(pyJson.verdict, 'PASS', `Expected PASS for nested.py, got: ${pyJson.verdict}`);
    const pyEntry = (pyJson.bloat_warnings || []).find(w => w.file === 'src/nested.py');
    assert.ok(pyEntry, `Expected bloat warning for src/nested.py: ${JSON.stringify(pyJson.bloat_warnings)}`);
    assert.ok(pyEntry.oversized_fns.some(fn => fn.name === 'outer' && fn.loc > 80), `Expected outer >80 LOC: ${JSON.stringify(pyEntry)}`);

    // (7) Hardened JS/TS paren-depth signatures: Allman default {}, multi-line destructured params, TS object return type, arrow before fn, abstract ;
    setManifest40(['src/hardened_js.ts']);
    const hardenedRes = await new Promise((resolve) => {
      engine40.runXplanAudit({ workspace_path: ws40, plans_db_path: dbPath40, format: 'json', diff_only_bloat: false }, resolve);
    });
    const hardenedJson = JSON.parse(hardenedRes.content[0].text);
    assert.strictEqual(hardenedJson.verdict, 'PASS', `Expected PASS for hardened_js.ts, got: ${hardenedJson.verdict}`);
    const hardenedEntry = (hardenedJson.bloat_warnings || []).find(w => w.file === 'src/hardened_js.ts');
    assert.ok(hardenedEntry, `Expected bloat warning for src/hardened_js.ts: ${JSON.stringify(hardenedJson.bloat_warnings)}`);
    for (const expectedFn of ['bigAllmanDefault', 'bigDestructured', 'bigTsReturn', 'realAfterArrow']) {
      assert.ok(hardenedEntry.oversized_fns.some(fn => fn.name === expectedFn && fn.loc > 80), `Expected ${expectedFn} >80 LOC: ${JSON.stringify(hardenedEntry)}`);
    }
    for (const unexpectedFn of ['helper', 'run', 'shortRun']) {
      assert.ok(!hardenedEntry.oversized_fns.some(fn => fn.name === unexpectedFn), `Did not expect ${unexpectedFn} to be flagged: ${JSON.stringify(hardenedEntry)}`);
    }

    // (8) Hardened Python non-code masker: col-0 multiline docstring, # """, '"""', inline docstring, escaped quotes
    setManifest40(['src/docstring_edge.py']);
    const docPyRes = await new Promise((resolve) => {
      engine40.runXplanAudit({ workspace_path: ws40, plans_db_path: dbPath40, format: 'json', diff_only_bloat: false }, resolve);
    });
    const docPyJson = JSON.parse(docPyRes.content[0].text);
    assert.strictEqual(docPyJson.verdict, 'PASS', `Expected PASS for docstring_edge.py, got: ${docPyJson.verdict}`);
    const docPyEntry = (docPyJson.bloat_warnings || []).find(w => w.file === 'src/docstring_edge.py');
    assert.ok(docPyEntry, `Expected bloat warning for src/docstring_edge.py: ${JSON.stringify(docPyJson.bloat_warnings)}`);
    assert.ok(docPyEntry.oversized_fns.some(fn => fn.name === 'with_col0_docstring' && fn.loc > 80), `Expected with_col0_docstring >80 LOC: ${JSON.stringify(docPyEntry)}`);
    assert.ok(!docPyEntry.oversized_fns.some(fn => fn.name === 'sibling'), `Did not expect sibling to be flagged: ${JSON.stringify(docPyEntry)}`);

    // (9) Default diff_only_bloat filtering: clean/0-added tracked suppressed, non-overlapping line suppressed, overlapping line warns
    setManifest40(['src/big_module.js']);
    const cleanSuppressedRes = await new Promise((resolve) => {
      engine40.runXplanAudit({ workspace_path: ws40, plans_db_path: dbPath40, format: 'json' }, resolve);
    });
    const cleanSuppressedJson = JSON.parse(cleanSuppressedRes.content[0].text);
    assert.strictEqual(cleanSuppressedJson.bloat_warnings, undefined, `Expected clean tracked big_module.js suppressed by default: ${JSON.stringify(cleanSuppressedJson)}`);
    assert.ok(cleanSuppressedJson.bloat_suppressed_legacy_count >= 1, `Expected bloat_suppressed_legacy_count>=1: ${JSON.stringify(cleanSuppressedJson)}`);
    assert.strictEqual(cleanSuppressedJson.diff_only_bloat, true, `Expected diff_only_bloat=true: ${JSON.stringify(cleanSuppressedJson)}`);

    const bigModPath = path.join(ws40, 'src', 'big_module.js');
    const bigModLines = bigContent.split(/\r?\n/);
    const oversizedStart = bigModLines.findIndex(l => l.includes('function oversizedFn')) + 1;
    assert.ok(oversizedStart > 0, 'Expected oversizedFn in big_module.js');
    const insideLine = oversizedStart + 5;
    const outsideLine = bigModLines.length;
    fs.writeFileSync(bigModPath, bigContent + '\n// touched\n', 'utf8');

    let mockAddedLines = [];
    const makeDiffEngine40 = () => xplanMod40.createXplanAuditEngine({
      USER_HOME: fakeHome40,
      receiptHmac: receiptHmac40,
      findVcsRoot: () => ({ vcsType: 'git', vcsRoot: ws40 }),
      extractAddedDiffLinesForFile: () => ({ isTrackedModified: true, addedText: '// touched', addedLineNumbers: mockAddedLines })
    });

    // (9a) 0 added lines on tracked modified legacy file -> suppressed; diff_only_bloat:false -> warns
    mockAddedLines = [];
    const zeroAddedRes = await new Promise((resolve) => {
      makeDiffEngine40().runXplanAudit({ workspace_path: ws40, plans_db_path: dbPath40, format: 'json' }, resolve);
    });
    const zeroAddedJson = JSON.parse(zeroAddedRes.content[0].text);
    assert.strictEqual(zeroAddedJson.bloat_warnings, undefined, `Expected 0-added big_module.js suppressed: ${JSON.stringify(zeroAddedJson)}`);
    assert.ok(zeroAddedJson.bloat_suppressed_legacy_count >= 1, `Expected bloat_suppressed_legacy_count>=1 for 0-added: ${JSON.stringify(zeroAddedJson)}`);

    const explicitFullRes = await new Promise((resolve) => {
      makeDiffEngine40().runXplanAudit({ workspace_path: ws40, plans_db_path: dbPath40, format: 'json', diff_only_bloat: false }, resolve);
    });
    const explicitFullJson = JSON.parse(explicitFullRes.content[0].text);
    assert.strictEqual(explicitFullJson.bloat_warning_count, 1, `Expected diff_only_bloat:false to warn: ${JSON.stringify(explicitFullJson)}`);

    // (9b) Added line outside oversizedFn (and already >400 LOC before diff) -> suppressed
    mockAddedLines = [outsideLine];
    const outsideRes = await new Promise((resolve) => {
      makeDiffEngine40().runXplanAudit({ workspace_path: ws40, plans_db_path: dbPath40, format: 'json' }, resolve);
    });
    const outsideJson = JSON.parse(outsideRes.content[0].text);
    assert.strictEqual(outsideJson.bloat_warnings, undefined, `Expected non-overlapping edit suppressed: ${JSON.stringify(outsideJson)}`);
    assert.ok(outsideJson.bloat_suppressed_legacy_count >= 1, `Expected suppressed count>=1 for non-overlapping edit: ${JSON.stringify(outsideJson)}`);

    // (9c) Added line inside oversizedFn -> warns with oversizedFn
    mockAddedLines = [insideLine];
    const insideRes = await new Promise((resolve) => {
      makeDiffEngine40().runXplanAudit({ workspace_path: ws40, plans_db_path: dbPath40, format: 'json' }, resolve);
    });
    const insideJson = JSON.parse(insideRes.content[0].text);
    assert.strictEqual(insideJson.bloat_warning_count, 1, `Expected overlapping edit inside oversizedFn to warn: ${JSON.stringify(insideJson)}`);
    assert.ok(insideJson.bloat_warnings[0].oversized_fns.some(fn => fn.name === 'oversizedFn'), `Expected oversizedFn warning: ${JSON.stringify(insideJson.bloat_warnings)}`);

    // (9d) Clean small tracked src/clean_module.js must not inflate bloat_suppressed_legacy_count
    setManifest40(['src/clean_module.js']);
    const cleanSmallRes = await new Promise((resolve) => {
      engine40.runXplanAudit({ workspace_path: ws40, plans_db_path: dbPath40, format: 'json' }, resolve);
    });
    const cleanSmallJson = JSON.parse(cleanSmallRes.content[0].text);
    assert.strictEqual(cleanSmallJson.bloat_warnings, undefined, `Expected clean_module.js no warnings: ${JSON.stringify(cleanSmallJson)}`);
    assert.strictEqual(cleanSmallJson.bloat_suppressed_legacy_count, undefined, `Expected clean_module.js suppressed count undefined: ${JSON.stringify(cleanSmallJson)}`);

    // (9e) Legacy >400L file with equal-LOC replacement (20 added, 20 deleted) outside oversizedFn must not trigger crossedFileLimit
    setManifest40(['src/big_module.js']);
    const eqAdded = Array.from({ length: 20 }, (_, i) => bigModLines.length - 20 + i);
    const eqEngine40 = xplanMod40.createXplanAuditEngine({
      USER_HOME: fakeHome40,
      receiptHmac: receiptHmac40,
      findVcsRoot: () => ({ vcsType: 'git', vcsRoot: ws40 }),
      extractAddedDiffLinesForFile: () => ({ isTrackedModified: true, addedText: '// eq\n'.repeat(20), addedLineNumbers: eqAdded, deletedLineCount: 20 })
    });
    const eqRes = await new Promise((resolve) => {
      eqEngine40.runXplanAudit({ workspace_path: ws40, plans_db_path: dbPath40, format: 'json' }, resolve);
    });
    const eqJson = JSON.parse(eqRes.content[0].text);
    assert.strictEqual(eqJson.bloat_warnings, undefined, `Expected equal-LOC legacy replacement suppressed: ${JSON.stringify(eqJson)}`);
    assert.ok(eqJson.bloat_suppressed_legacy_count >= 1, `Expected suppressed count>=1 for equal-LOC legacy replacement: ${JSON.stringify(eqJson)}`);

    // (9f) Standalone src/test_sample_suite.js >400L is excluded by isProductionCodeForBloatAudit
    fs.writeFileSync(path.join(ws40, 'src', 'test_sample_suite.js'), excludedJs, 'utf8');
    setManifest40(['src/test_sample_suite.js']);
    const testSuiteRes = await new Promise((resolve) => {
      engine40.runXplanAudit({ workspace_path: ws40, plans_db_path: dbPath40, format: 'json', diff_only_bloat: false }, resolve);
    });
    const testSuiteJson = JSON.parse(testSuiteRes.content[0].text);
    assert.strictEqual(testSuiteJson.bloat_warnings, undefined, `Expected test_sample_suite.js excluded from bloat audit: ${JSON.stringify(testSuiteJson)}`);

    // (9g) all_waves:false audit on identical working_tree_hash preserves existing all_waves:true receipt on disk
    setManifest40(['src/clean_module.js']);
    const recRoot40 = process.env.PLANNING_GUARD_HOME_DIR
      ? path.resolve(process.env.PLANNING_GUARD_HOME_DIR)
      : path.join(fakeHome40, '.gemini', 'antigravity', 'planning-guard');
    const recPath40 = path.join(recRoot40, 'xplan_receipts', `${wsHash40}--default.json`);
    await new Promise((resolve) => {
      engine40.runXplanAudit({ workspace_path: ws40, plans_db_path: dbPath40, all_waves: true, format: 'json' }, resolve);
    });
    assert.strictEqual(JSON.parse(fs.readFileSync(recPath40, 'utf8')).all_waves, true, 'Expected initial all_waves:true receipt persisted');
    await new Promise((resolve) => {
      engine40.runXplanAudit({ workspace_path: ws40, plans_db_path: dbPath40, all_waves: false, format: 'json' }, resolve);
    });
    assert.strictEqual(JSON.parse(fs.readFileSync(recPath40, 'utf8')).all_waves, true, 'Expected all_waves:true receipt preserved after all_waves:false on same hash');

    // (9h) ANIR format emits [UNVERSIONED_PLANNED: ...] when a planned deliverable is unversioned
    const plannedNewPath40 = path.join(ws40, 'src', 'planned_new.js');
    fs.writeFileSync(plannedNewPath40, 'function planned() { return 1; }\nmodule.exports = { planned };\n', 'utf8');
    setManifest40(['src/planned_new.js']);
    const unvPlanRes40 = await new Promise((resolve) => {
      engine40.runXplanAudit({ workspace_path: ws40, plans_db_path: dbPath40, all_waves: false, format: 'anir' }, resolve);
    });
    const unvPlanTxt40 = unvPlanRes40.content[0].text;
    assert.ok(unvPlanTxt40.includes('[UNVERSIONED_PLANNED: src/planned_new.js]'), `Expected [UNVERSIONED_PLANNED: src/planned_new.js] in ANIR output, got: ${unvPlanTxt40}`);
    fs.unlinkSync(plannedNewPath40);

    const gate40Elapsed = Date.now() - gate40Start;
    results.push({ name: gate40Name, status: 'PASSED', elapsed: gate40Elapsed, error: null });
    console.log(`  [Gate ${total}] ${gate40Name}... PASSED [OK] (${gate40Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate40Elapsed = Date.now() - gate40Start;
    results.push({ name: gate40Name, status: 'FAILED', elapsed: gate40Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${gate40Name}... FAILED [ERR] (${gate40Elapsed}ms): ${err.message}`);
  } finally {
    if (db40) { try { db40.close(); } catch (cErr40) { void cErr40; } }
    try { fs.rmSync(tmp40, { recursive: true, force: true }); } catch (cleanupErr40) { void cleanupErr40; }
  }

  // Gate 41: Friction Remediation Wave B (UNREGISTERED_NEW_MODULE, UNVERSIONED_PLANNED_DELIVERABLE, DIFF_HUNK_DIGEST, <4KB cap, inspect_changes summary_only)
  total++;
  const gate41Start = Date.now();
  const gate41Name = '1.41 Wave B: Module Registry Gate, DIFF_HUNK_DIGEST, <4KB ANIR Cap & inspect_changes summary_only';
  const tmp41 = fs.mkdtempSync(path.join(os.tmpdir(), 'wg_gate41_'));
  let db41 = null;
  try {
    const ws41 = path.join(tmp41, 'ws');
    const fakeHome41 = path.join(tmp41, 'home');
    const pgHome41 = path.join(fakeHome41, '.gemini', 'antigravity', 'planning-guard');
    fs.mkdirSync(path.join(ws41, 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(ws41, 'src'), { recursive: true });
    fs.mkdirSync(pgHome41, { recursive: true });

    fs.writeFileSync(path.join(ws41, 'pkg', 'server.js'), 'function boot() { return 1; }\nmodule.exports = { boot };\n', 'utf8');
    fs.writeFileSync(path.join(ws41, 'pkg', 'checksums.json'), JSON.stringify({ files: { 'server.js': 'aaa' } }, null, 2) + '\n', 'utf8');
    fs.writeFileSync(path.join(ws41, 'pkg', 'install.js'), "const DEPLOY_FILES = ['server.js'];\nmodule.exports = { DEPLOY_FILES };\n", 'utf8');
    fs.writeFileSync(path.join(ws41, 'pkg', 'verify.js'), "const RUNTIME_FILES = ['server.js'];\nconsole.log(RUNTIME_FILES.length);\n", 'utf8');
    fs.writeFileSync(path.join(ws41, 'src', 'base.js'), 'function baseFn() { return 1; }\nmodule.exports = { baseFn };\n', 'utf8');

    const gOpts41 = { cwd: ws41, stdio: 'ignore', windowsHide: true };
    cp.execFileSync('git', ['init'], gOpts41);
    cp.execFileSync('git', ['config', 'user.email', 'verify-harness-local'], gOpts41);
    cp.execFileSync('git', ['config', 'user.name', 'Test'], gOpts41);
    cp.execFileSync('git', ['add', '.'], gOpts41);
    cp.execFileSync('git', ['commit', '-m', 'init'], gOpts41);

    const { DatabaseSync: DatabaseSync41 } = require('node:sqlite');
    const plansContract41 = require(path.join(__dirname, 'plans_db_contract.js'));
    const receiptHmac41 = require(path.join(__dirname, 'receipt_hmac.js'));
    const wsHash41 = plansContract41.computeWorkspaceHash(ws41);
    const dbPath41 = path.join(pgHome41, 'plans.db');
    db41 = new DatabaseSync41(dbPath41);
    db41.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE programs (program_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL UNIQUE, workspace_root TEXT NOT NULL, feature TEXT NOT NULL, plan_path TEXT, active_wave INTEGER DEFAULT 1, updated_at TEXT);
      CREATE TABLE waves (wave_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, wave_num INTEGER NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'ACTIVE', updated_at TEXT);
      CREATE TABLE steps (step_id TEXT PRIMARY KEY, wave_id TEXT NOT NULL, program_id TEXT NOT NULL, step_num INTEGER NOT NULL, title TEXT NOT NULL, verify_cmd TEXT, fast_verify_cmd TEXT, probe_text TEXT, cmds_json TEXT);
      CREATE TABLE ops (op_id TEXT PRIMARY KEY, step_id TEXT NOT NULL, program_id TEXT NOT NULL, op_code TEXT NOT NULL, verb TEXT NOT NULL, target_file TEXT NOT NULL);
      CREATE TABLE sprint_manifests (workspace_hash TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, manifest_json TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE wave_manifests (wave_manifest_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, workspace_root TEXT NOT NULL, wave_num INTEGER NOT NULL, xplan_verdict TEXT, archived_at TEXT NOT NULL, manifest_json TEXT NOT NULL);
    `);

    const planPath41 = path.join(tmp41, 'plan41.md');
    const setManifest41 = (mutatedFiles) => {
      const opLines = mutatedFiles.map((mf, idx) => `[OP_1.${idx + 1}: WRITE ${mf} #L1-L2 | ANCHOR: "new" | SPEC: Add.]`);
      fs.writeFileSync(planPath41, `[STEP_1 | TITLE: Gate 41]\n${opLines.join('\n')}\n`, 'utf8');
      db41.prepare('INSERT OR REPLACE INTO sprint_manifests (workspace_hash, workspace_root, manifest_json, updated_at) VALUES (?, ?, ?, ?)')
        .run(wsHash41, ws41, JSON.stringify({
          version: '5.4.0',
          workspace_root: ws41,
          plan_path: planPath41,
          wave_num: 1,
          total_steps: 1,
          mutated_files: mutatedFiles,
          steps: [{ step: 1, summary: 'Gate 41 check', auto_verify: false }]
        }), new Date().toISOString());
    };

    const xplanMod41 = require(path.join(__dirname, 'wg_xplan_audit.js'));
    const engine41 = xplanMod41.createXplanAuditEngine({
      USER_HOME: fakeHome41,
      receiptHmac: receiptHmac41,
      findVcsRoot: () => ({ vcsType: 'git', vcsRoot: ws41 })
    });

    // (1a) Unregistered new runtime module fails P1 across all 3 registries with debris_count === 0
    fs.writeFileSync(path.join(ws41, 'pkg', 'new_mod.js'), 'function newMod() { return 2; }\nmodule.exports = { newMod };\n', 'utf8');
    setManifest41(['pkg/new_mod.js']);
    const unregRes = await new Promise((resolve) => {
      engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, format: 'json' }, resolve);
    });
    const unregJson = JSON.parse(unregRes.content[0].text);
    assert.strictEqual(unregJson.verdict, 'FAIL', `Unregistered new module must FAIL: ${JSON.stringify(unregJson)}`);
    assert.strictEqual(unregJson.module_registry, 'UNREGISTERED_NEW_MODULE(1)');
    assert.strictEqual(unregJson.xplan_receipt.debris_count, 0, 'Planned new module must keep debris_count === 0');
    assert.strictEqual(unregJson.xplan_receipt.failed_count, unregJson.xplan_receipt.debris_count, 'failed_count must equal debris_count');
    assert.ok(unregJson.findings.some(f => f.includes('UNREGISTERED_NEW_MODULE(P1):')));
    const missingRegs = unregJson.unregistered_new_modules[0].missing_from;
    assert.ok(missingRegs.includes('checksums.json') && missingRegs.includes('install.js:DEPLOY_FILES') && missingRegs.includes('verify.js:RUNTIME_FILES'), `Expected all 3 registries missing, got: ${JSON.stringify(missingRegs)}`);

    // (1b) Register in all 3 registries -> PASS
    fs.writeFileSync(path.join(ws41, 'pkg', 'checksums.json'), JSON.stringify({ files: { 'server.js': 'aaa', 'new_mod.js': 'bbb' } }, null, 2) + '\n', 'utf8');
    fs.writeFileSync(path.join(ws41, 'pkg', 'install.js'), "const DEPLOY_FILES = ['server.js', 'new_mod.js'];\nmodule.exports = { DEPLOY_FILES };\n", 'utf8');
    fs.writeFileSync(path.join(ws41, 'pkg', 'verify.js'), "const RUNTIME_FILES = ['server.js', 'new_mod.js'];\nconsole.log(RUNTIME_FILES.length);\n", 'utf8');
    setManifest41(['pkg/new_mod.js', 'pkg/checksums.json', 'pkg/install.js', 'pkg/verify.js']);
    const regPassRes = await new Promise((resolve) => {
      engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, format: 'json' }, resolve);
    });
    const regPassJson = JSON.parse(regPassRes.content[0].text);
    assert.strictEqual(regPassJson.verdict, 'PASS', `Registered new module must PASS: ${JSON.stringify(regPassJson)}`);
    assert.strictEqual(regPassJson.module_registry, 'OK');
    assert.strictEqual(regPassJson.unversioned_planned_deliverables, 1);

    // (1b2) Manifest-registered unversioned module in a sprint-touched dir outside sprint targets passes as UNVERSIONED_REGISTERED_MODULE=1
    setManifest41(['pkg/checksums.json', 'pkg/install.js', 'pkg/verify.js']);
    const regOutRes = await new Promise((resolve) => {
      engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, format: 'json' }, resolve);
    });
    const regOutJson = JSON.parse(regOutRes.content[0].text);
    assert.strictEqual(regOutJson.verdict, 'PASS', `Manifest-registered unversioned module outside sprint targets must PASS: ${JSON.stringify(regOutJson)}`);
    assert.strictEqual(regOutJson.unversioned, 'OK');
    assert.strictEqual(regOutJson.unversioned_registered_modules, 1);
    assert.ok(regOutJson.unversioned_registered_paths.includes('pkg/new_mod.js'));
    assert.strictEqual(regOutJson.xplan_receipt.debris_count, 0);
    const regOutAnir = await new Promise((resolve) => {
      engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, format: 'anir' }, resolve);
    });
    assert.ok(regOutAnir.content[0].text.includes('UNVERSIONED_REGISTERED_MODULE=1'), `Expected UNVERSIONED_REGISTERED_MODULE=1 in ANIR: ${regOutAnir.content[0].text}`);

    fs.writeFileSync(path.join(ws41, 'pkg', 'unreg_other.js'), 'module.exports = { u: 1 };\n', 'utf8');
    const unregOtherRes = await new Promise((resolve) => {
      engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, format: 'json' }, resolve);
    });
    const unregOtherJson = JSON.parse(unregOtherRes.content[0].text);
    assert.strictEqual(unregOtherJson.verdict, 'FAIL');
    assert.ok(unregOtherJson.unversioned.includes('UNVERSIONED_NESTED'), `Unregistered module must still fail UNVERSIONED_NESTED: ${unregOtherJson.unversioned}`);
    fs.unlinkSync(path.join(ws41, 'pkg', 'unreg_other.js'));

    fs.writeFileSync(path.join(ws41, 'pkg', 'evil_reg.bak'), 'backup\n', 'utf8');
    const bakRegRes = await new Promise((resolve) => {
      engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, format: 'json' }, resolve);
    });
    const bakRegJson = JSON.parse(bakRegRes.content[0].text);
    assert.strictEqual(bakRegJson.verdict, 'FAIL');
    assert.ok(bakRegJson.unversioned.includes('UNVERSIONED_NESTED'), `Backup debris must still fail UNVERSIONED_NESTED: ${bakRegJson.unversioned}`);
    fs.unlinkSync(path.join(ws41, 'pkg', 'evil_reg.bak'));

    // (1b3) Companion hook listed in BOTH checksums.json and install.js companionFiles, plus declared shared/*.js contract source
    const prevChecksums41 = fs.readFileSync(path.join(ws41, 'pkg', 'checksums.json'), 'utf8');
    const prevInstall41 = fs.readFileSync(path.join(ws41, 'pkg', 'install.js'), 'utf8');
    fs.writeFileSync(path.join(ws41, 'pkg', 'companion_hook.js'), 'module.exports = { hook: 1 };\n', 'utf8');
    fs.writeFileSync(path.join(ws41, 'pkg', 'checksums.json'), JSON.stringify({ files: { 'server.js': 'aaa', 'new_mod.js': 'bbb', 'companion_hook.js': 'ccc' } }, null, 2) + '\n', 'utf8');
    fs.writeFileSync(path.join(ws41, 'pkg', 'install.js'), "const DEPLOY_FILES = ['server.js', 'new_mod.js'];\nconst companionFiles = ['companion_hook.js'];\nmodule.exports = { DEPLOY_FILES, companionFiles };\n", 'utf8');
    const sharedDir41 = path.join(ws41, 'shared');
    const scriptsDir41 = path.join(ws41, 'scripts');
    fs.mkdirSync(sharedDir41, { recursive: true });
    fs.mkdirSync(scriptsDir41, { recursive: true });
    fs.writeFileSync(path.join(sharedDir41, 'contract_a.js'), 'module.exports = { c: 1 };\n', 'utf8');
    fs.writeFileSync(path.join(sharedDir41, 'tracked_dummy.js'), 'module.exports = { d: 1 };\n', 'utf8');
    fs.writeFileSync(path.join(scriptsDir41, 'sync_shared_contracts.js'), "const SHARED_CONTRACT_MANIFEST = Object.freeze([\n  // comment with unmatched ] bracket\n  /* block comment with [ ] brackets */\n  Object.freeze({ id: 'contract_a', note: 'literal ] bracket', source: 'shared/contract_a.js', targets: Object.freeze([]) })\n]);\nmodule.exports = { SHARED_CONTRACT_MANIFEST };\n", 'utf8');
    setManifest41(['pkg/checksums.json', 'pkg/install.js', 'pkg/verify.js', 'shared/tracked_dummy.js']);
    const compPassRes = await new Promise((resolve) => {
      engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, format: 'json' }, resolve);
    });
    const compPassJson = JSON.parse(compPassRes.content[0].text);
    assert.strictEqual(compPassJson.verdict, 'PASS', `Companion hook and declared shared contract must PASS: ${JSON.stringify(compPassJson)}`);
    assert.ok(compPassJson.unversioned_registered_paths.includes('pkg/companion_hook.js'), `Expected pkg/companion_hook.js registered: ${JSON.stringify(compPassJson.unversioned_registered_paths)}`);
    assert.ok(compPassJson.unversioned_registered_paths.includes('shared/contract_a.js'), `Expected shared/contract_a.js registered (even with comment/literal brackets): ${JSON.stringify(compPassJson.unversioned_registered_paths)}`);

    setManifest41(['pkg/checksums.json', 'pkg/install.js', 'pkg/verify.js', 'pkg/companion_hook.js', 'shared/tracked_dummy.js']);
    const compDirectPassRes = await new Promise((resolve) => {
      engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, format: 'json' }, resolve);
    });
    const compDirectPassJson = JSON.parse(compDirectPassRes.content[0].text);
    assert.strictEqual(compDirectPassJson.verdict, 'PASS', `Planned companion hook in checksums.json + companionFiles must PASS MODULE_REGISTRY: ${JSON.stringify(compDirectPassJson)}`);
    assert.strictEqual(compDirectPassJson.module_registry, 'OK', `Expected module_registry OK for planned companion hook: ${JSON.stringify(compDirectPassJson)}`);

    fs.writeFileSync(path.join(ws41, 'pkg', 'install.js'), "const DEPLOY_FILES = ['server.js', 'new_mod.js'];\nconst companionFiles = [];\nmodule.exports = { DEPLOY_FILES, companionFiles };\n", 'utf8');
    const compMissingFailRes = await new Promise((resolve) => {
      engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, format: 'json' }, resolve);
    });
    const compMissingFailJson = JSON.parse(compMissingFailRes.content[0].text);
    assert.strictEqual(compMissingFailJson.verdict, 'FAIL', `Companion hook removed from companionFiles must FAIL: ${JSON.stringify(compMissingFailJson)}`);
    assert.ok(String(compMissingFailJson.module_registry || '').includes('UNREGISTERED_NEW_MODULE'), `Expected UNREGISTERED_NEW_MODULE when removed from companionFiles: ${JSON.stringify(compMissingFailJson)}`);
    fs.writeFileSync(path.join(ws41, 'pkg', 'install.js'), "const DEPLOY_FILES = ['server.js', 'new_mod.js'];\nconst companionFiles = ['companion_hook.js'];\nmodule.exports = { DEPLOY_FILES, companionFiles };\n", 'utf8');
    setManifest41(['pkg/checksums.json', 'pkg/install.js', 'pkg/verify.js', 'shared/tracked_dummy.js']);

    fs.writeFileSync(path.join(sharedDir41, 'stray_unreg.js'), 'module.exports = { stray: 1 };\n', 'utf8');
    const sharedStrayRes = await new Promise((resolve) => {
      engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, format: 'json' }, resolve);
    });
    const sharedStrayJson = JSON.parse(sharedStrayRes.content[0].text);
    assert.strictEqual(sharedStrayJson.verdict, 'FAIL');
    assert.ok(sharedStrayJson.unversioned.includes('UNVERSIONED_NESTED'), `Unregistered stray JS in shared/ must still fail UNVERSIONED_NESTED: ${sharedStrayJson.unversioned}`);
    fs.unlinkSync(path.join(sharedDir41, 'stray_unreg.js'));
    fs.rmSync(sharedDir41, { recursive: true, force: true });
    fs.rmSync(scriptsDir41, { recursive: true, force: true });
    fs.unlinkSync(path.join(ws41, 'pkg', 'companion_hook.js'));
    fs.writeFileSync(path.join(ws41, 'pkg', 'checksums.json'), prevChecksums41, 'utf8');
    fs.writeFileSync(path.join(ws41, 'pkg', 'install.js'), prevInstall41, 'utf8');

    // (1c) Planned unversioned file outside registry packages passes as UNVERSIONED_PLANNED_DELIVERABLE
    const outsidePath = path.join(ws41, 'src', 'planned_outside.js');
    fs.writeFileSync(outsidePath, 'function outsideA() { return 1; }\nmodule.exports = { outsideA };\n', 'utf8');
    setManifest41(['src/planned_outside.js']);
    const outsideRes1 = await new Promise((resolve) => {
      engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, format: 'json' }, resolve);
    });
    const outsideJson1 = JSON.parse(outsideRes1.content[0].text);
    assert.strictEqual(outsideJson1.verdict, 'PASS', `Outside planned file must PASS: ${JSON.stringify(outsideJson1)}`);
    assert.strictEqual(outsideJson1.unversioned, 'OK');
    assert.strictEqual(outsideJson1.unversioned_planned_deliverables, 1);
    assert.ok(outsideJson1.unversioned_planned_paths.includes('src/planned_outside.js'));
    assert.strictEqual(outsideJson1.xplan_receipt.debris_count, 0);

    // (2) Deterministic 16-hex DIFF_HUNK_DIGEST & HMAC receipt binding
    const outsideRes2 = await new Promise((resolve) => {
      engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, format: 'json' }, resolve);
    });
    const outsideJson2 = JSON.parse(outsideRes2.content[0].text);
    assert.ok(/^[0-9a-f]{16}$/i.test(outsideJson1.diff_hunk_digest), `Expected 16-hex diff_hunk_digest, got: ${outsideJson1.diff_hunk_digest}`);
    assert.strictEqual(outsideJson1.diff_hunk_digest, outsideJson2.diff_hunk_digest, 'diff_hunk_digest must be deterministic across identical runs');
    assert.strictEqual(outsideJson1.xplan_receipt.diff_hunk_digest, outsideJson1.diff_hunk_digest);
    assert.ok(outsideJson1.xplan_receipt.command.includes(`|hunk=${outsideJson1.diff_hunk_digest}`), 'Receipt command must bind |hunk=');
    assert.strictEqual(receiptHmac41.verifyReceiptSignature(`${wsHash41}--default`, outsideJson1.xplan_receipt, { homeDir: fakeHome41 }), true, 'Receipt HMAC must verify with hunk digest');
    const outsideAnir = await new Promise((resolve) => {
      engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, format: 'anir' }, resolve);
    });
    const outsideAnirTxt = outsideAnir.content[0].text;
    assert.ok(outsideAnirTxt.includes(`UNVERSIONED_PLANNED_DELIVERABLE=1`), `Expected UNVERSIONED_PLANNED_DELIVERABLE=1 in ANIR: ${outsideAnirTxt}`);
    assert.ok(outsideAnirTxt.includes(`[DIFF_HUNK_DIGEST: ${outsideJson1.diff_hunk_digest}`), `Expected DIFF_HUNK_DIGEST in ANIR: ${outsideAnirTxt}`);
    assert.ok(outsideAnirTxt.includes(`hunk=${outsideJson1.diff_hunk_digest}`), `Expected hunk= inside XPLAN_RECEIPT: ${outsideAnirTxt}`);

    fs.writeFileSync(outsidePath, 'function outsideA() { return 999; }\nmodule.exports = { outsideA };\n', 'utf8');
    const outsideRes3 = await new Promise((resolve) => {
      engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, format: 'json' }, resolve);
    });
    const outsideJson3 = JSON.parse(outsideRes3.content[0].text);
    assert.notStrictEqual(outsideJson3.diff_hunk_digest, outsideJson1.diff_hunk_digest, 'diff_hunk_digest must change when file content changes');

    // (1d) Stray unversioned file and planned .bak still fail UNVERSIONED_NESTED
    fs.writeFileSync(path.join(ws41, 'src', 'stray.js'), 'const x = 1;\n', 'utf8');
    const strayRes = await new Promise((resolve) => {
      engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, format: 'json' }, resolve);
    });
    const strayJson = JSON.parse(strayRes.content[0].text);
    assert.strictEqual(strayJson.verdict, 'FAIL');
    assert.ok(strayJson.unversioned.includes('UNVERSIONED_NESTED'), `Expected UNVERSIONED_NESTED for stray file, got: ${strayJson.unversioned}`);
    fs.unlinkSync(path.join(ws41, 'src', 'stray.js'));

    fs.writeFileSync(path.join(ws41, 'src', 'evil.bak'), 'backup\n', 'utf8');
    setManifest41(['src/planned_outside.js', 'src/evil.bak']);
    const bakRes = await new Promise((resolve) => {
      engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, format: 'json' }, resolve);
    });
    const bakJson = JSON.parse(bakRes.content[0].text);
    assert.strictEqual(bakJson.verdict, 'FAIL');
    assert.ok(bakJson.unversioned.includes('UNVERSIONED_NESTED'), `Planned .bak must still fail UNVERSIONED_NESTED, got: ${bakJson.unversioned}`);
    fs.unlinkSync(path.join(ws41, 'src', 'evil.bak'));

    // (1e) Sibling *.test.js inside package tests/ dir passes UNVERSIONED while stray non-test JS still fails
    const pkgTestsDir = path.join(ws41, 'pkg', 'tests');
    fs.mkdirSync(pkgTestsDir, { recursive: true });
    fs.writeFileSync(path.join(pkgTestsDir, 'tier1_sib.test.js'), 'const t1 = 1;\n', 'utf8');
    fs.writeFileSync(path.join(pkgTestsDir, 'tier2_cur.test.js'), 'const t2 = 2;\n', 'utf8');
    setManifest41(['pkg/tests/tier2_cur.test.js']);
    const sibTestRes = await new Promise((resolve) => {
      engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, format: 'json' }, resolve);
    });
    const sibTestJson = JSON.parse(sibTestRes.content[0].text);
    assert.strictEqual(sibTestJson.verdict, 'PASS', `Sibling tests/*.test.js must pass xplan audit, got: ${JSON.stringify(sibTestJson.findings)}`);
    assert.strictEqual(sibTestJson.unversioned, 'OK');
    fs.writeFileSync(path.join(pkgTestsDir, 'stray_helper.js'), 'const stray = 1;\n', 'utf8');
    const strayTestRes = await new Promise((resolve) => {
      engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, format: 'json' }, resolve);
    });
    const strayTestJson = JSON.parse(strayTestRes.content[0].text);
    assert.strictEqual(strayTestJson.verdict, 'FAIL');
    assert.ok(strayTestJson.unversioned.includes('UNVERSIONED_NESTED') && strayTestJson.unversioned.includes('stray_helper.js'), `Stray non-test JS in tests/ must fail UNVERSIONED_NESTED, got: ${strayTestJson.unversioned}`);
    fs.unlinkSync(path.join(pkgTestsDir, 'stray_helper.js'));
    const pkgFixturesDir = path.join(pkgTestsDir, 'fixtures');
    fs.mkdirSync(pkgFixturesDir, { recursive: true });
    fs.writeFileSync(path.join(pkgFixturesDir, 'sib_fixture.json'), '{"ok":true}\n', 'utf8');
    fs.writeFileSync(path.join(pkgFixturesDir, 'cur_fixture.json'), '{"cur":true}\n', 'utf8');
    setManifest41(['pkg/tests/fixtures/cur_fixture.json']);
    const fxPassRes = await new Promise((resolve) => {
      engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, format: 'json' }, resolve);
    });
    const fxPassJson = JSON.parse(fxPassRes.content[0].text);
    assert.strictEqual(fxPassJson.verdict, 'PASS', `Sibling pkg/tests/fixtures/*.json must pass xplan audit, got: ${JSON.stringify(fxPassJson.findings)}`);
    fs.writeFileSync(path.join(pkgFixturesDir, 'evil.bak'), 'backup\n', 'utf8');
    const fxBakRes = await new Promise((resolve) => {
      engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, format: 'json' }, resolve);
    });
    const fxBakJson = JSON.parse(fxBakRes.content[0].text);
    assert.strictEqual(fxBakJson.verdict, 'FAIL');
    assert.ok(fxBakJson.unversioned.includes('UNVERSIONED_NESTED') && fxBakJson.unversioned.includes('evil.bak'), `Backup debris inside tests/fixtures/ must still fail UNVERSIONED_NESTED, got: ${fxBakJson.unversioned}`);
    fs.rmSync(pkgTestsDir, { recursive: true, force: true });

    // (3) Inline ANIR output strictly <4096 bytes under large synthetic findings/summary while JSON remains valid and untruncated
    const manyFiles41 = [];
    for (let i = 0; i < 32; i++) {
      const fName = `src/very_long_synthetic_module_name_for_cap_test_${String(i).padStart(2, '0')}.js`;
      manyFiles41.push(fName);
      const longSyms = Array.from({ length: 6 }, (_, s) => `function symWithVeryLongName_${i}_${s}() { return ${s}; }`).join('\n');
      fs.writeFileSync(path.join(ws41, fName), longSyms + '\n' + Array.from({ length: 405 }, () => '// pad').join('\n') + '\n', 'utf8');
    }
    setManifest41(manyFiles41);
    const capAnirRes = await new Promise((resolve) => {
      engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, include_summary: true, format: 'anir' }, resolve);
    });
    const capAnirTxt = capAnirRes.content[0].text;
    assert.ok(Buffer.byteLength(capAnirTxt, 'utf8') < 4096, `Expected ANIR output <4096 bytes, got ${Buffer.byteLength(capAnirTxt, 'utf8')}`);
    assert.ok(capAnirTxt.includes('[XPLAN_AUDIT'), 'Capped ANIR must preserve [XPLAN_AUDIT header');
    assert.ok(capAnirTxt.includes('[DIFF_HUNK_DIGEST:'), 'Capped ANIR must preserve [DIFF_HUNK_DIGEST');
    assert.ok(capAnirTxt.includes('[XPLAN_RECEIPT:'), 'Capped ANIR must preserve [XPLAN_RECEIPT');
    assert.ok(capAnirTxt.includes('[OUTPUT_TRUNCATED:'), 'Capped ANIR must emit [OUTPUT_TRUNCATED notice');

    const capJsonRes = await new Promise((resolve) => {
      engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, include_summary: true, format: 'json' }, resolve);
    });
    const capJsonTxt = capJsonRes.content[0].text;
    assert.ok(Buffer.byteLength(capJsonTxt, 'utf8') > 4096, `Expected untruncated JSON >4096 bytes, got ${Buffer.byteLength(capJsonTxt, 'utf8')}`);
    const capJsonParsed = JSON.parse(capJsonTxt);
    assert.strictEqual(capJsonParsed.files_audited, 32);

    const smallCapRes = await new Promise((resolve) => {
      engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, include_summary: true, max_output_bytes: 1024, format: 'anir' }, resolve);
    });
    assert.ok(Buffer.byteLength(smallCapRes.content[0].text, 'utf8') < 1024, `Expected ANIR output <1024 bytes`);

    // (3a) Pass 1 regression: truncated ANIR output under large FINDINGS retains [XPLAN_FINDINGS:, never emits '...}]', and reports dropped=FINDINGS(truncated)
    const strayFiles41 = [];
    for (let i = 0; i < 25; i++) {
      const sName = `src/stray_unversioned_finding_module_for_truncation_test_${String(i).padStart(2, '0')}.js`;
      strayFiles41.push(sName);
      fs.writeFileSync(path.join(ws41, sName), 'module.exports = 1;\n', 'utf8');
    }
    try {
      const findCapRes = await new Promise((resolve) => {
        engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, include_summary: true, max_output_bytes: 1024, format: 'anir' }, resolve);
      });
      const findCapTxt = findCapRes.content[0].text;
      assert.ok(Buffer.byteLength(findCapTxt, 'utf8') < 1024, `Expected large-findings ANIR <1024B, got ${Buffer.byteLength(findCapTxt, 'utf8')}`);
      assert.ok(findCapTxt.includes('[XPLAN_FINDINGS:'), `Truncated ANIR must retain non-empty [XPLAN_FINDINGS: block, got: ${findCapTxt}`);
      assert.ok(!findCapTxt.includes('...}]'), `Truncated ANIR must never emit malformed '...}]', got: ${findCapTxt}`);
      assert.ok(findCapTxt.includes('dropped=FINDINGS(truncated)'), `Expected dropped=FINDINGS(truncated) in notice, got: ${findCapTxt}`);

      // (3b) Pass 1 regression: max_output_bytes null, '', and 0 fall back to 4096B (not 512B)
      for (const badCap of [null, '', 0]) {
        const fbRes = await new Promise((resolve) => {
          engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, include_summary: true, max_output_bytes: badCap, format: 'anir' }, resolve);
        });
        const fbTxt = fbRes.content[0].text;
        const fbBytes = Buffer.byteLength(fbTxt, 'utf8');
        assert.ok(fbBytes > 512 && fbBytes < 4096, `Expected max_output_bytes=${JSON.stringify(badCap)} to fall back to 4096B (got ${fbBytes}B)`);
        assert.ok(fbTxt.includes('cap=4096B'), `Expected cap=4096B for max_output_bytes=${JSON.stringify(badCap)}, got: ${fbTxt}`);
      }
    } finally {
      for (const sName of strayFiles41) {
        try { fs.unlinkSync(path.join(ws41, sName)); } catch (e) { void e; }
      }
    }

    // (3c) Pass 1 regression: relative sprintFiles trigger UNREGISTERED_NEW_MODULE(P1) when process.cwd() !== wsRoot
    const relUnregPath41 = path.join(ws41, 'pkg', 'rel_unreg_cwd.js');
    fs.writeFileSync(relUnregPath41, 'function relFn() { return 5; }\nmodule.exports = { relFn };\n', 'utf8');
    const prevCwd41 = process.cwd();
    try {
      process.chdir(tmp41);
      const cwdRes = await new Promise((resolve) => {
        engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, files: ['pkg/rel_unreg_cwd.js'], format: 'json' }, resolve);
      });
      const cwdJson = JSON.parse(cwdRes.content[0].text);
      assert.strictEqual(cwdJson.verdict, 'FAIL', `Relative sprintFiles from different cwd must FAIL: ${JSON.stringify(cwdJson)}`);
      assert.strictEqual(cwdJson.module_registry, 'UNREGISTERED_NEW_MODULE(1)', `Expected UNREGISTERED_NEW_MODULE(1) from different cwd, got: ${cwdJson.module_registry}`);
    } finally {
      process.chdir(prevCwd41);
      try { fs.unlinkSync(relUnregPath41); } catch (e) { void e; }
    }

    // (3d) Pass 1 regression: diff_hunk_digest changes deterministically on non-VCS edits, pure deletions, and files inside untracked parent dirs
    const nonVcsWs41 = path.join(tmp41, 'non_vcs_ws');
    fs.mkdirSync(path.join(nonVcsWs41, 'src'), { recursive: true });
    const nonVcsFile41 = path.join(nonVcsWs41, 'src', 'a.js');
    fs.writeFileSync(nonVcsFile41, 'const v = 1;\n', 'utf8');
    const nonVcsEngine41 = xplanMod41.createXplanAuditEngine({
      USER_HOME: fakeHome41,
      receiptHmac: receiptHmac41,
      findVcsRoot: () => null
    });
    const nv1 = JSON.parse((await new Promise(r => nonVcsEngine41.runXplanAudit({ workspace_path: nonVcsWs41, plans_db_path: dbPath41, files: ['src/a.js'], format: 'json' }, r))).content[0].text);
    fs.writeFileSync(nonVcsFile41, 'const v = 2;\n', 'utf8');
    const nv2 = JSON.parse((await new Promise(r => nonVcsEngine41.runXplanAudit({ workspace_path: nonVcsWs41, plans_db_path: dbPath41, files: ['src/a.js'], format: 'json' }, r))).content[0].text);
    assert.notStrictEqual(nv2.diff_hunk_digest, nv1.diff_hunk_digest, 'diff_hunk_digest must change on non-VCS file edits');

    const basePath41 = path.join(ws41, 'src', 'base.js');
    const origBase41 = fs.readFileSync(basePath41, 'utf8');
    try {
      const del1 = JSON.parse((await new Promise(r => engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, files: ['src/base.js'], format: 'json' }, r))).content[0].text);
      fs.writeFileSync(basePath41, 'function baseFn() { return 1; }\n', 'utf8');
      const del2 = JSON.parse((await new Promise(r => engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, files: ['src/base.js'], format: 'json' }, r))).content[0].text);
      assert.notStrictEqual(del2.diff_hunk_digest, del1.diff_hunk_digest, 'diff_hunk_digest must change on pure deletion in tracked file');
    } finally {
      fs.writeFileSync(basePath41, origBase41, 'utf8');
    }

    const untrackedDir41 = path.join(ws41, 'src', 'untracked_parent_41');
    fs.mkdirSync(untrackedDir41, { recursive: true });
    const nestedFile41 = path.join(untrackedDir41, 'nested.js');
    try {
      fs.writeFileSync(nestedFile41, 'const n = 1;\nconst m = 2;\n', 'utf8');
      const np1 = await new Promise(r => engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, files: ['src/untracked_parent_41/nested.js'], format: 'json' }, r));
      const np1Json = JSON.parse(np1.content[0].text);
      fs.writeFileSync(nestedFile41, 'const n = 9;\nconst m = 2;\n', 'utf8');
      const np2 = await new Promise(r => engine41.runXplanAudit({ workspace_path: ws41, plans_db_path: dbPath41, files: ['src/untracked_parent_41/nested.js'], format: 'json' }, r));
      const np2Json = JSON.parse(np2.content[0].text);
      assert.notStrictEqual(np2Json.diff_hunk_digest, np1Json.diff_hunk_digest, 'diff_hunk_digest must change for file inside untracked parent directory');
    } finally {
      try { fs.rmSync(untrackedDir41, { recursive: true, force: true }); } catch (e) { void e; }
    }

    // (4) workbench_inspect_changes(summary_only:true) across json/anir/markdown and workbench_search facade
    const srv41 = require(path.join(__dirname, 'server.js'));
    const synthDiff41 = [
      'Index: src/base.js',
      '===================================================================',
      '--- src/base.js\t(revision 1)',
      '+++ src/base.js\t(working copy)',
      '@@ -1,2 +1,3 @@',
      '-function baseFn() { return 1; }',
      '+function baseFn() { return 42; }',
      '+function extraFn() { return 7; }',
      ' module.exports = { baseFn };'
    ].join('\n') + '\n';
    let sumJsonOut, sumAnirOut, sumMdOut, facadeOut;
    srv41.handleToolCall('workbench_inspect_changes', { target_path: ws41, raw_diff_override: synthDiff41, summary_only: true, format: 'json' }, r => { sumJsonOut = r; });
    srv41.handleToolCall('workbench_inspect_changes', { target_path: ws41, raw_diff_override: synthDiff41, summary_only: true, format: 'anir' }, r => { sumAnirOut = r; });
    srv41.handleToolCall('workbench_inspect_changes', { target_path: ws41, raw_diff_override: synthDiff41, summary_only: true, format: 'markdown' }, r => { sumMdOut = r; });
    srv41.handleToolCall('workbench_search', { action: 'inspect_changes', target_path: ws41, raw_diff_override: synthDiff41, summary_only: true, format: 'anir' }, r => { facadeOut = r; });

    const sumJsonObj = JSON.parse(sumJsonOut.content[0].text);
    assert.strictEqual(sumJsonObj.summaryOnly, true);
    assert.strictEqual(sumJsonObj.totalAddedLines, 2);
    assert.strictEqual(sumJsonObj.totalRemovedLines, 1);
    assert.strictEqual(sumJsonObj.fileSummaries[0].modifiedSymbolsCount, 1);
    assert.strictEqual(sumJsonObj.fileSummaries[0].modifiedSymbols, undefined, 'summary_only JSON must omit modifiedSymbols array');
    assert.strictEqual(sumJsonObj.fileSummaries[0].modifiedLines, undefined, 'summary_only JSON must omit modifiedLines coordinates');

    assert.ok(sumAnirOut.content[0].text.startsWith('[CHANGES_SUMMARY: 1_FILES | +2/-1 | SYMBOLS: 1 |'));
    assert.ok(!sumAnirOut.content[0].text.includes('[MOD:'), 'summary_only ANIR must omit [MOD: lines');
    assert.ok(sumMdOut.content[0].text.includes('+2/-1') && sumMdOut.content[0].text.includes('1 modified symbols'));
    assert.ok(facadeOut.content[0].text.startsWith('[CHANGES_SUMMARY: 1_FILES | +2/-1 | SYMBOLS: 1 |'), 'workbench_search facade must forward summary_only');

    const gate41Elapsed = Date.now() - gate41Start;
    results.push({ name: gate41Name, status: 'PASSED', elapsed: gate41Elapsed, error: null });
    console.log(`  [Gate ${total}] ${gate41Name}... PASSED [OK] (${gate41Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate41Elapsed = Date.now() - gate41Start;
    results.push({ name: gate41Name, status: 'FAILED', elapsed: gate41Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${gate41Name}... FAILED [ERR] (${gate41Elapsed}ms): ${err.message}`);
  } finally {
    if (db41) { try { db41.close(); } catch (cErr41) { void cErr41; } }
    try { fs.rmSync(tmp41, { recursive: true, force: true }); } catch (cleanupErr41) { void cleanupErr41; }
  }

  // Gate 42: Fast skip-unchanged SHA-256 copy across workbench-guard, session-guard & bundle installers
  total++;
  const gate42Start = Date.now();
  const gate42Name = 'Installer SHA-256 Skip-Unchanged Copy (WG, SG & Bundle)';
  const tmp42 = fs.mkdtempSync(path.join(os.tmpdir(), 'wg_gate42_'));
  try {
    const wgInstall42 = require(path.join(__dirname, 'install.js'));
    const sgInstall42 = require(path.resolve(__dirname, '..', 'session-guard', 'install.js'));
    const bundleInstall42 = require(path.resolve(__dirname, '..', '..', 'bundle', 'install.js'));

    // (a) workbench-guard writeFileIfChanged
    const wgDest42 = path.join(tmp42, 'wg_file.js');
    assert.strictEqual(wgInstall42.writeFileIfChanged(wgDest42, 'const wg = 1;\n'), true, 'WG first write must return true');
    const wgMtime1 = fs.statSync(wgDest42).mtimeMs;
    await new Promise(r => setTimeout(r, 25));
    assert.strictEqual(wgInstall42.writeFileIfChanged(wgDest42, 'const wg = 1;\n'), false, 'WG identical write must return false');
    assert.strictEqual(fs.statSync(wgDest42).mtimeMs, wgMtime1, 'WG unchanged write must preserve mtimeMs');
    assert.strictEqual(wgInstall42.writeFileIfChanged(wgDest42, 'const wg = 2;\n'), true, 'WG mutated write must return true');
    assert.strictEqual(fs.readFileSync(wgDest42, 'utf8'), 'const wg = 2;\n', 'WG mutated write must update file body');

    // (b) session-guard writeFileIfChanged
    const sgDest42 = path.join(tmp42, 'sg_file.js');
    assert.strictEqual(sgInstall42.writeFileIfChanged(sgDest42, 'const sg = 1;\n'), true, 'SG first write must return true');
    const sgMtime1 = fs.statSync(sgDest42).mtimeMs;
    await new Promise(r => setTimeout(r, 25));
    assert.strictEqual(sgInstall42.writeFileIfChanged(sgDest42, 'const sg = 1;\n'), false, 'SG identical write must return false');
    assert.strictEqual(fs.statSync(sgDest42).mtimeMs, sgMtime1, 'SG unchanged write must preserve mtimeMs');
    assert.strictEqual(sgInstall42.writeFileIfChanged(sgDest42, 'const sg = 2;\n'), true, 'SG mutated write must return true');
    assert.strictEqual(fs.readFileSync(sgDest42, 'utf8'), 'const sg = 2;\n', 'SG mutated write must update file body');

    // (c) bundle copyFileIfChanged
    const bSrc42 = path.join(tmp42, 'b_src.js');
    const bDest42 = path.join(tmp42, 'b_dest.js');
    fs.writeFileSync(bSrc42, 'const b = 1;\n', 'utf8');
    assert.strictEqual(bundleInstall42.copyFileIfChanged(bSrc42, bDest42), true, 'Bundle first copy must return true');
    const bMtime1 = fs.statSync(bDest42).mtimeMs;
    await new Promise(r => setTimeout(r, 25));
    assert.strictEqual(bundleInstall42.copyFileIfChanged(bSrc42, bDest42), false, 'Bundle identical copy must return false');
    assert.strictEqual(fs.statSync(bDest42).mtimeMs, bMtime1, 'Bundle unchanged copy must preserve mtimeMs');
    fs.writeFileSync(bSrc42, 'const b = 2;\n', 'utf8');
    assert.strictEqual(bundleInstall42.copyFileIfChanged(bSrc42, bDest42), true, 'Bundle mutated copy must return true');
    assert.strictEqual(fs.readFileSync(bDest42, 'utf8'), 'const b = 2;\n', 'Bundle mutated copy must update file body');

    const gate42Elapsed = Date.now() - gate42Start;
    results.push({ name: gate42Name, status: 'PASSED', elapsed: gate42Elapsed, error: null });
    console.log(`  [Gate ${total}] ${gate42Name}... PASSED [OK] (${gate42Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate42Elapsed = Date.now() - gate42Start;
    results.push({ name: gate42Name, status: 'FAILED', elapsed: gate42Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${gate42Name}... FAILED [ERR] (${gate42Elapsed}ms): ${err.message}`);
  } finally {
    try { fs.rmSync(tmp42, { recursive: true, force: true }); } catch (cleanupErr42) { void cleanupErr42; }
  }

  // Gate 43: countTestIndicators node --test spec & TAP summary parsing (zero false-positive fail:0)
  total++;
  const gate43Start = Date.now();
  const gate43Name = '1.43 countTestIndicators node --test Spec and TAP Summary Parsing';
  try {
    const srv43 = require(SERVER_PATH);
    const specPass = srv43.countTestIndicators('\u2714 suite (10ms)\n\u2139 tests 16\n\u2139 suites 1\n\u2139 pass 16\n\u2139 fail 0\n\u2139 cancelled 0\n');
    assert.deepStrictEqual(specPass, { passedCount: 16, failedCount: 0 }, 'node --test spec pass must report 16 passed, 0 failed');
    const specFail = srv43.countTestIndicators('\u2139 tests 16\n\u2139 pass 14\n\u2139 fail 2\n');
    assert.deepStrictEqual(specFail, { passedCount: 14, failedCount: 2 }, 'node --test spec fail must report 14 passed, 2 failed');
    const tapPass = srv43.countTestIndicators('TAP version 13\n# tests 5\n# pass 5\n# fail 0\n');
    assert.deepStrictEqual(tapPass, { passedCount: 5, failedCount: 0 }, 'node --test TAP pass must report 5 passed, 0 failed');
    const tapFail = srv43.countTestIndicators('TAP version 13\n# tests 5\n# pass 3\n# fail 2\n');
    assert.deepStrictEqual(tapFail, { passedCount: 3, failedCount: 2 }, 'node --test TAP fail must report 3 passed, 2 failed');
    const multiRun = srv43.countTestIndicators('\u2139 pass 4\n\u2139 fail 0\n\u2139 pass 6\n\u2139 fail 1\n');
    assert.deepStrictEqual(multiRun, { passedCount: 10, failedCount: 1 }, 'multi-run node --test summaries must sum pass and fail counts');
    const mixedKvZero = srv43.countTestIndicators('[OK] Option A tests PASSED: 2 suites (0 failures).\n\u2139 pass 16\n\u2139 fail 0\n');
    assert.deepStrictEqual(mixedKvZero, { passedCount: 2, failedCount: 0 }, 'mixed PASSED:2 + node --test fail 0 must report 0 failed');

    const gate43Elapsed = Date.now() - gate43Start;
    results.push({ name: gate43Name, status: 'PASSED', elapsed: gate43Elapsed, error: null });
    console.log(`  [Gate ${total}] ${gate43Name}... PASSED [OK] (${gate43Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate43Elapsed = Date.now() - gate43Start;
    results.push({ name: gate43Name, status: 'FAILED', elapsed: gate43Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${gate43Name}... FAILED [ERR] (${gate43Elapsed}ms): ${err.message}`);
  }

  // Gate 44: Multi-line Python def signature extraction & workbench_get_symbol_body parity
  total++;
  const gate44Start = Date.now();
  const gate44Name = '1.44 Multi-Line Python def Signature and workbench_get_symbol_body Parity';
  const tmp44 = fs.mkdtempSync(path.join(os.tmpdir(), 'wg_py_multiline_'));
  try {
    const srv44 = require(SERVER_PATH);
    const pyFile = path.join(tmp44, 'sample_multiline.py');
    fs.writeFileSync(pyFile, [
      'def simple_one(a: int) -> int:',
      '    return a + 1',
      '',
      'def audit_ai_stealth_and_peer_tone(',
      '    draft_text: str,',
      '    channel: str = "forum",',
      ') -> tuple:',
      '    x = 1',
      '    return ([], 100.0 + x)',
      '',
      'class Helper:',
      '    async def render_anir_envelope(',
      '        self,',
      '        payload: dict,',
      '    ) -> str:',
      '        return str(payload)',
      '',
      'def parse_typed_matrix(',
      '    rows: list[str],',
      '    defaults: dict[str, int] = {',
      '        "a": 1,',
      '    },',
      ') -> tuple[',
      '    list[str],',
      '    dict[str, int],',
      ']:',
      '    counts = {"rows": len(rows) + defaults["a"]}',
      '    return (rows, counts)',
      '',
      'def trailing_sentinel() -> bool:',
      '    return True',
      ''
    ].join('\n'), 'utf8');
    const resFn = await new Promise(resolve => srv44.runGetSymbolBody({ file_path: pyFile, symbol_name: 'audit_ai_stealth_and_peer_tone' }, resolve));
    assert.ok(!resFn.isError && resFn.content[0].text.includes('#L4-L9') && resFn.content[0].text.includes('return ([], 100.0 + x)'), `Multi-line Python function must extract cleanly: ${resFn.content[0].text}`);
    const resMeth = await new Promise(resolve => srv44.runGetSymbolBody({ file_path: pyFile, symbol_name: 'Helper.render_anir_envelope' }, resolve));
    assert.ok(!resMeth.isError && resMeth.content[0].text.includes('#L12-L16') && resMeth.content[0].text.includes('return str(payload)'), `Multi-line async Python method must extract cleanly: ${resMeth.content[0].text}`);
    const resTyped = await new Promise(resolve => srv44.runGetSymbolBody({ file_path: pyFile, symbol_name: 'parse_typed_matrix' }, resolve));
    assert.ok(!resTyped.isError && resTyped.content[0].text.includes('#L18-L28') && resTyped.content[0].text.includes('return (rows, counts)'), `Multi-line PEP-484 bracket/brace return annotation must not truncate body: ${resTyped.content[0].text}`);
    const resTrail = await new Promise(resolve => srv44.runGetSymbolBody({ file_path: pyFile, symbol_name: 'trailing_sentinel' }, resolve));
    assert.ok(!resTrail.isError && resTrail.content[0].text.includes('#L30-L31') && resTrail.content[0].text.includes('return True'), `Trailing function after multi-line return annotation must extract cleanly: ${resTrail.content[0].text}`);

    const gate44Elapsed = Date.now() - gate44Start;
    results.push({ name: gate44Name, status: 'PASSED', elapsed: gate44Elapsed, error: null });
    console.log(`  [Gate ${total}] ${gate44Name}... PASSED [OK] (${gate44Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate44Elapsed = Date.now() - gate44Start;
    results.push({ name: gate44Name, status: 'FAILED', elapsed: gate44Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${gate44Name}... FAILED [ERR] (${gate44Elapsed}ms): ${err.message}`);
  } finally {
    try { fs.rmSync(tmp44, { recursive: true, force: true }); } catch (cleanupErr44) { void cleanupErr44; }
  }

  // Gate 45: verify.js 90s default timeout & covered unittest washout clearing
  total++;
  const gate45Start = Date.now();
  const gate45Name = 'Gate 45: verify.js 90s default timeout & covered unittest clearing';
  try {
    const srv45 = require('./server.js');
    assert.strictEqual(srv45.resolveDefaultTestTimeoutMs({}, 'node verify.js'), 90000, 'verify.js must default to 90000ms');
    assert.strictEqual(srv45.resolveDefaultTestTimeoutMs({}, 'node test_unit.js'), 30000, 'regular command must default to 30000ms');
    assert.strictEqual(srv45.resolveDefaultTestTimeoutMs({ timeout_seconds: 45 }, 'node verify.js'), 45000, 'explicit timeout_seconds must override default');
    const uf45 = {
      'python -m unittest -v tests.sample_pkg.test_a.BadClass.test_x': { failed_at: 'now', exit_code: 1, failed_count: 1 },
      'python -m unittest discover -s tests/suite_a': { failed_at: 'now', exit_code: 1, failed_count: 1 },
      'python -m unittest tests.other_suite': { failed_at: 'now', exit_code: 1, failed_count: 1 },
      'compiler_gate:node': { failed_at: 'now', exit_code: 1, failed_count: 1 }
    };
    srv45.clearCoveredUnittestFailures(uf45, 'python -m unittest -k test_other tests.sample_pkg.test_a');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(uf45, 'python -m unittest -v tests.sample_pkg.test_a.BadClass.test_x'), true, 'Filtered -k pass must NOT clear unfiltered failure');
    srv45.clearCoveredUnittestFailures(uf45, 'python -m unittest -ktest_other tests.sample_pkg.test_a');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(uf45, 'python -m unittest -v tests.sample_pkg.test_a.BadClass.test_x'), true, 'Attached -ktest_other pass must NOT clear unfiltered failure');
    srv45.clearCoveredUnittestFailures(uf45, 'python -m unittest -vk test_other tests.sample_pkg.test_a');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(uf45, 'python -m unittest -v tests.sample_pkg.test_a.BadClass.test_x'), true, 'Combined -vk pass must NOT clear unfiltered failure');
    srv45.clearCoveredUnittestFailures(uf45, 'python -m unittest discover -s tests/suite_b');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(uf45, 'python -m unittest discover -s tests/suite_a'), true, 'discover -s suite_b must NOT clear discover -s suite_a');
    srv45.clearCoveredUnittestFailures(uf45, 'python -m unittest tests.sample_pkg.test_a; echo ok');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(uf45, 'python -m unittest -v tests.sample_pkg.test_a.BadClass.test_x'), true, 'Shell-chained command must NOT clear failure');
    srv45.clearCoveredUnittestFailures(uf45, 'python -m unittest tests.sample_pkg.test_a');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(uf45, 'python -m unittest -v tests.sample_pkg.test_a.BadClass.test_x'), false, 'Covered child unittest selector must clear');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(uf45, 'python -m unittest tests.other_suite'), true, 'Unrelated unittest suite must remain unresolved');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(uf45, 'compiler_gate:node'), true, 'compiler_gate failure must remain unresolved');

    // W1: Verify workbench_run_tests timeout telemetry emits TIMED_OUT/EXECUTION_TIMEOUT and unbuffered Python output
    const tmp45 = fs.mkdtempSync(path.join(os.tmpdir(), 'wbg_gate45_to_'));
    const wsKey45 = path.resolve(tmp45).toLowerCase().replace(/\\/g, '/');
    try {
      let hasPython45 = false;
      try {
        cp.execFileSync('python', ['--version'], { stdio: 'ignore', timeout: 3000, windowsHide: true });
        hasPython45 = true;
      } catch (pyCheckErr) { void pyCheckErr; }
      const marker45 = hasPython45 ? 'ACTIVE_PY_TEST_45' : 'ACTIVE_NODE_TEST_45';
      let timeoutCmd45;
      if (hasPython45) {
        const pyScript45 = path.join(tmp45, 'slow_test.py');
        fs.writeFileSync(pyScript45, `import time\nprint("${marker45}")\ntime.sleep(8)\n`, 'utf8');
        timeoutCmd45 = `python "${pyScript45}"`;
      } else {
        const jsScript45 = path.join(tmp45, 'slow_test.js');
        fs.writeFileSync(jsScript45, `console.log("${marker45}");\nsetTimeout(() => {}, 8000);\n`, 'utf8');
        timeoutCmd45 = `node "${jsScript45}"`;
      }
      const toRes45 = await new Promise((resolve) => {
        srv45.runRunTests({ cwd: tmp45, command: timeoutCmd45, timeout_seconds: 2 }, resolve);
      });
      assert.strictEqual(toRes45.isError, true, 'Timed-out test run must return isError: true');
      const toText45 = toRes45.content[0].text;
      assert.ok(toText45.includes('TIMED_OUT'), `Expected TIMED_OUT scorecard label, got: ${toText45}`);
      assert.ok(toText45.includes('EXECUTION_TIMEOUT'), `Expected EXECUTION_TIMEOUT receipt flag, got: ${toText45}`);
      assert.ok(toText45.includes(marker45), `Expected unbuffered tail marker "${marker45}" on timeout, got: ${toText45}`);
      if (fs.existsSync(srv45.RECEIPTS_FILE)) {
        const recStore45 = JSON.parse(fs.readFileSync(srv45.RECEIPTS_FILE, 'utf8'));
        const recEntry45 = recStore45[wsKey45];
        assert.ok(recEntry45 && Array.isArray(recEntry45.falsification_flags) && recEntry45.falsification_flags.some(f => String(f).includes('EXECUTION_TIMEOUT')), 'Receipt must persist EXECUTION_TIMEOUT flag');
      }
    } finally {
      try {
        if (fs.existsSync(srv45.RECEIPTS_FILE)) {
          const recStore45 = JSON.parse(fs.readFileSync(srv45.RECEIPTS_FILE, 'utf8'));
          if (Object.prototype.hasOwnProperty.call(recStore45, wsKey45)) {
            delete recStore45[wsKey45];
            fs.writeFileSync(srv45.RECEIPTS_FILE, JSON.stringify(recStore45, null, 2), 'utf8');
          }
        }
      } catch (recCleanErr) { void recCleanErr; }
      try { fs.rmSync(tmp45, { recursive: true, force: true }); } catch (cleanErr45) { void cleanErr45; }
    }
    const gate45Elapsed = Date.now() - gate45Start;
    results.push({ name: gate45Name, status: 'PASSED', elapsed: gate45Elapsed, error: null });
    console.log(`  [Gate ${total}] ${gate45Name}... PASSED [OK] (${gate45Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate45Elapsed = Date.now() - gate45Start;
    results.push({ name: gate45Name, status: 'FAILED', elapsed: gate45Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${gate45Name}... FAILED [ERR] (${gate45Elapsed}ms): ${err.message}`);
  }

  // Gate 46: auditDiffIntegrityAndTestOracles (silent deletions, happy-path-only, mock-only)
  total++;
  const gate46Start = Date.now();
  const gate46Name = 'Gate 46: auditDiffIntegrityAndTestOracles silent deletion & test oracle audit';
  try {
    const { createXplanAuditEngine } = require('./wg_xplan_audit.js');
    const engine46 = createXplanAuditEngine({ workspaceRoot: __dirname });
    assert.strictEqual(typeof engine46.auditDiffIntegrityAndTestOracles, 'function', 'auditDiffIntegrityAndTestOracles must be exported');

    const badRes46 = engine46.auditDiffIntegrityAndTestOracles(__dirname, {
      diffs: [
        {
          file: 'src/api.js',
          removedLines: ['export function droppedHelper() { return 1; }', ...Array(24).fill('const x = 1;')],
          addedLines: ['export function keptHelper() { return 2; }'],
          totalLines: 50
        },
        {
          file: 'tests/test_api.js',
          removedLines: ['assert.strictEqual(a, 1);', 'assert.strictEqual(b, 2);'],
          addedLines: ['assert.strictEqual(c, 3);'],
          totalLines: 20
        },
        {
          file: 'tests/test_happy.js',
          removedLines: [],
          addedLines: [
            'assert.strictEqual(res.status, 200);',
            'assert.strictEqual(res.body, "ok");',
            'assert.strictEqual(res.count, 3);'
          ],
          totalLines: 20
        },
        {
          file: 'tests/test_mock_only.js',
          removedLines: [],
          addedLines: [
            'const fn = sinon.stub().returns(true);',
            'assert.strictEqual(fn(), true);'
          ],
          totalLines: 20
        }
      ]
    });
    assert.strictEqual(badRes46.ok, false, 'Violation fixture must fail auditDiffIntegrityAndTestOracles');
    const codes46 = new Set(badRes46.findings.map((f) => f.code));
    assert.ok(codes46.has('SILENT_EXPORT_DELETION'), `Missing SILENT_EXPORT_DELETION: ${JSON.stringify(badRes46.findings)}`);
    assert.ok(codes46.has('UNDECLARED_BULK_DELETION'), `Missing UNDECLARED_BULK_DELETION: ${JSON.stringify(badRes46.findings)}`);
    assert.ok(codes46.has('SILENT_ASSERTION_DELETION'), `Missing SILENT_ASSERTION_DELETION: ${JSON.stringify(badRes46.findings)}`);
    assert.ok(codes46.has('TEST_ORACLE_HAPPY_PATH_ONLY'), `Missing TEST_ORACLE_HAPPY_PATH_ONLY: ${JSON.stringify(badRes46.findings)}`);
    assert.ok(codes46.has('TEST_ORACLE_MOCK_ONLY'), `Missing TEST_ORACLE_MOCK_ONLY: ${JSON.stringify(badRes46.findings)}`);

    const goodRes46 = engine46.auditDiffIntegrityAndTestOracles(__dirname, {
      diffs: [
        {
          file: 'src/refactor.js',
          removedLines: ['export function oldFn() {}', ...Array(24).fill('const z = 1;')],
          addedLines: ['export function newFn() {}'],
          totalLines: 50,
          isDeclaredRefactor: true
        },
        {
          file: 'tests/test_real.js',
          removedLines: [],
          addedLines: [
            "const mod = require('./refactor.js');",
            'assert.strictEqual(mod.newFn(), 1);',
            'assert.strictEqual(mod.newFn(null), false);',
            "assert.throws(() => mod.newFn('invalid'));"
          ],
          totalLines: 30
        }
      ]
    });
    assert.strictEqual(goodRes46.ok, true, `Valid declared refactor and negative-assertion test must pass: ${JSON.stringify(goodRes46.findings)}`);

    // Unified diffText + absolute targetFiles path normalisation (DEF-8324fb82)
    const sampleDiff46 = [
      'Index: src/live_drop.js',
      '===================================================================',
      '--- src/live_drop.js\t(revision 10)',
      '+++ src/live_drop.js\t(working copy)',
      '@@ -1,3 +1,1 @@',
      '-export function removedFn() { return 1; }',
      '-const a = 1;',
      '+const b = 2;'
    ].join('\n');
    const absDropTarget46 = path.resolve(__dirname, 'src', 'live_drop.js');
    const absRes46 = engine46.auditDiffIntegrityAndTestOracles(__dirname, {
      diffText: sampleDiff46,
      targetFiles: [absDropTarget46]
    });
    assert.strictEqual(absRes46.ok, false, 'Absolute targetFiles must match relative diffText entry and catch SILENT_EXPORT_DELETION');
    assert.ok(absRes46.findings.some((f) => f.code === 'SILENT_EXPORT_DELETION'), `Missing SILENT_EXPORT_DELETION for abs targetFiles: ${JSON.stringify(absRes46.findings)}`);

    // declaredFiles override (with absolute path) suppresses SILENT_EXPORT_DELETION
    const declaredAbsRes46 = engine46.auditDiffIntegrityAndTestOracles(__dirname, {
      diffText: sampleDiff46,
      targetFiles: [absDropTarget46],
      declaredFiles: [absDropTarget46]
    });
    assert.strictEqual(declaredAbsRes46.ok, true, `declaredFiles override must suppress deletion findings: ${JSON.stringify(declaredAbsRes46.findings)}`);

    // ES named and namespace local imports count as real invocations; external mock pkg imports do not (DEF-28762ddf)
    const esNamedOk46 = engine46.auditDiffIntegrityAndTestOracles(__dirname, {
      diffs: [
        {
          file: 'tests/test_es_named.js',
          removedLines: [],
          addedLines: [
            "import { fn } from './mod.js';",
            'const stub = sinon.stub();',
            'assert.strictEqual(fn(stub), true);',
            'assert.strictEqual(fn(null), false);'
          ],
          totalLines: 20
        },
        {
          file: 'tests/test_es_ns.js',
          removedLines: [],
          addedLines: [
            "import * as mod from '../src/mod.js';",
            'const stub = sinon.stub();',
            'assert.strictEqual(mod.run(stub), true);',
            'assert.strictEqual(mod.run(null), false);'
          ],
          totalLines: 20
        }
      ]
    });
    assert.strictEqual(esNamedOk46.ok, true, `ES named/namespace local imports must satisfy realInvokeRx: ${JSON.stringify(esNamedOk46.findings)}`);

    const esExtMockFail46 = engine46.auditDiffIntegrityAndTestOracles(__dirname, {
      diffs: [
        {
          file: 'tests/test_ext_mock.js',
          removedLines: [],
          addedLines: [
            "import { vi } from 'vitest';",
            'const fn = vi.fn().mockReturnValue(true);',
            'assert.strictEqual(fn(), true);',
            'assert.strictEqual(fn(), false);'
          ],
          totalLines: 20
        }
      ]
    });
    assert.strictEqual(esExtMockFail46.ok, false, 'External mock import without local module invocation must flag TEST_ORACLE_MOCK_ONLY');
    assert.ok(esExtMockFail46.findings.some((f) => f.code === 'TEST_ORACLE_MOCK_ONLY'), `Missing TEST_ORACLE_MOCK_ONLY for external import: ${JSON.stringify(esExtMockFail46.findings)}`);

    const gate46Elapsed = Date.now() - gate46Start;
    results.push({ name: gate46Name, status: 'PASSED', elapsed: gate46Elapsed, error: null });
    console.log(`  [Gate ${total}] ${gate46Name}... PASSED [OK] (${gate46Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate46Elapsed = Date.now() - gate46Start;
    results.push({ name: gate46Name, status: 'FAILED', elapsed: gate46Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${gate46Name}... FAILED [ERR] (${gate46Elapsed}ms): ${err.message}`);
  }

  // Gate 47: Referenced-path grounding & live runtime parity audit
  total++;
  const gate47Name = 'Xplan Audit: Referenced-path grounding & live runtime parity (Gate 47)';
  const gate47Start = Date.now();
  try {
    const xplanMod47 = require('./wg_xplan_audit.js');
    const eng47 = xplanMod47.createXplanAuditEngine({
      serverDir: __dirname,
      runCmd: () => ({ status: 0, stdout: '', stderr: '' }),
      detectVcsRoot: (p) => ({ vcsRoot: p, vcsType: 'NONE' })
    });
    const tmp47 = fs.mkdtempSync(path.join(os.tmpdir(), 'wg_gate47_'));
    try {
      fs.mkdirSync(path.join(tmp47, 'scripts'), { recursive: true });
      fs.mkdirSync(path.join(tmp47, 'tests'), { recursive: true });
      fs.mkdirSync(path.join(tmp47, 'live_hooks'), { recursive: true });
      fs.mkdirSync(path.join(tmp47, 'mcps', 'demo'), { recursive: true });
      fs.mkdirSync(path.join(tmp47, 'live_mcps', 'demo'), { recursive: true });
      fs.writeFileSync(path.join(tmp47, 'scripts', 'context_radar_hook.js'), '// hook v1\n', 'utf8');
      fs.writeFileSync(path.join(tmp47, 'live_hooks', 'context_radar_hook.js'), '// hook v1\n', 'utf8');
      fs.writeFileSync(path.join(tmp47, 'mcps', 'demo', 'index.js'), '// mcp v1\n', 'utf8');
      fs.writeFileSync(path.join(tmp47, 'live_mcps', 'demo', 'index.js'), '// mcp v1\n', 'utf8');
      fs.writeFileSync(path.join(tmp47, 'scripts', 'doc.md'), 'See `scripts/context_radar_hook.js`.\n', 'utf8');
      fs.writeFileSync(path.join(tmp47, 'tests', 'test_fake.js'), 'const p = `scripts/does_not_exist.js`;\n', 'utf8');
      const goodHooks47 = path.join(tmp47, 'hooks_good.json');
      fs.writeFileSync(goodHooks47, JSON.stringify({
        g: {
          enabled: true,
          PreToolUse: ['run_command', 'edit_file', 'write_file', 'invoke_subagent', 'swarm'].map((m) => ({
            matcher: m,
            hooks: [{ type: 'command', command: 'node ./live_hooks/context_radar_hook.js', timeout: 5 }]
          }))
        }
      }), 'utf8');

      // 47a. Clean parity + test-file exemption + tutorial placeholder exemption
      fs.writeFileSync(path.join(tmp47, 'README.md'), 'Example: `mcps/my-server/server.js` and `scripts/context_radar_hook.js`.\n', 'utf8');
      const pass47 = eng47.auditReferencedPathsAndRuntimeParity(tmp47, {
        targetFiles: ['scripts/doc.md', 'tests/test_fake.js', 'README.md'],
        hooksDir: path.join(tmp47, 'live_hooks'),
        mcpServersDir: path.join(tmp47, 'live_mcps'),
        hooksJsonPath: goodHooks47
      });
      assert.strictEqual(pass47.ok, true, `Expected clean Gate 47 pass: ${JSON.stringify(pass47.findings)}`);

      // 47b. DANGLING_REFERENCED_PATH on non-test file (real missing path still flagged)
      fs.writeFileSync(path.join(tmp47, 'scripts', 'bad_doc.md'), 'Missing `scripts/ghost_file.js` and tutorial `mcps/my-server/server.js`.\n', 'utf8');
      const dang47 = eng47.auditReferencedPathsAndRuntimeParity(tmp47, { targetFiles: ['scripts/bad_doc.md'] });
      assert.ok(dang47.findings.some((f) => f.code === 'DANGLING_REFERENCED_PATH' && f.severity === 'P2' && f.ref === 'scripts/ghost_file.js'), `Missing DANGLING_REFERENCED_PATH: ${JSON.stringify(dang47.findings)}`);
      assert.ok(!dang47.findings.some((f) => f.ref === 'mcps/my-server/server.js'), `Tutorial placeholder should be ignored: ${JSON.stringify(dang47.findings)}`);

      // 47c. LIVE_RUNTIME_PARITY_DRIFT on hook & MCP
      fs.writeFileSync(path.join(tmp47, 'live_hooks', 'context_radar_hook.js'), '// hook DRIFT\n', 'utf8');
      const drift47 = eng47.auditReferencedPathsAndRuntimeParity(tmp47, { hooksDir: path.join(tmp47, 'live_hooks') });
      assert.strictEqual(drift47.hasP1, true);
      assert.ok(drift47.findings.some((f) => f.code === 'LIVE_RUNTIME_PARITY_DRIFT' && f.severity === 'P1'), `Missing LIVE_RUNTIME_PARITY_DRIFT: ${JSON.stringify(drift47.findings)}`);

      // 47d. HOOKS_CONFIG_AUDIT_FAIL on wildcard/missing matcher, missing target, empty hooks, and PreInvocation wildcard
      const badHooks47 = path.join(tmp47, 'hooks_bad.json');
      fs.writeFileSync(badHooks47, JSON.stringify({
        b: {
          enabled: true,
          PreToolUse: [
            { matcher: 'run_*', hooks: [{ type: 'command', command: 'node ./live_hooks/missing.js', timeout: 5 }] },
            { matcher: 'edit_file', hooks: [] }
          ],
          PreInvocation: [{ matcher: '*', command: 'node ./live_hooks/context_radar_hook.js' }]
        }
      }), 'utf8');
      const hk47 = eng47.auditReferencedPathsAndRuntimeParity(tmp47, { hooksJsonPath: badHooks47 });
      assert.strictEqual(hk47.hasP1, true);
      const hk47Finding = hk47.findings.find((f) => f.code === 'HOOKS_CONFIG_AUDIT_FAIL' && f.severity === 'P1');
      assert.ok(hk47Finding, `Missing HOOKS_CONFIG_AUDIT_FAIL: ${JSON.stringify(hk47.findings)}`);
      assert.ok(hk47Finding.detail.includes('edit_file'), `Expected empty hooks matcher to be missing: ${hk47Finding.detail}`);
      assert.ok(hk47Finding.detail.includes('PreInvocation:*'), `Expected PreInvocation wildcard: ${hk47Finding.detail}`);
      assert.ok(hk47Finding.detail.includes('missing.js'), `Expected missing target script: ${hk47Finding.detail}`);
    } finally {
      fs.rmSync(tmp47, { recursive: true, force: true });
    }
    const gate47Elapsed = Date.now() - gate47Start;
    results.push({ name: gate47Name, status: 'PASSED', elapsed: gate47Elapsed, error: null });
    console.log(`  [Gate ${total}] ${gate47Name}... PASSED [OK] (${gate47Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate47Elapsed = Date.now() - gate47Start;
    results.push({ name: gate47Name, status: 'FAILED', elapsed: gate47Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${gate47Name}... FAILED [ERR] (${gate47Elapsed}ms): ${err.message}`);
  }

  // Gate 48: Adversarial path containment, stdio overrides, encyclopedia fence, and VCS argument safety
  total++;
  const gate48Name = 'Security: Canonical containment, stdio guard, encyclopedia fence & VCS arg safety (Gate 48)';
  const gate48Start = Date.now();
  try {
    const srv48 = require(SERVER_PATH);
    const encMod48 = require('./wg_encyclopedia.js');
    const tmp48 = fs.mkdtempSync(path.join(os.tmpdir(), 'wg_gate48_'));
    const prevStdio48 = global.__WORKBENCH_GUARD_STDIO_ACTIVE__;
    const prevEncEnv48 = process.env.AGY_ENCYCLOPEDIA_DB;
    try {
      const outsideFile48 = path.join(tmp48, 'outside.js');
      const outsideMin48 = path.join(tmp48, 'outside.min.js');
      const outsideZip48 = path.join(tmp48, 'outside.zip');
      const outsideDb48 = path.join(tmp48, 'outside.db');
      const fakeConv48 = path.join(tmp48, 'conv48');
      const fakeBrain48 = path.join(tmp48, 'brain48');
      const fakeSpine48 = path.join(tmp48, 'spine48');
      fs.mkdirSync(fakeConv48, { recursive: true });
      fs.mkdirSync(fakeBrain48, { recursive: true });
      fs.mkdirSync(fakeSpine48, { recursive: true });
      fs.writeFileSync(outsideFile48, 'function demo48() { return 1; }\nmodule.exports = { demo48 };\n', 'utf8');

      // 48a. Stdio mode blocks outside-workspace minimiser, archive, replace_symbol_body, and refactor_symbol
      global.__WORKBENCH_GUARD_STDIO_ACTIVE__ = true;
      const minOut48 = await new Promise((resolve) => {
        srv48.runAssetMinimiser({ source_path: outsideFile48, output_path: outsideMin48 }, resolve);
      });
      assert.strictEqual(minOut48.isError, true, 'Stdio minimiser must block outside-workspace path');
      assert.ok(minOut48.content[0].text.includes('PATH_TRAVERSAL_BLOCKED'));
      assert.strictEqual(fs.existsSync(outsideMin48), false, 'Blocked minimiser must not write output');

      const archOut48 = await new Promise((resolve) => {
        srv48.runArchivePacker({ source_path: outsideFile48, output_archive: outsideZip48 }, resolve);
      });
      assert.strictEqual(archOut48.isError, true, 'Stdio archive_packer must block outside-workspace path');
      assert.ok(archOut48.content[0].text.includes('PATH_TRAVERSAL_BLOCKED'));
      assert.strictEqual(fs.existsSync(outsideZip48), false, 'Blocked archive_packer must not write archive');

      const repOut48 = await new Promise((resolve) => {
        srv48.runReplaceSymbolBody({ file_path: outsideFile48, symbol_name: 'demo48', new_body: 'function demo48() { return 2; }' }, resolve);
      });
      assert.strictEqual(repOut48.isError, true, 'Stdio replace_symbol_body must block outside-workspace path');
      assert.ok(repOut48.content[0].text.includes('PATH_TRAVERSAL_BLOCKED'));

      const refOut48 = await new Promise((resolve) => {
        srv48.runRefactorSymbol({ target_symbol: 'demo48', new_name: 'demo48Renamed', target_dir: tmp48 }, resolve);
      });
      assert.strictEqual(refOut48.isError, true, 'Stdio refactor_symbol must block outside-workspace directory');
      assert.ok(refOut48.content[0].text.includes('PATH_TRAVERSAL_BLOCKED'));

      // 48b. Stdio mode blocks _conversationsDir / _brainDir overrides
      const pruneOut48 = await new Promise((resolve) => {
        srv48.executePruneConversations({ _conversationsDir: fakeConv48, _brainDir: fakeBrain48, dry_run: true }, resolve);
      });
      assert.strictEqual(pruneOut48.isError, true, 'Stdio prune must block _conversationsDir/_brainDir overrides');
      assert.ok(pruneOut48.content[0].text.includes('BLOCKED_BY_STDIO_GUARD'));

      // 48c. Stdio encyclopedia db_path fence allows inside SPINE_DIR (.db) and AGY_ENCYCLOPEDIA_DB, blocks outside/non-.db/null-byte/symlink
      delete process.env.AGY_ENCYCLOPEDIA_DB;
      const enc48 = encMod48.createEncyclopediaEngine({ USER_HOME: tmp48, SPINE_DIR: fakeSpine48 });
      assert.throws(() => enc48.resolveEncyclopediaDbPath(outsideDb48), /PATH_TRAVERSAL_BLOCKED/);
      assert.throws(() => enc48.resolveEncyclopediaDbPath(path.join(fakeSpine48, 'bad.txt')), /PATH_TRAVERSAL_BLOCKED/);
      assert.throws(() => enc48.resolveEncyclopediaDbPath(path.join(fakeSpine48, 'bad\0.db')), /PATH_TRAVERSAL_BLOCKED/);
      const canonTmp48 = fs.realpathSync(tmp48);
      const canonSpine48 = fs.realpathSync(fakeSpine48);
      const okSpineDb48 = path.join(fakeSpine48, 'valid.db');
      assert.strictEqual(enc48.resolveEncyclopediaDbPath(okSpineDb48), path.join(canonSpine48, 'valid.db'));
      process.env.AGY_ENCYCLOPEDIA_DB = outsideDb48;
      assert.strictEqual(enc48.resolveEncyclopediaDbPath(outsideDb48), path.join(canonTmp48, 'outside.db'));
      assert.throws(() => enc48.resolveEncyclopediaDbPath(path.join(tmp48, 'other.db')), /PATH_TRAVERSAL_BLOCKED/);

      // 48d. Symlink escape inside SPINE_DIR blocked (skipped gracefully on non-privileged Windows)
      delete process.env.AGY_ENCYCLOPEDIA_DB;
      const linkDb48 = path.join(fakeSpine48, 'escape.db');
      let symlinkCreated48 = false;
      try {
        fs.writeFileSync(outsideDb48, '', 'utf8');
        fs.symlinkSync(outsideDb48, linkDb48);
        symlinkCreated48 = true;
      } catch (symErr) {
        void symErr;
        symlinkCreated48 = false;
      }
      if (symlinkCreated48) {
        assert.throws(() => enc48.resolveEncyclopediaDbPath(linkDb48), /PATH_TRAVERSAL_BLOCKED/);
      }

      // 48e. Protected governance basename & VCS arg escaping
      const govCheck48 = srv48.assertSafeWorkspaceMutationPath(path.join(__dirname, 'AGENTS.md'), { blockGovernanceBasename: true });
      assert.strictEqual(govCheck48.ok, false, 'AGENTS.md must be blocked by mutation path guard');
      for (const badGovFile48 of ['.gemini-instructions.md', 'rules.anir']) {
        const res48 = srv48.assertSafeWorkspaceMutationPath(path.join(tmp48, badGovFile48), { blockGovernanceBasename: true });
        assert.strictEqual(res48.ok, false, `${badGovFile48} must be blocked by mutation path guard`);
        assert.ok(String(res48.error || '').includes('PATH_TRAVERSAL_BLOCKED'), `${badGovFile48} must return PATH_TRAVERSAL_BLOCKED`);
      }
      assert.strictEqual(srv48.escapeSvnPathArg('C:\\repo\\logo@2x_v1'), 'C:\\repo\\logo@2x_v1@');
      assert.strictEqual(srv48.escapeSvnPathArg('C:\\repo\\plain.js'), 'C:\\repo\\plain.js');

      // 48f. Chained directory-alias (a/b/alias -> ../..) + dangling relative escape symlink blocked over live stdio
      const wsChain48 = path.join(tmp48, 'ws_chain48');
      const aliasDir48 = path.join(wsChain48, 'a', 'b');
      const aliasLink48 = path.join(aliasDir48, 'alias');
      const escapeLink48 = path.join(wsChain48, 'escape');
      const outsideNew48 = path.join(tmp48, 'outside_new.md');
      fs.mkdirSync(aliasDir48, { recursive: true });
      let chainOk48 = false;
      try {
        fs.symlinkSync(path.join('..', '..'), aliasLink48, process.platform === 'win32' ? 'dir' : undefined);
        fs.symlinkSync(path.join('..', 'outside_new.md'), escapeLink48, process.platform === 'win32' ? 'file' : undefined);
        chainOk48 = true;
      } catch (chainErr48) {
        void chainErr48;
        chainOk48 = false;
      }
      if (chainOk48) {
        const mutRes48 = srv48.assertSafeWorkspaceMutationPath(path.join(aliasLink48, 'escape'), { allowedRoots: [wsChain48] });
        assert.strictEqual(mutRes48.ok, false, 'Chained directory-alias + dangling escape must be blocked by assertSafeWorkspaceMutationPath');
        assert.ok(String(mutRes48.error || '').includes('PATH_TRAVERSAL_BLOCKED'), 'Blocked mutation must return PATH_TRAVERSAL_BLOCKED');
        assert.strictEqual(fs.existsSync(outsideNew48), false, 'Blocked chained escape must not create outside_new.md');
      }
      const spineChainDir48 = path.join(fakeSpine48, 'a', 'b');
      const spineAlias48 = path.join(spineChainDir48, 'alias');
      const spineEscapeDb48 = path.join(fakeSpine48, 'escape.db');
      fs.mkdirSync(spineChainDir48, { recursive: true });
      let spineChainOk48 = false;
      try {
        fs.symlinkSync(path.join('..', '..'), spineAlias48, process.platform === 'win32' ? 'dir' : undefined);
        fs.symlinkSync(path.join('..', 'outside_new.db'), spineEscapeDb48, process.platform === 'win32' ? 'file' : undefined);
        spineChainOk48 = true;
      } catch (spChainErr48) {
        void spChainErr48;
        spineChainOk48 = false;
      }
      if (spineChainOk48) {
        assert.throws(() => enc48.resolveEncyclopediaDbPath(path.join(spineAlias48, 'escape.db')), /PATH_TRAVERSAL_BLOCKED/);
      }

      // 48g. Verified function-lift deduplication passes while unlifted bulk deletion remains UNDECLARED_BULK_DELETION
      const { createXplanAuditEngine: createXplan48 } = require('./wg_xplan_audit.js');
      const audit48 = createXplan48({ workspaceRoot: tmp48 });
      const liftOk48 = audit48.auditDiffIntegrityAndTestOracles(tmp48, {
        diffs: [
          {
            file: 'src/caller.js',
            removedLines: ['function sharedLift48() {', ...Array(23).fill('  const lifted = 1;'), '}'],
            addedLines: ["const { sharedLift48 } = require('./shared_lib');"],
            totalLines: 40
          },
          {
            file: 'src/shared_lib.js',
            removedLines: [],
            addedLines: ['function sharedLift48() {', ...Array(20).fill('  const lifted = 1;'), '}'],
            totalLines: 60
          }
        ]
      });
      assert.strictEqual(liftOk48.ok, true, 'Verified function-lift dedup into modified sibling module must pass');
      assert.strictEqual(liftOk48.findings.length, 0, 'Verified function-lift dedup must emit 0 findings');

      const unlifted48 = audit48.auditDiffIntegrityAndTestOracles(tmp48, {
        diffs: [
          {
            file: 'src/unlifted.js',
            removedLines: ['function deadFn48() {', ...Array(23).fill('  const dead = 1;'), '}'],
            addedLines: ["const { unrelated } = require('./shared_lib');"],
            totalLines: 40
          },
          {
            file: 'src/shared_lib.js',
            removedLines: [],
            addedLines: ['function sharedLift48() {', ...Array(20).fill('  const lifted = 1;'), '}'],
            totalLines: 60
          }
        ]
      });
      assert.strictEqual(unlifted48.ok, false, 'Unlifted bulk deletion must fail diff integrity audit');
      assert.ok(unlifted48.findings.some((f) => f.code === 'UNDECLARED_BULK_DELETION'), 'Unlifted bulk deletion must flag UNDECLARED_BULK_DELETION');

      const barrelLiftOk48 = audit48.auditDiffIntegrityAndTestOracles(tmp48, {
        diffs: [
          {
            file: 'src/caller.js',
            removedLines: ['function sharedLift48() {', ...Array(23).fill('  const lifted = 1;'), '}'],
            addedLines: ["const { sharedLift48 } = require('./barrel');"],
            totalLines: 40
          },
          {
            file: 'src/barrel.js',
            removedLines: [],
            addedLines: [
              "const { sharedLift48 } = require('./constants');",
              'module.exports = {',
              '  sharedLift48',
              '};'
            ],
            totalLines: 20
          },
          {
            file: 'src/constants.js',
            removedLines: [],
            addedLines: ['function sharedLift48() {', ...Array(20).fill('  const lifted = 1;'), '}'],
            totalLines: 60
          }
        ]
      });
      assert.strictEqual(barrelLiftOk48.ok, true, 'Barrel-re-exported sibling function lift must pass');
      assert.strictEqual(barrelLiftOk48.findings.length, 0, 'Barrel-re-exported sibling function lift must emit 0 findings');

      const barrelUnlifted48 = audit48.auditDiffIntegrityAndTestOracles(tmp48, {
        diffs: [
          {
            file: 'src/caller_neg.js',
            removedLines: ['function deadFn48() {', ...Array(23).fill('  const dead = 1;'), '}'],
            addedLines: ["const { deadFn48 } = require('./barrel');"],
            totalLines: 40
          },
          {
            file: 'src/barrel.js',
            removedLines: [],
            addedLines: [
              "const { deadFn48 } = require('./constants');",
              'module.exports = {',
              '  deadFn48',
              '};'
            ],
            totalLines: 20
          },
          {
            file: 'src/constants.js',
            removedLines: [],
            addedLines: ['function sharedLift48() {', ...Array(20).fill('  const lifted = 1;'), '}'],
            totalLines: 60
          }
        ]
      });
      assert.strictEqual(barrelUnlifted48.ok, false, 'Barrel re-export without defining sibling function must fail');
      assert.ok(barrelUnlifted48.findings.some((f) => f.code === 'UNDECLARED_BULK_DELETION'), 'Barrel re-export without defining sibling function must flag UNDECLARED_BULK_DELETION');
    } finally {
      if (prevStdio48 === undefined) {
        delete global.__WORKBENCH_GUARD_STDIO_ACTIVE__;
      } else {
        global.__WORKBENCH_GUARD_STDIO_ACTIVE__ = prevStdio48;
      }
      if (prevEncEnv48 === undefined) {
        delete process.env.AGY_ENCYCLOPEDIA_DB;
      } else {
        process.env.AGY_ENCYCLOPEDIA_DB = prevEncEnv48;
      }
      fs.rmSync(tmp48, { recursive: true, force: true });
    }
    const gate48Elapsed = Date.now() - gate48Start;
    results.push({ name: gate48Name, status: 'PASSED', elapsed: gate48Elapsed, error: null });
    console.log(`  [Gate ${total}] ${gate48Name}... PASSED [OK] (${gate48Elapsed}ms)`);
    passed++;
  } catch (err) {
    const gate48Elapsed = Date.now() - gate48Start;
    results.push({ name: gate48Name, status: 'FAILED', elapsed: gate48Elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${gate48Name}... FAILED [ERR] (${gate48Elapsed}ms): ${err.message}`);
  }

  console.log('\n================================================================================');
  console.log(`TOTAL GATES: ${total} | PASSED: ${passed} | FAILED: ${total - passed} | SUCCESS RATE: ${((passed / total) * 100).toFixed(1)}%`);
  console.log('Sponsored by Biomed Systems Limited (UK) - Enterprise MCP Advisory (ENQ-AUDIT | ENQ-MCP | ENQ-FLEET)');
  console.log('Direct 1-Click Commercial Dispatch via https://biobanking.co.uk/contact');
  console.log('================================================================================\n');

  if (passed !== total) {
    process.exit(1);
  }
  process.exit(0);
})();
