/**
 * planning-guard v7.0.1 - Verifier Probe Lexer & Allowlist Parser (pg_verifier_probe_parse.js)
 * Architecture: Flat 185-File Acyclic DAG (pure leaf, zero local imports, zero Node builtins)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const MUTATING_PROBE_PATTERN = /^(?:rm|del|erase|rmdir|rd|mv|move|cp|copy|touch|mkdir|chmod|chown|svn\s+(?:revert|commit|delete|rm|mv|add|propset|propdel|update|up|switch|merge)|git\s+(?:reset|checkout|restore|clean|commit|push|pull|merge|rebase|stash|rm|mv|add)|npm\s+(?:install|i|ci|uninstall|update|run|exec)|npx|yarn|pnpm)\b/i;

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
    if (ch === "'" || ch === '"') { inQuote = ch; continue; }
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
    if (ch === "'" || ch === '"') { inQuote = ch; out += ' '; continue; }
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
    if (ch === '"' || ch === "'") { inQuote = ch; cur += ch; continue; }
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
      if (ch === "'") inQuote = null;
      else cur += ch;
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
      if (ch === '"') inQuote = null;
      else cur += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) { tokens.push(cur); cur = ''; hasToken = false; }
      continue;
    }
    if (ch === "'" || ch === '"') { inQuote = ch; hasToken = true; continue; }
    cur += ch;
    hasToken = true;
  }
  if (inQuote !== null) return { ok: false, error: 'Unclosed quote in probe command.' };
  if (hasToken) tokens.push(cur);
  return { ok: true, tokens };
}

function validateProbeRuntimeBinary(bin, args, seg, stepNum) {
  if (/^node(?:\.exe)?$/i.test(bin)) {
    if (args.some(a => /^(?:--(?:eval|print)(?:=|$)|-[A-Za-z]*[ep])/i.test(a))) {
      return { handled: true, err: `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Inline eval/shell command is disallowed in read-only [PROBE_${stepNum}]: ${seg}` };
    }
    if (args.some(a => /^(?:--require(?:=|$)|--import(?:=|$)|--loader(?:=|$)|--experimental-loader(?:=|$)|-[A-Za-z]*r)/i.test(a))) {
      return { handled: true, err: `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Node preload/loader flags (-r/--require/--import/--loader/--experimental-loader) are disallowed in [PROBE_${stepNum}].` };
    }
    if (args.length < 2 || (args[0] !== '--check' && args[0] !== '-c')) {
      return { handled: true, err: `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Probe command must start with an allowlisted read-only prefix (node --check/-c, python -m py_compile, git status/diff, svn status/diff, rg, fd): ${seg}` };
    }
    if (args.slice(1).some(a => !a || a.startsWith('-'))) {
      return { handled: true, err: `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Extra Node flags or empty file arguments are disallowed in read-only [PROBE_${stepNum}]: ${seg}` };
    }
    return { handled: true, err: null };
  }
  if (/^python(?:\d+(?:\.\d+)?)?(?:\.exe)?$/i.test(bin)) {
    if (args.some(a => /^(?:--command(?:=|$)|-[A-Za-z]*c)/i.test(a))) {
      return { handled: true, err: `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Inline eval/shell command is disallowed in read-only [PROBE_${stepNum}]: ${seg}` };
    }
    if (args.length < 3 || args[0] !== '-m' || args[1] !== 'py_compile') {
      return { handled: true, err: `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Probe command must start with an allowlisted read-only prefix (node --check/-c, python -m py_compile, git status/diff, svn status/diff, rg, fd): ${seg}` };
    }
    if (args.slice(2).some(a => !a || a.startsWith('-'))) {
      return { handled: true, err: `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Extra Python flags or empty file arguments are disallowed in read-only [PROBE_${stepNum}]: ${seg}` };
    }
    return { handled: true, err: null };
  }
  return { handled: false, err: null };
}

function validateProbeVcsOrSearchBinary(bin, args, seg, stepNum) {
  if (/^git(?:\.exe)?$/i.test(bin)) {
    const sub = String(args[0] || '').toLowerCase();
    if (sub !== 'status' && sub !== 'diff') {
      if (MUTATING_PROBE_PATTERN.test(`${bin} ${args[0] || ''}`.trim())) {
        return { handled: true, err: `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Mutating command is disallowed in read-only [PROBE_${stepNum}]: ${seg}` };
      }
      return { handled: true, err: `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Probe command must start with an allowlisted read-only prefix (node --check/-c, python -m py_compile, git status/diff, svn status/diff, rg, fd): ${seg}` };
    }
    if (args.slice(1).some(a => /^--output(?:=|$)/i.test(a))) {
      return { handled: true, err: `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: git diff --output is disallowed in [PROBE_${stepNum}].` };
    }
    if (args.slice(1).some(a => /^(?:--ext-diff|--exec-path(?:=|$)|--config-env(?:=|$)|--upload-pack(?:=|$)|--receive-pack(?:=|$)|-c)$/i.test(a))) {
      return { handled: true, err: `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Disallowed git execution/config flag in read-only [PROBE_${stepNum}]: ${seg}` };
    }
    return { handled: true, err: null };
  }
  if (/^svn(?:\.exe)?$/i.test(bin)) {
    const sub = String(args[0] || '').toLowerCase();
    if (sub !== 'status' && sub !== 'diff') {
      if (MUTATING_PROBE_PATTERN.test(`${bin} ${args[0] || ''}`.trim())) {
        return { handled: true, err: `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Mutating command is disallowed in read-only [PROBE_${stepNum}]: ${seg}` };
      }
      return { handled: true, err: `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Probe command must start with an allowlisted read-only prefix (node --check/-c, python -m py_compile, git status/diff, svn status/diff, rg, fd): ${seg}` };
    }
    if (args.slice(1).some(a => /^(?:--diff-cmd|--invoke-diff-cmd|--editor-cmd|--merge-cmd|--config-option)(?:=|$)/i.test(a))) {
      return { handled: true, err: `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Disallowed svn external command flag in read-only [PROBE_${stepNum}]: ${seg}` };
    }
    return { handled: true, err: null };
  }
  if (/^rg(?:\.exe)?$/i.test(bin)) {
    if (args.some(a => /^(?:--pre|--pre-glob)(?:=|$)/i.test(a))) {
      return { handled: true, err: `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: rg --pre preprocessor execution is disallowed in [PROBE_${stepNum}].` };
    }
    return { handled: true, err: null };
  }
  if (/^fd(?:\.exe)?$/i.test(bin)) {
    if (args.some(a => /^(?:--exec(?:=|$)|--exec-batch(?:=|$)|-[A-Za-z]*[xX])/.test(a))) {
      return { handled: true, err: `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: fd command execution flags (-x/-X/--exec) are disallowed in [PROBE_${stepNum}].` };
    }
    return { handled: true, err: null };
  }
  return { handled: false, err: null };
}

function validateParsedProbeSegment(bin, args, seg, stepNum) {
  if (!bin || /[\\/]/.test(bin)) {
    return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Probe command must start with an allowlisted bare read-only executable (node, python, git, svn, rg, fd): ${seg}`;
  }
  if (/^(?:pwsh|powershell)(?:\.exe)?$/i.test(bin)) {
    return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Inline eval/shell command is disallowed in read-only [PROBE_${stepNum}]: ${seg}`;
  }
  const rtRes = validateProbeRuntimeBinary(bin, args, seg, stepNum);
  if (rtRes.handled) return rtRes.err;
  const vcsRes = validateProbeVcsOrSearchBinary(bin, args, seg, stepNum);
  if (vcsRes.handled) return vcsRes.err;
  if (MUTATING_PROBE_PATTERN.test(`${bin} ${args[0] || ''}`.trim())) {
    return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Mutating command is disallowed in read-only [PROBE_${stepNum}]: ${seg}`;
  }
  return `BLOCKED_BY_NON_READONLY_PROBE [Step ${stepNum}]: Probe command must start with an allowlisted read-only prefix (node --check/-c, python -m py_compile, git status/diff, svn status/diff, rg, fd): ${seg}`;
}

module.exports = {
  consumeDoubleQuotedBackslashes,
  hasUnsafeSubstOutsideSingleQuotes,
  extractUnquotedProbeText,
  splitUnquotedAnd,
  tokenizeProbeArgs,
  validateParsedProbeSegment
};
