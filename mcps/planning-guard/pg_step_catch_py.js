'use strict';

/**
 * planning-guard v7.0.1 - Catch-Block & Python Unused-Import Scanners (pg_step_catch_py.js)
 * Architecture: Flat 185-File Acyclic DAG (imports only node:child_process)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const { execFileSync } = require('node:child_process');

const REGEX_START_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'yield',
  'await', 'in', 'instanceof', 'new', 'of', 'else', 'do', 'try',
  'finally', 'default'
]);

const PY_UNUSED_IMPORT_SCRIPT = [
  'import ast, json, re, sys',
  'items = json.loads(sys.stdin.read() or "[]")',
  'ident_rx = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")',
  'fails = []',
  'for it in items:',
  '    fpath = it["file"]',
  '    rel = it["rel"]',
  '    is_mod = bool(it.get("is_tracked_modified"))',
  '    added_nums = set(int(x) for x in (it.get("added_line_numbers") or []) if isinstance(x, int))',
  '    try:',
  '        with open(fpath, "r", encoding="utf-8-sig") as fh: src = fh.read()',
  '    except Exception:',
  '        continue',
  '    try:',
  '        tree = ast.parse(src, filename=fpath)',
  '    except SyntaxError:',
  '        continue',
  '    used = set()',
  '    for n in ast.walk(tree):',
  '        if isinstance(n, ast.Name) and isinstance(n.ctx, (ast.Load, ast.Del)): used.add(n.id)',
  '        elif isinstance(n, ast.Assign):',
  '            for t in n.targets:',
  '                if isinstance(t, ast.Name) and t.id == "__all__" and isinstance(n.value, (ast.List, ast.Tuple, ast.Set)):',
  '                    for elt in n.value.elts:',
  '                        if isinstance(elt, ast.Constant) and isinstance(elt.value, str): used.add(elt.value)',
  '        elif isinstance(n, (ast.AnnAssign, ast.arg)) and n.annotation is not None:',
  '            for sub in ast.walk(n.annotation):',
  '                if isinstance(sub, ast.Constant) and isinstance(sub.value, str): used.update(ident_rx.findall(sub.value))',
  '        elif isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.returns is not None:',
  '            for sub in ast.walk(n.returns):',
  '                if isinstance(sub, ast.Constant) and isinstance(sub.value, str): used.update(ident_rx.findall(sub.value))',
  '    src_lines = src.splitlines()',
  '    for n in ast.walk(tree):',
  '        if not isinstance(n, (ast.Import, ast.ImportFrom)): continue',
  '        if isinstance(n, ast.ImportFrom) and n.module == "__future__": continue',
  '        sl = max(1, getattr(n, "lineno", 1))',
  '        el = max(sl, getattr(n, "end_lineno", sl))',
  '        if any(("# noqa" in ln.lower() or "# type: ignore" in ln.lower()) for ln in src_lines[sl - 1:el]): continue',
  '        if is_mod and not any(ln in added_nums for ln in range(sl, el + 1)): continue',
  '        for alias in n.names:',
  '            if alias.name == "*": continue',
  '            a_s = getattr(alias, "lineno", None)',
  '            a_e = getattr(alias, "end_lineno", None)',
  '            if a_s is None: a_s, a_e = sl, el',
  '            else: a_e = max(a_s, a_e or a_s)',
  '            if is_mod and not any(ln in added_nums for ln in range(a_s, a_e + 1)): continue',
  '            bound = alias.asname or (alias.name.split(".")[0] if isinstance(n, ast.Import) else alias.name)',
  '            if bound and bound not in used: fails.append(f"{rel}:py_unused_import({bound}@L{a_s})")',
  'print(json.dumps(fails))'
].join('\n');

function advanceActiveCatchScanMode(text, i, ch, next, st) {
  if (st.inLine) {
    if (ch === '\n') { st.inLine = false; st.out += '\n'; }
    return i;
  }
  if (st.inBlock) {
    if (ch === '*' && next === '/') { st.inBlock = false; st.out += ' '; return i + 1; }
    if (ch === '\n') st.out += '\n';
    return i;
  }
  if (st.inQuote) {
    if (ch === '\\') return i + 1;
    if (ch === st.inQuote) { st.inQuote = null; st.out += ch; st.canStartRegex = false; st.prevNonWs = ch; }
    else if (ch === '\n') st.out += '\n';
    return i;
  }
  if (st.inRegex) {
    if (ch === '\\') return i + 1;
    if (ch === '\n') { st.inRegex = false; st.inRegexClass = false; st.out += '\n'; st.canStartRegex = true; return i; }
    if (ch === '[') { st.inRegexClass = true; return i; }
    if (ch === ']') { st.inRegexClass = false; return i; }
    if (ch === '/' && !st.inRegexClass) {
      st.inRegex = false;
      st.out += '/';
      let endIdx = i;
      while (endIdx + 1 < text.length && /[a-zA-Z]/.test(text[endIdx + 1])) endIdx++;
      st.canStartRegex = false;
      st.prevNonWs = '/';
      return endIdx;
    }
    return i;
  }
  return -1;
}

function stripJsCommentsAndStringsForCatchScan(src) {
  const text = String(src || '');
  const len = text.length;
  const st = { out: '', inLine: false, inBlock: false, inQuote: null, inRegex: false, inRegexClass: false, canStartRegex: true, prevNonWs: '' };
  for (let i = 0; i < len; i++) {
    const ch = text[i];
    const next = i + 1 < len ? text[i + 1] : '';
    const consumed = advanceActiveCatchScanMode(text, i, ch, next, st);
    if (consumed !== -1) { i = consumed; continue; }
    if (ch === '/' && next === '/') { st.inLine = true; i++; continue; }
    if (ch === '/' && next === '*') { st.inBlock = true; i++; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { st.inQuote = ch; st.out += ch; continue; }
    if (ch === '/' && st.canStartRegex) { st.inRegex = true; st.inRegexClass = false; st.out += '/ '; continue; }
    if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
      st.out += ch + next;
      i++;
      st.prevNonWs = ch;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(text[j])) j++;
      const word = text.slice(i, j);
      st.out += word;
      st.canStartRegex = st.prevNonWs !== '.' && REGEX_START_KEYWORDS.has(word);
      st.prevNonWs = word[word.length - 1];
      i = j - 1;
      continue;
    }
    st.out += ch;
    if (/\s/.test(ch)) continue;
    st.prevNonWs = ch;
    if (ch === ')' || ch === ']' || /[0-9]/.test(ch)) st.canStartRegex = false;
    else if ('([{,;:?=!&|^~+-*%<>/}'.includes(ch)) st.canStartRegex = true;
  }
  return st.out;
}

function skipJsQuotedOrComment(span, i) {
  const ch = span[i];
  const next = i + 1 < span.length ? span[i + 1] : '';
  if (ch === '/' && next === '/') {
    const nl = span.indexOf('\n', i + 2);
    return { kind: 'comment', next: nl === -1 ? span.length : nl + 1 };
  }
  if (ch === '/' && next === '*') {
    const close = span.indexOf('*/', i + 2);
    return { kind: 'comment', next: close === -1 ? span.length : close + 2 };
  }
  if (ch === '"' || ch === "'" || ch === '`') {
    let j = i + 1;
    while (j < span.length) {
      if (span[j] === '\\') { j += 2; continue; }
      if (span[j] === ch) return { kind: 'string', next: j + 1 };
      j++;
    }
    return { kind: 'string', next: span.length };
  }
  return null;
}

