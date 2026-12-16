/**
 * planning-guard v5.0.0 - L1 Deterministic Blueprint & Patch Verifier (pg_verifier.js)
 * Architecture: Flat 8-File Acyclic DAG (L1: imports ./pg_state + Node builtins only)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const pgState = require('./pg_state');

function splitPipeAware(body) {
  const segments = [];
  let cur = '';
  let inQuote = null;
  let inRegex = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    const prev = i > 0 ? body[i - 1] : '';
    if (inQuote) {
      cur += ch;
      if (ch === inQuote && prev !== '\\') inQuote = null;
      continue;
    }
    if (inRegex) {
      cur += ch;
      if (ch === '/' && prev !== '\\') inRegex = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      cur += ch;
      continue;
    }
    if (ch === '/' && /(?:=|:\s*)$/.test(cur.trim())) {
      inRegex = true;
      cur += ch;
      continue;
    }
    if (ch === '|') {
      segments.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function stripWrappingQuotes(val) {
  const s = String(val || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")) || (s.startsWith('`') && s.endsWith('`'))) {
    return s.slice(1, -1);
  }
  return s;
}

function findDuplicateTopLevelJsFunctions(sourceText) {
  const lines = String(sourceText || '').split(/\r?\n/);
  const seen = new Set();
  const dups = [];
  const reported = new Set();
  let inBlockComment = false;
  let inTemplate = false;
  const topFnRx = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/;

  for (const rawLine of lines) {
    if (!inBlockComment && !inTemplate) {
      const m = rawLine.match(topFnRx);
      if (m) {
        const fnName = m[1];
        if (seen.has(fnName)) {
          if (!reported.has(fnName)) {
            reported.add(fnName);
            dups.push(fnName);
          }
        } else {
          seen.add(fnName);
        }
      }
    }

    let inQuote = null;
    let inRegex = false;
    let inRegexClass = false;
    let expectRegex = true;
    const regexPrevKwRx = /^(?:return|case|throw|typeof|in|of|void|delete|new|yield|await)$/;
    for (let i = 0; i < rawLine.length; i++) {
      const ch = rawLine[i];
      const next = rawLine[i + 1];
      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false;
          i++;
        }
        continue;
      }
      if (inTemplate) {
        if (ch === '\\') {
          i++;
          continue;
        }
        if (ch === '`') {
          inTemplate = false;
          expectRegex = false;
        }
        continue;
      }
      if (inQuote) {
        if (ch === '\\') {
          i++;
          continue;
        }
        if (ch === inQuote) {
          inQuote = null;
          expectRegex = false;
        }
        continue;
      }
      if (inRegex) {
        if (ch === '\\') {
          i++;
          continue;
        }
        if (inRegexClass) {
          if (ch === ']') inRegexClass = false;
          continue;
        }
        if (ch === '[') {
          inRegexClass = true;
          continue;
        }
        if (ch === '/') {
          inRegex = false;
          expectRegex = false;
        }
        continue;
      }
      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') {
        inBlockComment = true;
        i++;
        continue;
      }
      if (ch === '/' && expectRegex) {
        inRegex = true;
        inRegexClass = false;
        continue;
      }
      if (ch === '`') {
        inTemplate = true;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inQuote = ch;
        continue;
      }
      if (/\s/.test(ch)) continue;
      if ('=([{,:;!?&|^~+-*%<>'.includes(ch)) {
        expectRegex = true;
      } else if (/[A-Za-z0-9_$]/.test(ch)) {
        let j = i;
        while (j + 1 < rawLine.length && /[A-Za-z0-9_$]/.test(rawLine[j + 1])) j++;
        const word = rawLine.slice(i, j + 1);
        expectRegex = regexPrevKwRx.test(word);
        i = j;
      } else {
        expectRegex = false;
      }
    }
  }
  return dups;
}

function validatePatchedBuffersSyntax(memFiles, workspaceRoot = '') {
  const errors = [];
  const entries = memFiles instanceof Map
    ? Array.from(memFiles.entries())
    : Object.entries(memFiles || {});
  const pyBatch = [];

  for (const [relFile, content] of entries) {
    const normRel = String(relFile || '').replace(/\\/g, '/');
    const ext = path.extname(normRel).toLowerCase();
    const text = typeof content === 'string' ? content : String(content || '');

    if (ext === '.js' || ext === '.cjs' || ext === '.mjs') {
      try {
        new vm.Script(text, { filename: normRel });
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        // Ignore pure ESM module-boundary errors when validating .mjs / ESM via vm.Script
        if (!/Cannot use import statement outside a module|Unexpected token 'export'/i.test(msg)) {
          errors.push(`BLOCKED_BY_PATCH_SYNTAX_ERROR [${normRel}]: ${msg}`);
        }
      }
      const dupFns = findDuplicateTopLevelJsFunctions(text);
      for (const fnName of dupFns) {
        errors.push(`BLOCKED_BY_DUPLICATE_FUNCTION_DECLARATION [${normRel}]: Duplicate top-level function "${fnName}".`);
      }
    } else if (ext === '.sql') {
      if (/\bCroatian_CI_AS\b/i.test(text)) {
        errors.push(`BLOCKED_BY_SQL_COLLATION_VIOLATION [${normRel}]: Forbidden regional collation Croatian_CI_AS detected; use Latin1_General_CI_AS or COLLATE DATABASE_DEFAULT.`);
      }
    } else if (ext === '.json') {
      try {
        JSON.parse(text);
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        errors.push(`BLOCKED_BY_PATCH_SYNTAX_ERROR [${normRel}]: Invalid JSON (${msg})`);
      }
    } else if (ext === '.py') {
      pyBatch.push({ file: normRel, code: text });
    }
  }

  if (pyBatch.length > 0) {
    const pyScript = [
      'import ast, json, sys',
      'items = json.loads(sys.stdin.read())',
      'errs = []',
      'for it in items:',
      '    try:',
      '        ast.parse(it["code"], filename=it["file"])',
      '    except SyntaxError as e:',
      '        errs.append(f\'{it["file"]}:L{e.lineno}: {e.msg}\')',
      'sys.stdout.write(json.dumps(errs))'
    ].join('\n');
    try {
      const pyExecOpts = {
        input: JSON.stringify(pyBatch),
        cwd: workspaceRoot || process.cwd(),
        encoding: 'utf8',
        timeout: 30000,
        windowsHide: true
      };
      const pyCandidates = [
        ['python', ['-S', '-c', pyScript]],
        ['python3', ['-S', '-c', pyScript]],
        ['py', ['-3', '-S', '-c', pyScript]]
      ];
      let out = '';
      let lastPyErr = null;
      for (const [pyBin, pyArgs] of pyCandidates) {
        try {
          out = execFileSync(pyBin, pyArgs, pyExecOpts);
          lastPyErr = null;
          break;
        } catch (candErr) {
          lastPyErr = candErr;
          if (!candErr || candErr.code !== 'ENOENT') throw candErr;
        }
      }
      if (!lastPyErr) {
        const pyErrs = JSON.parse(String(out || '[]').trim() || '[]');
        for (const pe of pyErrs) {
          errors.push(`BLOCKED_BY_PATCH_SYNTAX_ERROR [${pe}]`);
        }
      }
    } catch (pyExecErr) {
      // Only degrade gracefully on ENOENT (no python installed); fail closed on timeout or SyntaxError
      const errCode = pyExecErr && pyExecErr.code ? String(pyExecErr.code) : '';
      const stderr = pyExecErr && pyExecErr.stderr ? String(pyExecErr.stderr) : '';
      if (errCode === 'ETIMEDOUT') {
        errors.push('BLOCKED_BY_PATCH_SYNTAX_ERROR [python_timeout]: Python AST syntax verifier timed out after 30000ms');
      } else if (stderr && /SyntaxError/i.test(stderr)) {
        errors.push(`BLOCKED_BY_PATCH_SYNTAX_ERROR [python]: ${stderr.trim().slice(0, 200)}`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

function validateHygieneDirectiveStrict(rawBody, stepNum = 1) {
  const body = String(rawBody || '').trim();
  const segments = splitPipeAware(body);
  const parsed = {
    stepNum,
    raw: body,
    file: null,
    bom: null,
    eol: null,
    noEmdash: false,
    noNonAscii: false,
    freshMini: null
  };
  const unknownTokens = [];
  const errors = [];

  if (segments.length === 0) {
    errors.push(`BLOCKED_BY_INVALID_HYGIENE_DIRECTIVE [Step ${stepNum}]: Empty [HYGIENE_${stepNum}] directive.`);
    return { ok: false, parsed, unknownTokens, errors };
  }

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg) continue;
    const fileM = seg.match(/^file\s*[:=]\s*(.+)$/i);
    if (fileM) {
      const cleaned = stripWrappingQuotes(fileM[1]).replace(/\\/g, '/').trim();
      if (cleaned && !/[;|&$`<>()]/.test(cleaned)) {
        parsed.file = cleaned;
        continue;
      }
      unknownTokens.push(seg);
      continue;
    }
    const bomM = seg.match(/^BOM\s*[:=]\s*(0|1|true|false)$/i);
    if (bomM) {
      parsed.bom = (bomM[1] === '1' || bomM[1].toLowerCase() === 'true') ? 1 : 0;
      continue;
    }
    if (/^!BOM$/i.test(seg) || /^NO_BOM$/i.test(seg)) {
      parsed.bom = 0;
      continue;
    }
    const noBomM = seg.match(/^NO_BOM\s*[:=]\s*(0|1|true|false)$/i);
    if (noBomM) {
      parsed.bom = (noBomM[1] === '1' || noBomM[1].toLowerCase() === 'true') ? 0 : 1;
      continue;
    }
    const eolM = seg.match(/^EOL\s*[:=]\s*(LF|CRLF)$/i);
    if (eolM) {
      parsed.eol = eolM[1].toUpperCase();
      continue;
    }
    if (/^!EMDASH$/i.test(seg) || /^NO_EMDASH$/i.test(seg) || /^EMDASH\s*[:=]\s*(?:0|false)$/i.test(seg) || /^NO_EMDASH\s*[:=]\s*(?:1|true)$/i.test(seg)) {
      parsed.noEmdash = true;
      continue;
    }
    if (/^EMDASH\s*[:=]\s*(?:1|true)$/i.test(seg) || /^NO_EMDASH\s*[:=]\s*(?:0|false)$/i.test(seg)) {
      parsed.noEmdash = false;
      continue;
    }
    if (/^!NONASCII$/i.test(seg) || /^NO_NONASCII$/i.test(seg) || /^ASCII_ONLY$/i.test(seg) || /^ASCII(?:_ONLY)?\s*[:=]\s*(?:1|true)$/i.test(seg) || /^(?:NONASCII|NO_NONASCII)\s*[:=]\s*(?:0|false)$/i.test(seg) || /^NO_NONASCII\s*[:=]\s*(?:1|true)$/i.test(seg)) {
      parsed.noNonAscii = !/^(?:NO_NONASCII\s*[:=]\s*(?:0|false)|NONASCII\s*[:=]\s*(?:1|true))$/i.test(seg);
      continue;
    }
    if (/^ASCII(?:_ONLY)?\s*[:=]\s*(?:0|false)$/i.test(seg) || /^NONASCII\s*[:=]\s*(?:1|true)$/i.test(seg)) {
      parsed.noNonAscii = false;
      continue;
    }
    const fmM = seg.match(/^FRESH_MINI\s*[:=]\s*(.+)$/i);
    if (fmM) {
      const val = stripWrappingQuotes(fmM[1]).replace(/\\/g, '/').trim();
      if (val && !/[;|&$`<>()\s]/.test(val)) {
        parsed.freshMini = val.toLowerCase() === 'true' ? true : (val.toLowerCase() === 'false' ? false : val);
        continue;
      }
      unknownTokens.push(seg);
      continue;
    }
    if (i === 0 && !parsed.file && !seg.includes('=') && !seg.includes(':') && !seg.startsWith('!') && !/\s/.test(seg) && /^[A-Za-z0-9_.\-/\\]+\.[A-Za-z0-9]+$/.test(stripWrappingQuotes(seg))) {
      parsed.file = stripWrappingQuotes(seg).replace(/\\/g, '/').trim();
      continue;
    }
    unknownTokens.push(seg);
  }

  if (unknownTokens.length > 0) {
    errors.push(
      `BLOCKED_BY_INVALID_HYGIENE_DIRECTIVE [Step ${stepNum}]: Unknown/shell token(s) in [HYGIENE_${stepNum}]: ${unknownTokens.join(', ')}. Allowed tokens: file=|<file>, BOM=0|1|true|false, !BOM, NO_BOM, EOL=LF|CRLF, !EMDASH, NO_EMDASH, !NONASCII, NO_NONASCII, ASCII=0|1|true|false, ASCII_ONLY, FRESH_MINI=.`
    );
  }

  return { ok: errors.length === 0, parsed, unknownTokens, errors };
}

function validateSweepDirectiveStrict(rawBody, workspaceRoot = '', stepNum = 1, opts = {}) {
  const body = String(rawBody || '').trim();
  const segments = splitPipeAware(body);
  const parsed = {
    stepNum,
    raw: body,
    dir: '.',
    pattern: null,
    flags: '',
    expectMax: null,
    expectMin: null,
    glob: null
  };
  const unknownKeys = [];
  const errors = [];
  let hasDir = false;

  for (const seg of segments) {
    if (!seg) continue;
    const kvMatch = seg.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*[:=]\s*(.+)$/);
    if (!kvMatch) {
      unknownKeys.push(seg);
      continue;
    }
    const key = kvMatch[1].trim().toLowerCase();
    const rawVal = kvMatch[2].trim();

    if (key === 'dir' || key === 'path' || key === 'scope' || key === 'file' || key === 'target') {
      parsed.dir = stripWrappingQuotes(rawVal).replace(/\\/g, '/');
      hasDir = true;
    } else if (key === 'pattern' || key === 'regex' || key === 'match') {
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
      if (!Number.isFinite(n) || n < 0) {
        errors.push(`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE [Step ${stepNum}]: Invalid ${key}=${rawVal}.`);
      } else {
        parsed.expectMax = n;
      }
    } else if (key === 'expect_min' || key === 'min') {
      const n = Number(stripWrappingQuotes(rawVal));
      if (!Number.isFinite(n) || n < 0) {
        errors.push(`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE [Step ${stepNum}]: Invalid ${key}=${rawVal}.`);
      } else {
        parsed.expectMin = n;
      }
    } else if (key === 'glob' || key === 'ext') {
      parsed.glob = stripWrappingQuotes(rawVal);
    } else {
      unknownKeys.push(key);
    }
  }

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
    const absTarget = path.isAbsolute(parsed.dir)
      ? parsed.dir
      : path.resolve(workspaceRoot, parsed.dir);
    const normRel = parsed.dir.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const normPrefix = `${normRel}/`;
    const createdFiles = opts && opts.createdFiles instanceof Set ? opts.createdFiles : null;
    const isCreatedTarget = Boolean(createdFiles && (
      createdFiles.has(normRel) ||
      Array.from(createdFiles).some(cf => cf.startsWith(normPrefix))
    ));
    if (!isCreatedTarget && !fs.existsSync(absTarget)) {
      errors.push(`BLOCKED_BY_INVALID_SWEEP_DIRECTIVE [Step ${stepNum}]: Target path does not exist on disk: ${parsed.dir}`);
    }
  }

  return { ok: errors.length === 0, parsed, unknownKeys, errors };
}

function splitCommaArgsOutsideQuotes(raw) {
  const s = String(raw || '');
  const out = [];
  let buf = '';
  let inQuote = null;
  let inRegex = false;
  let inCharClass = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inRegex) {
      buf += ch;
      if (ch === '\\' && i + 1 < s.length) buf += s[++i];
      else if (ch === '[') inCharClass = true;
      else if (ch === ']' && inCharClass) inCharClass = false;
      else if (ch === '/' && !inCharClass) inRegex = false;
      continue;
    }
    if (inQuote) {
      buf += ch;
      if (ch === '\\' && i + 1 < s.length) buf += s[++i];
      else if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inQuote = ch;
      buf += ch;
      continue;
    }
    if (ch === '/' && (i === 0 || /[\s,(]/.test(s[i - 1]))) {
      const rest = s.slice(i + 1);
      if (/^(?:\\.|[^/\r\n])+\/[gimsuy]*(?:\s*(?:,|$))/.test(rest)) {
        inRegex = true;
        inCharClass = false;
        buf += ch;
        continue;
      }
    }
    if (ch === ',') {
      const trimmed = buf.trim();
      if (trimmed) out.push(trimmed);
      buf = '';
      continue;
    }
    buf += ch;
  }
  const tail = buf.trim();
  if (tail) out.push(tail);
  return out;
}

function splitSpaceTokensOutsideQuotes(raw) {
  const s = String(raw || '').trim();
  const out = [];
  let buf = '';
  let inQuote = null;
  let inRegex = false;
  let inCharClass = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inRegex) {
      buf += ch;
      if (ch === '\\' && i + 1 < s.length) buf += s[++i];
      else if (ch === '[') inCharClass = true;
      else if (ch === ']' && inCharClass) inCharClass = false;
      else if (ch === '/' && !inCharClass) inRegex = false;
      continue;
    }
    if (inQuote) {
      buf += ch;
      if (ch === '\\' && i + 1 < s.length) buf += s[++i];
      else if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inQuote = ch;
      buf += ch;
      continue;
    }
    if (ch === '/' && (buf === '' || /[:=]$/.test(buf))) {
      const rest = s.slice(i + 1);
      if (/^(?:\\.|[^/\r\n])+\/[gimsuy]*(?:\s|$)/.test(rest)) {
        inRegex = true;
        inCharClass = false;
        buf += ch;
        continue;
      }
    }
    if (/\s/.test(ch)) {
      if (buf) {
        out.push(buf);
        buf = '';
      }
      continue;
    }
    buf += ch;
  }
  if (buf) out.push(buf);
  return out;
}

function validatePostCheckDirectiveStrict(rawBody, stepNum = 1) {
  const body = String(rawBody || '').trim().replace(/;+\s*$/, '').trim();
  const parsed = {
    stepNum,
    raw: body,
    kind: null,
    file: null,
    mirror: null,
    pattern: null,
    flags: ''
  };
  const unknownTokens = [];
  const errors = [];
  const validKinds = new Set(['JSON_VALID', 'MIRROR_PARITY', 'FILE_ABSENT', 'REGEX_ABSENT']);

  const assignRegexToken = (tok) => {
    const rxM = String(tok || '').trim().match(/^\/((?:\\.|[^/\r\n])+)\/([gimsuy]*)$/);
    if (rxM) {
      parsed.pattern = rxM[1];
      if (rxM[2]) parsed.flags = rxM[2];
    } else {
      parsed.pattern = stripWrappingQuotes(tok);
    }
  };

  const fnCallM = body.match(/^(JSON_VALID|MIRROR_PARITY|FILE_ABSENT|REGEX_ABSENT)\s*\(([\s\S]*)\)$/i);
  if (fnCallM) {
    parsed.kind = fnCallM[1].toUpperCase();
    const args = splitCommaArgsOutsideQuotes(fnCallM[2]);
    if (parsed.kind === 'JSON_VALID' || parsed.kind === 'FILE_ABSENT') {
      if (args.length >= 1) parsed.file = stripWrappingQuotes(args[0]).replace(/\\/g, '/');
      if (args.length > 1) unknownTokens.push(...args.slice(1));
    } else if (parsed.kind === 'MIRROR_PARITY') {
      if (args.length >= 1) parsed.file = stripWrappingQuotes(args[0]).replace(/\\/g, '/');
      if (args.length >= 2) parsed.mirror = stripWrappingQuotes(args[1]).replace(/\\/g, '/');
      if (args.length > 2) unknownTokens.push(...args.slice(2));
    } else if (parsed.kind === 'REGEX_ABSENT') {
      if (args.length >= 1) parsed.file = stripWrappingQuotes(args[0]).replace(/\\/g, '/');
      if (args.length >= 2) assignRegexToken(args[1]);
      if (args.length >= 3) parsed.flags = stripWrappingQuotes(args[2]);
      if (args.length > 3) unknownTokens.push(...args.slice(3));
    }
  } else {
    const rawSegments = splitPipeAware(body);
    let segItems = rawSegments;
    if (rawSegments.length === 1) {
      segItems = splitSpaceTokensOutsideQuotes(rawSegments[0]);
    } else if (rawSegments.length > 1) {
      const seg0M = rawSegments[0].match(/^(JSON_VALID|MIRROR_PARITY|FILE_ABSENT|REGEX_ABSENT)\s+([\s\S]+)$/i);
      if (seg0M) {
        segItems = [seg0M[1], ...splitSpaceTokensOutsideQuotes(seg0M[2]), ...rawSegments.slice(1)];
      }
    }
    const positional = [];
    for (let i = 0; i < segItems.length; i++) {
      const seg = segItems[i];
      if (!seg) continue;
      if (i === 0 && validKinds.has(seg.toUpperCase())) {
        parsed.kind = seg.toUpperCase();
        continue;
      }
      const kvM = seg.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*[:=]\s*(.+)$/);
      if (kvM) {
        const key = kvM[1].trim().toLowerCase();
        const val = kvM[2].trim();
        if (key === 'kind' || key === 'type' || key === 'check') {
          const up = stripWrappingQuotes(val).toUpperCase();
          if (validKinds.has(up)) parsed.kind = up;
          else errors.push(`BLOCKED_BY_INVALID_POST_CHECK_DIRECTIVE [Step ${stepNum}]: Unsupported POST_CHECK kind "${val}". Allowed: JSON_VALID, MIRROR_PARITY, FILE_ABSENT, REGEX_ABSENT.`);
        } else if (key === 'file' || key === 'path' || key === 'target' || key === 'src' || key === 'source') {
          parsed.file = stripWrappingQuotes(val).replace(/\\/g, '/');
        } else if (key === 'mirror' || key === 'dst' || key === 'dest' || key === 'destination' || key === 'against' || key === 'target2') {
          parsed.mirror = stripWrappingQuotes(val).replace(/\\/g, '/');
        } else if (key === 'pattern' || key === 'regex' || key === 'match') {
          assignRegexToken(val);
        } else if (key === 'flags') {
          parsed.flags = stripWrappingQuotes(val);
        } else {
          unknownTokens.push(seg);
        }
        continue;
      }
      if (seg !== '->' && seg !== '=>' && seg !== '==') {
        positional.push(seg);
      }
    }
    if (parsed.kind && positional.length > 0) {
      if (!parsed.file) parsed.file = stripWrappingQuotes(positional.shift()).replace(/\\/g, '/');
      if (parsed.kind === 'MIRROR_PARITY' && !parsed.mirror && positional.length > 0) {
        parsed.mirror = stripWrappingQuotes(positional.shift()).replace(/\\/g, '/');
      } else if (parsed.kind === 'REGEX_ABSENT' && !parsed.pattern && positional.length > 0) {
        assignRegexToken(positional.shift());
      }
      if (parsed.kind === 'REGEX_ABSENT' && !parsed.flags && positional.length > 0) {
        parsed.flags = stripWrappingQuotes(positional.shift());
      }
    }
    if (positional.length > 0) unknownTokens.push(...positional);
  }

  if (!parsed.kind) {
    errors.push(`BLOCKED_BY_INVALID_POST_CHECK_DIRECTIVE [Step ${stepNum}]: Missing or invalid POST_CHECK kind in [POST_CHECK_${stepNum}: ${body}]. Expected JSON_VALID, MIRROR_PARITY, FILE_ABSENT, or REGEX_ABSENT.`);
  }
  if (unknownTokens.length > 0) {
    errors.push(`BLOCKED_BY_INVALID_POST_CHECK_DIRECTIVE [Step ${stepNum}]: Unknown token(s) in [POST_CHECK_${stepNum}]: ${unknownTokens.join(', ')}.`);
  }
  if (parsed.kind && !parsed.file) {
    errors.push(`BLOCKED_BY_INVALID_POST_CHECK_DIRECTIVE [Step ${stepNum}]: [POST_CHECK_${stepNum}] (${parsed.kind}) requires a target file.`);
  }
  if (parsed.kind === 'MIRROR_PARITY' && !parsed.mirror) {
    errors.push(`BLOCKED_BY_INVALID_POST_CHECK_DIRECTIVE [Step ${stepNum}]: [POST_CHECK_${stepNum}] (MIRROR_PARITY) requires both source file and mirror destination.`);
  }
  if (parsed.kind === 'REGEX_ABSENT') {
    if (!parsed.pattern) {
      errors.push(`BLOCKED_BY_INVALID_POST_CHECK_DIRECTIVE [Step ${stepNum}]: [POST_CHECK_${stepNum}] (REGEX_ABSENT) requires a pattern.`);
    } else {
      try {
        new RegExp(parsed.pattern, parsed.flags || '');
      } catch (rxErr) {
        errors.push(`BLOCKED_BY_INVALID_POST_CHECK_DIRECTIVE [Step ${stepNum}]: Uncompilable regex /${parsed.pattern}/${parsed.flags} in [POST_CHECK_${stepNum}]: ${rxErr.message}`);
      }
    }
  }

  return { ok: errors.length === 0, parsed, unknownTokens, errors };
}

function stripQuotedStrings(str) {
  let out = '';
  let inQuote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const prev = i > 0 ? str[i - 1] : '';
    if (inQuote) {
      if (ch === inQuote && prev !== '\\') {
        inQuote = null;
      }
      out += ' ';
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out;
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

function parseStepDepsTokensVerifier(rawStr, bucket) {
  const s = String(rawStr || '').trim();
  if (!s || /^(?:none|nil|null|-)$/i.test(s)) return;
  const tokens = s.split(/[\s,;|]+/).map(t => t.replace(/^\[|\]$/g, '').trim()).filter(Boolean);
  for (const tok of tokens) {
    const m = tok.match(/^(?:STEP_?|S)?(-?\d+)$/i);
    if (m) {
      const n = parseInt(m[1], 10);
      if (!bucket.deps.includes(n)) bucket.deps.push(n);
    } else {
      bucket.invalidDeps.push(tok);
    }
  }
}

function decodePipeAnchorToken(raw) {
  return String(raw ?? '').replace(/\{\{PIPE\}\}/g, '|');
}

function parsePlanStructure(mdText) {
  const lines = String(mdText || '').split(/\r?\n/);
  const steps = new Map();
  let curStep = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const stepM = line.match(/^\[STEP_(\d+)\b([^\]]*)\]/i);
    if (stepM) {
      curStep = Number(stepM[1]);
      if (!steps.has(curStep)) {
        steps.set(curStep, {
          stepNum: curStep,
          header: line,
          deps: [],
          invalidDeps: [],
          ops: [],
          cmds: [],
          hygiene: [],
          sweeps: [],
          postChecks: [],
          verifyCmds: [],
          probes: []
        });
      }
      const depsInlineM = stepM[2].match(/\b(?:DEPS|DEPENDS_ON|DEPENDS)\s*:\s*([^|\]]+)/i);
      if (depsInlineM) {
        parseStepDepsTokensVerifier(depsInlineM[1], steps.get(curStep));
      }
      continue;
    }
    if (!curStep) continue;
    const bucket = steps.get(curStep);

    const depsTagM = line.match(/^\[(?:DEPS|DEPENDS_ON|DEPENDS)_(\d+)\s*:\s*(.+)\]$/i);
    if (depsTagM) {
      const targetStep = Number(depsTagM[1]);
      const targetBucket = steps.get(targetStep) || bucket;
      parseStepDepsTokensVerifier(depsTagM[2], targetBucket);
      continue;
    }

    // Machine v5.0 ISA_OP format: [ISA_OP|seq|S<k>|VERB|file|locator|Lstart-end|SHA:hex|SPEC:...]
    const isaWrapM = line.match(/^(?:[-*+]\s*)?`?\[ISA_OP\|(.+)\]`?$/i);
    if (isaWrapM) {
      const body = isaWrapM[1];
      const specIdx = body.search(/\|SPEC\s*:/i);
      const headStr = specIdx >= 0 ? body.slice(0, specIdx) : body;
      let specText = specIdx >= 0 ? body.slice(specIdx).replace(/^\|SPEC\s*:\s*/i, '').trim() : '';
      const parts = headStr.split('|').map(p => p.trim());
      if (parts.length >= 4) {
        const rawSeq = parts[0];
        const stepMatch = parts[1].match(/^S?(\d+)$/i);
        const verbMatch = parts[2].match(/^(EDIT|WRITE|CREATE|DELETE)$/i);
        const relFile = parts[3].replace(/\\/g, '/').trim();
        if (stepMatch && verbMatch && relFile) {
          const targetStepNum = Number(stepMatch[1]);
          const targetBucket = steps.get(targetStepNum) || bucket;
          const normSeq = rawSeq.replace(/^OP_/i, '').trim();
          const opId = normSeq.includes('.') ? `OP_${normSeq}` : `OP_${targetStepNum}.${normSeq || '1'}`;
          let anchor = null;
          let startLine = null;
          let endLine = null;
          let shaPrefix = null;
          for (let j = 4; j < parts.length; j++) {
            const tok = parts[j];
            if (!tok) continue;
            const lineM = tok.match(/^L(\d+)(?:-L?(\d+))?$/i);
            if (lineM && startLine === null) {
              startLine = Number(lineM[1]);
              endLine = lineM[2] ? Number(lineM[2]) : startLine;
              continue;
            }
            const shaM = tok.match(/^SHA\s*:\s*([a-f0-9]{6,64})$/i);
            if (shaM && shaPrefix === null) {
              shaPrefix = shaM[1].toLowerCase();
              continue;
            }
            if (/^OCCURRENCE\s*[:=]\s*ALL$/i.test(tok)) {
              continue;
            }
            if (j === 4 && anchor === null) {
              const unquoted = tok.replace(/^"([\s\S]*)"$/, '$1').trim();
              anchor = unquoted ? decodePipeAnchorToken(unquoted) : null;
              continue;
            }
            specText = specText ? `${specText} | ${tok}` : tok;
          }
          const rawVerb50 = verbMatch[1].toUpperCase();
          targetBucket.ops.push({
            opId,
            verb: rawVerb50 === 'CREATE' ? 'WRITE' : rawVerb50,
            file: relFile,
            anchor,
            startLine,
            endLine,
            shaPrefix,
            spec: specText,
            occurrenceAll: /\bOCCURRENCE\s*[:=]\s*ALL\b/i.test(line),
            allowLargeRefactor: /\bALLOW_LARGE_REFACTOR\b/i.test(line),
            planLine: i + 1
          });
          continue;
        }
      }
    }

    // Classic v4.1 OP format: [OP_k.m: EDIT|WRITE|CREATE|DELETE file #Lstart-Lend | ANCHOR: "..." | SPEC: ...]
    const opV41 = line.match(/^\[(OP_\d+\.\d+):\s+(EDIT|WRITE|CREATE|DELETE)\s+([^\s\]|]+)(?:\s+#L(\d+)-L(\d+))?(.*)$/i);
    if (opV41) {
      const rest = opV41[6] || '';
      const anchorM = rest.match(/\|\s*ANCHOR:\s*"((?:\\.|[^"])*)"/i);
      const specM = rest.match(/\|\s*SPEC:\s*(.+?)\]$/i);
      const rawVerb41 = opV41[2].toUpperCase();
      bucket.ops.push({
        opId: opV41[1],
        verb: rawVerb41 === 'CREATE' ? 'WRITE' : rawVerb41,
        file: opV41[3].replace(/\\/g, '/'),
        startLine: opV41[4] ? Number(opV41[4]) : null,
        endLine: opV41[5] ? Number(opV41[5]) : null,
        anchor: anchorM ? decodePipeAnchorToken(anchorM[1].replace(/\\"/g, '"')) : null,
        spec: specM ? specM[1] : rest,
        occurrenceAll: /\bOCCURRENCE\s*[:=]\s*ALL\b/i.test(line),
        allowLargeRefactor: /\bALLOW_LARGE_REFACTOR\b/i.test(line),
        planLine: i + 1
      });
      continue;
    }

    // Machine v4.2 pipe format: [OP_k.m|EDIT|file|@sym:fn|L10-25|SHA:8]
    const opV42 = line.match(/^\[(OP_\d+\.\d+)\|(EDIT|WRITE|CREATE|DELETE)\|([^|\]]+)(?:\|([^|\]]*))?(?:\|L(\d+)-(\d+))?(?:\|SHA:([a-f0-9]{6,64}))?.*\]$/i);
    if (opV42) {
      const rawVerb42 = opV42[2].toUpperCase();
      bucket.ops.push({
        opId: opV42[1],
        verb: rawVerb42 === 'CREATE' ? 'WRITE' : rawVerb42,
        file: opV42[3].trim().replace(/\\/g, '/'),
        anchor: opV42[4] ? decodePipeAnchorToken(opV42[4].trim()) : null,
        startLine: opV42[5] ? Number(opV42[5]) : null,
        endLine: opV42[6] ? Number(opV42[6]) : null,
        shaPrefix: opV42[7] ? opV42[7].toLowerCase() : null,
        spec: '',
        occurrenceAll: /\bOCCURRENCE\s*[:=]\s*ALL\b/i.test(line),
        allowLargeRefactor: /\bALLOW_LARGE_REFACTOR\b/i.test(line),
        planLine: i + 1
      });
      continue;
    }

    const cmdM = line.match(/^\[CMD_(\d+(?:\.\d+)?)\s*[:|]\s*(.+)\]$/i);
    if (cmdM) {
      bucket.cmds.push({ cmdId: `CMD_${cmdM[1]}`, cmd: cmdM[2].trim(), planLine: i + 1 });
      continue;
    }

    const hygM = line.match(/^\[HYGIENE_(\d+)\s*:\s*(.+)\]$/i);
    if (hygM) {
      bucket.hygiene.push({ stepNum: Number(hygM[1]), raw: hygM[2].trim(), planLine: i + 1 });
      continue;
    }
    const swpM = line.match(/^\[SWEEP_(\d+)\s*:\s*(.+)\]$/i);
    if (swpM) {
      bucket.sweeps.push({ stepNum: Number(swpM[1]), raw: swpM[2].trim(), planLine: i + 1 });
      continue;
    }
    const pcM = line.match(/^\[POST_CHECK_(\d+)(?:\.\d+)?\s*:\s*(.+)\]$/i);
    if (pcM) {
      bucket.postChecks.push({ stepNum: Number(pcM[1]), raw: pcM[2].trim(), planLine: i + 1 });
      continue;
    }
    const verM = line.match(/^(?:[-*+]\s*)?`?\[VERIFY(?:_(\d+))?\s*:\s*(.+)\]`?$/i);
    if (verM) {
      const targetVerStep = verM[1] ? Number(verM[1]) : curStep;
      const cleaned = verM[2].trim().replace(/^VERIFY_CMD:\s*/i, '').replace(/\s*\|\s*EXPECT:.*$/i, '').trim();
      bucket.verifyCmds.push({ stepNum: targetVerStep, cmd: cleaned, planLine: i + 1 });
      continue;
    }
    const prbM = line.match(/^\[PROBE_(\d+)\s*:\s*(.+)\]$/i);
    if (prbM) {
      bucket.probes.push({ stepNum: Number(prbM[1]), cmd: prbM[2].trim(), planLine: i + 1 });
    }
  }
  return steps;
}

