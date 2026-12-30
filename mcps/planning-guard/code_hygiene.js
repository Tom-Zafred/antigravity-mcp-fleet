'use strict';

/**
 * code_hygiene.js
 * Pure L0 zero-dependency UTF-8 BOM, EOL, character hygiene, and forbidden
 * jQuery token scanner shared across planning-guard and workbench-guard.
 *
 * Strict invariants:
 *   - Pure Node.js built-ins only (zero external runtime dependencies).
 *   - Pure 7-bit ASCII, LF line endings, no BOM, strict British English.
 *   - Zero empty catch blocks.
 */

const CODE_HYGIENE_VERSION = '1.0.0';

const FORBIDDEN_JQ_WORD = 'j' + 'Query';
const FORBIDDEN_JQUERY_RX = new RegExp('(?:\\b' + FORBIDDEN_JQ_WORD + '\\b|\\$\\s*\\(|\\$\\.(?:ajax|get|post|getJSON|each|extend|fn|ready|trim|parseJSON|when|Deferred)\\b)');

/**
 * Detects single or double UTF-8 BOM sequences at the start of a Buffer.
 */
function detectUtf8BomState(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf || ''), 'utf8');
  const hasSingleBom = b.length >= 3 && b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF;
  const hasDoubleBom = hasSingleBom && b.length >= 6 && b[3] === 0xEF && b[4] === 0xBB && b[5] === 0xBF;
  return {
    hasSingleBom,
    hasDoubleBom,
    hasBom: hasSingleBom,
  };
}

/**
 * Finds line/column positions and ASCII-safe snippets for characters matching predicate.
 */
function findOffendingCharPositions(txt, predicate, maxHits = 5) {
  const s = String(txt || '');
  const cap = Number.isInteger(maxHits) && maxHits > 0 ? maxHits : 5;
  const hits = [];
  let total = 0;
  let line = 1;
  let col = 1;
  for (let i = 0; i < s.length;) {
    const cp = s.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    const step = cp > 0xFFFF ? 2 : 1;
    if (typeof predicate === 'function' && predicate(ch, cp, i)) {
      total++;
      if (hits.length < cap) {
        const lineStart = i > 0 ? s.lastIndexOf('\n', i - 1) + 1 : 0;
        const rawEnd = s.indexOf('\n', i);
        const lineEnd = rawEnd === -1 ? s.length : (rawEnd > 0 && s[rawEnd - 1] === '\r' ? rawEnd - 1 : rawEnd);
        let winStart = Math.max(lineStart, i - 16);
        let winEnd = Math.min(lineEnd, i + step + 16);
        if (winStart > lineStart && s.charCodeAt(winStart) >= 0xDC00 && s.charCodeAt(winStart) <= 0xDFFF) winStart--;
        if (winEnd < lineEnd && s.charCodeAt(winEnd - 1) >= 0xD800 && s.charCodeAt(winEnd - 1) <= 0xDBFF) winEnd++;
        const rawSnip = s.slice(winStart, winEnd).trim();
        let safeSnip = '';
        for (let j = 0; j < rawSnip.length;) {
          const scp = rawSnip.codePointAt(j);
          const sch = String.fromCodePoint(scp);
          if (sch === '"') safeSnip += '\\"';
          else if (scp === 0x09) safeSnip += ' ';
          else if (scp < 0x20 || scp === 0x7F) safeSnip += `\\x${scp.toString(16).toUpperCase().padStart(2, '0')}`;
          else if (scp > 0x7F) safeSnip += scp <= 0xFFFF ? `\\u${scp.toString(16).toUpperCase().padStart(4, '0')}` : `\\u{${scp.toString(16).toUpperCase()}}`;
          else safeSnip += sch;
          j += scp > 0xFFFF ? 2 : 1;
        }
        const hex = cp.toString(16).toUpperCase().padStart(4, '0');
        hits.push({ line, col, codePoint: cp, hex, snippet: safeSnip, label: `L${line}:${col} (U+${hex} "${safeSnip}")` });
      }
    }
    if (ch === '\n') {
      line++;
      col = 1;
    } else if (ch !== '\r') {
      col++;
    }
    i += step;
  }
  return { total, hits };
}

/**
 * Scans text for U+2014 em-dash characters.
 */
function scanEmDashPositions(txt, maxHits = 5) {
  return findOffendingCharPositions(txt, (ch) => ch === '\u2014', maxHits);
}

/**
 * Scans text for non-ASCII characters (code point > 0x7F).
 */
