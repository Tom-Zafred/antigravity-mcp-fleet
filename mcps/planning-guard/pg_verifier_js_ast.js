/**
 * planning-guard v7.0.1 - Verifier JS/SQL Structural Analyser (pg_verifier_js_ast.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_verifier_js_scan only)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const { extractTopLevelObjectKeys, stripJsCommentsAndLiterals } = require('./pg_verifier_js_scan');

const DUP_FN_TOP_RX = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/;
const DUP_FN_REGEX_PREV_KW_RX = /^(?:return|case|throw|typeof|in|of|void|delete|new|yield|await)$/;

function stepDupScanActiveMode(rawLine, idx, scan, lineSt) {
  const ch = rawLine[idx];
  const next = rawLine[idx + 1];
  if (scan.inBlockComment) {
    if (ch === '*' && next === '/') {
      scan.inBlockComment = false;
      return idx + 1;
    }
    return idx;
  }
  if (scan.inTemplate) {
    if (ch === '\\') return idx + 1;
    if (ch === '`') {
      scan.inTemplate = false;
      lineSt.expectRegex = false;
    }
    return idx;
  }
  if (lineSt.inQuote) {
    if (ch === '\\') return idx + 1;
    if (ch === lineSt.inQuote) {
      lineSt.inQuote = null;
      lineSt.expectRegex = false;
    }
    return idx;
  }
  if (lineSt.inRegex) {
    if (ch === '\\') return idx + 1;
    if (lineSt.inRegexClass) {
      if (ch === ']') lineSt.inRegexClass = false;
      return idx;
    }
    if (ch === '[') {
      lineSt.inRegexClass = true;
      return idx;
    }
    if (ch === '/') {
      lineSt.inRegex = false;
      lineSt.expectRegex = false;
    }
    return idx;
  }
  return -1;
}

function advanceDupScanLineState(rawLine, scan) {
  const lineSt = { inQuote: null, inRegex: false, inRegexClass: false, expectRegex: true };
  for (let i = 0; i < rawLine.length; i++) {
    const advanced = stepDupScanActiveMode(rawLine, i, scan, lineSt);
    if (advanced !== -1) {
      i = advanced;
      continue;
    }
    const ch = rawLine[i];
    const next = rawLine[i + 1];
    if (ch === '/' && next === '/') break;
    if (ch === '/' && next === '*') {
      scan.inBlockComment = true;
      i++;
      continue;
    }
    if (ch === '/' && lineSt.expectRegex) {
      lineSt.inRegex = true;
      lineSt.inRegexClass = false;
      continue;
    }
    if (ch === '`') {
      scan.inTemplate = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      lineSt.inQuote = ch;
      continue;
    }
    if (/\s/.test(ch)) continue;
    if ('=([{,:;!?&|^~+-*%<>'.includes(ch)) {
      lineSt.expectRegex = true;
    } else if (/[A-Za-z0-9_$]/.test(ch)) {
      let j = i;
      while (j + 1 < rawLine.length && /[A-Za-z0-9_$]/.test(rawLine[j + 1])) j++;
      lineSt.expectRegex = DUP_FN_REGEX_PREV_KW_RX.test(rawLine.slice(i, j + 1));
      i = j;
    } else {
      lineSt.expectRegex = false;
    }
  }
}

function findDuplicateTopLevelJsFunctions(sourceText) {
  const lines = String(sourceText || '').split(/\r?\n/);
  const seen = new Set();
  const dups = [];
  const reported = new Set();
  const scan = { inBlockComment: false, inTemplate: false };
  for (const rawLine of lines) {
    if (!scan.inBlockComment && !scan.inTemplate) {
      const m = rawLine.match(DUP_FN_TOP_RX);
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
    advanceDupScanLineState(rawLine, scan);
  }
  return dups;
}

function scanSqlLiteralsAndCode(sqlText) {
  const s = String(sqlText || '');
  const codeParts = [];
  const literals = [];
  let i = 0;
  let line = 1;
  while (i < s.length) {
    const ch = s[i];
    const next = s[i + 1];
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < s.length && s[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) {
        if (s[i] === '\n') line++;
        i++;
      }
      i += 2;
      codeParts.push(' ');
      continue;
    }
    const prev = i > 0 ? s[i - 1] : '';
    const isPrefixedUnicode = (ch === 'N' || ch === 'n') && next === "'" && (!prev || !/[A-Za-z0-9_$@]/.test(prev));
    if (ch === "'" || isPrefixedUnicode) {
      const prefixed = ch !== "'";
      const startLine = line;
      if (prefixed) i++;
      i++;
      let val = '';
      while (i < s.length) {
        if (s[i] === "'") {
          if (s[i + 1] === "'") {
            val += "'";
            i += 2;
            continue;
          }
          i++;
          break;
        }
        if (s[i] === '\n') line++;
        val += s[i];
        i++;
      }
      literals.push({ prefixed, value: val, line: startLine });
      codeParts.push("''");
      continue;
    }
    if (ch === '\n') line++;
    codeParts.push(ch);
    i++;
  }
  return { code: codeParts.join(''), literals };
}

function findModuleExportsObjectKeys(text, stripped, names) {
  const modExpRx = /\bmodule\.exports\s*=\s*\{/g;
  let modExpMatch;
  let lastTopLevelModExp = null;
  let lastAnyModExp = null;
  const braceDepthAt = (limit) => {
    let d = 0;
    for (let k = 0; k < limit; k++) {
      if (stripped[k] === '{') d++;
      else if (stripped[k] === '}' && d > 0) d--;
    }
    return d;
  };
  while ((modExpMatch = modExpRx.exec(stripped)) !== null) {
    if (modExpMatch.index > 0 && stripped[modExpMatch.index - 1] === '.') continue;
    const hit = { index: modExpMatch.index, depth: braceDepthAt(modExpMatch.index) };
    lastAnyModExp = hit;
    if (hit.depth === 0) lastTopLevelModExp = hit;
  }
  const chosenModExp = lastTopLevelModExp || lastAnyModExp;
  if (!chosenModExp) {
    return { dynamic: /\bmodule\.exports\s*=/.test(stripped), sawStatic: false };
  }
  const braceStart = stripped.indexOf('{', chosenModExp.index);
  let depth = 0;
  let braceEnd = -1;
  for (let i = braceStart; i < stripped.length; i++) {
    if (stripped[i] === '{') depth++;
    else if (stripped[i] === '}') {
      depth--;
      if (depth === 0) { braceEnd = i; break; }
    }
  }
  if (braceEnd <= braceStart) return { dynamic: true, sawStatic: false };
  const parsed = extractTopLevelObjectKeys(text.slice(braceStart + 1, braceEnd));
  if (parsed.dynamic) return { dynamic: true, sawStatic: false };
  for (const k of parsed.keys) names.add(k);
  return { dynamic: false, sawStatic: true };
}

function collectPatternExports(stripped, names) {
  let sawStatic = false;
  const propExpRx = /(?:^|[\s;])(?:module\.)?exports\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=/g;
  let pm;
  while ((pm = propExpRx.exec(stripped)) !== null) {
    names.add(pm[1]);
    sawStatic = true;
  }
  const esmDeclRx = /^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm;
  let em;
  while ((em = esmDeclRx.exec(stripped)) !== null) {
    names.add(em[1]);
    sawStatic = true;
  }
  const esmListRx = /^\s*export\s*\{([^}]+)\}(?:\s*from\s*['"][^'"]+['"])?/gm;
  let elm;
  while ((elm = esmListRx.exec(stripped)) !== null) {
    if (/\bfrom\s*['"]/.test(elm[0])) return { dynamic: true, sawStatic };
    for (const rawItem of elm[1].split(',')) {
      const clean = rawItem.trim();
      if (!clean) continue;
      const parts = clean.split(/\s+as\s+/);
      const exported = (parts[1] || parts[0] || '').trim();
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(exported)) {
        names.add(exported);
        sawStatic = true;
      }
    }
  }
  return { dynamic: false, sawStatic };
}

function extractJsExportsInfo(src) {
  const text = String(src || '');
  const stripped = stripJsCommentsAndLiterals(text);
  const names = new Set();
  if (/Object\.assign\s*\(\s*(?:module\.)?exports\b/.test(stripped)
    || /Object\.defineProperty\s*\(\s*(?:module\.)?exports\b/.test(stripped)
    || /\bexport\s+\*\s+from\b/.test(stripped)
    || /\bmodule\.exports\s*=\s*require\s*\(/.test(stripped)
    || /\bmodule\.exports\s*\[/.test(stripped)
    || /\bexports\s*\[/.test(stripped)) {
    return { dynamic: true, names };
  }
  const modRes = findModuleExportsObjectKeys(text, stripped, names);
  if (modRes.dynamic) return { dynamic: true, names };
  const patRes = collectPatternExports(stripped, names);
  if (patRes.dynamic) return { dynamic: true, names };
  if ((!modRes.sawStatic && !patRes.sawStatic) || names.size === 0) return { dynamic: true, names };
  return { dynamic: false, names };
}

module.exports = {
  findDuplicateTopLevelJsFunctions,
  scanSqlLiteralsAndCode,
  extractJsExportsInfo
};