function skipWsAndComments(span, pos) {
  let i = pos;
  while (i < span.length) {
    if (/\s/.test(span[i])) { i++; continue; }
    const sk = skipJsQuotedOrComment(span, i);
    if (sk && sk.kind === 'comment') { i = sk.next; continue; }
    break;
  }
  return i;
}

function findCatchBodyOpen(span, afterCatchPos) {
  let pos = skipWsAndComments(span, afterCatchPos);
  if (span[pos] === '(') {
    let pDepth = 1;
    pos++;
    while (pos < span.length && pDepth > 0) {
      const sk = skipJsQuotedOrComment(span, pos);
      if (sk) { pos = sk.next; continue; }
      if (span[pos] === '(') pDepth++;
      else if (span[pos] === ')') pDepth--;
      pos++;
    }
    pos = skipWsAndComments(span, pos);
  }
  return span[pos] === '{' ? pos : -1;
}

function hasCommentInRawCatch(rawLines, startLine, endLine) {
  const span = rawLines.slice(Math.max(0, startLine - 1), endLine).join('\n');
  let i = 0;
  let prevNonWs = '';
  while (i < span.length) {
    const sk = skipJsQuotedOrComment(span, i);
    if (sk) { i = sk.next; continue; }
    const ch = span[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < span.length && /[A-Za-z0-9_$]/.test(span[j])) j++;
      const word = span.slice(i, j);
      if (word === 'catch' && prevNonWs !== '.') {
        const braceStart = findCatchBodyOpen(span, j);
        if (braceStart !== -1) {
          let depth = 1;
          let foundComment = false;
          let hasCode = false;
          let k = braceStart + 1;
          while (k < span.length && depth > 0) {
            const innerSk = skipJsQuotedOrComment(span, k);
            if (innerSk) {
              if (innerSk.kind === 'comment') foundComment = true;
              else hasCode = true;
              k = innerSk.next;
              continue;
            }
            const c = span[k];
            if (c === '{') { depth++; hasCode = true; }
            else if (c === '}') { depth--; if (depth > 0) hasCode = true; }
            else if (!/\s/.test(c)) { hasCode = true; }
            k++;
          }
          if (!hasCode && foundComment) return true;
          i = k;
          prevNonWs = '}';
          continue;
        }
      }
      prevNonWs = word[word.length - 1];
      i = j;
      continue;
    }
    prevNonWs = ch;
    i++;
  }
  return false;
}