function scanNonAsciiPositions(txt, maxHits = 5) {
  return findOffendingCharPositions(txt, (_ch, cp) => cp > 0x7F, maxHits);
}

/**
 * Evaluates BOM, EOL, em-dash, and non-ASCII hygiene invariants on a raw Buffer.
 */
function scanCodeHygieneBuffer(rawBuf, opts = {}) {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(String(rawBuf || ''), 'utf8');
  const bomState = detectUtf8BomState(buf);
  const txt = buf.toString('utf8');
  const maxHits = Number.isInteger(opts.maxHits) && opts.maxHits > 0 ? opts.maxHits : 5;
  const relLabel = opts.file ? `${opts.file}: ` : '';
  const failures = [];

  if (opts.bom === 1) {
    if (!bomState.hasBom) failures.push(`${relLabel}missing required UTF-8 BOM (BOM=1)`);
    else if (bomState.hasDoubleBom) failures.push(`${relLabel}duplicate double UTF-8 BOM detected (BOM=1)`);
  } else if (opts.bom === 0 && bomState.hasBom) {
    failures.push(`${relLabel}unexpected UTF-8 BOM present (BOM=0)`);
  }

  const hasCr = /\r/.test(txt);
  const hasBareLf = /(?<!\r)\n/.test(txt);
  if (opts.eol === 'CRLF' && hasBareLf) {
    failures.push(`${relLabel}LF-only line ending(s) detected (EOL=CRLF required)`);
  } else if (opts.eol === 'LF' && hasCr) {
    failures.push(`${relLabel}CR/CRLF line ending(s) detected (EOL=LF required)`);
  }

  const emDash = opts.noEmdash ? scanEmDashPositions(txt, maxHits) : { total: 0, hits: [] };
  if (opts.noEmdash && emDash.total > 0) {
    const detail = emDash.hits.length > 0
      ? ` at ${emDash.hits.map((h) => h.label).join(', ')}${emDash.total > emDash.hits.length ? ` (+${emDash.total - emDash.hits.length} more, ${emDash.total} total)` : ''}`
      : '';
    failures.push(`${relLabel}forbidden U+2014 em-dash detected (!EMDASH)${detail}`);
  }

  const nonAscii = opts.noNonAscii ? scanNonAsciiPositions(txt, maxHits) : { total: 0, hits: [] };
  if (opts.noNonAscii && nonAscii.total > 0) {
    const detail = nonAscii.hits.length > 0
      ? ` at ${nonAscii.hits.map((h) => h.label).join(', ')}${nonAscii.total > nonAscii.hits.length ? ` (+${nonAscii.total - nonAscii.hits.length} more, ${nonAscii.total} total)` : ''}`
      : '';
    failures.push(`${relLabel}forbidden non-ASCII character (byte > 127) detected (!NONASCII)${detail}`);
  }

  return {
    ok: failures.length === 0,
    bom: bomState,
    hasCr,
    hasBareLf,
    emDash,
    nonAscii,
    failures,
  };
}

/**
 * Checks whether a source line contains a forbidden jQuery reference.
 */
function hasForbiddenJqueryToken(line) {
  const s = String(line || '');
  if (!s) return false;
  return FORBIDDEN_JQUERY_RX.test(s);
}

function fixCodeHygieneBuffer(rawBuf, opts = {}) {
  const bom = opts.bom === undefined ? 0 : opts.bom;
  const eol = opts.eol === undefined ? 'LF' : String(opts.eol).toUpperCase();
  const noEmdash = opts.noEmdash !== false;
  const noNonAscii = opts.noNonAscii !== false;
  const origBuf = Buffer.isBuffer(rawBuf) ? Buffer.from(rawBuf) : Buffer.from(String(rawBuf || ''), 'utf8');
  let workBuf = origBuf;
  const actions = [];
  let changed = false;

  if (bom === 0) {
    let bomCount = 0;
    while (workBuf.length >= 3 && workBuf[0] === 0xEF && workBuf[1] === 0xBB && workBuf[2] === 0xBF) {
      workBuf = workBuf.subarray(3);
      bomCount++;
    }
    if (bomCount > 0) {
      changed = true;
      actions.push(`strip-bom:${bomCount}`);
    }
  }

  let text = workBuf.toString('utf8');
  let textChanged = false;
  if (eol === 'LF' && text.includes('\r\n')) {
    const crlfCount = (text.match(/\r\n/g) || []).length;
    text = text.replace(/\r\n/g, '\n');
    textChanged = true;
    changed = true;
    actions.push(`crlf-to-lf:${crlfCount}`);
  }
  if (eol === 'LF' && text.includes('\r')) {
    const crCount = (text.match(/\r/g) || []).length;
    text = text.replace(/\r/g, '\n');
    textChanged = true;
    changed = true;
    actions.push(`cr-to-lf:${crCount}`);
  }
  if (noEmdash && text.includes('\u2014')) {
    const emCount = (text.match(/\u2014/g) || []).length;
    text = text.replace(/ ?\u2014 ?/g, ' - ');
    textChanged = true;
    changed = true;
    actions.push(`emdash-to-hyphen:${emCount}`);
  }

  const outBuf = textChanged ? Buffer.from(text, 'utf8') : (changed ? Buffer.from(workBuf) : origBuf);
  const scan = scanCodeHygieneBuffer(outBuf, {
    file: opts.file || '',
    bom,
    eol,
    noEmdash,
    noNonAscii
  });
  return {
    buffer: outBuf,
    changed,
    actions,
    remainingFailures: scan.failures
  };
}

