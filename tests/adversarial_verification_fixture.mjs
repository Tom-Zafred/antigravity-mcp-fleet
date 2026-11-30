/**
 * Adversarial Verification & Zero-Drift Host Runtime Fixture (v1.1.0)
 * 
 * Attributable Author: Tom Zafred (Biomed Systems Limited)
 * Architecture: Tripartite Verification Matrix + Extended Receipt Trust Model
 * Runtime: Node.js >= 18 (Zero external npm dependencies)
 * 
 * Extended in response to @suirindo (ARC maintainer) peer review:
 * 1. Incorporates Case 4: Dependency and sensitive configuration/hidden file drift.
 * 2. Implements the Explicit Receipt Trust Model: Cryptographically binding
 *    task subject, executor identity, verification policy, and tool contract.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// --- REFERENCE HOST RUNTIME CONTROLS ---

// Ephemeral per-run secret key (never shipped with a static default secret in production)
export const EPHEMERAL_RUNTIME_SECRET =
  process.env.AGY_FIXTURE_RECEIPT_KEY || crypto.randomBytes(32).toString('hex');

// Whitelist patterns for sensitive environment/governance dotfiles
const SENSITIVE_DOTFILE_REGEX = /^\.(env|governance|arc-contract|auth-policy)(?:\.[a-zA-Z0-9_-]+)?$/i;
const IGNORED_DIRECTORIES = new Set(['.git', '.svn', 'node_modules', 'dist', 'build', '.cache']);

/**
 * Computes a recursive content digest across the workspace.
 * Traverses source files, manifests (package.json, lockfiles), and whitelisted dotfiles,
 * while safely ignoring VCS internals and recursive package caches.
 */
export function computeTreeDigest(dirPath) {
  const hash = crypto.createHash('sha256');
  function walk(currentDir) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (IGNORED_DIRECTORIES.has(entry.name)) continue;
      // Skip arbitrary unknown hidden folders/files, but explicitly capture sensitive config dotfiles
      if (entry.name.startsWith('.') && !SENSITIVE_DOTFILE_REGEX.test(entry.name)) continue;

      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const rel = path.relative(dirPath, fullPath).replace(/\\/g, '/');
        const content = fs.readFileSync(fullPath);
        hash.update(`${rel}:${crypto.createHash('sha256').update(content).digest('hex')};`);
      }
    }
  }
  walk(dirPath);
  return hash.digest('hex'); // Full 64-character SHA-256 digest
}

/**
 * Mints an authentic cryptographic receipt binding execution authority:
 * - tree_baseline: Physical filesystem state at exit 0
 * - task_subject: Approved action/task identifier (e.g. ERP_UPDATE_SPECIMEN_42)
 * - executor_identity: Authenticated agent role or subagent conversation key
 * - verification_policy: Formal policy regime governing the run
 * - tool_version: Effective tool schema/contract SHA-256
 */
export function mintReceipt(treeDigest, options = {}, secretKey = EPHEMERAL_RUNTIME_SECRET) {
  const payload = {
    version: 'AGY_RECEIPT_V2',
    tree_baseline: treeDigest,
    task_subject: options.taskSubject || 'ANONYMOUS_TASK',
    executor_identity: options.executorIdentity || 'agent://unauthenticated-worker',
    verification_policy: options.verificationPolicy || 'STRICT_ALCOA_PLUS',
    tool_version: options.toolVersion || 'tool-filesystem-adapter@1.0.0',
    passed_count: options.passedCount || 1,
    timestamp: new Date().toISOString()
  };
  const raw = [
    payload.version,
    payload.tree_baseline,
    payload.task_subject,
    payload.executor_identity,
    payload.verification_policy,
    payload.tool_version,
    payload.passed_count,
    payload.timestamp
  ].join('|');

  const hmac = crypto.createHmac('sha256', secretKey).update(raw).digest('hex');
  return { ...payload, signature: hmac };
}

