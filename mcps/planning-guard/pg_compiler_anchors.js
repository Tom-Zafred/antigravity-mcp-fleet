/**
 * planning-guard v7.0.1 - L2 Compiler Symbol Anchor & Patch Block Helpers (pg_compiler_anchors.js)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const vm = require('node:vm');

function detectSymbolBlockEndLine(lines, startIdx, langKind = 'brace') {
  if (!Array.isArray(lines) || startIdx < 0 || startIdx >= lines.length) return startIdx + 1;
  const maxIdx = Math.min(lines.length - 1, startIdx + 500);
  if (langKind === 'python') {
    const baseIndent = (lines[startIdx].match(/^[ \t]*/) || [''])[0].replace(/\t/g, '    ').length;
    let lastBodyIdx = startIdx;
    for (let j = startIdx + 1; j <= maxIdx; j++) {
      const ln = lines[j];
      if (/^\s*(?:#.*)?$/.test(ln)) continue;
      const indent = (ln.match(/^[ \t]*/) || [''])[0].replace(/\t/g, '    ').length;
      if (indent <= baseIndent) break;
      lastBodyIdx = j;
    }
    return lastBodyIdx + 1;
  }
  let depth = 0;
  let seenOpen = false;
  let inBlockComment = false;
  for (let j = startIdx; j <= maxIdx; j++) {
    const ln = lines[j];
    let inQuote = null;
    for (let k = 0; k < ln.length; k++) {
      const ch = ln[k];
      const next = k + 1 < ln.length ? ln[k + 1] : '';
      if (inBlockComment) {
        if (ch === '*' && next === '/') { inBlockComment = false; k++; }
        continue;
      }
      if (inQuote) {
        if (ch === '\\') { k++; continue; }
        if (ch === inQuote) inQuote = null;
        continue;
      }
      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') { inBlockComment = true; k++; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { inQuote = ch; continue; }
      if (ch === '{') { depth++; seenOpen = true; }
      else if (ch === '}') {
        depth--;
        if (seenOpen && depth <= 0) return j + 1;
      }
    }
    if (!seenOpen && j > startIdx && /;\s*$/.test(ln)) return j + 1;
  }
  return startIdx + 1;
}

function resolveSymbolOrTextAnchor(fileContent, anchorToken) {
  const fc = String(fileContent || '').replace(/^\uFEFF/, '');
  const tok = String(anchorToken || '');
  if (!tok) return { found: false, pos: -1, line: -1, endLine: -1 };
  if (!tok.startsWith('@sym:')) {
    const pos = fc.indexOf(tok);
    if (pos === -1) return { found: false, pos: -1, line: -1, endLine: -1 };
    const line = fc.slice(0, pos).split(/\r?\n/).length;
    return { found: true, pos, line, endLine: line };
  }
  const symName = tok.slice(5).trim();
  if (!symName) return { found: false, pos: -1, line: -1, endLine: -1 };
  const esc = symName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patternDefs = [
    { rx: new RegExp(`^[ \\t]*(?:async\\s+)?def\\s+${esc}\\s*\\(`, 'm'), lang: 'python' },
    { rx: new RegExp(`^[ \\t]*class\\s+${esc}\\b[^\\r\\n{]*:`, 'm'), lang: 'python' },
    { rx: new RegExp(`^[ \\t]*(?:export\\s+(?:default\\s+)?)?(?:async\\s+)?function\\s*\\*?\\s*(?:global:|script:|local:)?${esc}\\s*(?:\\(|\\{)`, 'im'), lang: 'brace' },
    { rx: new RegExp(`^[ \\t]*(?:export\\s+)?(?:const|let|var)\\s+${esc}\\s*=\\s*(?:async\\s+)?(?:function\\b|\\([^)]*\\)\\s*=>|[A-Za-z_]\\w*\\s*=>)`, 'm'), lang: 'brace' },
    { rx: new RegExp(`^[ \\t]*(?:export\\s+(?:default\\s+)?)?(?:abstract\\s+)?(?:class|interface|enum|struct)\\s+${esc}\\b`, 'm'), lang: 'brace' },
    { rx: new RegExp(`^[ \\t]*(?:(?:public|private|protected|internal|static|async|virtual|override|readonly)\\s+)+[A-Za-z0-9_<>\\[\\],.?\\s]+\\s+${esc}\\s*(?:\\(|=>|\\{)`, 'm'), lang: 'brace' },
    { rx: new RegExp(`CREATE\\s+(?:OR\\s+ALTER\\s+)?(?:PROCEDURE|PROC|FUNCTION|VIEW|TRIGGER|TABLE)\\s+(?:\\[?\\w+\\]?\\.)?\\[?${esc}\\]?\\b`, 'im'), lang: 'brace' },
    { rx: new RegExp(`(?:^\\s*(?:(?:static|async)\\s+)*(?:(?:get|set)\\s+|\\*\\s*)?${esc}\\s*\\([^)]*\\)\\s*\\{|\\bexports\\.${esc}\\s*=|\\b${esc}\\s*:\\s*(?:async\\s+)?function\\b)`, 'm'), lang: 'brace' }
  ];
  const lines = fc.split(/\r?\n/);
  for (const def of patternDefs) {
    const m = def.rx.exec(fc);
    if (m) {
      const startIdx = fc.slice(0, m.index).split(/\r?\n/).length - 1;
      const line = startIdx + 1;
      const endLine = detectSymbolBlockEndLine(lines, startIdx, def.lang);
      return { found: true, pos: m.index, line, endLine };
    }
  }
  return { found: false, pos: -1, line: -1, endLine: -1 };
}

