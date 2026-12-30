/**
 * planning-guard v7.0.1 - Verifier Hygiene/Sweep/Verify Directives (pg_verifier_directives.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node builtins + pg_verifier_tokens)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  splitPipeAware,
  stripWrappingQuotes,
  splitHygieneSegmentsUnified,
  stripQuotedStrings
} = require('./pg_verifier_tokens');

function applyHygieneFlagToken(seg, parsed, curEntry) {
  const bomM = seg.match(/^BOM\s*[:=]\s*(0|1|true|false)$/i);
  if (bomM) {
    const v = (bomM[1] === '1' || bomM[1].toLowerCase() === 'true') ? 1 : 0;
    parsed.bom = v;
    if (curEntry) curEntry.bom = v;
    return true;
  }
  if (/^!BOM$/i.test(seg) || /^NO_BOM$/i.test(seg)) {
    parsed.bom = 0;
    if (curEntry) curEntry.bom = 0;
    return true;
  }
  const noBomM = seg.match(/^NO_BOM\s*[:=]\s*(0|1|true|false)$/i);
  if (noBomM) {
    const v = (noBomM[1] === '1' || noBomM[1].toLowerCase() === 'true') ? 0 : 1;
    parsed.bom = v;
    if (curEntry) curEntry.bom = v;
    return true;
  }
  const eolM = seg.match(/^EOL\s*[:=]\s*(LF|CRLF)$/i);
  if (eolM) {
    const v = eolM[1].toUpperCase();
    parsed.eol = v;
    if (curEntry) curEntry.eol = v;
    return true;
  }
  if (/^!EM_?DASH$/i.test(seg) || /^NO_EM_?DASH$/i.test(seg) || /^EM_?DASH\s*[:=]\s*(?:0|false)$/i.test(seg) || /^NO_EM_?DASH\s*[:=]\s*(?:1|true)$/i.test(seg)) {
    parsed.noEmdash = true;
    if (curEntry) curEntry.noEmdash = true;
    return true;
  }
  if (/^EM_?DASH\s*[:=]\s*(?:1|true)$/i.test(seg) || /^NO_EM_?DASH\s*[:=]\s*(?:0|false)$/i.test(seg)) {
    parsed.noEmdash = false;
    if (curEntry) curEntry.noEmdash = false;
    return true;
  }
  if (/^!NON_?ASCII$/i.test(seg) || /^NO_NON_?ASCII$/i.test(seg) || /^ASCII_ONLY$/i.test(seg) || /^ASCII(?:_ONLY)?\s*[:=]\s*(?:1|true)$/i.test(seg) || /^(?:NON_?ASCII|NO_NON_?ASCII)\s*[:=]\s*(?:0|false)$/i.test(seg) || /^NO_NON_?ASCII\s*[:=]\s*(?:1|true)$/i.test(seg)) {
    const v = !/^(?:NO_NON_?ASCII\s*[:=]\s*(?:0|false)|NON_?ASCII\s*[:=]\s*(?:1|true))$/i.test(seg);
    parsed.noNonAscii = v;
    if (curEntry) curEntry.noNonAscii = v;
    return true;
  }
  if (/^ASCII(?:_ONLY)?\s*[:=]\s*(?:0|false)$/i.test(seg) || /^NON_?ASCII\s*[:=]\s*(?:1|true)$/i.test(seg)) {
    parsed.noNonAscii = false;
    if (curEntry) curEntry.noNonAscii = false;
    return true;
  }
  return false;
}

function applyHygieneSegment(seg, ctx) {
  const { parsed, unknownTokens, flushEntry } = ctx;
  const fileM = seg.match(/^file\s*[:=]\s*(.+)$/i);
  if (fileM) {
    const cleaned = stripWrappingQuotes(fileM[1]).replace(/\\/g, '/').trim();
    if (cleaned && !/[;|&$`<>()]/.test(cleaned)) {
      if (ctx.curEntry && ctx.curEntry.file) flushEntry();
      ctx.curEntry = { file: cleaned, bom: null, eol: null, noEmdash: null, noNonAscii: null, freshMini: null };
      if (!parsed.file) parsed.file = cleaned;
      return;
    }
    unknownTokens.push(seg);
    return;
  }
  if (applyHygieneFlagToken(seg, parsed, ctx.curEntry)) return;
  const fmM = seg.match(/^FRESH_MINI\s*[:=]\s*(.+)$/i);
  if (fmM) {
    const val = stripWrappingQuotes(fmM[1]).replace(/\\/g, '/').trim();
    if (val && !/[;|&$`<>()\s]/.test(val)) {
      const parsedFm = val.toLowerCase() === 'true' ? true : (val.toLowerCase() === 'false' ? false : val);
      parsed.freshMini = parsedFm;
      if (ctx.curEntry) ctx.curEntry.freshMini = parsedFm;
      return;
    }
    unknownTokens.push(seg);
    return;
  }
  if (!seg.includes('=') && !seg.includes(':') && !seg.startsWith('!') && !/\s/.test(seg) && /^[A-Za-z0-9_.\-/\\]+\.[A-Za-z0-9]+$/.test(stripWrappingQuotes(seg))) {
    const cleaned = stripWrappingQuotes(seg).replace(/\\/g, '/').trim();
    if (ctx.curEntry && ctx.curEntry.file) flushEntry();
    ctx.curEntry = { file: cleaned, bom: null, eol: null, noEmdash: null, noNonAscii: null, freshMini: null };
    if (!parsed.file) parsed.file = cleaned;
    return;
  }
  unknownTokens.push(seg);
}

function finalizeHygieneParsed(parsed, deletedSet) {
  if (deletedSet.size > 0) {
    const isDeleted = (f) => deletedSet.has(String(f || '').trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase());
    parsed.entries = parsed.entries.filter(e => !isDeleted(e.file));
    parsed.files = parsed.files.filter(f => !isDeleted(f));
    parsed.file = parsed.files.length > 0 ? parsed.files[0] : null;
  }
  for (const e of parsed.entries) {
    if (e.bom === null) e.bom = parsed.bom;
    if (e.eol === null) e.eol = parsed.eol;
    if (e.noEmdash === null) e.noEmdash = parsed.noEmdash;
    if (e.noNonAscii === null) e.noNonAscii = parsed.noNonAscii;
    if (e.freshMini === null) e.freshMini = parsed.freshMini;
    e.noEmdash = Boolean(e.noEmdash);
    e.noNonAscii = Boolean(e.noNonAscii);
  }
}

function validateHygieneDirectiveStrict(rawBody, stepNum = 1, opts = {}) {
  const body = String(rawBody || '').trim();
  const segments = splitHygieneSegmentsUnified(body);
  const deletedSet = new Set();
  if (opts && (opts.deletedFiles instanceof Set || Array.isArray(opts.deletedFiles))) {
    for (const df of opts.deletedFiles) {
      const norm = String(df || '').trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
      if (norm) deletedSet.add(norm);
    }
  }
  const parsed = {
    stepNum, raw: body, file: null, files: [], entries: [],
    bom: null, eol: null, noEmdash: false, noNonAscii: false, freshMini: null
  };
  const unknownTokens = [];
  const errors = [];
  const ctx = { parsed, unknownTokens, curEntry: null, flushEntry: null };
  ctx.flushEntry = () => {
    if (ctx.curEntry && ctx.curEntry.file) {
      parsed.entries.push(ctx.curEntry);
      if (!parsed.files.includes(ctx.curEntry.file)) parsed.files.push(ctx.curEntry.file);
    }
  };
  if (segments.length === 0) {
    if (opts && opts.allowEmpty === true) {
      return { ok: true, parsed, unknownTokens, errors };
    }
    errors.push(`BLOCKED_BY_INVALID_HYGIENE_DIRECTIVE [Step ${stepNum}]: Empty [HYGIENE_${stepNum}] directive.`);
    return { ok: false, parsed, unknownTokens, errors };
  }
  for (const seg of segments) {
    if (seg) applyHygieneSegment(seg, ctx);
  }
  ctx.flushEntry();
  finalizeHygieneParsed(parsed, deletedSet);
  if (unknownTokens.length > 0) {
    errors.push(
      `BLOCKED_BY_INVALID_HYGIENE_DIRECTIVE [Step ${stepNum}]: Unknown/shell token(s) in [HYGIENE_${stepNum}]: ${unknownTokens.join(', ')}. Allowed tokens: file=|<file>, BOM=0|1|true|false, !BOM, NO_BOM, EOL=LF|CRLF, !EMDASH, NO_EMDASH, !NONASCII, NO_NONASCII, ASCII=0|1|true|false, ASCII_ONLY, FRESH_MINI=.`
    );
  }
  return { ok: errors.length === 0, parsed, unknownTokens, errors };
}

function applySweepSegment(seg, stepNum, parsed, unknownKeys, errors) {
  const kvMatch = seg.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*[:=]\s*(.+)$/);
  if (!kvMatch) {
    unknownKeys.push(seg);
    return false;
  }
  const key = kvMatch[1].trim().toLowerCase();
  const rawVal = kvMatch[2].trim();
  if (key === 'dir' || key === 'path' || key === 'scope' || key === 'file' || key === 'target') {
    parsed.dir = stripWrappingQuotes(rawVal).replace(/\\/g, '/');
    return true;
  }
  if (key === 'pattern' || key === 'regex' || key === 'match') {
    const rxMatch = rawVal.match(/^\/((?:\\.|[^/])+)\/([gimsuy]*)$/);
    if (rxMatch) {
      parsed.pattern = rxMatch[1];
      if (rxMatch[2]) parsed.flags = rxMatch[2];
    } else {
      parsed.pattern = stripWrappingQuotes(rawVal);
    }
  } else if (key === 'flags') {
    parsed.flags = stripWrappingQuotes(rawVal);
  } else if (key === 'expect_max' || key === 'expect' || key === 'max') {
    const n = Number(stripWrappingQuotes(rawVal));
    if (!Number.isFinite(n) || n < 0) errors.push(`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE [Step ${stepNum}]: Invalid ${key}=${rawVal}.`);
    else parsed.expectMax = n;
  } else if (key === 'expect_min' || key === 'min') {
    const n = Number(stripWrappingQuotes(rawVal));
    if (!Number.isFinite(n) || n < 0) errors.push(`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE [Step ${stepNum}]: Invalid ${key}=${rawVal}.`);
    else parsed.expectMin = n;
  } else if (key === 'glob' || key === 'ext') {
    parsed.glob = stripWrappingQuotes(rawVal);
  } else {
    unknownKeys.push(key);
  }
  return false;
}

function validateSweepConstraints(parsed, hasDir, workspaceRoot, stepNum, opts, unknownKeys, errors) {
  if (unknownKeys.length > 0) {
    errors.push(
      `BLOCKED_BY_INVALID_SWEEP_DIRECTIVE [Step ${stepNum}]: Unknown key(s) in [SWEEP_${stepNum}]: ${unknownKeys.join(', ')}. Allowed keys: dir, path, scope, file, target, pattern, regex, match, flags, expect_max, expect, max, expect_min, min, glob, ext.`
    );
  }
  if (!parsed.pattern) {
    errors.push(`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE [Step ${stepNum}]: Missing required pattern= in [SWEEP_${stepNum}].`);
  } else {
    try {
      new RegExp(parsed.pattern, parsed.flags || '');
    } catch (rxErr) {
      errors.push(`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE [Step ${stepNum}]: Uncompilable regex /${parsed.pattern}/${parsed.flags}: ${rxErr.message}`);
    }
  }
  if (parsed.expectMin !== null && parsed.expectMax !== null && parsed.expectMin > parsed.expectMax) {
    errors.push(`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE [Step ${stepNum}]: expect_min (${parsed.expectMin}) > expect_max (${parsed.expectMax}).`);
  }
  if (workspaceRoot && hasDir && parsed.dir) {
    const absTarget = path.isAbsolute(parsed.dir) ? parsed.dir : path.resolve(workspaceRoot, parsed.dir);
    const normRel = parsed.dir.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const normPrefix = `${normRel}/`;
    const createdFiles = opts && opts.createdFiles instanceof Set ? opts.createdFiles : null;
    const isCreatedTarget = Boolean(createdFiles && (
      createdFiles.has(normRel) || Array.from(createdFiles).some(cf => cf.startsWith(normPrefix))
    ));
    if (!isCreatedTarget && !fs.existsSync(absTarget)) {
      errors.push(`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE [Step ${stepNum}]: Target path does not exist on disk: ${parsed.dir}`);
    }
  }
}

function validateSweepDirectiveStrict(rawBody, workspaceRoot = '', stepNum = 1, opts = {}) {
  const body = String(rawBody || '').trim();
  const segments = splitPipeAware(body);
  const parsed = { stepNum, raw: body, dir: '.', pattern: null, flags: '', expectMax: null, expectMin: null, glob: null };
  const unknownKeys = [];
  const errors = [];
  let hasDir = false;
  for (const seg of segments) {
    if (seg && applySweepSegment(seg, stepNum, parsed, unknownKeys, errors)) hasDir = true;
  }
  validateSweepConstraints(parsed, hasDir, workspaceRoot, stepNum, opts, unknownKeys, errors);
  return { ok: errors.length === 0, parsed, unknownKeys, errors };
}

function validateVerifyCmdSafe(cmd, stepNum = 1) {
  const raw = String(cmd || '').trim();
  const errors = [];
  if (!raw) return { ok: true, errors };
  let strippedEnvRaw = raw;
  const envPrefixRx = /^\$env:[A-Za-z_][A-Za-z0-9_]*\s*=\s*(?:'[^']*'|"[^"]*"|[A-Za-z0-9_./\\:-]+)\s*;\s*(?=\S)/i;
  while (envPrefixRx.test(strippedEnvRaw)) {
    strippedEnvRaw = strippedEnvRaw.replace(envPrefixRx, '');
  }
  const unquoted = stripQuotedStrings(strippedEnvRaw);
  if (/\bcmd(?:\.exe)?\s+\/c\b/i.test(unquoted)) {
    errors.push(`BLOCKED_BY_UNSAFE_VERIFY_CMD [Step ${stepNum}]: Disallowed cmd /c wrapper in verify command.`);
  }
  if (/(?:^|\s)~\//.test(unquoted)) {
    errors.push(`BLOCKED_BY_UNSAFE_VERIFY_CMD [Step ${stepNum}]: Bare ~/ path is not portable on Windows shells; use process.env.USERPROFILE or relative path.`);
  }
  if (/(?:^|\s)(?:[12]?>>?|<|2>&1)(?:\s|$)/.test(unquoted)) {
    errors.push(`BLOCKED_BY_UNSAFE_VERIFY_CMD [Step ${stepNum}]: Shell redirection is disallowed in verify commands.`);
  }
  if (/;/.test(unquoted)) {
    errors.push(`BLOCKED_BY_UNSAFE_VERIFY_CMD [Step ${stepNum}]: Bare semicolon command chaining (;) is disallowed in [VERIFY_${stepNum}]; use cross-shell && instead.`);
  }
  const destructiveCmdPatterns = [
    { rx: /\brm\s+(?:-[A-Za-z]*(?:r[A-Za-z]*f|f[A-Za-z]*r)[A-Za-z]*|--recursive\s+--force|--force\s+--recursive|-r\s+-f|-f\s+-r)\b/i, label: 'rm -rf' },
    { rx: /\bRemove-Item\b[^\r\n]*?-Recurse\b/i, label: 'Remove-Item -Recurse' },
    { rx: /\bdel\b[^\r\n]*?(?:\/s\b[^\r\n]*?\/q\b|\/q\b[^\r\n]*?\/s\b)/i, label: 'del /s /q' },
    { rx: /\bDROP\s+(?:TABLE|DATABASE)\b/i, label: 'DROP TABLE/DATABASE' },
    { rx: /\bTRUNCATE\s+TABLE\b/i, label: 'TRUNCATE TABLE' }
  ];
  for (const dp of destructiveCmdPatterns) {
    if (dp.rx.test(strippedEnvRaw)) {
      errors.push(`BLOCKED_BY_UNSAFE_VERIFY_CMD [Step ${stepNum}]: Destructive command (${dp.label}) is disallowed in verify commands.`);
    }
  }
  return { ok: errors.length === 0, errors };
}

module.exports = {
  validateHygieneDirectiveStrict,
  validateSweepDirectiveStrict,
  validateVerifyCmdSafe
};