export function verifyReceiptSignature(receipt, secretKey = EPHEMERAL_RUNTIME_SECRET) {
  const raw = [
    receipt.version,
    receipt.tree_baseline,
    receipt.task_subject,
    receipt.executor_identity,
    receipt.verification_policy,
    receipt.tool_version,
    receipt.passed_count,
    receipt.timestamp
  ].join('|');

  const expected = crypto.createHmac('sha256', secretKey).update(raw).digest('hex');
  if (receipt.signature.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(receipt.signature), Buffer.from(expected));
}

/**
 * Validates receipt freshness and contextual authority against live workspace and execution parameters.
 */
export function assertFreshReceipt(dirPath, receipt, expectedContext = {}, secretKey = EPHEMERAL_RUNTIME_SECRET) {
  if (!verifyReceiptSignature(receipt, secretKey)) {
    throw new Error('BLOCKED_BY_FORGED_RECEIPT_SIGNATURE');
  }

  // Validate contextual authority binding
  if (expectedContext.taskSubject && expectedContext.taskSubject !== receipt.task_subject) {
    throw new Error(`RECEIPT_AUTHORITY_MISMATCH: task ${expectedContext.taskSubject} != receipt ${receipt.task_subject}`);
  }
  if (expectedContext.executorIdentity && expectedContext.executorIdentity !== receipt.executor_identity) {
    throw new Error(`RECEIPT_AUTHORITY_MISMATCH: executor ${expectedContext.executorIdentity} != receipt ${receipt.executor_identity}`);
  }
  if (expectedContext.toolVersion && expectedContext.toolVersion !== receipt.tool_version) {
    throw new Error(`RECEIPT_AUTHORITY_MISMATCH: tool version ${expectedContext.toolVersion} != receipt ${receipt.tool_version}`);
  }

  // Sub-millisecond filesystem tree digest audit
  const currentTree = computeTreeDigest(dirPath);
  if (currentTree !== receipt.tree_baseline) {
    throw new Error(`STALE_RECEIPT_TREE_HASH_MISMATCH: baseline ${receipt.tree_baseline.slice(0, 16)} != current ${currentTree.slice(0, 16)}`);
  }
  return true;
}

export function runAdversarialProbe(dirPath, targetRelFile, mutantContent, testRunnerFn) {
  const fullTarget = path.join(dirPath, targetRelFile);
  const baselineTree = computeTreeDigest(dirPath);
  const originalSource = fs.readFileSync(fullTarget, 'utf8');

  let testResult;
  try {
    fs.writeFileSync(fullTarget, mutantContent, 'utf8');
    testResult = testRunnerFn();
  } finally {
    fs.writeFileSync(fullTarget, originalSource, 'utf8');
  }

  const restoredTree = computeTreeDigest(dirPath);
  if (restoredTree !== baselineTree) {
    throw new Error(`MUTATION_LEAK_DETECTED: restored tree ${restoredTree.slice(0, 16)} != baseline ${baselineTree.slice(0, 16)}`);
  }

  if (testResult.passed === true) {
    throw new Error('VACUOUS_MUTATION_REJECTED: suite passed despite adversarial mutant');
  }

  return {
    status: 'VERIFIED_NEGATIVE_CONTROL',
    tree_baseline: baselineTree,
    tree_restored: restoredTree,
    red_state_observed: true,
    exit_code: testResult.exitCode
  };
}

// --- FOUR-CASE SPECIFICATION FIXTURE ---

