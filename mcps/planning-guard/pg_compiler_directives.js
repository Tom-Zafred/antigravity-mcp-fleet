/**
 * planning-guard v7.0.1 - L2 Compiler Hygiene, Sweep, Collision & Post-Check Directive Parsers (pg_compiler_directives.js)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const path = require('node:path');
const pgVerifier = require('./pg_verifier');
const { splitAnirSegments, unquoteAssertToken } = require('./pg_compiler_tokens');

function splitHygieneTokens(raw) {
  const baseParts = splitAnirSegments(String(raw || '').trim().replace(/;+\s*$/, '').trim());
  const out = [];
  for (const part of baseParts) {
    const seg = String(part || '').trim();
    if (!seg) continue;
    if (/\s/.test(seg) && !/^file\s*[:=]\s*["'`][^"'`]+\s+[^"'`]+["'`]$/i.test(seg)) {
      const tokRx = /(?:file\s*[:=]\s*(?:"[^"]*"|'[^']*'|`[^`]*`|\S+)|FRESH_MINI\s*[:=]\s*(?:"[^"]*"|'[^']*'|`[^`]*`|\S+)|"[^"]*"|'[^']*'|`[^`]*`|\S+)/gi;
      const matches = seg.match(tokRx);
      if (matches && matches.length > 1) {
        const hasFlag = matches.some((t, idx) => idx > 0 && /^(?:BOM|NO_BOM|!BOM|EOL|!EMDASH|NO_EMDASH|EMDASH|!NONASCII|NO_NONASCII|NONASCII|ASCII(?:_ONLY)?|FRESH_MINI)(?:[:=]|$)/i.test(t));
        if (hasFlag) {
          for (const tk of matches) out.push(tk.trim());
          continue;
        }
      }
    }
    out.push(seg);
  }
  return out;
}

function flushHygieneEntry(state) {
  if (state.curEntry && state.curEntry.file) {
    state.entries.push(state.curEntry);
    if (!state.files.includes(state.curEntry.file)) state.files.push(state.curEntry.file);
  }
}

function parseHygieneRuleToken(seg, state) {
  const fileM = seg.match(/^file\s*[:=]\s*["'`]?([^"'`]+)["'`]?$/i);
  if (fileM) {
    flushHygieneEntry(state);
    const nextFile = fileM[1].trim();
    state.curEntry = { file: nextFile, bom: null, eol: null, noEmdash: null, noNonAscii: null, freshMini: null };
    if (!state.file) state.file = nextFile;
    return;
  }
  const bomM = seg.match(/^BOM\s*[:=]\s*(0|1|true|false)$/i);
  if (bomM) {
    const v = (bomM[1] === '1' || bomM[1].toLowerCase() === 'true') ? 1 : 0;
    state.bom = v;
    if (state.curEntry) state.curEntry.bom = v;
    return;
  }
  if (/^!BOM$/i.test(seg) || /^NO_BOM$/i.test(seg)) {
    state.bom = 0;
    if (state.curEntry) state.curEntry.bom = 0;
    return;
  }
  const noBomM = seg.match(/^NO_BOM\s*[:=]\s*(0|1|true|false)$/i);
  if (noBomM) {
    const v = (noBomM[1] === '1' || noBomM[1].toLowerCase() === 'true') ? 0 : 1;
    state.bom = v;
    if (state.curEntry) state.curEntry.bom = v;
    return;
  }
  const eolM = seg.match(/^EOL\s*[:=]\s*(CRLF|LF)$/i);
  if (eolM) {
    const v = eolM[1].toUpperCase();
    state.eol = v;
    if (state.curEntry) state.curEntry.eol = v;
    return;
  }
  if (/^!EMDASH$/i.test(seg) || /^NO_EMDASH$/i.test(seg) || /^EMDASH\s*[:=]\s*(?:0|false)$/i.test(seg) || /^NO_EMDASH\s*[:=]\s*(?:1|true)$/i.test(seg)) {
    state.noEmdash = true;
    if (state.curEntry) state.curEntry.noEmdash = true;
    return;
  }
  if (/^EMDASH\s*[:=]\s*(?:1|true)$/i.test(seg) || /^NO_EMDASH\s*[:=]\s*(?:0|false)$/i.test(seg)) {
    state.noEmdash = false;
    if (state.curEntry) state.curEntry.noEmdash = false;
    return;
  }
  if (/^!NONASCII$/i.test(seg) || /^NO_NONASCII$/i.test(seg) || /^ASCII_ONLY$/i.test(seg) || /^ASCII(?:_ONLY)?\s*[:=]\s*(?:1|true)$/i.test(seg) || /^(?:NONASCII|NO_NONASCII)\s*[:=]\s*(?:0|false)$/i.test(seg) || /^NO_NONASCII\s*[:=]\s*(?:1|true)$/i.test(seg)) {
    const v = !/^(?:NO_NONASCII\s*[:=]\s*(?:0|false)|NONASCII\s*[:=]\s*(?:1|true))$/i.test(seg);
    state.noNonAscii = v;
    if (state.curEntry) state.curEntry.noNonAscii = v;
    return;
  }
  if (/^ASCII(?:_ONLY)?\s*[:=]\s*(?:0|false)$/i.test(seg) || /^NONASCII\s*[:=]\s*(?:1|true)$/i.test(seg)) {
    state.noNonAscii = false;
    if (state.curEntry) state.curEntry.noNonAscii = false;
    return;
  }
  const fmM = seg.match(/^FRESH_MINI\s*[:=]\s*["'`]?([^"'`]+)["'`]?$/i);
  if (fmM) {
    const val = fmM[1].trim();
    const parsedFm = val.toLowerCase() === 'true' ? true : (val.toLowerCase() === 'false' ? false : val);
    state.freshMini = parsedFm;
    if (state.curEntry) state.curEntry.freshMini = parsedFm;
    return;
  }
  if (!seg.includes('=') && !seg.includes(':') && !seg.startsWith('!') && !/\s/.test(seg) && /^[A-Za-z0-9_.\-/\\]+\.[A-Za-z0-9]+$/.test(seg.replace(/^["'`]|["'`]$/g, ''))) {
    const nextFile = seg.replace(/^["'`]|["'`]$/g, '').trim();
    flushHygieneEntry(state);
    state.curEntry = { file: nextFile, bom: null, eol: null, noEmdash: null, noNonAscii: null, freshMini: null };
    if (!state.file) state.file = nextFile;
    return;
  }
  state.unknownTokens.push(seg);
}

function parseHygieneDirective(body, stepNum = 1) {
  const raw = String(body || '').trim().replace(/;+\s*$/, '').trim();
  const parts = splitHygieneTokens(raw);
  const state = {
    file: null, bom: null, eol: null, noEmdash: false, noNonAscii: false,
    freshMini: null, files: [], entries: [], unknownTokens: [], curEntry: null
  };
  for (const seg of parts) parseHygieneRuleToken(seg, state);
  flushHygieneEntry(state);
  for (const e of state.entries) {
    if (e.bom === null) e.bom = state.bom;
    if (e.eol === null) e.eol = state.eol;
    if (e.noEmdash === null) e.noEmdash = state.noEmdash;
    if (e.noNonAscii === null) e.noNonAscii = state.noNonAscii;
    if (e.freshMini === null) e.freshMini = state.freshMini;
    e.noEmdash = Boolean(e.noEmdash);
    e.noNonAscii = Boolean(e.noNonAscii);
  }
  return {
    stepNum, raw, file: state.file, files: state.files, entries: state.entries,
    bom: state.bom, eol: state.eol, noEmdash: state.noEmdash,
    noNonAscii: state.noNonAscii, freshMini: state.freshMini, unknownTokens: state.unknownTokens
  };
}

function parseSweepDirective(body, stepNum = 1) {
  const raw = String(body || '').trim();
  const parts = splitAnirSegments(raw);
  let dir = '.', hasExplicitDir = false, pattern = null, flags = '', expectMax = 0, expectMin = null, glob = null;
  let hasExplicitMax = false, hasExplicitMin = false;
  const unknownKeys = [];
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    const dirM = seg.match(/^(?:dir|path|scope|file|target)\s*[:=]\s*["'`]?([^"'`]+)["'`]?$/i);
    if (dirM) { dir = dirM[1].trim(); hasExplicitDir = true; continue; }
    const patM = seg.match(/^(?:pattern|regex|match)\s*[:=]\s*(.+)$/i);
    if (patM) {
      const pRaw = patM[1].trim();
      const rxLit = pRaw.match(/^\/((?:\\.|[^\/\\])*)\/([gimsuy]*)$/);
      if (rxLit) { pattern = rxLit[1]; flags = rxLit[2]; }
      else { pattern = unquoteAssertToken(pRaw); flags = ''; }
      continue;
    }
    const flagsM = seg.match(/^flags\s*[:=]\s*["'`]?([gimsuy]*)["'`]?$/i);
    if (flagsM) { flags = flagsM[1].trim(); continue; }
    const maxM = seg.match(/^(?:expect_max|expect|max)\s*[:=]\s*(\d+)$/i);
    if (maxM) { expectMax = parseInt(maxM[1], 10); hasExplicitMax = true; continue; }
    const minM = seg.match(/^(?:expect_min|min)\s*[:=]\s*(\d+)$/i);
    if (minM) { expectMin = parseInt(minM[1], 10); hasExplicitMin = true; continue; }
    const globM = seg.match(/^(?:glob|ext)\s*[:=]\s*["'`]?([^"'`]+)["'`]?$/i);
    if (globM) { glob = globM[1].trim(); continue; }
    if (i === 0 && !seg.includes('=') && !seg.includes(':')) {
      dir = seg.replace(/^["'`]|["'`]$/g, '').trim();
      hasExplicitDir = true;
      continue;
    }
    if (i === 1 && !pattern && !seg.includes('=') && !seg.includes(':')) {
      const rxLit = seg.match(/^\/((?:\\.|[^\/\\])*)\/([gimsuy]*)$/);
      if (rxLit) { pattern = rxLit[1]; flags = rxLit[2]; }
      else { pattern = unquoteAssertToken(seg); }
      continue;
    }
    const kvM = seg.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*[:=]/);
    unknownKeys.push(kvM ? kvM[1] : seg);
  }
  if (hasExplicitMin && !hasExplicitMax) expectMax = null;
  return { stepNum, raw, dir, hasExplicitDir, pattern, flags, expectMax, expectMin, glob, unknownKeys };
}

function inferSweepDirFromStepOps(stepOpsList) {
  const files = [];
  const seen = new Set();
  for (const op of (Array.isArray(stepOpsList) ? stepOpsList : [])) {
    if (!op || op.verb === 'DELETE' || !op.file) continue;
    const norm = String(op.file).replace(/\\/g, '/').replace(/^\.\//, '').trim();
    if (!norm) continue;
    const k = norm.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      files.push(norm);
    }
  }
  if (files.length === 0) return null;
  if (files.length === 1) return files[0];
  const dirSegsList = files.map(f => {
    const d = path.posix.dirname(f);
    return d === '.' ? [] : d.split('/').filter(Boolean);
  });
  let common = dirSegsList[0];
  for (let i = 1; i < dirSegsList.length; i++) {
    const next = dirSegsList[i];
    let len = 0;
    while (len < common.length && len < next.length && common[len] === next[len]) len++;
    common = common.slice(0, len);
  }
  return common.length > 0 ? common.join('/') : '.';
}

function parseNoCollisionDirective(body, stepNum = 1) {
  const raw = String(body || '').trim();
  const parts = splitAnirSegments(raw);
  let file = null, token = null, max = 0;
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    const fileM = seg.match(/^(?:file|path)\s*[:=]\s*["'`]?([^"'`]+)["'`]?$/i);
    if (fileM) { file = fileM[1].trim(); continue; }
    const tokM = seg.match(/^(?:token|symbol|pattern|name)\s*[:=]\s*(.+)$/i);
    if (tokM) { token = unquoteAssertToken(tokM[1].trim()); continue; }
    const maxM = seg.match(/^(?:max|expect_max)\s*[:=]\s*(\d+)$/i);
    if (maxM) { max = parseInt(maxM[1], 10); continue; }
    if (!file && i === 0 && !seg.includes('=')) {
      file = seg.replace(/^["'`]|["'`]$/g, '').trim();
    } else if (!token && i <= 1) {
      token = unquoteAssertToken(seg);
    }
  }
  return { stepNum, raw, file, token, max };
}

function parsePostCheckDirective(body, stepNum = 1) {
  const res = pgVerifier.validatePostCheckDirectiveStrict(body, stepNum);
  return {
    stepNum,
    raw: res.parsed.raw,
    kind: res.parsed.kind,
    file: res.parsed.file,
    mirror: res.parsed.mirror,
    pattern: res.parsed.pattern,
    flags: res.parsed.flags,
    unknownTokens: res.unknownTokens,
    errors: res.errors
  };
}

module.exports = {
  splitHygieneTokens,
  parseHygieneDirective,
  parseSweepDirective,
  inferSweepDirFromStepOps,
  parseNoCollisionDirective,
  parsePostCheckDirective
};
