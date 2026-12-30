'use strict';

/**
 * planning-guard v7.0.1 - Auto-Verify Syntax, Firewall, Diff & Hygiene Checks (pg_step_auto_verify_checks.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:fs, node:path, pg_state, pg_compiler, pg_step_helpers)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const { QUICK_FIX_MINIFIED_FILE_REGEX } = require('./pg_state');
const {
  evaluateStepSweepChecks,
  findOffendingCharPositions,
  parseHygieneDirective,
  parseSweepDirective
} = require('./pg_compiler');
const { findStepBaselineEntry } = require('./pg_step_helpers');

function collectHygieneRawForTarget(relTarget, state, batchSteps, wsDefHygieneStr, includeAllStepsForBom, includeWsDefaults) {
  const normRel = String(relTarget || '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  const matches = [];
  if (includeWsDefaults && wsDefHygieneStr) matches.push(wsDefHygieneStr);
  const stepMap = (state.plan && state.plan.step_hygiene) || {};
  const stepKeys = includeAllStepsForBom ? Object.keys(stepMap) : batchSteps;
  for (const sN of stepKeys) {
    const rules = stepMap[sN] || [];
    if (!Array.isArray(rules)) continue;
    for (const r of rules) {
      const rawStr = String((r && r.raw) || r || '');
      if (!rawStr) continue;
      const fMatch = rawStr.match(/\bfile\s*=\s*["']?([^"'\s|]+)/i);
      if (!fMatch) {
        matches.push(rawStr);
      } else {
        const ruleRel = fMatch[1].replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
        if (ruleRel === normRel || path.basename(ruleRel) === path.basename(normRel)) matches.push(rawStr);
      }
    }
  }
  return matches.join(' | ');
}

function checkTargetInProcHygiene(relTarget, verifyCwd, state, batchSteps, stepNum, opts) {
  const fails = [];
  const isText = /\.(?:js|mjs|cjs|ts|tsx|jsx|json|md|css|html|sql|py|cs|xml|yml|yaml)$/i.test(String(relTarget || '')) && !QUICK_FIX_MINIFIED_FILE_REGEX.test(String(relTarget || ''));
  if (!isText) return fails;
  const fullTarget = path.isAbsolute(relTarget) ? path.resolve(relTarget) : path.resolve(verifyCwd, relTarget);
  if (!fs.existsSync(fullTarget) || !fs.statSync(fullTarget).isFile()) return fails;
  const isMdDoc = /\.(?:md|markdown)$/i.test(String(relTarget || '').trim());
  const bomRuleStr = collectHygieneRawForTarget(relTarget, state, batchSteps, opts.wsDefHygieneStr, true, true);
  const stepRuleStr = collectHygieneRawForTarget(relTarget, state, batchSteps, opts.wsDefHygieneStr, false, !isMdDoc);
  const ruleAllowsBom = /\bBOM\s*=\s*(?:1|keep|required|preserve|true)\b/i.test(bomRuleStr);
  const explicitStepForbidsBom = /(?:^|[\s|])(?:!BOM|BOM\s*=\s*(?:0|false|none))(?=$|[\s|])/i.test(stepRuleStr);
  const baseEntry = findStepBaselineEntry(opts.stepBaselinesMap, verifyCwd, relTarget);
  const baselineHadBom = Boolean(baseEntry && baseEntry.hasBom === true);
  const allowBom = !explicitStepForbidsBom && (opts.wsAllowsBom || ruleAllowsBom || baselineHadBom);
  const parsedStepHygiene = stepRuleStr ? parseHygieneDirective(stepRuleStr, stepNum) : null;
  const hasSpaceTokenNonAscii = Boolean(stepRuleStr)
    && /(?:^|[\s|])(?:!NONASCII|NO_NONASCII|ASCII_ONLY|ASCII(?:_ONLY)?\s*[:=]\s*(?:1|true)|NO_NONASCII\s*[:=]\s*(?:1|true)|NONASCII\s*[:=]\s*(?:0|false))(?=$|[\s|])/i.test(stepRuleStr)
    && !/(?:^|[\s|])(?:ASCII(?:_ONLY)?\s*[:=]\s*(?:0|false)|NONASCII\s*[:=]\s*(?:1|true)|NO_NONASCII\s*[:=]\s*(?:0|false))(?=$|[\s|])/i.test(stepRuleStr);
  const requireNonAsciiAuto = Boolean(parsedStepHygiene && (parsedStepHygiene.noNonAscii || hasSpaceTokenNonAscii));
  const rawBuf = fs.readFileSync(fullTarget);
  if (!allowBom && rawBuf.length >= 3 && rawBuf[0] === 0xEF && rawBuf[1] === 0xBB && rawBuf[2] === 0xBF) {
    fails.push(`UTF-8 BOM detected in "${relTarget}"`);
  }
  const utf8Text = rawBuf.toString('utf8');
  if (utf8Text.indexOf('\u2014') !== -1) {
    const pos = findOffendingCharPositions(utf8Text, ch => ch === '\u2014', 5);
    const coords = pos.hits.map(h => `${relTarget}:${h.line}:${h.col} (U+${h.hex})`).join(', ');
    const rem = pos.total > pos.hits.length ? ` (+${pos.total - pos.hits.length} more)` : '';
    fails.push(`U+2014 em-dash detected in "${relTarget}"${coords ? ` at ${coords}${rem}` : ''}`);
  }
  const textForNonAscii = (allowBom && utf8Text.charCodeAt(0) === 0xFEFF) ? utf8Text.slice(1) : utf8Text;
  if (requireNonAsciiAuto && /[^\x00-\x7F]/.test(textForNonAscii)) {
    const pos = findOffendingCharPositions(textForNonAscii, ch => ch.codePointAt(0) > 0x7F, 5);
    const coords = pos.hits.map(h => `${relTarget}:${h.line}:${h.col} (U+${h.hex})`).join(', ');
    const rem = pos.total > pos.hits.length ? ` (+${pos.total - pos.hits.length} more)` : '';
    fails.push(`Non-ASCII byte(s) detected in "${relTarget}"${coords ? ` at ${coords}${rem}` : ''}`);
  }
  return fails;
}

function runInProcessAutoVerifyHygieneAndSweep(entry, state, batchSteps, stepNum, stepRelTargets, verifyCwd, opts) {
  const wsDef = opts.wsDefForAutoVerify;
  const wsBomOpt = opts.readWsDefaultOpt(wsDef, opts.planWsDef, ['bom', 'BOM']);
  const wsAllowsBom = wsBomOpt === true || /^(?:1|keep|required|preserve|true)$/i.test(String(wsBomOpt || '').trim());
  const wsDefHygieneStr = wsDef && wsDef.hygiene
    ? (Array.isArray(wsDef.hygiene) ? wsDef.hygiene.join(' | ') : String(wsDef.hygiene))
    : '';
  const inProcHygieneFailures = [];
  const checkOpts = { wsAllowsBom, wsDefHygieneStr, stepBaselinesMap: opts.stepBaselinesMap };
  for (const relTarget of stepRelTargets) {
    inProcHygieneFailures.push(...checkTargetInProcHygiene(relTarget, verifyCwd, state, batchSteps, stepNum, checkOpts));
  }
  if (inProcHygieneFailures.length > 0) {
    return {
      isError: true,
      content: [{
        type: 'text',
        text: `[BLOCKED] **BLOCKED_BY_AUTO_VERIFY_HYGIENE**: Step ${stepNum} in-process hygiene gate failed:\n- ${inProcHygieneFailures.join('\n- ')}\n\n*Remediation*: Remove UTF-8 BOM, U+2014 em-dash, or disallowed non-ASCII characters before completing Step ${stepNum}.`
      }]
    };
  }
  const stepSweepRules = (state.plan && state.plan.step_sweeps && state.plan.step_sweeps[stepNum]) || [];
  if (wsDef && wsDef.sweep && (!Array.isArray(stepSweepRules) || stepSweepRules.length === 0)) {
    const wsSweepRawList = Array.isArray(wsDef.sweep) ? wsDef.sweep : [wsDef.sweep];
    const parsedWsSweeps = wsSweepRawList.map(r => parseSweepDirective(String(r || ''))).filter(Boolean);
    if (parsedWsSweeps.length > 0) {
      const wsSwpRes = evaluateStepSweepChecks(parsedWsSweeps, entry.workspaceRoot);
      if (!wsSwpRes.ok) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: `[BLOCKED] **BLOCKED_BY_AUTO_VERIFY_SWEEP**: Step ${stepNum} workspace-default regex sweep failed:\n- ${wsSwpRes.failures.join('\n- ')}`
          }]
        };
      }
    }
  }
  return null;
}

function isSkippedAuditJsTarget(relTarget) {
  const norm = String(relTarget || '').replace(/\\/g, '/');
  if (!/\.(?:js|cjs|mjs)$/i.test(norm)) return true;
  if (/(?:^|\/)(?:tests?|__tests__|fixtures|scratch|node_modules|\.git|\.svn)\//i.test(norm)) return true;
  const base = path.posix.basename(norm);
  if (/^(?:verify|install|uninstall)\.js$/i.test(base)) return true;
  if (/^(?:test_[^/]*|[^/]*\.(?:test|spec)\.(?:js|cjs|mjs))$/i.test(base)) return true;
  if (/(?:\.min|-mini)\.(?:js|cjs|mjs)$/i.test(base)) return true;
  return false;
}

function sanitiseJsForScan(src, keepStrings) {
  const s = String(src || '');
  let out = '';
  let i = 0;
  let lastSig = '\n';
  while (i < s.length) {
    const ch = s[i];
    const nx = s[i + 1];
    if (ch === '/' && nx === '/') {
      while (i < s.length && s[i] !== '\n') { out += ' '; i++; }
      continue;
    }
    if (ch === '/' && nx === '*') {
      out += '  '; i += 2;
      while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) {
        out += s[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < s.length) { out += '  '; i += 2; }
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const q = ch;
      out += q; i++;
      while (i < s.length) {
        const c = s[i];
        if (c === '\\' && i + 1 < s.length) {
          out += keepStrings ? (c + s[i + 1]) : (s[i + 1] === '\n' ? ' \n' : '  ');
          i += 2; continue;
        }
        if (c === q) { out += q; i++; lastSig = q; break; }
        out += keepStrings ? c : (c === '\n' ? '\n' : ' ');
        i++;
      }
      continue;
    }
    if (ch === '/' && /[\n(,=:[;!&|?{}]/.test(lastSig)) {
      out += keepStrings ? '/' : ' '; i++;
      let inCls = false;
      while (i < s.length && s[i] !== '\n') {
        const c = s[i];
        if (c === '\\' && i + 1 < s.length) { out += keepStrings ? (c + s[i + 1]) : '  '; i += 2; continue; }
        if (c === '[') inCls = true;
        else if (c === ']') inCls = false;
        else if (c === '/' && !inCls) { out += keepStrings ? '/' : ' '; i++; lastSig = '/'; break; }
        out += keepStrings ? c : ' ';
        i++;
      }
      continue;
    }
    out += ch;
    if (!/\s/.test(ch)) lastSig = ch;
    i++;
  }
  return out;
}

function resolveLocalJsRequire(fromAbs, reqSpec) {
  const base = path.resolve(path.dirname(fromAbs), reqSpec);
  const candidates = [base, `${base}.js`, `${base}.cjs`, `${base}.mjs`, path.join(base, 'index.js'), path.join(base, 'index.cjs'), path.join(base, 'index.mjs')];
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        return { exists: true, resolvedPath: cand };
      }
    } catch (statErr) {
      void statErr;
    }
  }
  return { exists: false, resolvedPath: null };
}

function extractStaticCjsExports(src) {
  const clean = sanitiseJsForScan(src, true);
  if (/\bObject\.assign\s*\(\s*(?:module\.)?exports\b/.test(clean)) return null;
  if (/\bObject\.definePropert(?:y|ies)\s*\(\s*(?:module\.)?exports\b/.test(clean)) return null;
  if (/(?:^|[\s;])(?:module\.)?exports\s*\[/.test(clean)) return null;
  if (/\bmodule\.exports\s*=\s*(?!\{)/.test(clean)) return null;
  if (/\bexport\s+(?:default|\*|\{)/.test(clean)) return null;
  const keys = new Set();
  const objM = /\bmodule\.exports\s*=\s*\{/.exec(clean);
  if (objM) {
    let i = objM.index + objM[0].length - 1;
    let depth = 0;
    let buf = '';
    const flushKey = (entry) => {
      const t = entry.trim();
      if (!t) return true;
      if (t.startsWith('...') || t.startsWith('[')) return false;
      const km = /^(?:'([^']+)'|"([^"]+)"|([A-Za-z_$][A-Za-z0-9_$]*))\s*(?::|$)/.exec(t);
      if (km) keys.add(km[1] || km[2] || km[3]);
      return true;
    };
    for (; i < clean.length; i++) {
      const ch = clean[i];
      if (ch === '{') { depth++; if (depth === 1) { buf = ''; continue; } }
      else if (ch === '}') {
        depth--;
        if (depth === 0) { if (!flushKey(buf)) return null; break; }
      }
      if (depth === 1) {
        if (ch === ',' || ch === '\n') { if (!flushKey(buf)) return null; buf = ''; }
        else buf += ch;
      }
    }
  }
  const propRx = /(?:^|[\s;])(?:module\.)?exports\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=/gm;
  let pm;
  while ((pm = propRx.exec(clean)) !== null) keys.add(pm[1]);
  return keys.size > 0 ? keys : null;
}

function computeTryBlockSpans(clean) {
  const spans = [];
  if (!clean) return spans;
  const tryRx = /(?:^|[^\w$.])try\s*\{/g;
  const catchRx = /\s*catch(?:\s*[\({])/y;
  let tm;
  while ((tm = tryRx.exec(clean)) !== null) {
    const openIdx = tm.index + tm[0].length - 1;
    let depth = 1;
    let i = openIdx + 1;
    while (i < clean.length && depth > 0) {
      const ch = clean[i];
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      i += 1;
    }
    if (depth !== 0) continue;
    const closeIdx = i - 1;
    catchRx.lastIndex = closeIdx + 1;
    if (catchRx.test(clean)) spans.push({ start: openIdx, end: closeIdx });
  }
  return spans;
}

function isIndexInsideTrySpans(idx, spans) {
  for (let i = 0; i < spans.length; i += 1) {
    if (idx >= spans[i].start && idx <= spans[i].end) return true;
  }
  return false;
}

function auditStepLocalJsImportExportDrift(stepRelTargets, verifyCwd) {
  const violations = [];
  const exportsCache = new Map();
  const getExports = (absPath) => {
    const resolvedAbs = path.resolve(String(absPath || ''));
    const key = process.platform === 'win32' ? resolvedAbs.toLowerCase() : resolvedAbs;
    if (exportsCache.has(key)) return exportsCache.get(key);
    if (!/\.(?:js|cjs)$/i.test(absPath)) { exportsCache.set(key, null); return null; }
    let exps = null;
    try { exps = extractStaticCjsExports(fs.readFileSync(absPath, 'utf8')); } catch (rdErr) { void rdErr; }
    exportsCache.set(key, exps);
    return exps;
  };
  for (const rel of (stepRelTargets || [])) {
    if (isSkippedAuditJsTarget(rel)) continue;
    const abs = path.resolve(verifyCwd, rel);
    if (!fs.existsSync(abs)) continue;
    let src = '';
    try { src = fs.readFileSync(abs, 'utf8'); } catch (rdErr) { void rdErr; continue; }
    const clean = sanitiseJsForScan(src, true);
    const trySpans = computeTryBlockSpans(sanitiseJsForScan(src, false));
    const destrRx = /(?:const|let|var)\s*\{([^}]+)\}\s*=\s*require\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g;
    let dm;
    while ((dm = destrRx.exec(clean)) !== null) {
      const spec = dm[2];
      const res = resolveLocalJsRequire(abs, spec);
      if (!res.exists) {
        if (!isIndexInsideTrySpans(dm.index + dm[0].indexOf('require'), trySpans)) {
          violations.push(`Missing relative require target "${spec}" in "${rel}"`);
        }
        continue;
      }
      const exps = getExports(res.resolvedPath);
      if (!exps) continue;
      for (const part of dm[1].split(',')) {
        const trimmed = part.trim();
        if (!trimmed || trimmed.startsWith('...')) continue;
        const km = /^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:\s*[A-Za-z_$][A-Za-z0-9_$]*)?(?:\s*=.*)?$/.exec(trimmed);
        if (km && !exps.has(km[1])) {
          violations.push(`Missing static export "${km[1]}" from "${spec}" in "${rel}"`);
        }
      }
    }
    const bareRx = /(?:^|[\s;=(,])require\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g;
    let bm;
    while ((bm = bareRx.exec(clean)) !== null) {
      const spec = bm[1];
      const res = resolveLocalJsRequire(abs, spec);
      if (!res.exists) {
        if (!isIndexInsideTrySpans(bm.index + bm[0].indexOf('require'), trySpans)) {
          const msg = `Missing relative require target "${spec}" in "${rel}"`;
          if (!violations.includes(msg)) violations.push(msg);
        }
      }
    }
  }
  if (violations.length === 0) return { ok: true, violations: [], block: null };
  return {
    ok: false,
    violations,
    block: {
      isError: true,
      content: [{
        type: 'text',
        text: `[BLOCKED] **BLOCKED_BY_AUTO_VERIFY_IMPORT_DRIFT**: Step auto-verify detected local JS import/export drift:\n- ${violations.join('\n- ')}\n\n*Remediation*: Fix the relative require path or missing exported symbol before completing this step.`
      }]
    }
  };
}

module.exports = {
  runInProcessAutoVerifyHygieneAndSweep,
  auditStepLocalJsImportExportDrift,
  isSkippedAuditJsTarget,
  sanitiseJsForScan
};