function resolveSymbolAnchor(anchorToken, fileContent) {
  return resolveSymbolOrTextAnchor(fileContent, anchorToken);
}

function countSymbolAnchorMatches(fileContent, symName) {
  if (!symName) return 0;
  const fc = String(fileContent || '').replace(/^\uFEFF/, '');
  const esc = symName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patternDefs = [
    new RegExp(`^[ \\t]*(?:async\\s+)?def\\s+${esc}\\s*\\(`, 'gm'),
    new RegExp(`^[ \\t]*class\\s+${esc}\\b[^\\r\\n{]*:`, 'gm'),
    new RegExp(`^[ \\t]*(?:export\\s+(?:default\\s+)?)?(?:async\\s+)?function\\s*\\*?\\s*(?:global:|script:|local:)?${esc}\\s*(?:\\(|\\{)`, 'gim'),
    new RegExp(`^[ \\t]*(?:export\\s+)?(?:const|let|var)\\s+${esc}\\s*=\\s*(?:async\\s+)?(?:function\\b|\\([^)]*\\)\\s*=>|[A-Za-z_]\\w*\\s*=>)`, 'gm'),
    new RegExp(`^[ \\t]*(?:export\\s+(?:default\\s+)?)?(?:abstract\\s+)?(?:class|interface|enum|struct)\\s+${esc}\\b`, 'gm'),
    new RegExp(`^[ \\t]*(?:(?:public|private|protected|internal|static|async|virtual|override|readonly)\\s+)+[A-Za-z0-9_<>\\[\\],.?\\s]+\\s+${esc}\\s*(?:\\(|=>|\\{)`, 'gm'),
    new RegExp(`^[ \\t]*(?:(?:public|private|protected|internal|static|async|virtual|override|readonly)\\s+)*(?:(?:get|set)\\s+|\\*\\s*)?${esc}\\s*\\([^\\r\\n)]*\\)\\s*\\{`, 'gm'),
    new RegExp(`(?:\\bexports\\.${esc}\\s*=|\\b${esc}\\s*:\\s*(?:async\\s+)?function\\b)`, 'gm'),
    new RegExp(`CREATE\\s+(?:OR\\s+ALTER\\s+)?(?:PROCEDURE|PROC|FUNCTION|VIEW|TRIGGER|TABLE)\\s+(?:\\[?\\w+\\]?\\.)?\\[?${esc}\\]?\\b`, 'gim')
  ];
  const matchedLines = new Set();
  for (const rx of patternDefs) {
    let m;
    while ((m = rx.exec(fc)) !== null) {
      const lineNum = fc.slice(0, m.index).split(/\r?\n/).length;
      matchedLines.add(lineNum);
      if (m.index === rx.lastIndex) rx.lastIndex++;
    }
  }
  return matchedLines.size;
}