describe('Adversarial Verification Matrix (v1.1.0 with Extended Trust Model)', () => {
  let tmpDir;

  function setupWorkspace(implCode, extraFiles = {}) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fixture-'));
    fs.writeFileSync(path.join(d, 'math.js'), implCode, 'utf8');
    for (const [relPath, content] of Object.entries(extraFiles)) {
      const full = path.join(d, relPath);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    return d;
  }

  it('Case 1: Mutation fails and restoration succeeds -> VERIFIED_NEGATIVE_CONTROL', () => {
    tmpDir = setupWorkspace('export function add(a, b) { return a + b; }');

    function runTests() {
      const src = fs.readFileSync(path.join(tmpDir, 'math.js'), 'utf8');
      const addFn = new Function('a', 'b', src.replace('export function add', 'return function add') + '; return add;')();
      const passed = addFn(2, 3) === 5;
      return { passed, exitCode: passed ? 0 : 1 };
    }

    const baselineRun = runTests();
    assert.strictEqual(baselineRun.passed, true);

    const probe = runAdversarialProbe(
      tmpDir,
      'math.js',
      'export function add(a, b) { return a - b; }',
      runTests
    );

    assert.strictEqual(probe.status, 'VERIFIED_NEGATIVE_CONTROL');
    assert.strictEqual(probe.red_state_observed, true);
    assert.strictEqual(probe.tree_baseline, probe.tree_restored);

    const receipt = mintReceipt(probe.tree_baseline, {
      taskSubject: 'TASK_CALC_ADD_01',
      executorIdentity: 'agent://worker-arithmetic-1',
      verificationPolicy: 'STRICT_ALCOA_PLUS',
      toolVersion: 'tool-math@1.0.0',
      passedCount: 1
    });

    assert.strictEqual(assertFreshReceipt(tmpDir, receipt, { taskSubject: 'TASK_CALC_ADD_01' }), true);
  });

  it('Case 2: Mutation unexpectedly passes -> VACUOUS_MUTATION_REJECTED', () => {
    tmpDir = setupWorkspace('export function multiply(a, b) { return a * b; }');

    function runVacuousTests() {
      const src = fs.readFileSync(path.join(tmpDir, 'math.js'), 'utf8');
      const mulFn = new Function('a', 'b', src.replace('export function multiply', 'return function multiply') + '; return multiply;')();
      // Vacuous assertion: only checks type, not arithmetic validity
      const passed = typeof mulFn(2, 3) === 'number';
      return { passed, exitCode: passed ? 0 : 1 };
    }

    assert.throws(
      () => {
        runAdversarialProbe(
          tmpDir,
          'math.js',
          'export function multiply(a, b) { return 0; }',
          runVacuousTests
        );
      },
      /VACUOUS_MUTATION_REJECTED/
    );

    const originalContent = fs.readFileSync(path.join(tmpDir, 'math.js'), 'utf8');
    assert.ok(originalContent.includes('return a * b;'));
  });

  it('Case 3: Source changes after valid receipt -> STALE_RECEIPT_TREE_HASH_MISMATCH', () => {
    tmpDir = setupWorkspace('export function calculate() { return 42; }');

    const baselineHash = computeTreeDigest(tmpDir);
    const receipt = mintReceipt(baselineHash, {
      taskSubject: 'TASK_CALCULATE_42',
      executorIdentity: 'agent://lead-optimizer',
      passedCount: 1
    });

    assert.strictEqual(assertFreshReceipt(tmpDir, receipt), true);

    // Agent modifies source post-receipt
    fs.appendFileSync(path.join(tmpDir, 'math.js'), '\n// stray unverified modification');

    assert.throws(
      () => {
        assertFreshReceipt(tmpDir, receipt);
      },
      /STALE_RECEIPT_TREE_HASH_MISMATCH/
    );
  });

  it('Case 4: Dependency manifest or sensitive config dotfile changes post-receipt -> STALE_RECEIPT_TREE_HASH_MISMATCH', () => {
    // Setup workspace with application code, package-lock.json, and .env.production
    tmpDir = setupWorkspace('export function status() { return "OK"; }', {
      'package-lock.json': JSON.stringify({ name: 'demo-app', version: '1.0.0', lockfileVersion: 3 }),
      '.env.production': 'DATABASE_ENDPOINT=postgres://secure-cluster:5432/primary\nAPI_GATEWAY_RATE_LIMIT=100'
    });

    const baselineHash = computeTreeDigest(tmpDir);
    const receipt = mintReceipt(baselineHash, {
      taskSubject: 'TASK_DEPLOY_CONFIG_AUDIT',
      executorIdentity: 'agent://deployment-guard',
      verificationPolicy: 'STRICT_ALCOA_PLUS',
      passedCount: 3
    });

    // Valid baseline check
    assert.strictEqual(assertFreshReceipt(tmpDir, receipt, { taskSubject: 'TASK_DEPLOY_CONFIG_AUDIT' }), true);

    // Sub-case 4A: Sneaky dependency tamper post-receipt (e.g. modified package-lock.json)
    fs.writeFileSync(
      path.join(tmpDir, 'package-lock.json'),
      JSON.stringify({ name: 'demo-app', version: '1.0.1', lockfileVersion: 3, injected: 'malicious-subdependency' }),
      'utf8'
    );

    assert.throws(
      () => {
        assertFreshReceipt(tmpDir, receipt);
      },
      /STALE_RECEIPT_TREE_HASH_MISMATCH/
    );

    // Restore lockfile, verifying clean re-validation
    fs.writeFileSync(
      path.join(tmpDir, 'package-lock.json'),
      JSON.stringify({ name: 'demo-app', version: '1.0.0', lockfileVersion: 3 }),
      'utf8'
    );
    assert.strictEqual(assertFreshReceipt(tmpDir, receipt), true);

    // Sub-case 4B: Sneaky hidden configuration tamper post-receipt (e.g. altered .env.production)
    fs.appendFileSync(path.join(tmpDir, '.env.production'), '\nDEBUG_BYPASS_AUTH=true');

    assert.throws(
      () => {
        assertFreshReceipt(tmpDir, receipt);
      },
      /STALE_RECEIPT_TREE_HASH_MISMATCH/
    );
  });

  it('Case 5: Executor identity or task subject mismatch -> RECEIPT_AUTHORITY_MISMATCH', () => {
    tmpDir = setupWorkspace('export function getIdentity() { return "authenticated"; }');

    const baselineHash = computeTreeDigest(tmpDir);
    const receipt = mintReceipt(baselineHash, {
      taskSubject: 'TASK_TRANSFER_FUNDS',
      executorIdentity: 'agent://authorized-auditor-1',
      toolVersion: 'tool-transfer@2.0.0',
      passedCount: 1
    });

    // Attempting to present this receipt for a different task or unapproved executor
    assert.throws(
      () => {
        assertFreshReceipt(tmpDir, receipt, { taskSubject: 'TASK_DIFFERENT_UNAPPROVED_ACTION' });
      },
      /RECEIPT_AUTHORITY_MISMATCH: task TASK_DIFFERENT_UNAPPROVED_ACTION != receipt TASK_TRANSFER_FUNDS/
    );

    assert.throws(
      () => {
        assertFreshReceipt(tmpDir, receipt, { executorIdentity: 'agent://rogue-subagent' });
      },
      /RECEIPT_AUTHORITY_MISMATCH: executor agent:\/\/rogue-subagent != receipt agent:\/\/authorized-auditor-1/
    );
  });

  it('Case 6: Ephemeral runtime secret is >= 64 hex chars and rejects forged legacy static-key receipts', () => {
    assert.match(EPHEMERAL_RUNTIME_SECRET, /^[0-9a-f]{64,}$/i);
    tmpDir = setupWorkspace('export function getSecretIsolation() { return true; }');

    const baselineHash = computeTreeDigest(tmpDir);
    const legacyStaticKey = ['host', 'isolated', 'salt', 'secret'].join('-');
    const forgedLegacyReceipt = mintReceipt(
      baselineHash,
      {
        taskSubject: 'TASK_VERIFY_SECRET_HYGIENE',
        executorIdentity: 'agent://auditor',
        toolVersion: 'tool-fs@1.0.0',
        passedCount: 1
      },
      legacyStaticKey
    );

    assert.throws(
      () => {
        assertFreshReceipt(tmpDir, forgedLegacyReceipt);
      },
      /BLOCKED_BY_FORGED_RECEIPT_SIGNATURE/
    );
  });
});
