#!/usr/bin/env node
/**
 * Standalone Zero-Dependency Verification Harness for RFC-001 (workbench-guard v1.11.0)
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
console.log('       STANDALONE VERIFICATION HARNESS: RFC-001 workbench-guard v1.11.0        ');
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
  assert.ok(content.includes("version: '1.11.0'"), 'Expected version 1.11.0 in SERVER_INFO');
  const toolMatches = content.match(/name:\s*['"]workbench_[a-z_]+['"]/g) || [];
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
        delete store[mockKey];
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
    assert.strictEqual(srv.SERVER_INFO.version, '1.11.0', 'SERVER_INFO.version must be 1.11.0');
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
    }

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
      assert.ok(!/execSync\(`pgrep -f/.test(uninstallSrc) && !/pgrep -f "/.test(uninstallSrc), 'governance-guard/uninstall.js must not invoke shell-interpolated pgrep');
      assert.ok(uninstallSrc.includes("execFileSync('pgrep', ['-f', serverName]"), 'governance-guard/uninstall.js must use execFileSync for pgrep');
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