function runFixHygieneCli(argv) {
  const fs = require('node:fs');
  const path = require('node:path');
  const dryRun = argv.includes('--dry-run');
  const files = argv.filter(a => a !== '--fix-hygiene' && a !== '--dry-run' && !String(a).startsWith('-'));
  if (files.length === 0) {
    console.error('[HYGIENE_FIX|ERR] Usage: node shared/code_hygiene.js --fix-hygiene [--dry-run] <files...>');
    process.exit(1);
  }
  let hasRemaining = false;
  for (const target of files) {
    const absPath = path.resolve(target);
    if (!fs.existsSync(absPath)) {
      console.error(`[HYGIENE_FIX|MISSING|${target}]`);
      hasRemaining = true;
      continue;
    }
    if (!fs.statSync(absPath).isFile()) {
      console.error(`[HYGIENE_FIX|SKIP_NON_FILE|${target}]`);
      hasRemaining = true;
      continue;
    }
    const raw = fs.readFileSync(absPath);
    const res = fixCodeHygieneBuffer(raw, { file: target, bom: 0, eol: 'LF', noEmdash: true, noNonAscii: true });
    if (res.changed && !dryRun) {
      fs.writeFileSync(absPath, res.buffer);
    }
    const mode = dryRun ? 'DRY_RUN' : (res.changed ? 'FIXED' : 'CLEAN');
    console.log(`[HYGIENE_FIX|${mode}|${target}|changed=${res.changed}|actions=${res.actions.join(',') || 'none'}|remaining=${res.remainingFailures.length}]`);
    if (res.remainingFailures.length > 0) {
      hasRemaining = true;
      for (const f of res.remainingFailures) console.error(`  [REMAINING] ${f}`);
    }
  }
  if (hasRemaining) process.exitCode = 1;
}