function isLineCoveredBySpans(lineNum, spans) {
  if (!Array.isArray(spans) || spans.length === 0) return false;
  for (const sp of spans) {
    if (sp.start === null || sp.end === null) return true;
    if (lineNum >= sp.start && lineNum <= sp.end) return true;
  }
  return false;
}

function parseHygieneExemptions(mdText) {
  const exemptAll = { bom: false, emdash: false, all: false, files: new Set() };
  const matches = String(mdText || '').matchAll(/\[HYGIENE_EXEMPT\s*:\s*([^\]]+)\]/gi);
  for (const m of matches) {
    const body = String(m[1] || '').trim();
    if (!body) continue;
    const tokens = body.split(/[\s,|;]+/).map(t => t.trim()).filter(Boolean);
    let sawSpecificToken = false;
    for (const tok of tokens) {
      if (/^(?:ALL|\*)$/i.test(tok)) {
        exemptAll.all = true;
        sawSpecificToken = true;
      } else if (/^BOM$/i.test(tok)) {
        exemptAll.bom = true;
        sawSpecificToken = true;
      } else if (/^!?(?:EMDASH|U\+2014)$/i.test(tok)) {
        exemptAll.emdash = true;
        sawSpecificToken = true;
      } else if (/[A-Za-z0-9_.\-\/\\]+\.[A-Za-z0-9]+/.test(tok)) {
        const norm = tok.replace(/^['"`]+|['"`]+$/g, '').replace(/\\/g, '/').toLowerCase();
        exemptAll.files.add(norm);
        exemptAll.files.add(path.basename(norm));
        sawSpecificToken = true;
      }
    }
    if (!sawSpecificToken) {
      exemptAll.all = true;
    }
  }
  return exemptAll;
}

function estimateSymbolEndLine(lines, startIdx) {
  if (!Array.isArray(lines) || startIdx < 0 || startIdx >= lines.length) return startIdx + 1;
  const first = String(lines[startIdx] || '');
  const isPy = /^\s*(?:async\s+)?(?:def|class)\s+/.test(first) && /:\s*(?:#.*)?$/.test(first);
  if (isPy) {
    const baseIndent = (first.match(/^[ \t]*/) || [''])[0].length;
    let endIdx = startIdx;
    for (let i = startIdx + 1; i < Math.min(lines.length, startIdx + 500); i++) {
      const ln = lines[i];
      if (!ln.trim() || /^\s*#/.test(ln)) continue;
      const ind = (ln.match(/^[ \t]*/) || [''])[0].length;
      if (ind <= baseIndent) break;
      endIdx = i;
    }
    return endIdx + 1;
  }
  let depth = 0;
  let parenDepth = 0;
  let sawOpen = false;
  let inBlockComment = false;
  let inQuote = null;
  let inTemplateText = false;
  const templateBraceStack = [];
  let canStartRegex = true;
  let afterDot = false;
  const regexPrecedingWords = /^(?:return|throw|case|delete|void|typeof|yield|await|in|instanceof|new|else|do|of)$/;
  const maxScan = Math.min(lines.length, startIdx + 2500);
  for (let i = startIdx; i < maxScan; i++) {
    const ln = String(lines[i] || '');
    for (let c = 0; c < ln.length; c++) {
      const ch = ln[c];
      const next = c + 1 < ln.length ? ln[c + 1] : '';
      if (inBlockComment) {
        if (ch === '*' && next === '/') { inBlockComment = false; c++; }
        continue;
      }
      if (inQuote) {
        if (ch === '\\') { c++; continue; }
        if (ch === inQuote) {
          inQuote = null;
          canStartRegex = false;
          afterDot = false;
        }
        continue;
      }
      if (inTemplateText) {
        if (ch === '\\') { c++; continue; }
        if (ch === '`') {
          inTemplateText = false;
          canStartRegex = false;
          afterDot = false;
          continue;
        }
        if (ch === '$' && next === '{') {
          inTemplateText = false;
          templateBraceStack.push(0);
          canStartRegex = true;
          afterDot = false;
          c++;
          continue;
        }
        continue;
      }
      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') { inBlockComment = true; c++; continue; }
      if (ch === '/' && canStartRegex) {
        c++;
        let inCharClass = false;
        while (c < ln.length) {
          const rch = ln[c];
          if (rch === '\\') { c += 2; continue; }
          if (!inCharClass && rch === '[') { inCharClass = true; c++; continue; }
          if (inCharClass && rch === ']') { inCharClass = false; c++; continue; }
          if (!inCharClass && rch === '/') break;
          c++;
        }
        while (c + 1 < ln.length && /[a-z]/i.test(ln[c + 1])) c++;
        canStartRegex = false;
        afterDot = false;
        continue;
      }
      if (ch === '"' || ch === "'") { inQuote = ch; afterDot = false; continue; }
      if (ch === '`') { inTemplateText = true; afterDot = false; continue; }
      if (ch === ' ' || ch === '\t') continue;
      if (ch === '.') {
        afterDot = true;
        canStartRegex = false;
        continue;
      }
      if (/[A-Za-z0-9_$]/.test(ch)) {
        let endW = c + 1;
        while (endW < ln.length && /[A-Za-z0-9_$]/.test(ln[endW])) endW++;
        const word = ln.slice(c, endW);
        canStartRegex = !afterDot && regexPrecedingWords.test(word);
        afterDot = false;
        c = endW - 1;
        continue;
      }
      afterDot = false;
      if ((ch === '+' || ch === '-') && next === ch) {
        c++;
        canStartRegex = false;
        continue;
      }
      if (ch === '(') {
        if (!sawOpen && templateBraceStack.length === 0) parenDepth++;
        canStartRegex = true;
        continue;
      }
      if (ch === ')') {
        if (!sawOpen && templateBraceStack.length === 0 && parenDepth > 0) parenDepth--;
        canStartRegex = false;
        continue;
      }
      if (ch === ']') {
        canStartRegex = false;
        continue;
      }
      if (ch === '{') {
        if (templateBraceStack.length > 0) {
          templateBraceStack[templateBraceStack.length - 1]++;
        } else if (sawOpen || parenDepth === 0) {
          depth++;
          sawOpen = true;
        }
        canStartRegex = true;
        continue;
      }
      if (ch === '}') {
        if (templateBraceStack.length > 0) {
          const topIdx = templateBraceStack.length - 1;
          if (templateBraceStack[topIdx] > 0) {
            templateBraceStack[topIdx]--;
            canStartRegex = true;
          } else {
            templateBraceStack.pop();
            inTemplateText = true;
            canStartRegex = false;
          }
          continue;
        }
        if (!sawOpen && parenDepth > 0) {
          canStartRegex = true;
          continue;
        }
        depth--;
        if (sawOpen && depth <= 0) return i + 1;
        canStartRegex = true;
        continue;
      }
      canStartRegex = true;
    }
    if (inQuote) {
      let bsCount = 0;
      for (let k = ln.length - 1; k >= 0 && ln[k] === '\\'; k--) bsCount++;
      if (bsCount % 2 === 0) inQuote = null;
    }
  }
  return Math.min(lines.length, startIdx + 15);
}

function checkTargetFileHygienePreflight(mdText, workspaceRoot = '') {
  const issues = [];
  if (!workspaceRoot) return { ok: true, issues };
  const steps = parsePlanStructure(mdText);
  const exemptions = parseHygieneExemptions(mdText);
  const defaultHygieneExtRx = /\.(?:js|mjs|cjs|ts|cs|py|json|md)$/i;

  // Track files explicitly configured with BOM=1 anywhere in the plan so implicit BOM=0 does not contradict BOM=1
  const bom1DeclaredFiles = new Set();
  for (const [stepNum, bucket] of steps.entries()) {
    const stepOpTargets = bucket.ops.filter(op => op.verb !== 'DELETE').map(op => op.file);
    for (const h of bucket.hygiene) {
      const check = validateHygieneDirectiveStrict(h.raw, stepNum);
      if (!check.ok || check.parsed.bom !== 1) continue;
      const targets = check.parsed.file ? [check.parsed.file] : stepOpTargets;
      for (const t of targets) bom1DeclaredFiles.add(String(t || '').replace(/\\/g, '/').toLowerCase());
    }
  }

  const seenIssues = new Set();
  const pushIssue = (msg) => {
    if (!seenIssues.has(msg)) {
      seenIssues.add(msg);
      issues.push(msg);
    }
  };

  for (const [stepNum, bucket] of steps.entries()) {
    const opsByFile = new Map();
    const nonDeleteFiles = [];
    const seenFilesInStep = new Set();
    for (const op of bucket.ops) {
      if (op.verb === 'DELETE') continue;
      const list = opsByFile.get(op.file) || [];
      list.push(op);
      opsByFile.set(op.file, list);
      if (!seenFilesInStep.has(op.file)) {
        seenFilesInStep.add(op.file);
        nonDeleteFiles.push(op.file);
      }
    }

    const inspectFileRule = (relFile, rule) => {
      const normRelLower = String(relFile || '').replace(/\\/g, '/').toLowerCase();
      if (exemptions.all || exemptions.files.has(normRelLower) || exemptions.files.has(path.basename(normRelLower))) {
        return;
      }
      const absFile = path.isAbsolute(relFile) ? relFile : path.resolve(workspaceRoot, relFile);
      if (!fs.existsSync(absFile)) return;
      let buf;
      try {
        buf = fs.readFileSync(absFile);
      } catch (_) {
        return;
      }
      const hasBom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
      const txt = buf.toString('utf8');
      const hasCrlf = /\r\n/.test(txt);
      const lines = txt.replace(/^\uFEFF/, '').split(/\r?\n/);

      // Resolve planned spans: WRITE/CREATE grant whole-file coverage; EDIT ops without explicit lines
      // resolve their anchor to a narrow span instead of whole-file null coverage.
      const fileOps = opsByFile.get(relFile) || [];
      const spans = [];
      for (const op of fileOps) {
        if (op.verb === 'WRITE' || op.verb === 'CREATE') {
          spans.push({ start: null, end: null, wholeFile: true });
        } else if (op.startLine !== null && op.endLine !== null) {
          spans.push({ start: op.startLine, end: op.endLine });
        } else if (op.anchor) {
          const symM = String(op.anchor).trim().match(/^@sym:([A-Za-z0-9_$]+)$/);
          if (symM) {
            const symLines = findSymbolLineInFile(lines, symM[1]);
            for (const ln of symLines) {
              spans.push({ start: ln, end: estimateSymbolEndLine(lines, ln - 1) });
            }
          } else {
            const foundIdx = lines.findIndex(l => l.includes(op.anchor));
            if (foundIdx >= 0) {
              spans.push({ start: foundIdx + 1, end: foundIdx + 1 });
            }
          }
        }
      }

      if (rule.bom === 0 && !exemptions.bom && hasBom && !isLineCoveredBySpans(1, spans)) {
        pushIssue(`PREFLIGHT_HYGIENE [Step ${stepNum} | ${relFile}]: Pre-existing UTF-8 BOM outside planned spans.`);
      }
      if (rule.eol === 'LF' && hasCrlf) {
        const coversWhole = spans.some(sp => sp.wholeFile === true || (sp.start === 1 && sp.end >= lines.length));
        if (!coversWhole) {
          pushIssue(`PREFLIGHT_HYGIENE [Step ${stepNum} | ${relFile}]: Pre-existing CRLF line endings outside planned spans.`);
        }
      }
      if (rule.noEmdash && !exemptions.emdash) {
        const uncoveredEm = [];
        for (let li = 0; li < lines.length; li++) {
          if (lines[li].includes('\u2014') && !isLineCoveredBySpans(li + 1, spans)) {
            uncoveredEm.push(li + 1);
          }
        }
        if (uncoveredEm.length > 0) {
          pushIssue(`PREFLIGHT_HYGIENE [Step ${stepNum} | ${relFile}]: Pre-existing U+2014 em-dash(es) outside planned spans at line(s) ${uncoveredEm.slice(0, 8).join(', ')}.`);
        }
      }
      if (rule.noNonAscii) {
        const uncoveredNonAscii = [];
        for (let li = 0; li < lines.length; li++) {
          if (/[^\x00-\x7F]/.test(lines[li]) && !isLineCoveredBySpans(li + 1, spans)) {
            uncoveredNonAscii.push(li + 1);
          }
        }
        if (uncoveredNonAscii.length > 0) {
          pushIssue(`PREFLIGHT_HYGIENE [Step ${stepNum} | ${relFile}]: Pre-existing non-ASCII char(s) outside planned spans at line(s) ${uncoveredNonAscii.slice(0, 8).join(', ')}.`);
        }
      }
    };

    const explicitRuleFiles = new Set();
    for (const h of bucket.hygiene) {
      const check = validateHygieneDirectiveStrict(h.raw, stepNum);
      if (!check.ok) continue;
      const rule = check.parsed;
      const targetFiles = rule.file ? [rule.file] : Array.from(opsByFile.keys());
      for (const relFile of targetFiles) {
        explicitRuleFiles.add(relFile);
        inspectFileRule(relFile, rule);
      }
    }

    // Full-file !BOM & !EMDASH preflight for all non-deleted [OP] code/doc targets even when [HYGIENE_k] is omitted
    for (const relFile of nonDeleteFiles) {
      if (!defaultHygieneExtRx.test(relFile)) continue;
      if (explicitRuleFiles.has(relFile)) continue;
      const isBom1 = bom1DeclaredFiles.has(String(relFile || '').replace(/\\/g, '/').toLowerCase());
      inspectFileRule(relFile, {
        stepNum,
        file: relFile,
        bom: isBom1 ? 1 : 0,
        eol: null,
        noEmdash: true,
        noNonAscii: false
      });
    }
  }

  return { ok: issues.length === 0, issues };
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findSymbolLineInFile(fileLines, symbolName) {
  const esc = escapeRegExp(symbolName);
  const patterns = [
    new RegExp(`^\\s*(?:export\\s+)?(?:async\\s+)?function\\s+${esc}\\b`),
    new RegExp(`^\\s*(?:export\\s+)?(?:const|let|var)\\s+${esc}\\s*=`),
    new RegExp(`^\\s*(?:export\\s+)?class\\s+${esc}\\b`),
    new RegExp(`^\\s*(?:async\\s+)?def\\s+${esc}\\b`),
    new RegExp(`^\\s*(?:public|private|protected|internal|static|async|virtual|override|\\s)*\\b${esc}\\s*\\([^)]*\\)\\s*(?:\\{|:)`),
    new RegExp(`\\b${esc}\\s*:\\s*(?:async\\s+)?function\\b`)
  ];
  const matches = [];
  for (let i = 0; i < fileLines.length; i++) {
    const ln = fileLines[i];
    if (patterns.some(rx => rx.test(ln))) {
      matches.push(i + 1);
    }
  }
  return matches;
}

function verifyOpSpanCoverage(mdText, workspaceRoot = '') {
  const issues = [];
  let checkedOps = 0;
  const steps = parsePlanStructure(mdText);
  if (!workspaceRoot) {
    for (const bucket of steps.values()) checkedOps += bucket.ops.length;
    return { ok: true, issues, checkedOps };
  }

  const createdFiles = new Set();

  for (const [stepNum, bucket] of steps.entries()) {
    for (const op of bucket.ops) {
      checkedOps++;
      if (op.verb === 'WRITE') {
        createdFiles.add(op.file);
        continue;
      }
      if (op.verb === 'DELETE') {
        if (createdFiles.has(op.file)) {
          createdFiles.delete(op.file);
          continue;
        }
        const absDel = path.isAbsolute(op.file) ? op.file : path.resolve(workspaceRoot, op.file);
        if (!fs.existsSync(absDel)) {
          issues.push(`${op.opId}: DELETE target file does not exist on disk: ${op.file}`);
        }
        continue;
      }
      if (op.verb !== 'EDIT') continue;

      if (op.startLine !== null && op.endLine !== null) {
        const span = op.endLine - op.startLine + 1;
        if (span <= 0) {
          issues.push(`${op.opId}: Invalid line range #L${op.startLine}-L${op.endLine}.`);
        } else if (span > pgState.PATCH_SLICE_MAX_LINES && !op.allowLargeRefactor) {
          issues.push(`${op.opId}: Span ${span} lines exceeds max ${pgState.PATCH_SLICE_MAX_LINES} lines.`);
        }
      }

      if (createdFiles.has(op.file)) continue;
      const absFile = path.isAbsolute(op.file) ? op.file : path.resolve(workspaceRoot, op.file);
      if (!fs.existsSync(absFile)) {
        issues.push(`${op.opId}: Target file does not exist on disk: ${op.file}`);
        continue;
      }

      const fileLines = fs.readFileSync(absFile, 'utf8').split(/\r?\n/);
      if (op.endLine !== null && op.endLine > fileLines.length) {
        issues.push(`${op.opId}: Declared end line L${op.endLine} exceeds file length ${fileLines.length} (${op.file}).`);
      }

      if (!op.anchor) {
        if (!op.allowLargeRefactor) {
          issues.push(`${op.opId}: Anchorless EDIT op on existing file ${op.file} requires ANCHOR or ALLOW_LARGE_REFACTOR.`);
        }
      } else if (op.startLine !== null && op.endLine !== null) {
        const winStart = Math.max(1, op.startLine - 15);
        const winEnd = Math.min(fileLines.length, op.endLine + 15);
        const symM = op.anchor.match(/^@sym:([A-Za-z0-9_$]+)$/);

        if (symM) {
          const symName = symM[1];
          const symLines = findSymbolLineInFile(fileLines, symName);
          const inRange = symLines.some(ln => {
            if (ln >= winStart && ln <= winEnd) return true;
            const symEnd = estimateSymbolEndLine(fileLines, ln - 1);
            return op.startLine >= ln && op.startLine <= symEnd + 15;
          });
          if (!inRange) {
            issues.push(`${op.opId}: Symbol anchor "@sym:${symName}" not found within #L${op.startLine}-L${op.endLine} (+/-15L) of ${op.file}${symLines.length ? ` (found at L${symLines.join(',L')})` : ' (not found)'}.`);
          }
        } else {
          const countLiteralOccurrences = (haystack, needle) => {
            if (!needle) return 0;
            let count = 0;
            let pos = 0;
            while ((pos = haystack.indexOf(needle, pos)) !== -1) {
              count++;
              pos += Math.max(1, needle.length);
            }
            return count;
          };
          const sliceText = fileLines.slice(winStart - 1, winEnd).join('\n');
          const occCount = countLiteralOccurrences(sliceText, op.anchor);
          if (occCount === 0) {
            const foundIdx = fileLines.findIndex(l => l.includes(op.anchor));
            issues.push(`${op.opId}: Anchor not found within #L${op.startLine}-L${op.endLine} (+/-15L) of ${op.file} (found at ${foundIdx >= 0 ? 'L' + (foundIdx + 1) : 'NONE'}).`);
          } else if (occCount > 1 && !op.occurrenceAll) {
            issues.push(`${op.opId}: Ambiguous anchor "${op.anchor.slice(0, 60)}" matched ${occCount} times within #L${op.startLine}-L${op.endLine} (+/-15L) of ${op.file}; narrow the anchor/span or add OCCURRENCE: ALL.`);
          }
        }
      } else {
        const symM = op.anchor.match(/^@sym:([A-Za-z0-9_$]+)$/);
        if (symM) {
          const symName = symM[1];
          const symLines = findSymbolLineInFile(fileLines, symName);
          if (symLines.length === 0) {
            issues.push(`${op.opId}: Symbol anchor "@sym:${symName}" not found in ${op.file}.`);
          }
        } else {
          const fullText = fileLines.join('\n');
          let occCount = 0;
          let scanPos = 0;
          while ((scanPos = fullText.indexOf(op.anchor, scanPos)) !== -1) {
            occCount++;
            scanPos += Math.max(1, op.anchor.length);
          }
          if (occCount === 0) {
            issues.push(`${op.opId}: Anchor not found in ${op.file}.`);
          } else if (occCount > 1 && !op.occurrenceAll) {
            issues.push(`${op.opId}: Ambiguous anchor "${op.anchor.slice(0, 60)}" matched ${occCount} times in ${op.file}; narrow the anchor, add #Lstart-Lend, or add OCCURRENCE: ALL.`);
          }
        }
      }

      // Flag explicit parenthetical/text line references in SPEC that fall outside the OP span
      if (op.spec && op.startLine !== null && op.endLine !== null) {
        const refRx = /(?:\(\s*lines?\s+(\d+)(?:\s*-\s*(\d+))?\s*\)|\bat\s+lines?\s+(\d+)(?:\s*-\s*(\d+))?)/gi;
        let rm;
        while ((rm = refRx.exec(op.spec)) !== null) {
          const rStart = Number(rm[1] || rm[3]);
          const rEnd = Number(rm[2] || rm[4] || rStart);
          if (rStart < op.startLine || rEnd > op.endLine) {
            issues.push(`${op.opId}: SPEC references line(s) ${rStart}${rEnd !== rStart ? '-' + rEnd : ''} outside declared span #L${op.startLine}-L${op.endLine} (${op.file}).`);
          }
        }
      }
    }
  }

  return { ok: issues.length === 0, issues, checkedOps };
}

function consumeDoubleQuotedBackslashes(str, startIdx) {
  let bsCount = 0;
  while (startIdx + bsCount < str.length && str[startIdx + bsCount] === '\\') {
    bsCount++;
  }
  const nextCh = str[startIdx + bsCount];
  if (nextCh === '"') {
    const outSlashes = '\\'.repeat(Math.floor(bsCount / 2));
    if (bsCount % 2 === 1) {
      return { text: outSlashes + '"', nextIdx: startIdx + bsCount, closeQuote: false };
    }
    return { text: outSlashes, nextIdx: startIdx + bsCount, closeQuote: true };
  }
  return { text: '\\'.repeat(bsCount), nextIdx: startIdx + bsCount - 1, closeQuote: false };
}

function hasUnsafeSubstOutsideSingleQuotes(raw) {
  let inQuote = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inQuote === "'") {
      if (ch === "'") inQuote = null;
      continue;
    }
    if (inQuote === '"') {
      if (ch === '\\') {
        const consumed = consumeDoubleQuotedBackslashes(raw, i);
        i = consumed.nextIdx;
        if (consumed.closeQuote) inQuote = null;
        continue;
      }
      if (ch === '`' || (ch === '$' && raw[i + 1] === '(')) return true;
      if (ch === '"') inQuote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch;
      continue;
    }
    if (ch === '`' || (ch === '$' && raw[i + 1] === '(')) return true;
  }
  return false;
}

function extractUnquotedProbeText(raw) {
  let out = '';
  let inQuote = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inQuote === "'") {
      if (ch === "'") inQuote = null;
      out += ' ';
      continue;
    }
    if (inQuote === '"') {
      if (ch === '\\') {
        const consumed = consumeDoubleQuotedBackslashes(raw, i);
        i = consumed.nextIdx;
        if (consumed.closeQuote) inQuote = null;
        out += ' ';
        continue;
      }
      if (ch === '"') inQuote = null;
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch;
      out += ' ';
      continue;
    }
    out += ch;
  }
  return { unquoted: out, unclosedQuote: inQuote !== null };
}

