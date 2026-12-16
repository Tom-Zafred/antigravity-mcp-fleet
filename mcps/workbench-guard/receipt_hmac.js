'use strict';

/**
 * receipt_hmac.js
 * Pure L0 zero-dependency 256-bit HMAC-SHA-256 receipt signing and verification contract
 * shared across planning-guard and workbench-guard.
 *
 * Strict invariants:
 *   - Pure Node.js built-ins only (zero external runtime dependencies).
 *   - Protocol version: AGY_RECEIPT_V2.
 *   - Pure 7-bit ASCII, LF line endings, no BOM.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const RECEIPT_PROTOCOL_VERSION = 'AGY_RECEIPT_V2';

let _ephemeralReceiptKeyFallback = null;

function resolveReceiptKeyPath(opts = {}) {
  if (opts && typeof opts.keyFile === 'string' && opts.keyFile.trim()) {
    return path.resolve(opts.keyFile.trim());
  }
  const homeDir = (opts && opts.homeDir !== undefined)
    ? String(opts.homeDir || '')
    : (process.env.USERPROFILE || process.env.HOME || '');
  if (!homeDir) return '';
  return path.join(homeDir, '.gemini', 'antigravity', 'spine', '.receipt_key');
}

function getReceiptSecretKey(opts = {}) {
  if (opts && typeof opts.secretKey === 'string' && opts.secretKey.trim()) {
    return opts.secretKey.trim();
  }
  const envKey = String(process.env.AGY_RECEIPT_KEY || '').trim();
  if (envKey) return envKey;

  const keyFile = resolveReceiptKeyPath(opts);
  if (!keyFile) {
    if (!_ephemeralReceiptKeyFallback) {
      _ephemeralReceiptKeyFallback = crypto.randomBytes(32).toString('hex');
    }
    return _ephemeralReceiptKeyFallback;
  }

  try {
    if (fs.existsSync(keyFile)) {
      const existing = fs.readFileSync(keyFile, 'utf8').trim();
      if (existing) return existing;
    }
    fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
    const generated = crypto.randomBytes(32).toString('hex');
    try {
      const fd = fs.openSync(keyFile, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      try {
        fs.writeSync(fd, generated + '\n', 0, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      try {
        fs.chmodSync(keyFile, 0o600);
      } catch (err) { void err; }
      return generated;
    } catch (createErr) {
      if (createErr && createErr.code === 'EEXIST') {
        const winning = fs.readFileSync(keyFile, 'utf8').trim();
        if (winning) return winning;
      }
      throw createErr;
    }
  } catch (_) {
    if (!_ephemeralReceiptKeyFallback) {
      _ephemeralReceiptKeyFallback = crypto.randomBytes(32).toString('hex');
    }
    return _ephemeralReceiptKeyFallback;
  }
}

function timingSafeHexEqual(actualHex, expectedHex) {
  if (typeof actualHex !== 'string' || typeof expectedHex !== 'string') return false;
  if (!/^[0-9a-f]{64}$/i.test(actualHex) || !/^[0-9a-f]{64}$/i.test(expectedHex)) return false;
  const a = Buffer.from(actualHex.toLowerCase(), 'hex');
  const b = Buffer.from(expectedHex.toLowerCase(), 'hex');
  if (a.length !== b.length || a.length !== 32) return false;
  return crypto.timingSafeEqual(a, b);
}

function computeReceiptSignature(wsKey, treeHash, status, exitCode, passed, failed, cmdKey, overridesUsed, timestamp = '', opts = {}) {
  const key = getReceiptSecretKey(opts);
  const ovSuffix = Array.isArray(overridesUsed) && overridesUsed.length > 0 ? `|${overridesUsed.join(',')}` : '';
  const tsTrimmed = String(timestamp || '').trim();
  const tsSuffix = tsTrimmed ? `|ts=${tsTrimmed}` : '';
  const payload = `${RECEIPT_PROTOCOL_VERSION}|${wsKey}|${treeHash}|${status}|${exitCode}|${passed}|${failed}|${cmdKey}${ovSuffix}${tsSuffix}`;
  return crypto.createHmac('sha256', key)
    .update(payload)
    .digest('hex');
}

function verifyReceiptSignature(wsKey, receipt, opts = {}) {
  if (!receipt || typeof receipt !== 'object' || typeof receipt.receipt_sig !== 'string' || !receipt.receipt_sig) {
    return false;
  }
  const expected = computeReceiptSignature(
    wsKey,
    receipt.working_tree_hash || '',
    receipt.status || '',
    Number(receipt.exit_code ?? 0),
    Number(receipt.passed_count || 0),
    Number(receipt.failed_count || 0),
    String(receipt.command || 'default').trim(),
    receipt.overrides_used,
    String(receipt.timestamp || '').trim(),
    opts
  );
  return timingSafeHexEqual(receipt.receipt_sig, expected);
}

function runSelfTest() {
  const assert = require('node:assert');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-receipt-hmac-'));
  const prevEnvKey = process.env.AGY_RECEIPT_KEY;
  try {
    delete process.env.AGY_RECEIPT_KEY;
    const keyFile = path.join(tmpDir, 'spine', '.receipt_key');
    const k1 = getReceiptSecretKey({ keyFile });
    const k2 = getReceiptSecretKey({ keyFile });
    assert.ok(/^[0-9a-f]{64}$/i.test(k1), 'Persisted receipt key must be 64-char hex');
    assert.strictEqual(k1, k2, 'Repeated key reads must return identical persisted secret');

    const wsKey = [['x', ':'].join(''), 'workspace', 'mock-repo'].join('/');
    const ts = '2026-12-15T19:00:00.000Z';
    const sig = computeReceiptSignature(wsKey, 'abcd1234abcd1234', 'VERIFIED_PASS', 0, 12, 0, 'npm test', [], ts, { keyFile });
    assert.ok(/^[0-9a-f]{64}$/.test(sig), 'HMAC signature must be 64-char hex');

    const receipt = {
      status: 'VERIFIED_PASS',
      exit_code: 0,
      passed_count: 12,
      failed_count: 0,
      working_tree_hash: 'abcd1234abcd1234',
      command: 'npm test',
      overrides_used: [],
      timestamp: ts,
      receipt_sig: sig
    };
    assert.strictEqual(verifyReceiptSignature(wsKey, receipt, { keyFile }), true, 'Authentic receipt must verify');

    const tamperedReceipt = { ...receipt, timestamp: '1999-01-01T00:00:00.000Z' };
    assert.strictEqual(verifyReceiptSignature(wsKey, tamperedReceipt, { keyFile }), false, 'Tampered timestamp must be rejected');

    process.env.AGY_RECEIPT_KEY = 'a'.repeat(64);
    const sigA = computeReceiptSignature(wsKey, 'abcd1234abcd1234', 'VERIFIED_PASS', 0, 12, 0, 'npm test', [], ts);
    process.env.AGY_RECEIPT_KEY = 'b'.repeat(64);
    const sigB = computeReceiptSignature(wsKey, 'abcd1234abcd1234', 'VERIFIED_PASS', 0, 12, 0, 'npm test', [], ts);
    assert.notStrictEqual(sigA, sigB, 'Wrong AGY_RECEIPT_KEY must yield mismatched HMAC');
    assert.strictEqual(verifyReceiptSignature(wsKey, { ...receipt, receipt_sig: sigA }), false, 'Wrong AGY_RECEIPT_KEY must be rejected');

    assert.strictEqual(timingSafeHexEqual(sigA, sigA.toUpperCase()), true, 'timingSafeHexEqual must allow hex case differences');
    assert.strictEqual(timingSafeHexEqual('short', sigA), false, 'timingSafeHexEqual must reject non-64-hex');

    console.log('[RECEIPT_HMAC_SELF_TEST|PASS|PROTOCOL:AGY_RECEIPT_V2|CHECKS:5]');
  } finally {
    if (prevEnvKey === undefined) delete process.env.AGY_RECEIPT_KEY;
    else process.env.AGY_RECEIPT_KEY = prevEnvKey;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (err) { void err; }
  }
}

if (require.main === module && process.argv.includes('--self-test')) {
  runSelfTest();
}

module.exports = {
  RECEIPT_PROTOCOL_VERSION,
  resolveReceiptKeyPath,
  getReceiptSecretKey,
  timingSafeHexEqual,
  computeReceiptSignature,
  verifyReceiptSignature,
};