function maskTopLevelEsmSyntaxPreservingLines(sourceCode) {
  const blankSameLines = (s) => s.replace(/[^\r\n]/g, ' ');
  let masked = String(sourceCode || '');
  masked = masked.replace(/^[ \t]*import(?:\s+[\s\S]*?\s+from\s+|\s+)['"][^'"\r\n]+['"][ \t]*;?/gm, blankSameLines);
  masked = masked.replace(/^[ \t]*export\s+\*(?:\s+as\s+[A-Za-z_$][\w$]*)?\s+from\s+['"][^'"\r\n]+['"][ \t]*;?/gm, blankSameLines);
  masked = masked.replace(/^[ \t]*export\s+\{[\s\S]*?\}(?:\s+from\s+['"][^'"\r\n]+['"])?[ \t]*;?/gm, blankSameLines);
  masked = masked.replace(/^[ \t]*export\s+default\s+/gm, 'var __esm_default__ = ');
  masked = masked.replace(/^[ \t]*export\s+(?=(?:async\s+)?function\b|class\b|const\b|let\b|var\b)/gm, blankSameLines);
  masked = masked.replace(/\bimport\.meta\b/g, '({ url: "" })');
  return masked;
}

function checkJsBufferSyntaxInMemory(sourceCode, filename) {
  const cleaned = String(sourceCode || '').replace(/^\uFEFF/, '').replace(/^#![^\r\n]*/, '');
  try {
    new vm.Script(cleaned, { filename: String(filename || 'dryrun.js') });
    return { ok: true, error: null };
  } catch (err) {
    const msg = String((err && err.message) || err);
    if (/\b(?:Cannot use import statement outside a module|Unexpected token 'export'|Cannot use 'import\.meta' outside a module)/i.test(msg)) {
      try {
        const masked = maskTopLevelEsmSyntaxPreservingLines(cleaned);
        new vm.Script(masked, { filename: String(filename || 'dryrun.js') });
        return { ok: true, error: null, skippedEsm: true };
      } catch (err2) {
        const msg2 = String((err2 && err2.message) || err2);
        return { ok: false, error: msg2 };
      }
    }
    return { ok: false, error: msg };
  }
}

function parsePatchBlockToTargetReplacement(rawPatch) {
  if (typeof rawPatch !== 'string' || !rawPatch.trim()) return null;
  const norm = rawPatch.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const openM = norm.match(/^([ \t]*)<<<REPLACE[ \t]*\n/m);
  if (!openM) return null;
  const markerIndent = openM[1] || '';
  const bodyStart = openM.index + openM[0].length;
  const rest = norm.slice(bodyStart);
  const sepRx = new RegExp(`^${markerIndent.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}===[ \\t]*$`, 'm');
  const sepM = rest.match(sepRx) || rest.match(/^===[ \t]*$/m);
  if (!sepM) return null;
  const targetRaw = rest.slice(0, sepM.index);
  const afterSep = rest.slice(sepM.index + sepM[0].length);
  const afterSepBody = afterSep.startsWith('\n') ? afterSep.slice(1) : afterSep;
  const closeRx = new RegExp(`^${markerIndent.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}REPLACE>>>[ \\t]*$`, 'm');
  const closeM = afterSepBody.match(closeRx) || afterSepBody.match(/^[ \t]*REPLACE>>>[ \t]*$/m);
  if (!closeM) return null;
  const replacementRaw = afterSepBody.slice(0, closeM.index);
  const stripTrailingNl = (s) => (s.endsWith('\n') ? s.slice(0, -1) : s);
  const snapIndent = (s) => {
    if (!markerIndent) return s;
    const lines = s.split('\n');
    const allHaveIndent = lines.every(l => l === '' || l.startsWith(markerIndent));
    return allHaveIndent ? lines.map(l => (l === '' ? '' : l.slice(markerIndent.length))).join('\n') : s;
  };
  return {
    target: snapIndent(stripTrailingNl(targetRaw)),
    replacement: snapIndent(stripTrailingNl(replacementRaw))
  };
}

module.exports = {
  detectSymbolBlockEndLine,
  resolveSymbolOrTextAnchor,
  resolveSymbolAnchor,
  countSymbolAnchorMatches,
  maskTopLevelEsmSyntaxPreservingLines,
  checkJsBufferSyntaxInMemory,
  parsePatchBlockToTargetReplacement
};
