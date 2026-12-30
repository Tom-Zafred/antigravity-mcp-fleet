/**
 * planning-guard v7.0.1 - Verifier REPLACE Block & Arity/Caller Scanner (pg_verifier_arity.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node builtins + pg_verifier_tokens)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const { escapeRegExp, isTestFilePath } = require('./pg_verifier_tokens');

function parseOpHeaderForArity(trimmed, curStep) {
  const isaM = trimmed.match(/^(?:[-*+]\s*)?`?\[ISA_OP\|([^|\]]+)\|S?(\d+)\|(EDIT|WRITE|CREATE|DELETE)\|([^|\]]+)/i);
  if (isaM) {
    const seq = isaM[1].replace(/^OP_/i, '').trim();
    const sNum = Number(isaM[2]) || curStep;
    return {
      opId: seq.includes('.') ? `OP_${seq}` : `OP_${sNum}.${seq || '1'}`,
      verb: isaM[3].toUpperCase(),
      relFile: isaM[4].trim().replace(/\\/g, '/')
    };
  }
  const v41M = trimmed.match(/^\[(OP_\d+\.\d+):\s+(EDIT|WRITE|CREATE|DELETE)\s+([^\s\]|]+)/i);
  if (v41M) {
    return { opId: v41M[1], verb: v41M[2].toUpperCase(), relFile: v41M[3].trim().replace(/\\/g, '/') };
  }
  const v42M = trimmed.match(/^\[(OP_\d+\.\d+)\|(EDIT|WRITE|CREATE|DELETE)\|([^|\]]+)/i);
  if (v42M) {
    return { opId: v42M[1], verb: v42M[2].toUpperCase(), relFile: v42M[3].trim().replace(/\\/g, '/') };
  }
  return null;
}

function finalizeReplaceBlock(replaceLines, curStep, activeFile, activeOp, replaceBlocks) {
  const sepIdx = replaceLines.findIndex(l => l.trim() === '===');
  const isDual = sepIdx >= 0;
  const target = isDual ? replaceLines.slice(0, sepIdx).join('\n') : '';
  const replacement = isDual ? replaceLines.slice(sepIdx + 1).join('\n') : replaceLines.join('\n');
  if (activeOp) activeOp.hasReplace = true;
  replaceBlocks.push({ stepNum: curStep, file: activeFile, target, replacement, isDual });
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
        finalizeReplaceBlock(replaceLines, curStep, activeFile, activeOp, replaceBlocks);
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
    const opHdr = parseOpHeaderForArity(trimmed, curStep);
    if (opHdr) {
      activeFile = opHdr.relFile;
      if (opHdr.verb === 'EDIT') {
        activeOp = { stepNum: curStep, opId: opHdr.opId, verb: opHdr.verb, file: opHdr.relFile, hasReplace: false };
        editOps.push(activeOp);
      } else {
        activeOp = null;
      }
      continue;
    }
    const fileDirM = trimmed.match(/^FILE:\s*`?([^\s|\]`]+)`?/i);
    if (fileDirM) {
      activeFile = fileDirM[1].trim().replace(/\\/g, '/');
      activeOp = null;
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
    else if (ch === ',' && depthParen === 0 && depthBrace === 0 && depthBracket === 0) count++;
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
        if (depth === 0) { endIdx = i; break; }
      }
    }
    if (endIdx >= startIdx) map.set(fnName, countJsParamArity(src.slice(startIdx, endIdx)));
  }
  return map;
}

function scanFileForUntouchedCallers(absFile, rel, fnMatchers, callersByFn, maxBytes) {
  try {
    const st = fs.statSync(absFile);
    if (!st.isFile() || st.size > maxBytes) return false;
    const content = fs.readFileSync(absFile, 'utf8');
    const lines = content.split(/\r?\n/);
    for (const fm of fnMatchers) {
      const hitList = callersByFn.get(fm.fnName);
      if (hitList.length >= 6 || !content.includes(fm.fnName)) continue;
      const found = lines.some(ln => {
        const t = ln.trim();
        if (!t || t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return false;
        if (fm.declRx.test(ln)) return false;
        return fm.callRx.test(ln);
      });
      if (found) hitList.push(rel);
    }
    return true;
  } catch (scanErr) {
    void scanErr;
    return false;
  }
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
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch (_) { return; }
    for (const ent of entries) {
      if (scanned >= maxFiles) return;
      const name = ent.name;
      if (ent.isDirectory()) {
        if (!skipDirs.has(name.toLowerCase())) {
          walk(path.join(absDir, name), relPrefix ? `${relPrefix}/${name}` : name, depth + 1);
        }
        continue;
      }
      if (!ent.isFile() || !/\.(?:js|cjs|mjs)$/i.test(name)) continue;
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (excludedFilesLower.has(rel.toLowerCase()) || isTestFilePath(rel)) continue;
      if (scanFileForUntouchedCallers(path.join(absDir, name), rel, fnMatchers, callersByFn, maxBytes)) scanned++;
    }
  };
  walk(path.resolve(workspaceRoot), '', 0);
  return callersByFn;
}

module.exports = {
  extractReplaceBlocksAndOps,
  countJsParamArity,
  extractNamedJsFunctionArities,
  findUntouchedJsCallersBounded
};
