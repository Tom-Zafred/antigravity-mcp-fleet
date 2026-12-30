/**
 * planning-guard v7.0.1 - Verifier JS Lexical Scanner (pg_verifier_js_scan.js)
 * Architecture: Flat 185-File Acyclic DAG (pure leaf, zero local imports, zero Node builtins)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const REGEX_PREV_KW_RX = /^(?:return|throw|case|in|of|instanceof|typeof|void|delete|new|else|do|yield|await)$/;

function recordTopLevelObjectKey(rawToken, keys) {
  const seg = rawToken.trim();
  if (!seg) return false;
  if (seg.startsWith('...')) return true;
  const colonMatch = seg.match(/^(?:['"`]([A-Za-z0-9_$]+)['"`]|([A-Za-z_$][A-Za-z0-9_$]*))\s*:/);
  if (colonMatch) {
    keys.add(colonMatch[1] || colonMatch[2]);
    return false;
  }
  const methodMatch = seg.match(/^(?:async\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/);
  if (methodMatch) {
    keys.add(methodMatch[1]);
    return false;
  }
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(seg)) {
    keys.add(seg);
  }
  return false;
}

function extractTopLevelObjectKeys(objBody) {
  const keys = new Set();
  let dynamic = false;
  let depth = 0;
  let token = '';
  let inStr = null;
  for (let i = 0; i < objBody.length; i++) {
    const ch = objBody[i];
    if (inStr) {
      if (ch === '\\') {
        if (depth === 0) token += ch + (objBody[i + 1] || '');
        i++;
        continue;
      }
      if (ch === inStr) inStr = null;
      if (depth === 0) token += ch;
      continue;
    }
    if (ch === '/' && objBody[i + 1] === '/') {
      while (i < objBody.length && objBody[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && objBody[i + 1] === '*') {
      i += 2;
      while (i < objBody.length && !(objBody[i] === '*' && objBody[i + 1] === '/')) i++;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      inStr = ch;
      if (depth === 0) token += ch;
      continue;
    }
    if (ch === '{' || ch === '(' || ch === '[') {
      if (depth === 0) token += ch;
      depth++;
      continue;
    }
    if (ch === '}' || ch === ')' || ch === ']') {
      if (depth > 0) depth--;
      if (depth === 0) token += ch;
      continue;
    }
    if (ch === ',' && depth === 0) {
      if (recordTopLevelObjectKey(token, keys)) dynamic = true;
      token = '';
      continue;
    }
    if (depth === 0) token += ch;
  }
  if (recordTopLevelObjectKey(token, keys)) dynamic = true;
  return { keys, dynamic };
}

function maskJsChar(s, out, idx) {
  out[idx] = s[idx] === '\n' ? '\n' : (s[idx] === '\r' ? '\r' : ' ');
}

function resetJsTokenWord(st, lastNonWs, expectRegex) {
  st.expectRegex = expectRegex;
  st.lastNonWs = lastNonWs;
  st.lastWord = '';
  st.wordBeforeParen = '';
  st.lastTokenIsBareFrom = false;
}

function scanJsTemplateStep(s, out, st) {
  const ch = s[st.i];
  const next = s[st.i + 1];
  if (ch === '\\') {
    maskJsChar(s, out, st.i);
    if (st.i + 1 < s.length) {
      maskJsChar(s, out, st.i + 1);
      st.i += 2;
    } else {
      st.i++;
    }
    return;
  }
  if (ch === '`') {
    out[st.i] = ch;
    st.inTemplate = false;
    resetJsTokenWord(st, '`', false);
    st.i++;
    return;
  }
  if (ch === '$' && next === '{') {
    out[st.i] = '$';
    out[st.i + 1] = '{';
    st.tplStack.push(st.braceDepth);
    st.braceDepth++;
    st.inTemplate = false;
    resetJsTokenWord(st, '{', true);
    st.i += 2;
    return;
  }
  maskJsChar(s, out, st.i);
  st.i++;
}

function scanJsLineOrBlockComment(s, out, i) {
  const ch = s[i];
  const next = s[i + 1];
  if (ch === '/' && next === '/') {
    while (i < s.length && s[i] !== '\n') {
      maskJsChar(s, out, i);
      i++;
    }
    return i;
  }
  if (ch === '/' && next === '*') {
    maskJsChar(s, out, i);
    maskJsChar(s, out, i + 1);
    i += 2;
    while (i < s.length) {
      if (s[i] === '*' && s[i + 1] === '/') {
        maskJsChar(s, out, i);
        maskJsChar(s, out, i + 1);
        i += 2;
        break;
      }
      maskJsChar(s, out, i);
      i++;
    }
    return i;
  }
  return -1;
}

function scanJsRegexLiteral(s, out, i) {
  out[i] = '/';
  i++;
  let inClass = false;
  while (i < s.length) {
    const rc = s[i];
    if (rc === '\\' && i + 1 < s.length && s[i + 1] !== '\n') {
      maskJsChar(s, out, i);
      maskJsChar(s, out, i + 1);
      i += 2;
      continue;
    }
    if (rc === '[') {
      inClass = true;
      maskJsChar(s, out, i);
      i++;
      continue;
    }
    if (rc === ']') {
      inClass = false;
      maskJsChar(s, out, i);
      i++;
      continue;
    }
    if (rc === '/' && !inClass) {
      out[i] = '/';
      i++;
      break;
    }
    if (rc === '\n') {
      out[i] = '\n';
      i++;
      break;
    }
    maskJsChar(s, out, i);
    i++;
  }
  return i;
}

function scanJsQuotedLiteral(s, out, i, keepStr) {
  const quote = s[i];
  out[i] = quote;
  i++;
  while (i < s.length) {
    const sc = s[i];
    if (sc === '\\') {
      if (keepStr) {
        out[i] = sc;
        if (i + 1 < s.length) out[i + 1] = s[i + 1];
      } else {
        maskJsChar(s, out, i);
        if (i + 1 < s.length) maskJsChar(s, out, i + 1);
      }
      i += (i + 1 < s.length) ? 2 : 1;
      continue;
    }
    if (sc === quote) {
      out[i] = quote;
      i++;
      break;
    }
    if (keepStr) out[i] = sc;
    else maskJsChar(s, out, i);
    i++;
  }
  return i;
}

function scanJsWordOrPunct(s, out, st) {
  const ch = s[st.i];
  if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
    out[st.i] = ch;
    st.i++;
    return;
  }
  if (/[A-Za-z_$]/.test(ch)) {
    const prevNonWsBeforeWord = st.lastNonWs;
    let j = st.i;
    while (j + 1 < s.length && /[A-Za-z0-9_$]/.test(s[j + 1])) j++;
    const word = s.slice(st.i, j + 1);
    for (let k = st.i; k <= j; k++) out[k] = s[k];
    st.expectRegex = REGEX_PREV_KW_RX.test(word);
    st.lastNonWs = s[j];
    st.lastWord = word;
    st.wordBeforeParen = '';
    st.lastTokenIsBareFrom = (word === 'from' && prevNonWsBeforeWord !== '.');
    st.i = j + 1;
    return;
  }
  if (/[0-9]/.test(ch)) {
    out[st.i] = ch;
    resetJsTokenWord(st, ch, false);
    st.i++;
    return;
  }
  out[st.i] = ch;
  if (ch === '{') {
    st.braceDepth++;
    st.expectRegex = true;
    st.wordBeforeParen = '';
  } else if (ch === '}') {
    if (st.braceDepth > 0) st.braceDepth--;
    if (st.tplStack.length > 0 && st.braceDepth === st.tplStack[st.tplStack.length - 1]) {
      st.tplStack.pop();
      st.inTemplate = true;
    }
    st.expectRegex = false;
    st.wordBeforeParen = '';
  } else if (ch === '(') {
    st.wordBeforeParen = st.lastWord;
    st.expectRegex = true;
  } else if (ch === ')' || ch === ']') {
    st.expectRegex = false;
    st.wordBeforeParen = '';
  } else {
    st.expectRegex = /[[\],;:?=!&|^~+\-*%<>]/.test(ch);
    st.wordBeforeParen = '';
  }
  st.lastNonWs = ch;
  st.lastWord = '';
  st.lastTokenIsBareFrom = false;
  st.i++;
}

function stripJsCommentsAndLiterals(src, opts = {}) {
  const s = String(src || '');
  const preserveRequireSpecifiers = Boolean(opts && opts.preserveRequireSpecifiers);
  const out = new Array(s.length);
  const st = {
    i: 0,
    expectRegex: true,
    inTemplate: false,
    braceDepth: 0,
    tplStack: [],
    lastNonWs: '',
    lastWord: '',
    wordBeforeParen: '',
    lastTokenIsBareFrom: false
  };
  while (st.i < s.length) {
    const ch = s[st.i];
    if (st.inTemplate) {
      scanJsTemplateStep(s, out, st);
      continue;
    }
    const afterComment = scanJsLineOrBlockComment(s, out, st.i);
    if (afterComment !== -1) {
      st.i = afterComment;
      continue;
    }
    if (ch === '/' && st.expectRegex) {
      st.i = scanJsRegexLiteral(s, out, st.i);
      resetJsTokenWord(st, '/', false);
      continue;
    }
    if (ch === "'" || ch === '"') {
      const keepStr = preserveRequireSpecifiers && (
        st.lastTokenIsBareFrom || (st.lastNonWs === '(' && st.wordBeforeParen === 'require')
      );
      st.i = scanJsQuotedLiteral(s, out, st.i, keepStr);
      resetJsTokenWord(st, ch, false);
      continue;
    }
    if (ch === '`') {
      out[st.i] = '`';
      st.inTemplate = true;
      st.lastNonWs = '`';
      st.lastWord = '';
      st.wordBeforeParen = '';
      st.lastTokenIsBareFrom = false;
      st.i++;
      continue;
    }
    scanJsWordOrPunct(s, out, st);
  }
  return out.join('');
}

module.exports = {
  extractTopLevelObjectKeys,
  stripJsCommentsAndLiterals
};
