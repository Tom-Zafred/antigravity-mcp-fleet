/**
 * planning-guard v7.0.1 - L2 Compiler ANIR-ISA v5.0 Helpers (pg_compiler_ir_helpers.js)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const { decodePipeAnchorToken } = require('./pg_compiler_tokens');

function parseIsaOpLine(line) {
  const s = String(line || '').trim();
  const isaWrapM = s.match(/^\s*(?:[-*+]\s*)?`?\[ISA_OP\|(.+)\]`?\s*$/i);
  if (!isaWrapM) return null;
  const body = isaWrapM[1];
  const specIdx = body.search(/\|SPEC\s*:/i);
  const headStr = specIdx >= 0 ? body.slice(0, specIdx) : body;
  let specText = specIdx >= 0 ? body.slice(specIdx).replace(/^\|SPEC\s*:\s*/i, '').trim() : '';
  const parts = headStr.split('|').map(p => p.trim());
  if (parts.length < 4) return null;
  const rawSeq = parts[0];
  const stepMatch = parts[1].match(/^S?(\d+)$/i);
  const verbMatch = parts[2].match(/^(EDIT|WRITE|CREATE|DELETE)$/i);
  const relFile = parts[3].replace(/\\/g, '/').trim();
  if (!stepMatch || !verbMatch || !relFile) return null;
  const stepNum = parseInt(stepMatch[1], 10);
  const normSeq = rawSeq.replace(/^OP_/i, '').trim();
  const opId = normSeq.includes('.') ? normSeq : `${stepNum}.${normSeq || '1'}`;
  let anchorText = null, startLine = null, endLine = null, expectedSha256 = null;
  for (let i = 4; i < parts.length; i++) {
    const tok = parts[i];
    if (!tok) continue;
    const lineM = tok.match(/^L(\d+)(?:-L?(\d+))?$/i);
    if (lineM && startLine === null) {
      startLine = parseInt(lineM[1], 10);
      endLine = lineM[2] ? parseInt(lineM[2], 10) : startLine;
      continue;
    }
    const shaM = tok.match(/^SHA\s*:\s*([a-f0-9]{6,64})$/i);
    if (shaM && expectedSha256 === null) {
      expectedSha256 = shaM[1].toLowerCase();
      continue;
    }
    if (i === 4 && anchorText === null) {
      const unquoted = tok.replace(/^"([\s\S]*)"$/, '$1').trim();
      anchorText = unquoted ? decodePipeAnchorToken(unquoted) : null;
      continue;
    }
    specText = specText ? `${specText} | ${tok}` : tok;
  }
  return { opId, stepNum, verb: verbMatch[1].toUpperCase(), relFile, startLine, endLine, anchorText, expectedSha256, specText };
}

function parseStepDepsField(rawStr) {
  const s = String(rawStr || '').trim();
  if (!s || /^(?:none|nil|null|-)$/i.test(s)) return [];
  const out = [];
  const seen = new Set();
  const rx = /(?:^|[\s,;|\[])(?:STEP_?|S)?(\d+)\b/gi;
  let m;
  while ((m = rx.exec(s)) !== null) {
    const n = parseInt(m[1], 10);
    if (Number.isFinite(n) && n >= 1 && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  }
  return out;
}

function formatCompleteDirectiveValue(val) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'object') {
    const parts = [];
    for (const [k, v] of Object.entries(val)) {
      if (v === undefined || v === null) continue;
      parts.push(`${k}: ${String(v).trim()}`);
    }
    return parts.join(' | ');
  }
  return String(val).trim();
}

function expandDefaultHygieneRulesForCompiler(defaultHygiene, stepOpsList) {
  if (!defaultHygiene) return [];
  const rawArr = (Array.isArray(defaultHygiene) ? defaultHygiene : [defaultHygiene])
    .map(v => String(v || '').trim())
    .filter(Boolean);
  if (rawArr.length === 0) return [];
  const files = [];
  const seen = new Set();
  for (const op of (Array.isArray(stepOpsList) ? stepOpsList : [])) {
    if (!op || op.verb === 'DELETE' || !op.file) continue;
    const k = op.file.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      files.push(op.file);
    }
  }
  const out = [];
  for (const rule of rawArr) {
    if (/\bfile\s*=/i.test(rule)) out.push(rule);
    else if (files.length > 0) for (const f of files) out.push(`file="${f}" | ${rule}`);
  }
  return out;
}

module.exports = {
  parseIsaOpLine,
  parseStepDepsField,
  formatCompleteDirectiveValue,
  expandDefaultHygieneRulesForCompiler
};
