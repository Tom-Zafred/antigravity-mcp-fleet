/**
 * planning-guard v7.0.1 - Verifier Post-Checks, Exemptions & Mode Helpers (pg_verifier_postcheck.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node builtins + pg_verifier_tokens)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  splitPipeAware,
  stripWrappingQuotes,
  splitCommaArgsOutsideQuotes,
  splitSpaceTokensOutsideQuotes,
  stripReplaceBlocksForScan
} = require('./pg_verifier_tokens');

function assignPostCheckRegex(parsed, tok) {
  const rxM = String(tok || '').trim().match(/^\/((?:\\.|[^/\r\n])+)\/([gimsuy]*)$/);
  if (rxM) {
    parsed.pattern = rxM[1];
    if (rxM[2]) parsed.flags = rxM[2];
  } else {
    parsed.pattern = stripWrappingQuotes(tok);
  }
}

function parsePostCheckFnCall(kind, rawArgs, parsed, unknownTokens) {
  parsed.kind = kind.toUpperCase();
  const args = splitCommaArgsOutsideQuotes(rawArgs);
  if (parsed.kind === 'JSON_VALID' || parsed.kind === 'FILE_ABSENT') {
    if (args.length >= 1) parsed.file = stripWrappingQuotes(args[0]).replace(/\\/g, '/');
    if (args.length > 1) unknownTokens.push(...args.slice(1));
  } else if (parsed.kind === 'MIRROR_PARITY') {
    if (args.length >= 1) parsed.file = stripWrappingQuotes(args[0]).replace(/\\/g, '/');
    if (args.length >= 2) parsed.mirror = stripWrappingQuotes(args[1]).replace(/\\/g, '/');
    if (args.length > 2) unknownTokens.push(...args.slice(2));
  } else if (parsed.kind === 'REGEX_ABSENT') {
    if (args.length >= 1) parsed.file = stripWrappingQuotes(args[0]).replace(/\\/g, '/');
    if (args.length >= 2) assignPostCheckRegex(parsed, args[1]);
    if (args.length >= 3) parsed.flags = stripWrappingQuotes(args[2]);
    if (args.length > 3) unknownTokens.push(...args.slice(3));
  }
}

function parsePostCheckKvSegments(body, stepNum, validKinds, parsed, unknownTokens, errors) {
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
        assignPostCheckRegex(parsed, val);
      } else if (key === 'flags') {
        parsed.flags = stripWrappingQuotes(val);
      } else {
        unknownTokens.push(seg);
      }
      continue;
    }
    if (seg !== '->' && seg !== '=>' && seg !== '==') positional.push(seg);
  }
  if (parsed.kind && positional.length > 0) {
    if (!parsed.file) parsed.file = stripWrappingQuotes(positional.shift()).replace(/\\/g, '/');
    if (parsed.kind === 'MIRROR_PARITY' && !parsed.mirror && positional.length > 0) {
      parsed.mirror = stripWrappingQuotes(positional.shift()).replace(/\\/g, '/');
    } else if (parsed.kind === 'REGEX_ABSENT' && !parsed.pattern && positional.length > 0) {
      assignPostCheckRegex(parsed, positional.shift());
    }
    if (parsed.kind === 'REGEX_ABSENT' && !parsed.flags && positional.length > 0) {
      parsed.flags = stripWrappingQuotes(positional.shift());
    }
  }
  if (positional.length > 0) unknownTokens.push(...positional);
}

function validatePostCheckConstraints(parsed, body, stepNum, unknownTokens, errors) {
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
}

function validatePostCheckDirectiveStrict(rawBody, stepNum = 1) {
  const body = String(rawBody || '').trim().replace(/;+\s*$/, '').trim();
  const parsed = { stepNum, raw: body, kind: null, file: null, mirror: null, pattern: null, flags: '' };
  const unknownTokens = [];
  const errors = [];
  const validKinds = new Set(['JSON_VALID', 'MIRROR_PARITY', 'FILE_ABSENT', 'REGEX_ABSENT']);
  const fnCallM = body.match(/^(JSON_VALID|MIRROR_PARITY|FILE_ABSENT|REGEX_ABSENT)\s*\(([\s\S]*)\)$/i);
  if (fnCallM) parsePostCheckFnCall(fnCallM[1], fnCallM[2], parsed, unknownTokens);
  else parsePostCheckKvSegments(body, stepNum, validKinds, parsed, unknownTokens, errors);
  validatePostCheckConstraints(parsed, body, stepNum, unknownTokens, errors);
  return { ok: errors.length === 0, parsed, unknownTokens, errors };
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
    if (!sawSpecificToken) exemptAll.all = true;
  }
  return exemptAll;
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
  if (isInsideDir(wsNorm, tmpNorm) || isInsideDir(wsReal, tmpReal)) return false;

  let cur = path.resolve(String(workspaceRoot));
  for (let depth = 0; depth < 32; depth++) {
    try {
      if (fs.existsSync(path.join(cur, '.svn')) || fs.existsSync(path.join(cur, '.git'))) return true;
    } catch (_) {
      return false;
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return false;
}

function collectActiveExemptions(mdText) {
  const cleaned = stripReplaceBlocksForScan(mdText);
  const rx = /\[(SMOKE_EXEMPT|TEST_EXEMPT|MIRROR_EXEMPT|ASSERT_REDUCTION_EXEMPT|CALLERS_EXEMPT|CMD_FIREWALL_EXEMPT|MANIFEST_PARITY_EXEMPT|TIERED_VERIFY_EXEMPT)(?:\s*:\s*([^\]]*))?\]/gi;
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

function extractBlindSpotText(mdText) {
  const cleaned = stripReplaceBlocksForScan(mdText);
  const chunks = [];
  for (const m of cleaned.matchAll(/\[BLIND_SPOTS\b[^\]]*\]/gi)) {
    chunks.push(m[0]);
  }
  const lines = cleaned.split(/\r?\n/);
  let inSection = false;
  for (const ln of lines) {
    if (/^\s*\[BLIND_SPOTS\b/i.test(ln)) chunks.push(ln);
    if (/^\s*#{1,6}\s*Blind[- ]?Spots?\b/i.test(ln)) {
      inSection = true;
      chunks.push(ln);
      continue;
    }
    if (inSection) {
      if (/^\s*(?:#{1,6}\s|\[STEP_\d+\b)/i.test(ln)) inSection = false;
      else chunks.push(ln);
    }
  }
  return chunks.join('\n');
}

module.exports = {
  validatePostCheckDirectiveStrict,
  parseHygieneExemptions,
  detectStrictAutoCcplanMode,
  collectActiveExemptions,
  extractBlindSpotText
};