function findEmptyCatchViolations(rel, scanText, allowedLineSet = null) {
  if (!/\.(?:js|mjs|cjs)$/i.test(String(rel || '')) || /(?:\.min|-mini)\.(?:js|mjs|cjs)$/i.test(String(rel || ''))) {
    return [];
  }
  const hasLineFilter = allowedLineSet instanceof Set;
  if (hasLineFilter && allowedLineSet.size === 0) return [];
  const masked = stripJsCommentsAndStringsForCatchScan(scanText);
  const rawLines = String(scanText || '').split('\n');
  const violations = [];
  const rx = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/g;
  let m;
  let lineNo = 1;
  let lastIdx = 0;
  while ((m = rx.exec(masked)) !== null) {
    for (let i = lastIdx; i < m.index; i++) {
      if (masked.charCodeAt(i) === 10) lineNo++;
    }
    lastIdx = m.index;
    let endLine = lineNo;
    const mText = m[0];
    for (let j = 0; j < mText.length; j++) {
      if (mText.charCodeAt(j) === 10) endLine++;
    }
    if (hasLineFilter) {
      let touchesAdded = false;
      for (let ln = lineNo; ln <= endLine; ln++) {
        if (allowedLineSet.has(ln)) { touchesAdded = true; break; }
      }
      if (!touchesAdded) continue;
    }
    const snippet = mText.replace(/\s+/g, ' ');
    const commentOnlyHint = hasCommentInRawCatch(rawLines, lineNo, endLine) ? '; comments are stripped by xplan audit' : '';
    violations.push(`${rel}@L${lineNo}: empty catch block "${snippet}" detected (handle or explicitly void the error, e.g. catch (err) { void err; })${commentOnlyHint}`);
    if (violations.length >= 5) break;
  }
  return violations;
}

function runPythonUnusedImportCheck(pyUnusedTargets) {
  if (!Array.isArray(pyUnusedTargets) || pyUnusedTargets.length === 0) return [];
  const pyExecOpts = {
    input: JSON.stringify(pyUnusedTargets),
    encoding: 'utf8',
    maxBuffer: 2 * 1024 * 1024,
    timeout: 15000,
    windowsHide: true
  };
  const pyBins = [
    ['python', ['-S', '-c', PY_UNUSED_IMPORT_SCRIPT]],
    ['python3', ['-S', '-c', PY_UNUSED_IMPORT_SCRIPT]],
    ['py', ['-3', '-S', '-c', PY_UNUSED_IMPORT_SCRIPT]]
  ];
  for (const [pyBin, pyArgs] of pyBins) {
    try {
      const pyOut = execFileSync(pyBin, pyArgs, pyExecOpts);
      const parsedPyFails = JSON.parse(String(pyOut || '[]').trim() || '[]');
      return Array.isArray(parsedPyFails) ? parsedPyFails : [];
    } catch (pyErr) {
      if (pyErr && pyErr.code === 'ENOENT') continue;
      return [];
    }
  }
  return [];
}

module.exports = {
  stripJsCommentsAndStringsForCatchScan,
  findEmptyCatchViolations,
  runPythonUnusedImportCheck
};
