/**
 * planning-guard v7.0.1 - L2 Compiler Hygiene, Sweep & Post-Check Evaluators (pg_compiler_checks.js)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  detectUtf8BomState,
  scanEmDashPositions,
  scanNonAsciiPositions
} = require('./code_hygiene');
const { resolveAssertPath } = require('./pg_compiler_tokens');
const { parsePostCheckDirective } = require('./pg_compiler_directives');

const SKIP_DIRS = new Set(['node_modules', '.svn', '.git', 'scratch', 'temp', '.gemini']);

function resolveHygieneTargetEntries(rule, defaultRelFiles) {
  if (Array.isArray(rule.entries) && rule.entries.length > 0) {
    return rule.entries.filter((e) => e && e.file).map((e) => ({
      file: e.file,
      bom: e.bom !== null && e.bom !== undefined ? e.bom : rule.bom,
      eol: e.eol !== null && e.eol !== undefined ? e.eol : rule.eol,
      noEmdash: e.noEmdash !== null && e.noEmdash !== undefined ? Boolean(e.noEmdash) : Boolean(rule.noEmdash),
      noNonAscii: e.noNonAscii !== null && e.noNonAscii !== undefined ? Boolean(e.noNonAscii) : Boolean(rule.noNonAscii),
      freshMini: e.freshMini !== null && e.freshMini !== undefined ? e.freshMini : rule.freshMini
    }));
  }
  const rawFiles = Array.isArray(rule.files) && rule.files.length > 0
    ? rule.files
    : (rule.file ? [rule.file] : (defaultRelFiles.length > 0 ? defaultRelFiles : []));
  return rawFiles.map((f) => ({
    file: f,
    bom: rule.bom,
    eol: rule.eol,
    noEmdash: Boolean(rule.noEmdash),
    noNonAscii: Boolean(rule.noNonAscii),
    freshMini: rule.freshMini
  }));
}

function checkFreshMiniRule(eff, rel, full, workspaceRoot) {
  const miniSuffixRx = /(?:\.min|-mini)\.[^./\\]+$/i;
  let sourcePath = full, derivPath = '';
  if (typeof eff.freshMini === 'string') {
    const otherPath = resolveAssertPath(eff.freshMini, workspaceRoot);
    if (miniSuffixRx.test(full) && otherPath && !miniSuffixRx.test(otherPath)) {
      sourcePath = otherPath;
      derivPath = full;
    } else {
      derivPath = otherPath;
    }
  } else if (miniSuffixRx.test(full)) {
    derivPath = full;
    sourcePath = full.replace(/(?:\.min|-mini)(\.[^./\\]+)$/i, '$1');
  } else {
    const ext = path.extname(full);
    derivPath = ext ? full.slice(0, -ext.length) + '.min' + ext : full + '.min';
  }
  if (!sourcePath || !fs.existsSync(sourcePath)) {
    return `${rel}: source file missing for FRESH_MINI (${path.basename(sourcePath || 'unknown')})`;
  }
  if (!derivPath || !fs.existsSync(derivPath)) {
    return `${rel}: minified derivative missing (${path.basename(derivPath || 'unknown')})`;
  }
  if (fs.statSync(derivPath).mtimeMs + 5 < fs.statSync(sourcePath).mtimeMs) {
    return `${rel}: stale minified derivative (${path.basename(derivPath)} older than source ${path.basename(sourcePath)})`;
  }
  return null;
}

function evaluateSingleHygieneEntry(eff, workspaceRoot, failures) {
  const rel = eff.file;
  const full = resolveAssertPath(rel, workspaceRoot);
  if (!full || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
    failures.push(`${rel}: target file missing for HYGIENE check`);
    return false;
  }
  const buf = fs.readFileSync(full);
  const { hasBom, hasDoubleBom } = detectUtf8BomState(buf);
  if (eff.bom === 1) {
    if (!hasBom) failures.push(`${rel}: missing required UTF-8 BOM (BOM=1)`);
    else if (hasDoubleBom) failures.push(`${rel}: duplicate double UTF-8 BOM detected (BOM=1)`);
  } else if (eff.bom === 0 && hasBom) {
    failures.push(`${rel}: unexpected UTF-8 BOM present (BOM=0)`);
  }
  const txt = buf.toString('utf8');
  if (eff.eol === 'CRLF' && /(?<!\r)\n/.test(txt)) {
    failures.push(`${rel}: LF-only line ending(s) detected (EOL=CRLF required)`);
  } else if (eff.eol === 'LF' && /\r/.test(txt)) {
    failures.push(`${rel}: CR/CRLF line ending(s) detected (EOL=LF required)`);
  }
  if (eff.noEmdash && txt.includes('\u2014')) {
    const pos = scanEmDashPositions(txt, 5);
    const detail = pos.hits.length > 0
      ? ` at ${pos.hits.map(h => h.label).join(', ')}${pos.total > pos.hits.length ? ` (+${pos.total - pos.hits.length} more, ${pos.total} total)` : ''}`
      : '';
    failures.push(`${rel}: forbidden U+2014 em-dash detected (!EMDASH)${detail}`);
  }
  if (eff.noNonAscii && /[^\x00-\x7F]/.test(txt)) {
    const pos = scanNonAsciiPositions(txt, 5);
    const detail = pos.hits.length > 0
      ? ` at ${pos.hits.map(h => h.label).join(', ')}${pos.total > pos.hits.length ? ` (+${pos.total - pos.hits.length} more, ${pos.total} total)` : ''}`
      : '';
    failures.push(`${rel}: forbidden non-ASCII character (byte > 127) detected (!NONASCII)${detail}`);
  }
  if (eff.freshMini) {
    const fmErr = checkFreshMiniRule(eff, rel, full, workspaceRoot);
    if (fmErr) failures.push(fmErr);
  }
  return true;
}

function evaluateStepHygieneChecks(hygieneList = [], workspaceRoot = '', defaultRelFiles = [], opts = {}) {
  if (!Array.isArray(hygieneList) || hygieneList.length === 0) return { ok: true, checked: 0, failures: [] };
  const deletedSet = new Set();
  const rawDel = opts && opts.deletedRelFiles;
  if (rawDel instanceof Set || Array.isArray(rawDel)) {
    for (const df of rawDel) {
      const norm = String(df || '').trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
      if (norm) deletedSet.add(norm);
    }
  }
  const isDeletedRel = (rel) => {
    const norm = String(rel || '').trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    return Boolean(norm && deletedSet.has(norm));
  };
  const failures = [];
  let checked = 0;
  for (const rule of hygieneList) {
    if (!rule) continue;
    const rawTargetEntries = resolveHygieneTargetEntries(rule, defaultRelFiles);
    const targetEntries = rawTargetEntries.filter((e) => !isDeletedRel(e.file));
    if (targetEntries.length === 0) {
      if (rawTargetEntries.length > 0 && rawTargetEntries.every((e) => isDeletedRel(e.file))) continue;
      if (defaultRelFiles.length > 0 && defaultRelFiles.every(isDeletedRel)) continue;
      failures.push(`[HYGIENE_${rule.stepNum}]: no target file specified or inferable`);
      continue;
    }
    for (const eff of targetEntries) {
      if (evaluateSingleHygieneEntry(eff, workspaceRoot, failures)) checked++;
    }
  }
  return { ok: failures.length === 0, checked, failures };
}

function scanTreeForRegexMatches(baseDir, rx, globRx, workspaceRoot, maxHits) {
  let totalMatches = 0;
  const hitFiles = [];
  const scanNode = (curPath, depth) => {
    if (depth > 6) return;
    const st = fs.statSync(curPath);
    if (st.isFile()) {
      if (globRx && !globRx.test(path.basename(curPath))) return;
      if (st.size > 2 * 1024 * 1024) return;
      const content = fs.readFileSync(curPath, 'utf8');
      rx.lastIndex = 0;
      const m = content.match(rx);
      if (m && m.length > 0) {
        totalMatches += m.length;
        if (hitFiles.length < maxHits) {
          const rel = path.relative(workspaceRoot || path.dirname(baseDir), curPath).replace(/\\/g, '/') || path.basename(curPath);
          hitFiles.push(`${rel}(${m.length})`);
        }
      }
      return;
    }
    if (!st.isDirectory()) return;
    for (const ent of fs.readdirSync(curPath, { withFileTypes: true })) {
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name.toLowerCase()) || /^__mock/i.test(ent.name)) continue;
        scanNode(path.join(curPath, ent.name), depth + 1);
      } else if (ent.isFile()) {
        scanNode(path.join(curPath, ent.name), depth + 1);
      }
    }
  };
  scanNode(baseDir, 0);
  return { totalMatches, hitFiles };
}

function evaluateStepSweepChecks(sweepList = [], workspaceRoot = '') {
  if (!Array.isArray(sweepList) || sweepList.length === 0) return { ok: true, checked: 0, failures: [] };
  const failures = [];
  let checked = 0;
  for (const rule of sweepList) {
    if (!rule || !rule.pattern) continue;
    checked++;
    const baseDir = resolveAssertPath(rule.dir || '.', workspaceRoot);
    if (!baseDir || !fs.existsSync(baseDir)) {
      failures.push(`[SWEEP_${rule.stepNum}]: directory not found (${rule.dir})`);
      continue;
    }
    let rx;
    try {
      rx = new RegExp(rule.pattern, rule.flags.includes('g') ? rule.flags : (rule.flags + 'g'));
    } catch (rxErr) {
      failures.push(`[SWEEP_${rule.stepNum}]: invalid pattern (${rxErr.message})`);
      continue;
    }
    const globRx = rule.glob
      ? new RegExp(`^${rule.glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i')
      : null;
    let res;
    try {
      res = scanTreeForRegexMatches(baseDir, rx, globRx, workspaceRoot || baseDir, 5);
    } catch (scanErr) {
      failures.push(`[SWEEP_${rule.stepNum}]: scan error (${scanErr.message})`);
      continue;
    }
    if (rule.expectMax !== null && res.totalMatches > rule.expectMax) {
      failures.push(`[SWEEP_${rule.stepNum}]: pattern "${rule.pattern}" matched ${res.totalMatches} time(s) in ${rule.dir} (> expect_max=${rule.expectMax}; hits: ${res.hitFiles.join(', ')})`);
    }
    if (rule.expectMin !== null && res.totalMatches < rule.expectMin) {
      failures.push(`[SWEEP_${rule.stepNum}]: pattern "${rule.pattern}" matched ${res.totalMatches} time(s) in ${rule.dir} (< expect_min=${rule.expectMin})`);
    }
  }
  return { ok: failures.length === 0, checked, failures };
}

function evaluateSinglePostCheckRule(rawRule, workspaceRoot, failures) {
  const rule = (rawRule && typeof rawRule === 'object' && rawRule.kind)
    ? rawRule
    : parsePostCheckDirective(typeof rawRule === 'string' ? rawRule : (rawRule && rawRule.raw) || '', (rawRule && rawRule.stepNum) || 1);
  const stepLabel = `[POST_CHECK_${rule.stepNum || 1}]`;
  if (Array.isArray(rule.errors) && rule.errors.length > 0) {
    failures.push(...rule.errors);
    return false;
  }
  if (!rule.kind) {
    failures.push(`${stepLabel}: missing POST_CHECK kind`);
    return false;
  }
  if (rule.kind === 'JSON_VALID') {
    const fullPath = resolveAssertPath(rule.file, workspaceRoot);
    if (!fullPath || !fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      failures.push(`${stepLabel}: target file missing for JSON_VALID (${rule.file})`);
      return true;
    }
    try { JSON.parse(fs.readFileSync(fullPath, 'utf8')); }
    catch (jsonErr) { failures.push(`${stepLabel}: invalid JSON in ${rule.file} (${jsonErr.message})`); }
  } else if (rule.kind === 'MIRROR_PARITY') {
    const srcPath = resolveAssertPath(rule.file, workspaceRoot);
    const dstPath = resolveAssertPath(rule.mirror, workspaceRoot);
    if (!srcPath || !fs.existsSync(srcPath) || !fs.statSync(srcPath).isFile()) {
      failures.push(`${stepLabel}: source file missing for MIRROR_PARITY (${rule.file})`);
    } else if (!dstPath || !fs.existsSync(dstPath) || !fs.statSync(dstPath).isFile()) {
      failures.push(`${stepLabel}: mirror file missing for MIRROR_PARITY (${rule.mirror})`);
    } else if (Buffer.compare(fs.readFileSync(srcPath), fs.readFileSync(dstPath)) !== 0) {
      failures.push(`${stepLabel}: mirror parity mismatch between ${rule.file} and ${rule.mirror}`);
    }
  } else if (rule.kind === 'FILE_ABSENT') {
    const targetPath = resolveAssertPath(rule.file, workspaceRoot);
    if (targetPath && fs.existsSync(targetPath)) {
      failures.push(`${stepLabel}: file still exists on disk (${rule.file})`);
    }
  } else if (rule.kind === 'REGEX_ABSENT') {
    const targetPath = resolveAssertPath(rule.file, workspaceRoot);
    if (!targetPath || !fs.existsSync(targetPath)) {
      failures.push(`${stepLabel}: target path missing for REGEX_ABSENT (${rule.file})`);
      return true;
    }
    let rx;
    try { rx = new RegExp(rule.pattern, rule.flags && rule.flags.includes('g') ? rule.flags : `${rule.flags || ''}g`); }
    catch (rxErr) { failures.push(`${stepLabel}: invalid regex (${rxErr.message})`); return true; }
    try {
      const res = scanTreeForRegexMatches(targetPath, rx, null, workspaceRoot, 5);
      if (res.hitFiles.length > 0) {
        failures.push(`${stepLabel}: forbidden pattern /${rule.pattern}/${rule.flags || ''} matched in ${res.hitFiles.join(', ')}`);
      }
    } catch (scanErr) {
      failures.push(`${stepLabel}: scan error (${scanErr.message})`);
    }
  }
  return true;
}

function evaluateStepPostChecks(postCheckList = [], workspaceRoot = '') {
  if (!Array.isArray(postCheckList) || postCheckList.length === 0) return { ok: true, checked: 0, failures: [] };
  const failures = [];
  let checked = 0;
  for (const rawRule of postCheckList) {
    if (evaluateSinglePostCheckRule(rawRule, workspaceRoot, failures)) checked++;
  }
  return { ok: failures.length === 0, checked, failures };
}

module.exports = {
  evaluateStepHygieneChecks,
  evaluateStepSweepChecks,
  evaluateStepPostChecks
};
