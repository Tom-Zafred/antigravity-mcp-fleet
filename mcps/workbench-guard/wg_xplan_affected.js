'use strict';
/**
 * wg_xplan_affected.js
 * L1 Module: Reverse-Import VERIFY_ALL_AFFECTED Resolver & All-Waves Receipt Gate.
 * Zero external dependencies | Pure 7-bit ASCII | LF | MAX_LOC <= 240 | MAX_FN <= 65
 * Author: Tom Zafred (Biomed Systems Limited)
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REQUIRE_RX = /(?:require\(\s*['"]([^'"]+)['"]\s*\)|from\s+['"]([^'"]+)['"])/g;
const TEST_FILE_RX = /(?:^|\/)(?:test_[^/]+\.(?:js|cjs|mjs)|verify\.js|[^/]+\.test\.(?:js|cjs|mjs))$/i;
const SKIP_DIRS = new Set(['node_modules', '.svn', '.git', 'dist', 'build', '.cache', 'coverage', 'scratch', 'tmp', 'temp', 'archive']);
const SUITE_CMD_RX = /(?:^|[\s&;])((?:\.\/)?[A-Za-z0-9_./-]+\.(?:js|cjs|mjs))\b/g;

function normPosix(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}
function isMinified(p) {
  return /(?:\.min|-mini)\.(?:js|cjs|mjs)$/i.test(p);
}
function collectTestFiles(wsRoot, maxFiles = 250) {
  const found = [];
  if (!wsRoot || !fs.existsSync(wsRoot)) return found;
  const walk = (dir, depth) => {
    if (found.length >= maxFiles || depth > 4) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) { void err; return; }
    for (const ent of entries) {
      if (found.length >= maxFiles) break;
      const name = ent.name;
      if (SKIP_DIRS.has(name.toLowerCase())) continue;
      const full = path.join(dir, name);
      if (ent.isDirectory()) { walk(full, depth + 1); continue; }
      if (!ent.isFile() || isMinified(name)) continue;
      const rel = normPosix(path.relative(wsRoot, full));
      if (TEST_FILE_RX.test(rel)) found.push({ full, rel });
    }
  };
  walk(wsRoot, 0);
  return found;
}
function resolveLocalImport(fromFile, spec, wsRoot) {
  if (!spec || (!spec.startsWith('./') && !spec.startsWith('../'))) return '';
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [base, `${base}.js`, `${base}.cjs`, `${base}.mjs`, path.join(base, 'index.js')];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) {
        return normPosix(path.relative(wsRoot, c)).toLowerCase();
      }
    } catch (err) { void err; }
  }
  return '';
}
function extractSuitesFromCommand(cmd) {
  const out = [];
  const text = String(cmd || '');
  SUITE_CMD_RX.lastIndex = 0;
  let m;
  while ((m = SUITE_CMD_RX.exec(text)) !== null) {
    const rel = normPosix(m[1]);
    if (TEST_FILE_RX.test(rel)) out.push(rel);
  }
  return out;
}
function extractDeclaredWaveSuites(waveManifests) {
  const suites = new Set();
  const addCmd = (cmd) => { if (typeof cmd === 'string') extractSuitesFromCommand(cmd).forEach((s) => suites.add(s)); };
  if (!Array.isArray(waveManifests)) return [];
  for (const wm of waveManifests) {
    if (!wm || typeof wm !== 'object') continue;
    addCmd(wm.verify_cmd);
    addCmd(wm.verify_command);
    addCmd(wm.verification_proof);
    if (Array.isArray(wm.verify_cmds)) wm.verify_cmds.forEach(addCmd);
    if (Array.isArray(wm.test_suites)) wm.test_suites.forEach((s) => { if (s) suites.add(normPosix(s)); });
    if (typeof wm.test_suite === 'string' && wm.test_suite.trim()) suites.add(normPosix(wm.test_suite));
    if (Array.isArray(wm.steps)) {
      for (const st of wm.steps) {
        if (!st || typeof st !== 'object') continue;
        addCmd(st.verify_cmd);
        addCmd(st.verify_command);
        addCmd(st.verification_proof);
      }
    }
  }
  return Array.from(suites);
}
function resolveAffectedTestSuites(sprintFiles, wsRoot, waveManifests, opts = {}) {
  const changedSet = new Set();
  for (const f of Array.isArray(sprintFiles) ? sprintFiles : []) {
    if (!f) continue;
    const abs = path.isAbsolute(f) ? path.resolve(f) : path.resolve(wsRoot || '.', f);
    const rel = wsRoot ? normPosix(path.relative(wsRoot, abs)) : normPosix(f);
    changedSet.add(rel.toLowerCase());
  }
  const declaredWaveSuites = extractDeclaredWaveSuites(waveManifests);
  const reverseImportSuites = [];
  const testFiles = collectTestFiles(wsRoot, opts.maxScanFiles || 250);
  for (const tf of testFiles) {
    if (changedSet.has(tf.rel.toLowerCase())) { reverseImportSuites.push(tf.rel); continue; }
    let src;
    try { src = fs.readFileSync(tf.full, 'utf8'); } catch (err) { void err; continue; }
    REQUIRE_RX.lastIndex = 0;
    let m;
    let matched = false;
    while ((m = REQUIRE_RX.exec(src)) !== null) {
      const spec = m[1] || m[2] || '';
      const resolved = resolveLocalImport(tf.full, spec, wsRoot);
      if (resolved && changedSet.has(resolved)) { matched = true; break; }
    }
    if (matched) reverseImportSuites.push(tf.rel);
  }
  const affectedSet = new Set([...reverseImportSuites, ...declaredWaveSuites]);
  return {
    affectedSuites: Array.from(affectedSet),
    reverseImportSuites: Array.from(new Set(reverseImportSuites)),
    declaredWaveSuites,
    scannedCount: testFiles.length
  };
}
function flattenReceiptRecords(raw) {
  const records = [];
  const pushIfValid = (obj) => {
    if (obj && typeof obj === 'object' && !Array.isArray(obj) && (obj.command || obj.status || obj.working_tree_hash)) {
      records.push(obj);
    }
  };
  if (Array.isArray(raw)) { raw.forEach(pushIfValid); return records; }
  if (!raw || typeof raw !== 'object') return records;
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 4) return;
    if (Array.isArray(node)) { node.forEach((item) => walk(item, depth + 1)); return; }
    if (typeof node.status === 'string' && typeof node.command === 'string') { records.push(node); return; }
    for (const val of Object.values(node)) walk(val, depth + 1);
  };
  walk(raw, 0);
  return records;
}
function loadReceiptsList(opts = {}) {
  if (opts.receipts !== undefined) return flattenReceiptRecords(opts.receipts);
  const home = opts.userHome || process.env.USERPROFILE || process.env.HOME || os.homedir() || '';
  const rPath = opts.receiptsPath || (home ? path.join(home, '.gemini', 'antigravity', 'spine', 'execution_receipts.json') : '');
  if (!rPath || !fs.existsSync(rPath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(rPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return [];
    if (Array.isArray(parsed)) return flattenReceiptRecords(parsed);
    if (typeof parsed.status === 'string' && typeof parsed.command === 'string') {
      return flattenReceiptRecords(parsed);
    }
    const wsHash = typeof opts.workspaceHash === 'string' ? opts.workspaceHash.trim() : '';
    const wsKey = opts.workspaceRoot ? path.resolve(opts.workspaceRoot).replace(/\\/g, '/').toLowerCase() : '';
    if (!wsHash && !wsKey) return [];
    const scoped = [];
    for (const [k, v] of Object.entries(parsed)) {
      const normK = k.replace(/\\/g, '/').toLowerCase();
      const hashMatch = wsHash && (k === wsHash || k.startsWith(`${wsHash}::`));
      const rootMatch = wsKey && (normK === wsKey || normK.startsWith(`${wsKey}::`));
      if (hashMatch || rootMatch) scoped.push(...flattenReceiptRecords(v));
    }
    return scoped;
  } catch (err) { void err; return []; }
}
function matchSuiteReceipt(suiteRel, records, expectedTreeHash, nowMs, maxAgeMs) {
  const normSuite = normPosix(suiteRel).toLowerCase();
  const hasDir = normSuite.includes('/');
  const baseSuite = path.basename(normSuite);
  let sawStale = false;
  for (const rec of records) {
    const status = String(rec.status || '').toUpperCase();
    if (status !== 'VERIFIED_PASS' && status !== 'PASS') continue;
    const cmd = normPosix(rec.command || '').toLowerCase();
    if (!(hasDir ? cmd.includes(normSuite) : (cmd.includes(normSuite) || cmd.includes(baseSuite)))) continue;
    if (expectedTreeHash && rec.working_tree_hash && rec.working_tree_hash !== expectedTreeHash) { sawStale = true; continue; }
    if (expectedTreeHash && !rec.working_tree_hash) { sawStale = true; continue; }
    if (maxAgeMs > 0 && rec.timestamp) {
      const ts = Date.parse(rec.timestamp);
      if (Number.isFinite(ts) && (nowMs - ts) > maxAgeMs) { sawStale = true; continue; }
    }
    return { matched: true, stale: false, receipt: rec };
  }
  return { matched: false, stale: sawStale, receipt: null };
}
function enforceAllWavesTestReceipts(params = {}) {
  if (!params.allWaves) {
    return { ok: true, skipped: true, reason: 'SINGLE_WAVE', checkedSuites: [], missingSuites: [], staleSuites: [], matchedSuites: [], findings: [] };
  }
  const declared = Array.isArray(params.declaredWaveSuites) ? params.declaredWaveSuites : [];
  const affected = Array.isArray(params.affectedSuites) ? params.affectedSuites : [];
  const required = Array.from(new Set([...declared, ...(params.includeReverseImports === false ? [] : affected)]));
  if (required.length === 0) {
    return { ok: true, skipped: true, reason: 'NO_SUITES_DECLARED', checkedSuites: [], missingSuites: [], staleSuites: [], matchedSuites: [], findings: [] };
  }
  const records = loadReceiptsList(params);
  const expectedTreeHash = params.expectedTreeHash ? String(params.expectedTreeHash).trim() : '';
  const nowMs = Number.isFinite(Number(params.nowMs)) ? Number(params.nowMs) : Date.now();
  const maxAgeMs = Number.isFinite(Number(params.maxAgeMs)) ? Number(params.maxAgeMs) : 0;
  const missingSuites = [];
  const staleSuites = [];
  const matchedSuites = [];
  const findings = [];
  for (const suite of required) {
    const res = matchSuiteReceipt(suite, records, expectedTreeHash, nowMs, maxAgeMs);
    if (res.matched) { matchedSuites.push(suite); continue; }
    if (res.stale) staleSuites.push(suite);
    missingSuites.push(suite);
    const reason = res.stale ? 'stale receipt' : 'missing VERIFIED_PASS receipt';
    findings.push(`ALL_WAVES_RECEIPT_MISSING: wave suite "${suite}" has ${reason}`);
  }
  return { ok: missingSuites.length === 0, skipped: false, checkedSuites: required, missingSuites, staleSuites, matchedSuites, findings };
}

module.exports = {
  resolveAffectedTestSuites,
  enforceAllWavesTestReceipts,
  extractDeclaredWaveSuites
};
