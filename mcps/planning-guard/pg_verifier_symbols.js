/**
 * planning-guard v7.0.1 - Verifier Symbol Bounds & Locator Helpers (pg_verifier_symbols.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_verifier_tokens only)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const { escapeRegExp } = require('./pg_verifier_tokens');

const SYMBOL_REGEX_PREV_WORDS = /^(?:return|throw|case|delete|void|typeof|yield|await|in|instanceof|new|else|do|of)$/;

function estimatePythonSymbolEndLine(lines, startIdx, first) {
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

function scanSymbolRegexCol(ln, startCol) {
  let c = startCol + 1;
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
  return c;
}

function stepSymbolActiveMode(ln, c, st) {
  const ch = ln[c];
  const next = c + 1 < ln.length ? ln[c + 1] : '';
  if (st.inBlockComment) {
    if (ch === '*' && next === '/') { st.inBlockComment = false; return c + 1; }
    return c;
  }
  if (st.inQuote) {
    if (ch === '\\') return c + 1;
    if (ch === st.inQuote) {
      st.inQuote = null;
      st.canStartRegex = false;
      st.afterDot = false;
    }
    return c;
  }
  if (st.inTemplateText) {
    if (ch === '\\') return c + 1;
    if (ch === '`') {
      st.inTemplateText = false;
      st.canStartRegex = false;
      st.afterDot = false;
      return c;
    }
    if (ch === '$' && next === '{') {
      st.inTemplateText = false;
      st.templateBraceStack.push(0);
      st.canStartRegex = true;
      st.afterDot = false;
      return c + 1;
    }
    return c;
  }
  return -1;
}

function updateSymbolBraceState(ch, next, st) {
  if ((ch === '+' || ch === '-') && next === ch) {
    st.canStartRegex = false;
    return { skipNext: true, closed: false };
  }
  if (ch === '(') {
    if (!st.sawOpen && st.templateBraceStack.length === 0) st.parenDepth++;
    st.canStartRegex = true;
    return { skipNext: false, closed: false };
  }
  if (ch === ')') {
    if (!st.sawOpen && st.templateBraceStack.length === 0 && st.parenDepth > 0) st.parenDepth--;
    st.canStartRegex = false;
    return { skipNext: false, closed: false };
  }
  if (ch === ']') {
    st.canStartRegex = false;
    return { skipNext: false, closed: false };
  }
  if (ch === '{') {
    if (st.templateBraceStack.length > 0) st.templateBraceStack[st.templateBraceStack.length - 1]++;
    else if (st.sawOpen || st.parenDepth === 0) { st.depth++; st.sawOpen = true; }
    st.canStartRegex = true;
    return { skipNext: false, closed: false };
  }
  if (ch === '}') {
    if (st.templateBraceStack.length > 0) {
      const topIdx = st.templateBraceStack.length - 1;
      if (st.templateBraceStack[topIdx] > 0) { st.templateBraceStack[topIdx]--; st.canStartRegex = true; }
      else { st.templateBraceStack.pop(); st.inTemplateText = true; st.canStartRegex = false; }
      return { skipNext: false, closed: false };
    }
    if (!st.sawOpen && st.parenDepth > 0) { st.canStartRegex = true; return { skipNext: false, closed: false }; }
    st.depth--;
    if (st.sawOpen && st.depth <= 0) return { skipNext: false, closed: true };
    st.canStartRegex = true;
    return { skipNext: false, closed: false };
  }
  st.canStartRegex = true;
  return { skipNext: false, closed: false };
}

function scanSymbolLineChars(ln, st) {
  for (let c = 0; c < ln.length; c++) {
    const activeEnd = stepSymbolActiveMode(ln, c, st);
    if (activeEnd !== -1) { c = activeEnd; continue; }
    const ch = ln[c];
    const next = c + 1 < ln.length ? ln[c + 1] : '';
    if (ch === '/' && next === '/') break;
    if (ch === '/' && next === '*') { st.inBlockComment = true; c++; continue; }
    if (ch === '/' && st.canStartRegex) {
      c = scanSymbolRegexCol(ln, c);
      st.canStartRegex = false;
      st.afterDot = false;
      continue;
    }
    if (ch === '"' || ch === "'") { st.inQuote = ch; st.afterDot = false; continue; }
    if (ch === '`') { st.inTemplateText = true; st.afterDot = false; continue; }
    if (ch === ' ' || ch === '\t') continue;
    if (ch === '.') { st.afterDot = true; st.canStartRegex = false; continue; }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      let endW = c + 1;
      while (endW < ln.length && /[A-Za-z0-9_$]/.test(ln[endW])) endW++;
      st.canStartRegex = !st.afterDot && SYMBOL_REGEX_PREV_WORDS.test(ln.slice(c, endW));
      st.afterDot = false;
      c = endW - 1;
      continue;
    }
    st.afterDot = false;
    const br = updateSymbolBraceState(ch, next, st);
    if (br.skipNext) c++;
    if (br.closed) return true;
  }
  return false;
}

function estimateSymbolEndLine(lines, startIdx) {
  if (!Array.isArray(lines) || startIdx < 0 || startIdx >= lines.length) return startIdx + 1;
  const first = String(lines[startIdx] || '');
  if (/^\s*(?:async\s+)?(?:def|class)\s+/.test(first) && /:\s*(?:#.*)?$/.test(first)) {
    return estimatePythonSymbolEndLine(lines, startIdx, first);
  }
  const st = {
    depth: 0, parenDepth: 0, sawOpen: false, inBlockComment: false,
    inQuote: null, inTemplateText: false, templateBraceStack: [],
    canStartRegex: true, afterDot: false
  };
  const maxScan = Math.min(lines.length, startIdx + 2500);
  for (let i = startIdx; i < maxScan; i++) {
    const ln = String(lines[i] || '');
    if (scanSymbolLineChars(ln, st)) return i + 1;
    if (st.inQuote) {
      let bsCount = 0;
      for (let k = ln.length - 1; k >= 0 && ln[k] === '\\'; k--) bsCount++;
      if (bsCount % 2 === 0) st.inQuote = null;
    }
  }
  return Math.min(lines.length, startIdx + 15);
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
    if (patterns.some(rx => rx.test(fileLines[i]))) matches.push(i + 1);
  }
  return matches;
}

module.exports = {
  estimateSymbolEndLine,
  findSymbolLineInFile
};
