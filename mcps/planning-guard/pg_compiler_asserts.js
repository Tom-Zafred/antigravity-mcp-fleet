/**
 * planning-guard v7.0.1 - L2 Compiler Machine Assertion Parser & Evaluator (pg_compiler_asserts.js)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const { USER_HOME } = require('./pg_state');
const { unquoteAssertToken, resolveAssertPath } = require('./pg_compiler_tokens');

function scanAssertCallArgs(s, openIdx) {
  let depth = 1, i = openIdx + 1;
  const args = [];
  let argStart = i, expectRegex = true;
  while (i < s.length && depth > 0) {
    const ch = s[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch;
      i++;
      while (i < s.length) {
        if (s[i] === '\\') { i += 2; continue; }
        if (s[i] === q) { i++; break; }
        i++;
      }
      expectRegex = false;
      continue;
    }
    if (ch === '/' && expectRegex) {
      let j = i + 1, inClass = false, closed = false;
      while (j < s.length) {
        if (s[j] === '\\') { j += 2; continue; }
        if (s[j] === '[') { inClass = true; j++; continue; }
        if (s[j] === ']' && inClass) { inClass = false; j++; continue; }
        if (s[j] === '/' && !inClass) { closed = true; j++; break; }
        j++;
      }
      if (closed) {
        while (j < s.length && /[gimsuy]/.test(s[j])) j++;
        i = j;
        expectRegex = false;
        continue;
      }
    }
    if (ch === '(') { depth++; expectRegex = true; i++; continue; }
    if (ch === ')') {
      depth--;
      if (depth === 0) {
        const tail = s.slice(argStart, i).trim();
        if (tail) args.push(tail);
        i++;
        break;
      }
      expectRegex = false;
      i++;
      continue;
    }
    if (ch === ',' && depth === 1) {
      args.push(s.slice(argStart, i).trim());
      argStart = i + 1;
      expectRegex = true;
      i++;
      continue;
    }
    if (!/\s/.test(ch)) expectRegex = false;
    i++;
  }
  return { args, endIdx: i };
}

function buildMachineAssertItem(kind, args, rawExpr, stepNum) {
  if (kind === 'LIVE_MATCH') {
    return {
      stepNum,
      kind,
      file: unquoteAssertToken(args[0]),
      targetFile: args[1] ? unquoteAssertToken(args[1]) : null,
      value: '',
      flags: '',
      raw: rawExpr
    };
  }
  const fileArg = args.length >= 2 ? unquoteAssertToken(args[0]) : null;
  const patRaw = (args.length >= 2 ? args.slice(1).join(',') : args[0]).trim();
  if (kind === 'REGEX' || kind === '!REGEX') {
    const rxLit = patRaw.match(/^\/((?:\\.|[^\/\\])*)\/([gimsuy]*)$/);
    return {
      stepNum,
      kind,
      file: fileArg,
      targetFile: null,
      value: rxLit ? rxLit[1] : unquoteAssertToken(patRaw),
      flags: rxLit ? rxLit[2] : '',
      raw: rawExpr
    };
  }
  return {
    stepNum,
    kind,
    file: fileArg,
    targetFile: null,
    value: unquoteAssertToken(patRaw),
    flags: '',
    raw: rawExpr
  };
}

function parseMachineAssertionsFromLine(assertBody, stepNum = 1) {
  const s = String(assertBody || '');
  const out = [];
  const fnRx = /(?<![A-Za-z0-9_])(!?(?:CONTAINS|REGEX)|LIVE_MATCH)\s*\(/gi;
  let m;
  while ((m = fnRx.exec(s)) !== null) {
    const kind = m[1].toUpperCase();
    const { args, endIdx } = scanAssertCallArgs(s, m.index + m[0].length - 1);
    fnRx.lastIndex = endIdx;
    if (args.length === 0) continue;
    out.push(buildMachineAssertItem(kind, args, s.slice(m.index, endIdx), stepNum));
  }
  return out;
}

function evaluateLiveMatchAssert(item, workspaceRoot) {
  const srcPath = resolveAssertPath(item.file, workspaceRoot);
  let destSpec = item.targetFile;
  if (!destSpec && USER_HOME) {
    const mcpM = String(item.file || '').replace(/\\/g, '/').match(/^mcps\/([^\/]+)\/(.+)$/i);
    if (mcpM) destSpec = path.join(USER_HOME, '.gemini', 'mcp-servers', mcpM[1], mcpM[2]);
  }
  const destPath = resolveAssertPath(destSpec, workspaceRoot);
  if (!srcPath || !fs.existsSync(srcPath)) return `${item.raw}: source file missing (${item.file})`;
  if (!destPath || !fs.existsSync(destPath)) return `${item.raw}: live target missing (${destSpec || 'unresolved'})`;
  try {
    if (Buffer.compare(fs.readFileSync(srcPath), fs.readFileSync(destPath)) !== 0) {
      return `${item.raw}: workspace bytes differ from live target`;
    }
    return null;
  } catch (cmpErr) {
    return `${item.raw}: read comparison failed (${cmpErr.message})`;
  }
}

function checkAssertOnSingleFile(item, fRel, workspaceRoot) {
  const full = resolveAssertPath(fRel, workspaceRoot);
  const exists = Boolean(full && fs.existsSync(full) && fs.statSync(full).isFile());
  if ((item.kind === 'CONTAINS' || item.kind === 'REGEX') && !exists) {
    return `${item.raw}: target file missing (${fRel})`;
  }
  if (!exists) return null;
  const normContent = fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
  if (item.kind === 'CONTAINS') {
    if (!normContent.includes(String(item.value || '').replace(/\r\n/g, '\n'))) {
      return `${item.raw}: missing expected text in ${fRel}`;
    }
  } else if (item.kind === '!CONTAINS') {
    if (normContent.includes(String(item.value || '').replace(/\r\n/g, '\n'))) {
      return `${item.raw}: forbidden text still present in ${fRel}`;
    }
  } else if (item.kind === 'REGEX') {
    try {
      if (!new RegExp(item.value, item.flags || '').test(normContent)) {
        return `${item.raw}: pattern not matched in ${fRel}`;
      }
    } catch (rxErr) {
      return `${item.raw}: invalid regex (${rxErr.message})`;
    }
  } else if (item.kind === '!REGEX') {
    try {
      if (new RegExp(item.value, item.flags || '').test(normContent)) {
        return `${item.raw}: forbidden pattern matched in ${fRel}`;
      }
    } catch (rxErr) {
      return `${item.raw}: invalid regex (${rxErr.message})`;
    }
  }
  return null;
}

function evaluateStepMachineAsserts(assertList = [], workspaceRoot = '', defaultRelFiles = []) {
  if (!Array.isArray(assertList) || assertList.length === 0) return { ok: true, failures: [] };
  const failures = [];
  for (const item of assertList) {
    if (!item || !item.kind) continue;
    if (item.kind === 'LIVE_MATCH') {
      const fail = evaluateLiveMatchAssert(item, workspaceRoot);
      if (fail) failures.push(fail);
      continue;
    }
    const candidateFiles = item.file ? [item.file] : (defaultRelFiles.length > 0 ? defaultRelFiles : []);
    if (candidateFiles.length === 0) {
      failures.push(`${item.raw}: no target file specified or inferable from [OP_k.m]`);
      continue;
    }
    for (const fRel of candidateFiles) {
      const failMsg = checkAssertOnSingleFile(item, fRel, workspaceRoot);
      if (failMsg) failures.push(failMsg);
    }
  }
  return { ok: failures.length === 0, failures };
}

module.exports = {
  parseMachineAssertionsFromLine,
  evaluateStepMachineAsserts
};