function splitUnquotedAnd(str) {
  const parts = [];
  let cur = '';
  let inQuote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inQuote === "'") {
      cur += ch;
      if (ch === "'") inQuote = null;
      continue;
    }
    if (inQuote === '"') {
      if (ch === '\\') {
        const consumed = consumeDoubleQuotedBackslashes(str, i);
        cur += str.slice(i, consumed.nextIdx + 1);
        i = consumed.nextIdx;
        if (consumed.closeQuote) inQuote = null;
        continue;
      }
      cur += ch;
      if (ch === '"') inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      cur += ch;
      continue;
    }
    if (ch === '&' && str[i + 1] === '&') {
      parts.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    cur += ch;
  }
  if (cur.trim() || parts.length > 0) parts.push(cur.trim());
  return parts;
}

function tokenizeProbeArgs(seg) {
  const tokens = [];
  let cur = '';
  let inQuote = null;
  let hasToken = false;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (inQuote === "'") {
      if (ch === "'") {
        inQuote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (inQuote === '"') {
      if (ch === '\\') {
        const consumed = consumeDoubleQuotedBackslashes(seg, i);
        cur += consumed.text;
        i = consumed.nextIdx;
        if (consumed.closeQuote) inQuote = null;
        continue;
      }
      if (ch === '"') {
        inQuote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      inQuote = ch;
      hasToken = true;
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (inQuote !== null) {
    return { ok: false, error: 'Unclosed quote in probe command.' };
  }
  if (hasToken) tokens.push(cur);
  return { ok: true, tokens };
}

const MUTATING_PROBE_PATTERN = /^(?:rm|del|erase|rmdir|rd|mv|move|cp|copy|touch|mkdir|chmod|chown|svn\s+(?:revert|commit|delete|rm|mv|add|propset|propdel|update|up|switch|merge)|git\s+(?:reset|checkout|restore|clean|commit|push|pull|merge|rebase|stash|rm|mv|add)|npm\s+(?:install|i|ci|uninstall|update|run|exec)|npx|yarn|pnpm)\b/i;

function validateParsedProbeSegment(bin, args, seg, stepNum) {
  if (!bin || /[\\/]/.test(bin)) {
    return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Probe command must start with an allowlisted bare read-only executable (node, python, git, svn, rg, fd): ${seg}`;
  }
  if (/^(?:pwsh|powershell)(?:\.exe)?$/i.test(bin)) {
    return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Inline eval/shell command is disallowed in read-only [PROBE_${stepNum}]: ${seg}`;
  }
  if (/^node(?:\.exe)?$/i.test(bin)) {
    if (args.some(a => /^(?:--(?:eval|print)(?:=|$)|-[A-Za-z]*[ep])/i.test(a))) {
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Inline eval/shell command is disallowed in read-only [PROBE_${stepNum}]: ${seg}`;
    }
    if (args.some(a => /^(?:--require(?:=|$)|--import(?:=|$)|--loader(?:=|$)|--experimental-loader(?:=|$)|-[A-Za-z]*r)/i.test(a))) {
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Node preload/loader flags (-r/--require/--import/--loader/--experimental-loader) are disallowed in [PROBE_${stepNum}].`;
    }
    if (args.length < 2 || (args[0] !== '--check' && args[0] !== '-c')) {
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Probe command must start with an allowlisted read-only prefix (node --check/-c, python -m py_compile, git status/diff, svn status/diff, rg, fd): ${seg}`;
    }
    if (args.slice(1).some(a => !a || a.startsWith('-'))) {
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Extra Node flags or empty file arguments are disallowed in read-only [PROBE_${stepNum}]: ${seg}`;
    }
    return null;
  }
  if (/^python(?:\d+(?:\.\d+)?)?(?:\.exe)?$/i.test(bin)) {
    if (args.some(a => /^(?:--command(?:=|$)|-[A-Za-z]*c)/i.test(a))) {
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Inline eval/shell command is disallowed in read-only [PROBE_${stepNum}]: ${seg}`;
    }
    if (args.length < 3 || args[0] !== '-m' || args[1] !== 'py_compile') {
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Probe command must start with an allowlisted read-only prefix (node --check/-c, python -m py_compile, git status/diff, svn status/diff, rg, fd): ${seg}`;
    }
    if (args.slice(2).some(a => !a || a.startsWith('-'))) {
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Extra Python flags or empty file arguments are disallowed in read-only [PROBE_${stepNum}]: ${seg}`;
    }
    return null;
  }
  if (/^git(?:\.exe)?$/i.test(bin)) {
    const sub = String(args[0] || '').toLowerCase();
    if (sub !== 'status' && sub !== 'diff') {
      if (MUTATING_PROBE_PATTERN.test(`${bin} ${args[0] || ''}`.trim())) {
        return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Mutating command is disallowed in read-only [PROBE_${stepNum}]: ${seg}`;
      }
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Probe command must start with an allowlisted read-only prefix (node --check/-c, python -m py_compile, git status/diff, svn status/diff, rg, fd): ${seg}`;
    }
    if (args.slice(1).some(a => /^--output(?:=|$)/i.test(a))) {
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: git diff --output is disallowed in [PROBE_${stepNum}].`;
    }
    if (args.slice(1).some(a => /^(?:--ext-diff|--exec-path(?:=|$)|--config-env(?:=|$)|--upload-pack(?:=|$)|--receive-pack(?:=|$)|-c)$/i.test(a))) {
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Disallowed git execution/config flag in read-only [PROBE_${stepNum}]: ${seg}`;
    }
    return null;
  }
  if (/^svn(?:\.exe)?$/i.test(bin)) {
    const sub = String(args[0] || '').toLowerCase();
    if (sub !== 'status' && sub !== 'diff') {
      if (MUTATING_PROBE_PATTERN.test(`${bin} ${args[0] || ''}`.trim())) {
        return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Mutating command is disallowed in read-only [PROBE_${stepNum}]: ${seg}`;
      }
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Probe command must start with an allowlisted read-only prefix (node --check/-c, python -m py_compile, git status/diff, svn status/diff, rg, fd): ${seg}`;
    }
    if (args.slice(1).some(a => /^(?:--diff-cmd|--invoke-diff-cmd|--editor-cmd|--merge-cmd|--config-option)(?:=|$)/i.test(a))) {
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Disallowed svn external command flag in read-only [PROBE_${stepNum}]: ${seg}`;
    }
    return null;
  }
  if (/^rg(?:\.exe)?$/i.test(bin)) {
    if (args.some(a => /^(?:--pre|--pre-glob)(?:=|$)/i.test(a))) {
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: rg --pre preprocessor execution is disallowed in [PROBE_${stepNum}].`;
    }
    return null;
  }
  if (/^fd(?:\.exe)?$/i.test(bin)) {
    if (args.some(a => /^(?:--exec(?:=|$)|--exec-batch(?:=|$)|-[A-Za-z]*[xX])/.test(a))) {
      return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: fd command execution flags (-x/-X/--exec) are disallowed in [PROBE_${stepNum}].`;
    }
    return null;
  }
  if (MUTATING_PROBE_PATTERN.test(`${bin} ${args[0] || ''}`.trim())) {
    return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Mutating command is disallowed in read-only [PROBE_${stepNum}]: ${seg}`;
  }
  return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Probe command must start with an allowlisted read-only prefix (node --check/-c, python -m py_compile, git status/diff, svn status/diff, rg, fd): ${seg}`;
}

function validateProbeReadOnly(cmd, stepNum = 1) {
  const raw = String(cmd || '').trim();
  const errors = [];
  if (!raw) return { ok: true, errors, parsedSegments: [] };

  if (/[\r\n]/.test(raw) || hasUnsafeSubstOutsideSingleQuotes(raw)) {
    errors.push(`BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Subshell substitution or multiline command is disallowed in [PROBE_${stepNum}].`);
    return { ok: false, errors, parsedSegments: [] };
  }
  const { unquoted, unclosedQuote } = extractUnquotedProbeText(raw);
  if (unclosedQuote) {
    errors.push(`BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Unclosed quote is disallowed in [PROBE_${stepNum}].`);
    return { ok: false, errors, parsedSegments: [] };
  }
  if (/[;|<>]/.test(unquoted) || /(?:^|[^&])&(?:[^&]|$)/.test(unquoted)) {
    errors.push(`BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Shell chaining, piping, or redirection is disallowed in [PROBE_${stepNum}].`);
    return { ok: false, errors, parsedSegments: [] };
  }

  const segments = splitUnquotedAnd(raw);
  const parsedSegments = [];
  for (const seg of segments) {
    if (!seg) {
      errors.push(`BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Empty subcommand in [PROBE_${stepNum}].`);
      continue;
    }
    const tokRes = tokenizeProbeArgs(seg);
    if (!tokRes.ok) {
      errors.push(`BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: ${tokRes.error}`);
      continue;
    }
    const tokens = tokRes.tokens;
    if (tokens.length === 0) {
      errors.push(`BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Empty subcommand in [PROBE_${stepNum}].`);
      continue;
    }
    const bin = tokens[0];
    const args = tokens.slice(1);
    const segErr = validateParsedProbeSegment(bin, args, seg, stepNum);
    if (segErr) {
      errors.push(segErr);
      continue;
    }
    parsedSegments.push({ bin, args, raw: seg });
  }

  return { ok: errors.length === 0, errors, parsedSegments };
}

function probeBaselineVerifyCommands(mdText, workspaceRoot = '', opts = {}) {
  const steps = parsePlanStructure(mdText);
  const timeoutMs = Math.max(5000, Math.min(120000, Number(opts.timeoutMs) || 30000));
  const results = [];
  let allOk = true;

  for (const [stepNum, bucket] of steps.entries()) {
    for (const prb of bucket.probes) {
      const ro = validateProbeReadOnly(prb.cmd, stepNum);
      if (!ro.ok) {
        allOk = false;
        results.push({ stepNum, cmd: prb.cmd, ok: false, error: ro.errors.join('; ') });
        continue;
      }
      const safe = validateVerifyCmdSafe(prb.cmd, stepNum);
      if (!safe.ok) {
        allOk = false;
        results.push({ stepNum, cmd: prb.cmd, ok: false, error: safe.errors.join('; ') });
        continue;
      }
      let execError = null;
      for (const seg of ro.parsedSegments) {
        const exe = /^node(?:\.exe)?$/i.test(seg.bin) ? process.execPath : seg.bin;
        try {
          execFileSync(exe, seg.args, {
            cwd: workspaceRoot || process.cwd(),
            encoding: 'utf8',
            timeout: timeoutMs,
            stdio: ['ignore', 'pipe', 'pipe'],
            shell: false,
            windowsHide: true
          });
        } catch (err) {
          execError = err;
          break;
        }
      }
      if (!execError) {
        results.push({ stepNum, cmd: prb.cmd, ok: true });
      } else {
        allOk = false;
        const msg = (execError && (execError.stderr || execError.stdout || execError.message)) ? String(execError.stderr || execError.stdout || execError.message).trim().slice(0, 240) : 'Probe command failed';
        results.push({ stepNum, cmd: prb.cmd, ok: false, error: msg });
      }
    }
  }

  return { ok: allOk, results };
}

function detectStrictAutoCcplanMode(workspaceRoot = '', opts = {}) {
  if (opts && opts.strictMode === true) return true;
  if (opts && opts.strictMode === false) return false;
  if (process.env.PLANNING_GUARD_STRICT_CCPLAN === '1') return true;
  if (process.env.PLANNING_GUARD_STRICT_CCPLAN === '0') return false;
  if (!workspaceRoot) return false;

  const normPath = (p) => {
    const resolved = path.resolve(String(p || ''));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const realPathSafe = (p) => {
    try {
      return normPath(fs.realpathSync(p));
    } catch (_) {
      return normPath(p);
    }
  };
  const isInsideDir = (child, parent) => {
    if (!child || !parent) return false;
    return child === parent || child.startsWith(parent + path.sep);
  };

  const tmpNorm = normPath(os.tmpdir());
  const tmpReal = realPathSafe(os.tmpdir());
  const wsNorm = normPath(workspaceRoot);
  const wsReal = realPathSafe(workspaceRoot);
  if (isInsideDir(wsNorm, tmpNorm) || isInsideDir(wsReal, tmpReal)) {
    return false;
  }

  let cur = path.resolve(String(workspaceRoot));
  for (let depth = 0; depth < 32; depth++) {
    try {
      if (fs.existsSync(path.join(cur, '.svn')) || fs.existsSync(path.join(cur, '.git'))) {
        return true;
      }
    } catch (_) {
      return false;
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return false;
}

function stripReplaceBlocksForScan(mdText) {
  return String(mdText || '').replace(/<<<REPLACE\r?\n[\s\S]*?\r?\nREPLACE>>>/g, '');
}

function collectActiveExemptions(mdText) {
  const cleaned = stripReplaceBlocksForScan(mdText);
  const rx = /\[(SMOKE_EXEMPT|TEST_EXEMPT|MIRROR_EXEMPT|ASSERT_REDUCTION_EXEMPT|CALLERS_EXEMPT|CMD_FIREWALL_EXEMPT|MANIFEST_PARITY_EXEMPT)(?:\s*:\s*([^\]]*))?\]/gi;
  const list = [];
  const seen = new Set();
  const tags = new Set();
  let m;
  while ((m = rx.exec(cleaned)) !== null) {
    const tag = String(m[1] || '').toUpperCase();
    const reason = String(m[2] || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const label = reason ? `${tag}: ${reason}` : tag;
    tags.add(tag);
    if (!seen.has(label)) {
      seen.add(label);
      list.push(label);
    }
  }
  return { list, tags };
}

function isTestFilePath(relFile) {
  const norm = String(relFile || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm) return false;
  return /(?:^|\/)(?:tests?|__tests__|spec|specs)\//i.test(norm)
    || /(?:^|\/)(?:verify[^/]*|test[^/]*|[^/]*\.(?:test|spec)|[^/]*_test|[^/]*Tests?)\.[a-z0-9]+$/i.test(norm);
}

function extractReplaceBlocksAndOps(mdText) {
  const lines = String(mdText || '').split(/\r?\n/);
  const editOps = [];
  const replaceBlocks = [];
  let curStep = 0;
  let activeFile = null;
  let activeOp = null;
  let inReplace = false;
  let replaceLines = [];

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (inReplace) {
      if (/^REPLACE>>>$/.test(trimmed)) {
        inReplace = false;
        const sepIdx = replaceLines.findIndex(l => l.trim() === '===');
        const isDual = sepIdx >= 0;
        const target = isDual ? replaceLines.slice(0, sepIdx).join('\n') : '';
        const replacement = isDual ? replaceLines.slice(sepIdx + 1).join('\n') : replaceLines.join('\n');
        if (activeOp) activeOp.hasReplace = true;
        replaceBlocks.push({
          stepNum: curStep,
          file: activeFile,
          target,
          replacement,
          isDual
        });
        replaceLines = [];
      } else {
        replaceLines.push(rawLine);
      }
      continue;
    }

    if (/^<<<REPLACE$/.test(trimmed)) {
      inReplace = true;
      replaceLines = [];
      continue;
    }

    const stepM = trimmed.match(/^\[STEP_(\d+)\b/i);
    if (stepM) {
      curStep = Number(stepM[1]);
      activeFile = null;
      activeOp = null;
      continue;
    }
    if (!curStep) continue;

    let verb = null;
    let relFile = null;
    let opId = null;

    const isaM = trimmed.match(/^(?:[-*+]\s*)?`?\[ISA_OP\|([^|\]]+)\|S?(\d+)\|(EDIT|WRITE|CREATE|DELETE)\|([^|\]]+)/i);
    const v41M = !isaM && trimmed.match(/^\[(OP_\d+\.\d+):\s+(EDIT|WRITE|CREATE|DELETE)\s+([^\s\]|]+)/i);
    const v42M = !isaM && !v41M && trimmed.match(/^\[(OP_\d+\.\d+)\|(EDIT|WRITE|CREATE|DELETE)\|([^|\]]+)/i);

    if (isaM) {
      const seq = isaM[1].replace(/^OP_/i, '').trim();
      const sNum = Number(isaM[2]) || curStep;
      opId = seq.includes('.') ? `OP_${seq}` : `OP_${sNum}.${seq || '1'}`;
      verb = isaM[3].toUpperCase();
      relFile = isaM[4].trim().replace(/\\/g, '/');
    } else if (v41M) {
      opId = v41M[1];
      verb = v41M[2].toUpperCase();
      relFile = v41M[3].trim().replace(/\\/g, '/');
    } else if (v42M) {
      opId = v42M[1];
      verb = v42M[2].toUpperCase();
      relFile = v42M[3].trim().replace(/\\/g, '/');
    } else {
      const fileDirM = trimmed.match(/^FILE:\s*`?([^\s|\]`]+)`?/i);
      if (fileDirM) {
        activeFile = fileDirM[1].trim().replace(/\\/g, '/');
        activeOp = null;
      }
    }

    if (verb && relFile) {
      activeFile = relFile;
      if (verb === 'EDIT') {
        activeOp = { stepNum: curStep, opId, verb, file: relFile, hasReplace: false };
        editOps.push(activeOp);
      } else {
        activeOp = null;
      }
    }
  }

  return { editOps, replaceBlocks };
}

function countJsParamArity(paramStr) {
  const s = String(paramStr || '').trim();
  if (!s) return 0;
  let count = 1;
  let depthParen = 0;
  let depthBrace = 0;
  let depthBracket = 0;
  let inQuote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuote) {
      if (ch === '\\') { i++; continue; }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inQuote = ch; continue; }
    if (ch === '(') depthParen++;
    else if (ch === ')' && depthParen > 0) depthParen--;
    else if (ch === '{') depthBrace++;
    else if (ch === '}' && depthBrace > 0) depthBrace--;
    else if (ch === '[') depthBracket++;
    else if (ch === ']' && depthBracket > 0) depthBracket--;
    else if (ch === ',' && depthParen === 0 && depthBrace === 0 && depthBracket === 0) {
      count++;
    }
  }
  return count;
}

function extractNamedJsFunctionArities(snippet) {
  const map = new Map();
  const src = String(snippet || '');
  const rx = /(?:^|\r?\n)[ \t]*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g;
  let m;
  while ((m = rx.exec(src)) !== null) {
    const fnName = m[1];
    const startIdx = rx.lastIndex;
    let depth = 1;
    let inQuote = null;
    let endIdx = -1;
    for (let i = startIdx; i < src.length; i++) {
      const ch = src[i];
      if (inQuote) {
        if (ch === '\\') { i++; continue; }
        if (ch === inQuote) inQuote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') { inQuote = ch; continue; }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) {
          endIdx = i;
          break;
        }
      }
    }
    if (endIdx >= startIdx) {
      map.set(fnName, countJsParamArity(src.slice(startIdx, endIdx)));
    }
  }
  return map;
}

function findUntouchedJsCallersBounded(workspaceRoot, fnNames, excludedFilesLower) {
  const callersByFn = new Map();
  for (const fn of fnNames) callersByFn.set(fn, []);
  if (!workspaceRoot || fnNames.length === 0) return callersByFn;

  const skipDirs = new Set([
    'node_modules', '.svn', '.git', 'scratch', 'archive', 'bundle',
    'dist', 'build', 'coverage', '.vscode', '.idea', '__pycache__',
    'tests', '__tests__', 'spec', 'specs'
  ]);
  const maxFiles = 400;
  const maxBytes = 512 * 1024;
  const maxDepth = 8;
  let scanned = 0;

  const fnMatchers = fnNames.map(fnName => ({
    fnName,
    callRx: new RegExp(`(?:^|[^A-Za-z0-9_$])${escapeRegExp(fnName)}\\s*\\(`),
    declRx: new RegExp(`^\\s*(?:export\\s+(?:default\\s+)?)?(?:async\\s+)?function\\s+${escapeRegExp(fnName)}\\b`)
  }));

  const walk = (absDir, relPrefix, depth) => {
    if (depth > maxDepth || scanned >= maxFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const ent of entries) {
      if (scanned >= maxFiles) return;
      const name = ent.name;
      if (ent.isDirectory()) {
        if (skipDirs.has(name.toLowerCase())) continue;
        walk(path.join(absDir, name), relPrefix ? `${relPrefix}/${name}` : name, depth + 1);
        continue;
      }
      if (!ent.isFile()) continue;
      if (!/\.(?:js|cjs|mjs)$/i.test(name)) continue;
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const relLower = rel.toLowerCase();
      if (excludedFilesLower.has(relLower)) continue;
      if (isTestFilePath(rel)) continue;

      const absFile = path.join(absDir, name);
      try {
        const st = fs.statSync(absFile);
        if (!st.isFile() || st.size > maxBytes) continue;
        scanned++;
        const content = fs.readFileSync(absFile, 'utf8');
        const lines = content.split(/\r?\n/);
        for (const fm of fnMatchers) {
          const hitList = callersByFn.get(fm.fnName);
          if (hitList.length >= 6) continue;
          if (!content.includes(fm.fnName)) continue;
          const found = lines.some(ln => {
            const t = ln.trim();
            if (!t || t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return false;
            if (fm.declRx.test(ln)) return false;
            return fm.callRx.test(ln);
          });
          if (found) hitList.push(rel);
        }
      } catch (scanErr) {
        void scanErr;
      }
    }
  };

  walk(path.resolve(workspaceRoot), '', 0);
  return callersByFn;
}

function extractBlindSpotText(mdText) {
  const cleaned = stripReplaceBlocksForScan(mdText);
  const chunks = [];
  const tagMatches = cleaned.matchAll(/\[BLIND_SPOTS\b[^\]]*\]/gi);
  for (const m of tagMatches) {
    chunks.push(m[0]);
  }
  const lines = cleaned.split(/\r?\n/);
  let inSection = false;
  for (const ln of lines) {
    if (/^\s*\[BLIND_SPOTS\b/i.test(ln)) {
      chunks.push(ln);
    }
    if (/^\s*#{1,6}\s*Blind[- ]?Spots?\b/i.test(ln)) {
      inSection = true;
      chunks.push(ln);
      continue;
    }
    if (inSection) {
      if (/^\s*(?:#{1,6}\s|\[STEP_\d+\b)/i.test(ln)) {
        inSection = false;
      } else {
        chunks.push(ln);
      }
    }
  }
  return chunks.join('\n');
}

function verifyBlueprintDeterministic(mdText, workspaceRoot = '', opts = {}) {
  const text = String(mdText || '');
  const blockers = [];
  const warnings = [];
  const steps = parsePlanStructure(text);
  const strictMode = detectStrictAutoCcplanMode(workspaceRoot, opts);
  const exemptionInfo = collectActiveExemptions(text);
  const exemptions = exemptionInfo.list;
  const hasExemption = (tag) => exemptionInfo.tags.has(String(tag || '').toUpperCase());
  const fileRiskHistory = [];
  let checksRun = 0;

  checksRun++;
  if (text.charCodeAt(0) === 0xFEFF || text.includes('\uFEFF')) {
    blockers.push('BLUEPRINT_HYGIENE: Blueprint contains UTF-8 BOM (0xFEFF); save plan without BOM.');
  }

  checksRun++;
  if (text.includes('\u2014')) {
    blockers.push('BLUEPRINT_HYGIENE: Blueprint contains U+2014 em-dash character(s); use ASCII hyphens.');
  }

  checksRun++;
  if (steps.size === 0) {
    blockers.push('BLUEPRINT_ZERO_STEPS: Blueprint declares zero [STEP_k] directives.');
  }

  let totalCmds = 0;
  let maxStepNum = 0;
  const runtimeTargetFiles = [];
  const runtimeTargetRx = /\.(?:config|asax|ashx|js|cjs|mjs)$/i;
  const authCsRx = /(?:^|[\\\/])(?:auth|login|session|token|security|account|identity)[^\\\/]*\.cs$/i;
  const createdFilesByStep = new Set();
  const allPlannedFiles = [];
  const allPlannedFilesLower = new Set();
  const allNonDeleteFilesLower = new Set();
  const allPlannedSymbols = new Set();
  const allCmdsLowerParts = [];
  const sortedStepEntries = Array.from(steps.entries()).sort((a, b) => a[0] - b[0]);
  for (const [stepNum, bucket] of sortedStepEntries) {
    if (stepNum > maxStepNum) maxStepNum = stepNum;
    totalCmds += bucket.cmds.length;
    for (const cmdObj of (bucket.cmds || [])) {
      if (cmdObj && cmdObj.cmd) {
        allCmdsLowerParts.push(String(cmdObj.cmd).replace(/\\/g, '/').toLowerCase());
      }
    }
    for (const op of bucket.ops) {
      if (op && op.file) {
        const normRel = String(op.file).replace(/\\/g, '/').replace(/^\.\//, '');
        const normLower = normRel.toLowerCase();
        if (!allPlannedFilesLower.has(normLower)) {
          allPlannedFilesLower.add(normLower);
          allPlannedFiles.push(normRel);
        }
        if (op.verb !== 'DELETE') {
          allNonDeleteFilesLower.add(normLower);
        }
        if (op.anchor) {
          const symM = String(op.anchor).trim().match(/^@sym:([A-Za-z0-9_$]+)$/);
          if (symM) allPlannedSymbols.add(symM[1].toLowerCase());
        }
        if (op.verb === 'WRITE') {
          createdFilesByStep.add(normLower);
        }
        if (runtimeTargetRx.test(op.file) || authCsRx.test(op.file)) {
          runtimeTargetFiles.push(op.file);
        }
      }
    }
    if (bucket.ops.length === 0 && bucket.cmds.length === 0 && bucket.verifyCmds.length === 0) {
      blockers.push(`STEP_ZERO_OPS [Step ${stepNum}]: Step declares zero [OP], [CMD], and [VERIFY] directives.`);
    }
    for (const h of bucket.hygiene) {
      const res = validateHygieneDirectiveStrict(h.raw, stepNum);
      if (!res.ok) blockers.push(...res.errors);
    }
    for (const sw of bucket.sweeps) {
      const res = validateSweepDirectiveStrict(sw.raw, workspaceRoot, stepNum, { createdFiles: createdFilesByStep });
      if (!res.ok) blockers.push(...res.errors);
    }
    for (const pc of (bucket.postChecks || [])) {
      const res = validatePostCheckDirectiveStrict(pc.raw, stepNum);
      if (!res.ok) blockers.push(...res.errors);
    }
    for (const vc of bucket.verifyCmds) {
      const res = validateVerifyCmdSafe(vc.cmd, stepNum);
      if (!res.ok) blockers.push(...res.errors);
    }
    for (const prb of bucket.probes) {
      const res = validateVerifyCmdSafe(prb.cmd, stepNum);
      if (!res.ok) blockers.push(...res.errors);
    }
  }

  checksRun++;
  const smokeExempt = hasExemption('SMOKE_EXEMPT');
  if (runtimeTargetFiles.length > 0 && !smokeExempt && maxStepNum > 0) {
    const finalBucket = steps.get(maxStepNum);
    const finalVerifies = finalBucket ? (finalBucket.verifyCmds || []) : [];
    const hasBehaviouralVerify = finalVerifies.some(v => {
      const c = String((v && v.cmd) || '').trim();
      if (!c) return false;
      const parts = splitUnquotedAnd(c);
      return parts.some(seg => !/^\s*node(?:\.exe)?\s+--check\b/i.test(seg));
    });
    if (!hasBehaviouralVerify) {
      if (strictMode) {
        blockers.push(`BLOCKED_BY_MISSING_BEHAVIOURAL_VERIFY: Plan targets runtime/UI/config/auth file(s) (${runtimeTargetFiles.slice(0, 3).join(', ')}) without a final-step behavioural [VERIFY_${maxStepNum}] or [SMOKE_EXEMPT: reason].`);
      } else {
        warnings.push(`SMOKE_PROBE_ADVISORY: Plan targets runtime/UI/config/auth file(s) (${runtimeTargetFiles.slice(0, 3).join(', ')}) without a final-step behavioural [VERIFY_${maxStepNum}] or [SMOKE_EXEMPT: reason].`);
      }
    }
  }

  checksRun++;
  const spanRes = verifyOpSpanCoverage(text, workspaceRoot);
  if (!spanRes.ok) blockers.push(...spanRes.issues);
  if (spanRes.checkedOps === 0 && totalCmds === 0) {
    blockers.push('BLUEPRINT_ZERO_OPS: Blueprint declares zero executable [OP] or [CMD] directives.');
  }

  checksRun++;
  const preHyg = checkTargetFileHygienePreflight(text, workspaceRoot);
  if (!preHyg.ok) blockers.push(...preHyg.issues);

  // Always-on deterministic critical-plan gates
  const { editOps, replaceBlocks } = extractReplaceBlocksAndOps(text);

  // (c.1) SPEC_BEFORE_PATCH_SAME_FILE
  checksRun++;
  const unsimulatedSpecByFile = new Map();
  for (const eop of editOps) {
    if (!eop.hasReplace && eop.file) {
      const k = eop.file.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
      if (!unsimulatedSpecByFile.has(k)) unsimulatedSpecByFile.set(k, []);
      unsimulatedSpecByFile.get(k).push(eop.stepNum);
    }
  }
  const seenSpecBeforePatch = new Set();
  for (const blk of replaceBlocks) {
    if (!blk.file) continue;
    const k = blk.file.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    const prevSteps = unsimulatedSpecByFile.get(k);
    if (!prevSteps || prevSteps.length === 0) continue;
    const earlier = prevSteps.filter(s => s < blk.stepNum).sort((a, b) => a - b);
    if (earlier.length > 0) {
      const dedupKey = `${blk.stepNum}:${k}`;
      if (!seenSpecBeforePatch.has(dedupKey)) {
        seenSpecBeforePatch.add(dedupKey);
        blockers.push(`SPEC_BEFORE_PATCH_SAME_FILE [Step ${blk.stepNum} | ${blk.file}]: Earlier Step ${earlier[0]} applies an unsimulated SPEC edit to ${blk.file} before Step ${blk.stepNum} uses <<<REPLACE on the same file.`);
      }
    }
  }

  // (c.2) TEST_ASSERTION_DELETION_RISK
  checksRun++;
  if (!hasExemption('ASSERT_REDUCTION_EXEMPT')) {
    const assertRx = /\b(?:assert\s*(?:\.[A-Za-z_$][A-Za-z0-9_$]*|\()|runGate\s*\(|expect\s*\()/g;
    for (const blk of replaceBlocks) {
      if (!blk.isDual || !blk.file || !isTestFilePath(blk.file)) continue;
      const oldCount = (blk.target.match(assertRx) || []).length;
      const newCount = (blk.replacement.match(assertRx) || []).length;
      if (newCount < oldCount) {
        blockers.push(`TEST_ASSERTION_DELETION_RISK [Step ${blk.stepNum} | ${blk.file}]: <<<REPLACE reduces test assertion count from ${oldCount} to ${newCount}; preserve assertions or declare [ASSERT_REDUCTION_EXEMPT: reason].`);
      }
    }
  }

  // (c.3) COMPANION_MIRROR_MISSING
  checksRun++;
  if (workspaceRoot && !hasExemption('MIRROR_EXEMPT')) {
    const allCmdsNorm = allCmdsLowerParts.join('\n');
    const seenMissingMirror = new Set();
    for (const [, bucket] of sortedStepEntries) {
      for (const op of bucket.ops) {
        if (!op || !op.file || op.verb === 'DELETE') continue;
        const normRel = String(op.file).replace(/\\/g, '/').replace(/^\.\//, '');
        const ext = path.posix.extname(normRel).toLowerCase();
        if (ext !== '.js' && ext !== '.css') continue;
        if (/(?:\.min|-mini)\.(?:js|css)$/i.test(normRel)) continue;

        const dir = path.posix.dirname(normRel);
        const dirPrefix = dir === '.' ? '' : dir;
        const base = path.posix.basename(normRel);
        const stem = base.slice(0, -ext.length);
        const candidates = [];
        const addCand = (rel, isBundle) => {
          const clean = rel.replace(/^\/+/, '');
          if (clean.toLowerCase() !== normRel.toLowerCase() && !candidates.some(c => c.rel.toLowerCase() === clean.toLowerCase())) {
            candidates.push({ rel: clean, isBundle });
          }
        };
        addCand(dirPrefix ? `${dirPrefix}/${stem}.min${ext}` : `${stem}.min${ext}`, false);
        addCand(dirPrefix ? `${dirPrefix}/${stem}-mini${ext}` : `${stem}-mini${ext}`, false);
        if (!/(?:^|\/)bundle$/i.test(dirPrefix)) {
          if (dirPrefix) addCand(`${dirPrefix}/bundle/${base}`, true);
          addCand(`bundle/${base}`, true);
        }

        for (const cand of candidates) {
          const absMirror = path.resolve(workspaceRoot, cand.rel);
          if (!fs.existsSync(absMirror)) continue;
          const candLower = cand.rel.toLowerCase();
          const candBaseLower = path.posix.basename(candLower);
          const coveredByOp = allNonDeleteFilesLower.has(candLower);
          const coveredByCmd = cand.isBundle
            ? (allCmdsNorm.includes(candLower) || allCmdsNorm.includes(`bundle/${base.toLowerCase()}`))
            : (allCmdsNorm.includes(candLower) || allCmdsNorm.includes(candBaseLower));
          if (!coveredByOp && !coveredByCmd) {
            const dk = `${normRel.toLowerCase()}->${candLower}`;
            if (!seenMissingMirror.has(dk)) {
              seenMissingMirror.add(dk);
              blockers.push(`COMPANION_MIRROR_MISSING [${normRel}]: On-disk companion mirror "${cand.rel}" exists but is omitted from planned [OP]/[CMD]s; include it or declare [MIRROR_EXEMPT: reason].`);
            }
          }
        }
      }
    }
  }

  // (c.4) SIGNATURE_DRIFT_UNCOVERED
  checksRun++;
  if (workspaceRoot && !hasExemption('CALLERS_EXEMPT')) {
    const drifted = [];
    for (const blk of replaceBlocks) {
      if (!blk.isDual || !blk.file || !/\.(?:js|cjs|mjs)$/i.test(blk.file)) continue;
      const oldFns = extractNamedJsFunctionArities(blk.target);
      if (oldFns.size === 0) continue;
      const newFns = extractNamedJsFunctionArities(blk.replacement);
      for (const [fnName, newArity] of newFns.entries()) {
        if (oldFns.has(fnName) && oldFns.get(fnName) !== newArity) {
          drifted.push({
            stepNum: blk.stepNum,
            file: blk.file,
            fnName,
            oldArity: oldFns.get(fnName),
            newArity
          });
        }
      }
    }
    if (drifted.length > 0) {
      const uniqueNames = Array.from(new Set(drifted.map(d => d.fnName)));
      const callersMap = findUntouchedJsCallersBounded(workspaceRoot, uniqueNames, allPlannedFilesLower);
      const seenDrift = new Set();
      for (const d of drifted) {
        const untouched = callersMap.get(d.fnName) || [];
        if (untouched.length > 0) {
          const dk = `${d.stepNum}:${d.file}:${d.fnName}`;
          if (!seenDrift.has(dk)) {
            seenDrift.add(dk);
            blockers.push(`SIGNATURE_DRIFT_UNCOVERED [Step ${d.stepNum} | ${d.file}]: Function "${d.fnName}" arity changed (${d.oldArity} -> ${d.newArity}) with untouched non-test caller(s): ${untouched.slice(0, 5).join(', ')}; update callers or declare [CALLERS_EXEMPT: reason].`);
          }
        }
      }
    }
  }

  // (d) Strict-mode automatic blockers (NO_TEST_COVERAGE_DELTA & BLIND_SPOT_UNANCHORED)
  if (strictMode) {
    checksRun++;
    if (!hasExemption('TEST_EXEMPT')) {
      const prodCodeRx = /\.(?:js|cjs|mjs|ts|py|cs|sql)$/i;
      const prodFiles = allPlannedFiles.filter(f => prodCodeRx.test(f) && !isTestFilePath(f));
      const testFiles = allPlannedFiles.filter(f => isTestFilePath(f));
      if (prodFiles.length > 0 && testFiles.length === 0) {
        blockers.push(`NO_TEST_COVERAGE_DELTA: Plan mutates production code file(s) (${prodFiles.slice(0, 3).join(', ')}) with zero test files in planned [OP]s; add a test OP or declare [TEST_EXEMPT: reason].`);
      }
    }

    checksRun++;
    if (allPlannedFiles.length > 0) {
      const blindSpotText = extractBlindSpotText(text).toLowerCase();
      const plannedBasenames = Array.from(new Set(allPlannedFiles.map(f => path.posix.basename(f).toLowerCase()).filter(Boolean)));
      const hasAnchoredFile = plannedBasenames.some(bn => blindSpotText.includes(bn));
      const hasAnchoredSym = Array.from(allPlannedSymbols).some(sym => blindSpotText.includes(sym));
      if (!blindSpotText.trim() || (!hasAnchoredFile && !hasAnchoredSym)) {
        blockers.push('BLIND_SPOT_UNANCHORED: [BLIND_SPOTS] / Blind-Spot section must reference at least one planned file basename or @sym symbol.');
      }
    }
  }

  // (e) Historical file-risk feedback
  checksRun++;
  const histDefects = Array.isArray(opts.historicalDefects) ? opts.historicalDefects : [];
  if (histDefects.length > 0 && allPlannedFiles.length > 0) {
    for (const pf of allPlannedFiles) {
      const pfLower = pf.toLowerCase();
      const pfBase = path.posix.basename(pfLower);
      const baseRx = pfBase.length >= 4
        ? new RegExp(`(?:^|[^a-z0-9_./-])${escapeRegExp(pfBase)}(?:$|[^a-z0-9_.-])`, 'i')
        : null;
      const matched = histDefects.filter(d => {
        if (!d) return false;
        const df = String(d.file || d.target_file || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
        if (df) {
          if (df === pfLower || df.endsWith('/' + pfLower) || pfLower.endsWith('/' + df)) return true;
          if (pfBase.length >= 4 && path.posix.basename(df) === pfBase) return true;
        }
        const sum = String(d.summary || '').replace(/\\/g, '/').toLowerCase();
        if (sum && (sum.includes(pfLower) || (baseRx && baseRx.test(sum)))) return true;
        return false;
      });
      if (matched.length > 0) {
        const latest = matched[0];
        const latestText = String(latest.summary || latest.id || 'prior defect').replace(/\s+/g, ' ').trim().slice(0, 120);
        const advisory = `[FILE_RISK_HISTORY: ${pf} | ${matched.length} prior defect(s): ${latestText}]`;
        warnings.push(advisory);
        fileRiskHistory.push({
          file: pf,
          count: matched.length,
          latest: latestText,
          advisory
        });
      }
    }
  }

  // Pre-CCPLAN Check (a): [CMD_k] & [VERIFY_k] side-effect, private-asset, and forbidden VCS firewall
  checksRun++;
  const cmdFirewallExempt = hasExemption('CMD_FIREWALL_EXEMPT');
  if (!cmdFirewallExempt) {
    const privPathRx = /(?:^|[\s"'`=,(])(?:\.\/)?(?:private[\\\/]|secrets[\\\/]|\.env(?:\.[a-z0-9_-]+)?(?=$|[\s"'`,)\r\n])|credentials(?:\.(?:json|ya?ml|xml|txt|env|ini|cfg))?(?=$|[\s"'`,)\/\\\r\n]))/i;
    const redirRx = /(?:^|\s)[12]?>>?\s*[^\s&|;]+/;
    const rootDestRx = /\brm\s+-rf\s+(?:\/|[A-Za-z]:\\|\.\s*$|\.\.)|Remove-Item\b[^\r\n]*-Recurse[^\r\n]*(?:\/|[A-Za-z]:\\)/i;
    const driveRootWriteRx = /(?:^|[\s"'`(])(?:[A-Za-z]:\\(?:\s|$|['"`])|\/(?:etc|usr|var|bin|sbin|root)\/)/;
    const forbiddenGitRx = /\bgit(?:\.exe)?\s+(?:commit|push|add|checkout)\b/i;
    for (const [stepNum, bucket] of steps.entries()) {
      const declaredStepFiles = new Set(bucket.ops.map(o => String(o.file || '').replace(/\\/g, '/').toLowerCase()));
      for (const cmdObj of bucket.cmds) {
        const rawCmd = String((cmdObj && cmdObj.cmd) || '').trim();
        if (!rawCmd) continue;
        const unquotedCmd = stripQuotedStrings(rawCmd);
        if (forbiddenGitRx.test(rawCmd)) {
          blockers.push(`CMD_FIREWALL_BLOCKED [Step ${stepNum} | ${cmdObj.cmdId}]: Forbidden git command detected ("${rawCmd.slice(0, 60)}"); repository uses exclusive Apache Subversion (SVN).`);
        }
        if (privPathRx.test(rawCmd)) {
          blockers.push(`CMD_FIREWALL_BLOCKED [Step ${stepNum} | ${cmdObj.cmdId}]: [CMD] references restricted private/credential path (private/, .env, secrets/, or credentials).`);
        }
        if (redirRx.test(unquotedCmd) || rootDestRx.test(rawCmd) || driveRootWriteRx.test(rawCmd)) {
          blockers.push(`CMD_FIREWALL_BLOCKED [Step ${stepNum} | ${cmdObj.cmdId}]: [CMD] performs unguarded shell redirection or root filesystem write.`);
        }
        const fsWriteMatch = rawCmd.match(/fs\.(?:writeFileSync|writeFile|appendFileSync)\s*\(\s*['"]([^'"]+)['"]/i);
        if (fsWriteMatch) {
          const targetArg = fsWriteMatch[1].replace(/\\/g, '/').replace(/^\.\//, '');
          const isRootSingle = !targetArg.includes('/') && !declaredStepFiles.has(targetArg.toLowerCase());
          if (isRootSingle || path.isAbsolute(targetArg)) {
            blockers.push(`CMD_FIREWALL_BLOCKED [Step ${stepNum} | ${cmdObj.cmdId}]: [CMD] writes to undeclared root/absolute path "${targetArg}".`);
          }
        }
      }
      for (const vc of (bucket.verifyCmds || [])) {
        const rawVerify = String((vc && vc.cmd) || '').trim();
        if (!rawVerify) continue;
        if (forbiddenGitRx.test(rawVerify)) {
          blockers.push(`CMD_FIREWALL_BLOCKED [Step ${stepNum} | VERIFY_${stepNum}]: Forbidden git command detected in [VERIFY_${stepNum}] ("${rawVerify.slice(0, 60)}"); repository uses exclusive Apache Subversion (SVN).`);
        }
      }
    }
  }

  // Pre-CCPLAN Check (b): Manifest parity when WRITE creates mcps/planning-guard/pg_*.js
  checksRun++;
  if (!hasExemption('MANIFEST_PARITY_EXEMPT')) {
    const createdPgModules = [];
    const allPlannedTargets = new Set();
    for (const bucket of steps.values()) {
      for (const op of bucket.ops) {
        if (!op || !op.file) continue;
        const normFile = String(op.file).replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
        if (op.verb !== 'DELETE') allPlannedTargets.add(normFile);
        if (op.verb === 'WRITE' && /^mcps\/planning-guard\/pg_[a-z0-9_]+\.js$/i.test(normFile)) {
          createdPgModules.push(op.file);
        }
      }
    }
    if (createdPgModules.length > 0) {
      const missingManifestFiles = [];
      if (!allPlannedTargets.has('mcps/planning-guard/server.js')) missingManifestFiles.push('mcps/planning-guard/server.js');
      if (!allPlannedTargets.has('mcps/planning-guard/install.js')) missingManifestFiles.push('mcps/planning-guard/install.js');
      if (missingManifestFiles.length > 0) {
        blockers.push(`MANIFEST_PARITY_MISSING: Blueprint creates ${createdPgModules.join(', ')} via WRITE without updating ${missingManifestFiles.join(' and ')} (or declaring [MANIFEST_PARITY_EXEMPT]).`);
      }
    }
  }

  // Pre-CCPLAN Check (c): Open-defect closure check when opts.openDefects is non-empty
  checksRun++;
  const openDefectsList = Array.isArray(opts.openDefects)
    ? opts.openDefects.filter(d => d && String(d.status || 'OPEN').toUpperCase() !== 'RESOLVED')
    : [];
  if (openDefectsList.length > 0) {
    const allOps = [];
    const allStepsArr = [];
    const allCmds = [];
    for (const bucket of steps.values()) {
      allStepsArr.push(bucket);
      for (const op of bucket.ops) {
        if (op) allOps.push({ op, bucket });
      }
      for (const cmdObj of (bucket.cmds || [])) {
        if (cmdObj && cmdObj.cmd) allCmds.push({ cmdObj, bucket });
      }
    }
    const matchCmdFile = (normCmd, target) => {
      if (!normCmd || !target) return false;
      if (normCmd.includes(target)) return true;
      const base = target.split('/').pop();
      if (base && base.length >= 4) {
        const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`(?:^|[^a-z0-9_./-])${escaped}(?:$|[^a-z0-9_.-])`, 'i').test(normCmd)) return true;
      }
      return false;
    };
    const unaddressed = [];
    for (const def of openDefectsList) {
      const defId = String(def.id || def.defect_id || '').trim();
      const defFileRaw = String(def.file || def.target_file || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
      const summaryFiles = [];
      if (!defFileRaw && def.summary) {
        const mFiles = String(def.summary).match(/\b[A-Za-z0-9_.\-\/\\]+\.(?:js|mjs|cjs|ts|cs|sql|py|json|md)\b/gi) || [];
        for (const mf of mFiles) summaryFiles.push(mf.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase());
      }
      const matchFile = (opFile, target) => {
        if (!opFile || !target) return false;
        const a = opFile.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
        return a === target || a.endsWith('/' + target) || target.endsWith('/' + a);
      };
      const isFileless = !defFileRaw && summaryFiles.length === 0;
      const remediationRx = /\b(?:remediat\w*|fix(?:ing|ed)?|defect|regression|bug)\b/i;
      const isAddressed = allOps.some(({ op, bucket }) => {
        if (defId && ((op.spec && op.spec.includes(defId)) || (op.anchor && op.anchor.includes(defId)) || (bucket.header && bucket.header.includes(defId)))) {
          return true;
        }
        if (defFileRaw && matchFile(op.file, defFileRaw)) return true;
        if (summaryFiles.some(sf => matchFile(op.file, sf))) return true;
        if (isFileless) {
          if (def.step != null && Number(def.step) === Number(bucket.stepNum)) return true;
          if ((op.spec && remediationRx.test(op.spec)) || (bucket.header && remediationRx.test(bucket.header))) return true;
        }
        return false;
      }) || allCmds.some(({ cmdObj, bucket }) => {
        const rawCmd = String(cmdObj.cmd || '');
        const normCmd = rawCmd.replace(/\\+/g, '/').toLowerCase();
        if (defId && rawCmd.includes(defId)) return true;
        if (defFileRaw && matchCmdFile(normCmd, defFileRaw)) return true;
        if (summaryFiles.some(sf => matchCmdFile(normCmd, sf))) return true;
        if (isFileless) {
          if (def.step != null && Number(def.step) === Number(bucket.stepNum)) return true;
          if ((bucket.header && remediationRx.test(bucket.header)) || remediationRx.test(rawCmd)) return true;
        }
        return false;
      }) || (defId && allStepsArr.some(b => b.header && b.header.includes(defId)));
      if (!isAddressed) {
        unaddressed.push(defId || String(def.summary || 'OPEN_DEFECT').slice(0, 60));
      }
    }
    if (unaddressed.length > 0) {
      blockers.push(`BLOCKED_BY_UNADDRESSED_OPEN_DEFECTS: Open workspace defect(s) unaddressed by planned [OP]s: ${unaddressed.join(', ')}.`);
    }
  }

  let probeResults = [];
  if (opts.probeBaseline === true) {
    const pr = probeBaselineVerifyCommands(text, workspaceRoot, opts);
    probeResults = pr.results;
    if (!pr.ok) {
      for (const r of pr.results.filter(x => !x.ok)) {
        blockers.push(`PROBE_FAILED [Step ${r.stepNum}]: ${r.error}`);
      }
    }
  }

  // Deterministic step_deps DAG cycle, self-dep, and invalid-step verification
  checksRun++;
  const adj = new Map();
  const sortedStepNums = Array.from(steps.keys()).sort((a, b) => a - b);
  for (const sNum of sortedStepNums) {
    const bucket = steps.get(sNum);
    for (const badTok of (bucket.invalidDeps || [])) {
      blockers.push(`BLOCKED_BY_STEP_DAG_CYCLE [Step ${sNum}]: Invalid dependency reference "${badTok}".`);
    }
    adj.set(sNum, [...(bucket.deps || [])]);
  }
  const addStepDepsInput = (stepKey, rawDeps) => {
    const skClean = String(stepKey === null || stepKey === undefined ? '' : stepKey).trim();
    const sNum = parseInt(skClean.replace(/^S/i, ''), 10);
    if (!Number.isFinite(sNum)) {
      if (skClean) {
        blockers.push(`BLOCKED_BY_STEP_DAG_CYCLE: Invalid source step key "${skClean}" in stepDeps.`);
      }
      return;
    }
    if (!adj.has(sNum)) adj.set(sNum, []);
    const arr = adj.get(sNum);
    const parsedBucket = { deps: [], invalidDeps: [] };
    if (Array.isArray(rawDeps)) {
      for (const d of rawDeps) {
        if (d === null || d === undefined) continue;
        parseStepDepsTokensVerifier(String(d), parsedBucket);
      }
    } else if (rawDeps !== null && rawDeps !== undefined) {
      parseStepDepsTokensVerifier(String(rawDeps), parsedBucket);
    }
    for (const badTok of parsedBucket.invalidDeps) {
      blockers.push(`BLOCKED_BY_STEP_DAG_CYCLE [Step ${sNum}]: Invalid dependency reference "${badTok}".`);
    }
    for (const dn of parsedBucket.deps) {
      if (!arr.includes(dn)) arr.push(dn);
    }
  };
  if (opts.stepDeps && typeof opts.stepDeps === 'object') {
    if (opts.stepDeps instanceof Map) {
      for (const [k, v] of opts.stepDeps.entries()) addStepDepsInput(k, v);
    } else if (Array.isArray(opts.stepDeps)) {
      for (const row of opts.stepDeps) {
        if (Array.isArray(row) && row.length >= 2) {
          const depsVal = (row.length === 2 && Array.isArray(row[1])) ? row[1] : row.slice(1);
          addStepDepsInput(row[0], depsVal);
        } else if (row && typeof row === 'object') {
          const sk = row.step ?? row.stepNum ?? row.step_num;
          const dv = row.deps ?? row.depends_on ?? row.dependsOn ?? [];
          if (sk !== undefined && sk !== null) addStepDepsInput(sk, dv);
        }
      }
    } else {
      for (const [k, v] of Object.entries(opts.stepDeps)) addStepDepsInput(k, v);
    }
  }
  for (const [sNum, depNums] of adj.entries()) {
    if (!Number.isFinite(sNum) || sNum < 1 || !steps.has(sNum)) {
      blockers.push(`BLOCKED_BY_STEP_DAG_CYCLE [Step ${sNum}]: Step dependency entry references invalid or non-existent step "${sNum}".`);
    }
    for (const depNum of depNums) {
      if (!Number.isFinite(depNum) || depNum < 1 || !steps.has(depNum)) {
        blockers.push(`BLOCKED_BY_STEP_DAG_CYCLE [Step ${sNum}]: Dependency references invalid or non-existent step "${depNum}".`);
      } else if (depNum === sNum) {
        blockers.push(`BLOCKED_BY_STEP_DAG_CYCLE [Step ${sNum}]: Self-dependency detected (S${sNum} -> S${sNum}).`);
      }
    }
  }
  const dfsState = new Map();
  const dfsStack = [];
  const reportedCycles = new Set();
  const visitDag = (u) => {
    dfsState.set(u, 1);
    dfsStack.push(u);
    const deps = adj.get(u) || [];
    for (const v of deps) {
      if (!steps.has(v) || v === u) continue;
      const st = dfsState.get(v) || 0;
      if (st === 1) {
        const idx = dfsStack.indexOf(v);
        const chain = [...dfsStack.slice(idx), v].map(n => `S${n}`).join(' -> ');
        if (!reportedCycles.has(chain)) {
          reportedCycles.add(chain);
          blockers.push(`BLOCKED_BY_STEP_DAG_CYCLE: Cyclic step dependency detected (${chain}).`);
        }
      } else if (st === 0) {
        visitDag(v);
      }
    }
    dfsStack.pop();
    dfsState.set(u, 2);
  };
  for (const sNum of sortedStepNums) {
    if ((dfsState.get(sNum) || 0) === 0) {
      visitDag(sNum);
    }
  }

  const ok = blockers.length === 0;
  const blockersAnir = blockers
    .slice(0, 12)
    .map((b, idx) => `[BLOCKER_${idx + 1}: ${String(b || '').replace(/\s+/g, ' ').trim().slice(0, 220)}]`);
  const exemptionLabel = exemptions.length > 0 ? exemptions.join(', ') : 'NONE';
  const preflightReceiptAnir = `[PREFLIGHT_RECEIPT | MODE: ${strictMode ? 'STRICT' : 'STANDARD'} | CHECKS: ${checksRun} | BLOCKERS: ${blockers.length} | WARNINGS: ${warnings.length} | EXEMPTIONS: ${exemptionLabel}]`;
  const summaryAnir = `[VERIFY_BLUEPRINT | STATUS: ${ok ? 'PASS' : 'FAIL'} | OPS: ${spanRes.checkedOps} | BLOCKERS: ${blockers.length} | WARNINGS: ${warnings.length}]`;
  return {
    ok,
    blockers,
    blockersAnir,
    warnings,
    exemptions,
    fileRiskHistory,
    strictMode,
    checksRun,
    preflightReceiptAnir,
    checkedOps: spanRes.checkedOps,
    probeResults,
    summaryAnir
  };
}

module.exports = {
  validatePatchedBuffersSyntax,
  validateHygieneDirectiveStrict,
  validateSweepDirectiveStrict,
  validatePostCheckDirectiveStrict,
  validateVerifyCmdSafe,
  validateProbeReadOnly,
  checkTargetFileHygienePreflight,
  verifyOpSpanCoverage,
  probeBaselineVerifyCommands,
  detectStrictAutoCcplanMode,
  verifyBlueprintDeterministic
};
