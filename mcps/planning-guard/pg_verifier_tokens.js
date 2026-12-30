/**
 * planning-guard v7.0.1 - Verifier Token & Path Utilities (pg_verifier_tokens.js)
 * Architecture: Flat 185-File Acyclic DAG (pure leaf, zero local imports, zero Node builtins)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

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

function splitHygieneSegmentsUnified(rawBody) {
  const baseParts = splitPipeAware(String(rawBody || '').trim());
  const out = [];
  for (const part of baseParts) {
    const seg = String(part || '').trim();
    if (!seg) continue;
    if (/\s|,/.test(seg) && !/^file\s*[:=]\s*["'`][^"'`]+\s+[^"'`]+["'`]$/i.test(seg)) {
      const tokRx = /(?:file\s*[:=]\s*(?:"[^"]*"|'[^']*'|`[^`]*`|\S+)|FRESH_MINI\s*[:=]\s*(?:"[^"]*"|'[^']*'|`[^`]*`|\S+)|"[^"]*"|'[^']*'|`[^`]*`|[^\s,]+)/gi;
      const matches = seg.match(tokRx);
      if (matches && matches.length > 1) {
        const hasFlag = matches.some((t, idx) => idx > 0 && /^(?:BOM|NO_BOM|!BOM|EOL|!EMDASH|NO_EMDASH|EMDASH|!NONASCII|NO_NONASCII|NONASCII|ASCII(?:_ONLY)?|FRESH_MINI)(?:[:=]|$)/i.test(t));
        const allBareFiles = matches.every(t => /^[A-Za-z0-9_.\-/\\]+\.[A-Za-z0-9]+$/.test(stripWrappingQuotes(t)));
        if (hasFlag || allBareFiles) {
          for (const tk of matches) {
            const cleanedTok = tk.trim().replace(/^,+|,+$/g, '');
            if (cleanedTok) out.push(cleanedTok);
          }
          continue;
        }
      }
    }
    out.push(seg);
  }
  return out;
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

function isLineCoveredBySpans(lineNum, spans) {
  if (!Array.isArray(spans) || spans.length === 0) return false;
  for (const sp of spans) {
    if (sp.start === null || sp.end === null) return true;
    if (lineNum >= sp.start && lineNum <= sp.end) return true;
  }
  return false;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripReplaceBlocksForScan(mdText) {
  return String(mdText || '').replace(/^[ \t]*<<<REPLACE[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*REPLACE>>>[ \t]*$/gm, '');
}

function isTestFilePath(relFile) {
  const norm = String(relFile || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm) return false;
  return /(?:^|\/)(?:tests?|__tests__|spec|specs)\//i.test(norm)
    || /(?:^|\/)(?:verify[^/]*|test[^/]*|[^/]*\.(?:test|spec)|[^/]*_test|[^/]*Tests?)\.[a-z0-9]+$/i.test(norm);
}

module.exports = {
  splitPipeAware,
  stripWrappingQuotes,
  splitHygieneSegmentsUnified,
  splitCommaArgsOutsideQuotes,
  splitSpaceTokensOutsideQuotes,
  stripQuotedStrings,
  parseStepDepsTokensVerifier,
  decodePipeAnchorToken,
  isLineCoveredBySpans,
  escapeRegExp,
  stripReplaceBlocksForScan,
  isTestFilePath
};