function runSelfTest() {
  const assert = require('node:assert');
  assert.strictEqual(CODE_HYGIENE_VERSION, '1.0.0', 'CODE_HYGIENE_VERSION must be 1.0.0');

  const noBom = detectUtf8BomState(Buffer.from('hello', 'utf8'));
  assert.deepStrictEqual(noBom, { hasSingleBom: false, hasDoubleBom: false, hasBom: false });

  const singleBom = detectUtf8BomState(Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('hello', 'utf8')]));
  assert.deepStrictEqual(singleBom, { hasSingleBom: true, hasDoubleBom: false, hasBom: true });

  const doubleBom = detectUtf8BomState(Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF, 0xEF, 0xBB, 0xBF]), Buffer.from('hello', 'utf8')]));
  assert.deepStrictEqual(doubleBom, { hasSingleBom: true, hasDoubleBom: true, hasBom: true });

  const emSample = 'line1\nalpha \u2014 beta \u2014 gamma\n';
  const emHits = scanEmDashPositions(emSample, 1);
  assert.strictEqual(emHits.total, 2, 'scanEmDashPositions must count all occurrences');
  assert.strictEqual(emHits.hits.length, 1, 'scanEmDashPositions must respect maxHits');
  assert.strictEqual(emHits.hits[0].line, 2, 'em-dash line must be 2');
  assert.strictEqual(emHits.hits[0].col, 7, 'em-dash col must be 7');

  const nonAsciiSample = 'ok\ncaf\u00E9\n';
  const naHits = scanNonAsciiPositions(nonAsciiSample, 5);
  assert.strictEqual(naHits.total, 1, 'scanNonAsciiPositions must detect non-ASCII');
  assert.strictEqual(naHits.hits[0].hex, '00E9', 'hex code point must be 00E9');

  const cleanBuf = Buffer.from('const x = 1;\n', 'utf8');
  const cleanRes = scanCodeHygieneBuffer(cleanBuf, { file: 'a.js', bom: 0, eol: 'LF', noEmdash: true, noNonAscii: true });
  assert.strictEqual(cleanRes.ok, true, 'clean buffer must pass hygiene scan');
  assert.strictEqual(cleanRes.failures.length, 0);

  const dirtyBuf = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from('a \u2014 b\r\n', 'utf8')]);
  const dirtyRes = scanCodeHygieneBuffer(dirtyBuf, { file: 'b.js', bom: 0, eol: 'LF', noEmdash: true, noNonAscii: true });
  assert.strictEqual(dirtyRes.ok, false, 'dirty buffer must fail hygiene scan');
  assert.strictEqual(dirtyRes.failures.length, 4, 'dirty buffer must report BOM, EOL, em-dash, and non-ASCII failures');

  const fixDirty = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF, 0xEF, 0xBB, 0xBF]), Buffer.from('alpha \u2014 beta\r\n', 'utf8')]);
  const fixedRes = fixCodeHygieneBuffer(fixDirty, { file: 'c.js', bom: 0, eol: 'LF', noEmdash: true, noNonAscii: true });
  assert.strictEqual(fixedRes.changed, true, 'fixCodeHygieneBuffer must mark dirty buffer changed');
  assert.strictEqual(fixedRes.buffer.toString('utf8'), 'alpha - beta\n', 'fixCodeHygieneBuffer must strip double BOM, normalise CRLF, and replace em-dash');
  assert.strictEqual(fixedRes.remainingFailures.length, 0, 'fixed buffer must have zero remaining failures');
  assert.ok(fixedRes.actions.includes('strip-bom:2') && fixedRes.actions.includes('crlf-to-lf:1') && fixedRes.actions.includes('emdash-to-hyphen:1'));

  const fixNonAscii = fixCodeHygieneBuffer(Buffer.from('caf\u00E9\n', 'utf8'), { file: 'd.js', bom: 0, eol: 'LF', noEmdash: true, noNonAscii: true });
  assert.strictEqual(fixNonAscii.changed, false, 'fixCodeHygieneBuffer must not silently alter non-emdash non-ASCII');
  assert.strictEqual(fixNonAscii.remainingFailures.length, 1, 'remaining non-ASCII failure must stay reported');

  const fixClean = fixCodeHygieneBuffer(cleanBuf, { file: 'a.js', bom: 0, eol: 'LF', noEmdash: true, noNonAscii: true });
  assert.strictEqual(fixClean.changed, false);
  assert.strictEqual(fixClean.actions.length, 0);
  assert.strictEqual(fixClean.remainingFailures.length, 0);

  assert.strictEqual(hasForbiddenJqueryToken('const el = document.querySelector("#id");'), false);
  assert.strictEqual(hasForbiddenJqueryToken('const msg = `hello ${name}`;'), false);
  const dollar = '$';
  assert.strictEqual(hasForbiddenJqueryToken('const el = ' + dollar + '("#id");'), true);
  assert.strictEqual(hasForbiddenJqueryToken(FORBIDDEN_JQ_WORD + '.ajax({ url: "/api" });'), true);
  assert.strictEqual(hasForbiddenJqueryToken(dollar + '.get("/api");'), true);

  const fixBareCr = fixCodeHygieneBuffer(Buffer.from('a\rb\r', 'utf8'), { file: 'cr.js', bom: 0, eol: 'LF', noEmdash: true, noNonAscii: true });
  assert.strictEqual(fixBareCr.changed, true);
  assert.strictEqual(fixBareCr.buffer.toString('utf8'), 'a\nb\n');
  assert.strictEqual(fixBareCr.remainingFailures.length, 0);
  assert.ok(fixBareCr.actions.includes('cr-to-lf:2'));

  console.log('[CODE_HYGIENE_SELF_TEST|PASS|VER:1.0.0|CHECKS:13]');
}

if (require.main === module) {
  if (process.argv.includes('--self-test')) {
    runSelfTest();
  } else if (process.argv.includes('--fix-hygiene')) {
    runFixHygieneCli(process.argv.slice(2));
  }
}

module.exports = {
  CODE_HYGIENE_VERSION,
  detectUtf8BomState,
  findOffendingCharPositions,
  scanEmDashPositions,
  scanNonAsciiPositions,
  scanCodeHygieneBuffer,
  fixCodeHygieneBuffer,
  hasForbiddenJqueryToken,
};
