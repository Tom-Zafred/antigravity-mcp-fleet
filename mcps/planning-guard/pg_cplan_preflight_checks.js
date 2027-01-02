'use strict';
/**
 * planning-guard v7.0.1 - Modular CPLAN Pre-flight Checks (pg_cplan_preflight_checks.js)
 * Architecture: Acyclic L1 helper (zero local requires, MAX_LOC <= 260, MAX_FN_LOC <= 65)
 * Author: Tom Zafred (Biomed Systems Limited)
 */
const fs = require('node:fs');
const path = require('node:path');

const NEGATIVE_ASSERT_RX = /(?:^|[^A-Za-z0-9])(?:missing|stale|mismatch|block(?:ed|s)?|fail(?:ed|ure|s)?|deny|denied|reject(?:ed)?|fallback|invalid|ignore[ds]?|error|empty|null|drift|omit(?:ted)?|dropped|warn(?:ed|ing)?|skip(?:ped)?|exceed(?:s|ed)?|over|unauthorised|unauthorized|bad|corrupt|expired|bypass(?:es|ed)?|negative|compat|not_found|404|403|401)(?=$|[^A-Za-z0-9])/i;
const REQ_ID_RX = /\bREQ-\d+\b/gi;
const JS_EXT_RX = /\.(?:js|cjs|mjs|ts)$/i;

function normRel(p) { return String(p || '').trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\\/g, '/').replace(/^\.\//, ''); }
function safeReadUtf8(filePath) { try { return fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n'); } catch (err) { void err; return null; } }
function parsePlanOps(planText, completedStepNums) {
  const ops = [], createdSet = new Set(), editedFiles = new Set(), createdFiles = new Set();
  const lines = String(planText || '').replace(/\r\n/g, '\n').split('\n');
  let curStep = 0;
  for (const line of lines) {
    const sMatch = line.match(/^\[STEP_(\d+)\b/i);
    if (sMatch) { curStep = parseInt(sMatch[1], 10); continue; }
    const m = line.match(/^\[OP_(\d+\.\d+):\s*(CREATE|WRITE|EDIT|DELETE)\s*:?\s*([^\s|#\]]+)[^\]]*\]/i);
    if (!m) continue;
    const opId = m[1], stepNum = parseInt(opId.split('.')[0], 10) || curStep;
    const verb = m[2].toUpperCase(), rel = normRel(m[3]), relLow = rel.toLowerCase();
    const aMatch = line.match(/ANCHOR:\s*"([^"]+)"/i);
    const anchor = aMatch ? aMatch[1] : '';
    const isCompleted = completedStepNums && completedStepNums.has(stepNum);
    if (verb === 'CREATE' || verb === 'WRITE') { createdSet.add(relLow); createdFiles.add(rel); }
    else if (verb === 'EDIT' && !isCompleted) { editedFiles.add(rel); }
    if (!isCompleted) ops.push({ opId, stepNum, verb, rel, relLow, anchor, createdBefore: verb !== 'CREATE' && verb !== 'WRITE' && createdSet.has(relLow) });
  }
  return { ops, createdSet, editedFiles: Array.from(editedFiles), createdFiles: Array.from(createdFiles) };
}
function anchorMatchesText(anchor, text) {
  const symMatch = String(anchor || '').match(/^@sym:([A-Za-z0-9_$.]+)$/);
  if (symMatch) {
    const sym = symMatch[1].split('.').pop();
    const esc = sym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\b${esc}\\b`).test(text);
  }
  if (/^@L\d+(?:-L?\d+)?$/i.test(String(anchor || ''))) return true;
  return text.includes(anchor);
}
function checkDiskAnchorsAndSymbols(ops, workspaceRoot, createdSet, priorPatches) {
  const blockers = [];
  if (!workspaceRoot) return blockers;
  const patches = Array.isArray(priorPatches) ? priorPatches : [];
  for (const op of ops) {
    if (op.verb !== 'EDIT') continue;
    if (op.createdBefore || createdSet.has(op.relLow)) continue;
    const fullPath = path.isAbsolute(op.rel) ? path.resolve(op.rel) : path.resolve(workspaceRoot, op.rel);
    if (!fs.existsSync(fullPath)) {
      blockers.push(`MISSING_TARGET_FILE [OP_${op.opId}]: ${op.rel} not found on disk`);
      continue;
    }
    if (!op.anchor) continue;
    const content = safeReadUtf8(fullPath);
    if (content === null) continue;
    if (anchorMatchesText(op.anchor, content)) continue;
    const chainedOk = patches.some((p) => p && Number(p.stepNum) < op.stepNum && normRel(p.relFile).toLowerCase() === op.relLow && anchorMatchesText(op.anchor, String(p.replacement || '')));
    if (!chainedOk) {
      blockers.push(`MISSING_ANCHOR [OP_${op.opId}]: anchor "${op.anchor.slice(0, 80)}" not found in ${op.rel}`);
    }
  }
  return blockers;
}
function stripJsLiteralsAndComments(src) {
  const s = String(src || ''), n = s.length;
  const rxPrev = new Set(['', '(', '[', ',', ';', ':', '=', '?', '!', '&', '|', '{', '}', '~', '^', '+', '-', '*', '%', '/']);
  const rxKw = new Set(['return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'else', 'do']);
  let out = '', prev = '', word = '', prevWs = false;
  for (let i = 0; i < n; i++) {
    const ch = s[i], nx = i + 1 < n ? s[i + 1] : '';
    if (ch === '/' && nx === '/') {
      out += '  '; i += 2;
      while (i < n && s[i] !== '\n') { out += ' '; i++; }
      if (i < n) out += '\n';
      prevWs = true; continue;
    }
    if (ch === '/' && nx === '*') {
      out += '  '; i += 2;
      while (i < n && !(s[i] === '*' && s[i + 1] === '/')) { out += s[i] === '\n' ? '\n' : ' '; i++; }
      if (i < n) { out += '  '; i++; }
      prevWs = true; continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const q = ch; out += ' '; i++;
      while (i < n && s[i] !== q) {
        if (s[i] === '\\' && i + 1 < n) { out += s[i + 1] === '\n' ? ' \n' : '  '; i += 2; continue; }
        out += s[i] === '\n' ? '\n' : ' '; i++;
      }
      if (i < n) out += ' ';
      prev = 's'; word = ''; prevWs = false; continue;
    }
    if (ch === '/' && (rxPrev.has(prev) || rxKw.has(word))) {
      out += ' '; i++; let inCls = false;
      while (i < n && (inCls || s[i] !== '/') && s[i] !== '\n') {
        if (s[i] === '\\' && i + 1 < n) { out += '  '; i += 2; continue; }
        if (s[i] === '[') inCls = true; else if (s[i] === ']') inCls = false;
        out += ' '; i++;
      }
      out += (i < n && s[i] === '\n') ? '\n' : (i < n ? ' ' : '');
      prev = 'r'; word = ''; prevWs = false; continue;
    }
    out += ch;
    if (/\s/.test(ch)) { prevWs = true; continue; }
    if (/[A-Za-z0-9_$]/.test(ch)) { word = (!prevWs && /[A-Za-z0-9_$]/.test(prev)) ? (word + ch) : ch; prev = ch; prevWs = false; }
    else { word = ''; prev = ch; prevWs = false; }
  }
  return out;
}
function measureMaxFunctionLoc(content) {
  const lines = stripJsLiteralsAndComments(String(content || '').replace(/\r\n/g, '\n')).split('\n');
  let maxLoc = 0, maxName = '';
  for (let i = 0; i < lines.length; i++) {
    const fnMatch = lines[i].match(/^\s*(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/);
    if (!fnMatch) continue;
    let parenDepth = 0, paramsClosed = false, depth = 0, started = false, endIdx = i;
    for (let j = i; j < lines.length; j++) {
      const startCol = (j === i) ? fnMatch[0].length - 1 : 0;
      for (let k = startCol; k < lines[j].length; k++) {
        const ch = lines[j][k];
        if (!paramsClosed) {
          if (ch === '(') parenDepth++;
          else if (ch === ')') { parenDepth--; if (parenDepth <= 0) paramsClosed = true; }
          continue;
        }
        if (ch === '{') { depth++; started = true; }
        else if (ch === '}' && started) { depth--; if (depth <= 0) break; }
      }
      if (started && depth <= 0) { endIdx = j; break; }
    }
    if (started && endIdx - i + 1 > maxLoc) { maxLoc = endIdx - i + 1; maxName = fnMatch[1]; }
  }
  return { maxLoc, maxName };
}
function parseHeadroomExemptSet(planText) {
  const exempt = new Set();
  for (const line of String(planText || '').replace(/\r\n/g, '\n').split('\n')) {
    const m = line.match(/^\[HEADROOM_EXEMPT\s*:\s*([^\]]+)\]/i);
    if (!m) continue;
    for (const tok of m[1].split(/[,;|\s]+/)) {
      const n = normRel(tok).toLowerCase();
      if (n && (n.includes('.') || n.includes('/'))) exempt.add(n);
    }
  }
  return exempt;
}
function checkFileAndFnHeadroom(editedFiles, workspaceRoot, createdSet, opts = {}) {
  const blockers = [], warnings = [];
  if (!workspaceRoot) return { blockers, warnings };
  const fileWarnLoc = Number.isFinite(opts.fileWarnLoc) ? opts.fileWarnLoc : 360;
  const fileBlockLoc = Number.isFinite(opts.fileBlockLoc) ? opts.fileBlockLoc : 395;
  const fnWarnLoc = Number.isFinite(opts.fnWarnLoc) ? opts.fnWarnLoc : 68;
  const exemptSet = parseHeadroomExemptSet(opts.planText);
  for (const rel of editedFiles) {
    if (!JS_EXT_RX.test(rel) || createdSet.has(rel.toLowerCase())) continue;
    const content = safeReadUtf8(path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(workspaceRoot, rel));
    if (content === null) continue;
    const loc = content.split('\n').length;
    const relLow = rel.toLowerCase();
    const isExempt = exemptSet.has(relLow) || exemptSet.has(path.basename(relLow));
    if (loc > fileBlockLoc) {
      if (isExempt) warnings.push(`HEADROOM_FILE_EXEMPT: ${rel} has ${loc}L (>${fileBlockLoc}L, exempted)`);
      else blockers.push(`HEADROOM_FILE_BLOCK: ${rel} has ${loc}L (>${fileBlockLoc}L limit; extract helper module first)`);
    } else if (loc >= fileWarnLoc) warnings.push(`HEADROOM_FILE_WARN: ${rel} has ${loc}L (>=${fileWarnLoc}L threshold)`);
    const { maxLoc, maxName } = measureMaxFunctionLoc(content);
    if (maxLoc >= fnWarnLoc) warnings.push(`HEADROOM_FN_WARN: ${rel} function "${maxName}" is ${maxLoc}L (>=${fnWarnLoc}L threshold)`);
  }
  return { blockers, warnings };
}
function checkStaticCoMutationGraph(planText, editedFiles, createdFiles) {
  const warnings = [], text = String(planText || '');
  const allLower = new Set([...editedFiles, ...createdFiles].map((f) => f.toLowerCase()));
  const sharedChanged = [...editedFiles, ...createdFiles].filter((f) => /^shared\/[^/]+\.js$/i.test(f));
  if (sharedChanged.length > 0 && !/sync_shared_contracts\.js/i.test(text)) {
    for (const sf of sharedChanged) warnings.push(`CO_MUTATION_SHARED_MIRROR: ${sf} changed without sync_shared_contracts.js`);
  }
  if (!/\[MANIFEST_PARITY_EXEMPT\s*:/i.test(text)) {
    for (const cf of createdFiles) {
      if (/(?:\.min|-mini)\.js$/i.test(cf)) continue;
      if (/^mcps\/planning-guard\/pg_[^/]+\.js$/i.test(cf)) {
        for (const req of ['mcps/planning-guard/pg_runtime_manifest.js', 'mcps/planning-guard/checksums.json', 'mcps/planning-guard/verify.js']) {
          if (!allLower.has(req)) warnings.push(`CO_MUTATION_MANIFEST: created ${cf} without updating ${req}`);
        }
      }
      if (/^mcps\/workbench-guard\/wg_[^/]+\.js$/i.test(cf)) {
        for (const req of ['mcps/workbench-guard/install.js', 'mcps/workbench-guard/checksums.json', 'mcps/workbench-guard/verify.js']) {
          if (!allLower.has(req)) warnings.push(`CO_MUTATION_MANIFEST: created ${cf} without updating ${req}`);
        }
      }
    }
  }
  return warnings;
}
function checkTestRunnerIdiomFingerprint(planText, workspaceRoot) {
  const warnings = [];
  if (!workspaceRoot) return warnings;
  const lines = String(planText || '').replace(/\r\n/g, '\n').split('\n');
  for (const line of lines) {
    const vMatch = line.match(/^\[VERIFY_(\d+)\s*:\s*([^\]]+)\]/i);
    if (!vMatch) continue;
    const cmds = vMatch[2].split(/&&|;/);
    for (const rawCmd of cmds) {
      const m = rawCmd.trim().match(/^node\s+(--test\s+)?([^\s&;]+\.(?:js|cjs|mjs))/i);
      if (!m) continue;
      const usesNodeTestFlag = Boolean(m[1]);
      const testRel = normRel(m[2]);
      const fullTest = path.isAbsolute(testRel) ? path.resolve(testRel) : path.resolve(workspaceRoot, testRel);
      const src = safeReadUtf8(fullTest);
      if (src === null) continue;
      const importsNodeTest = /require\(\s*['"]node:test['"]\s*\)|from\s+['"]node:test['"]/.test(src);
      if (usesNodeTestFlag && !importsNodeTest) warnings.push(`RUNNER_IDIOM_MISMATCH [Step ${vMatch[1]}]: ${testRel} invoked with node --test but does not import node:test`);
      if (!usesNodeTestFlag && importsNodeTest) warnings.push(`RUNNER_IDIOM_MISMATCH [Step ${vMatch[1]}]: ${testRel} imports node:test and should use node --test`);
    }
  }
  return warnings;
}
function checkAdversarialAssertCases(planText) {
  const warnings = [];
  for (const line of String(planText || '').replace(/\r\n/g, '\n').split('\n')) {
    const m = line.match(/^\[ASSERT_CASES_(\d+)\s*:\s*([^\]]+)\]/i);
    if (m && !NEGATIVE_ASSERT_RX.test(m[2])) warnings.push(`MISSING_NEGATIVE_ASSERT [Step ${m[1]}]: ASSERT_CASES lacks negative/edge-case coverage`);
  }
  return warnings;
}
function checkAgreedRequirementsCoverage(planText, opts = {}) {
  const blockers = [];
  const text = String(planText || '').replace(/\r\n/g, '\n');
  const declared = new Set();
  if (Array.isArray(opts.agreedReqs)) {
    for (const r of opts.agreedReqs) {
      const m = String(r || '').match(REQ_ID_RX);
      if (m) m.forEach((id) => declared.add(id.toUpperCase()));
    }
  }
  for (const line of text.split('\n')) {
    if (/^\[REQS_WAVE\d+\s*:/i.test(line) && !/QUEUED/i.test(line)) {
      const ids = line.match(REQ_ID_RX);
      if (ids) ids.forEach((id) => declared.add(id.toUpperCase()));
    }
  }
  if (declared.size === 0) return blockers;
  const covered = new Set();
  for (const line of text.split('\n')) {
    if (/^\[(?:STEP_\d+|OP_\d+|ASSERT_CASES_\d+|VERIFY_\d+)/i.test(line)) {
      const ids = line.match(REQ_ID_RX);
      if (ids) ids.forEach((id) => covered.add(id.toUpperCase()));
    }
  }
  for (const reqId of declared) {
    if (!covered.has(reqId)) blockers.push(`DROPPED_REQ_ID: ${reqId} declared in requirements header but omitted from all steps`);
  }
  return blockers;
}
function checkPremiseAndFamilyInvariants(planText, workspaceRoot, ctx = {}) {
  const blockers = [];
  const warnings = [];
  let pp = null;
  for (const rel of ['./policy_predicates.js', '../../shared/policy_predicates.js']) {
    try { pp = require(rel); break; } catch (err) { void err; }
  }
  const normWs = String(workspaceRoot || '').replace(/\\/g, '/').toLowerCase();
  const isTempWs = !normWs || /(?:^|\/)(?:tmp|temp|appdata\/local\/temp)(?:\/|$)/.test(normWs);
  let familyId = String(ctx.familyId || '').trim().toLowerCase();
  if (!familyId && pp && typeof pp.resolveWorkspaceFamilyFromRegistry === 'function' && workspaceRoot) {
    try {
      familyId = String(pp.resolveWorkspaceFamilyFromRegistry(workspaceRoot, ctx) || '').trim().toLowerCase();
    } catch (err) {
      void err;
      familyId = '';
    }
  }
  if (familyId && pp && typeof pp.evaluateFamilyPremiseCompliance === 'function') {
    const famRes = pp.evaluateFamilyPremiseCompliance(familyId, planText);
    for (const v of (famRes.violations || [])) {
      blockers.push(`PREMISE_FAMILY_VIOLATION [${v.code}]: ${v.message} (line ${v.line}). Use planning_cplan(action:"propose_tradeoffs") to resolve.`);
    }
  }
  const bsMatch = String(planText || '').replace(/\r\n/g, '\n').match(/^\[BLIND_SPOTS\s*:\s*(.+)\]\s*$/im);
  if (bsMatch) {
    const entries = bsMatch[1].split('|').map((s) => s.trim()).filter(Boolean);
    for (const entry of entries) {
      const colonIdx = entry.indexOf(':');
      const body = colonIdx >= 0 ? entry.slice(colonIdx + 1).trim() : entry;
      if (body.length < 25) {
        const msg = `SHALLOW_BLIND_SPOT: "${entry.slice(0, 40)}" (<25 chars); explain failure mode and concrete mitigation`;
        if (familyId && !isTempWs) blockers.push(msg);
        else warnings.push(msg);
      }
    }
  }
  return { familyId: familyId || null, blockers, warnings };
}

function runModularCplanPreflightChecks(ctx = {}) {
  const planText = String(ctx.planDiskText || ctx.planText || '');
  const workspaceRoot = ctx.workspaceRoot || '';
  const completedStepNums = ctx.completedStepNums instanceof Set ? ctx.completedStepNums : new Set();
  const parsed = parsePlanOps(planText, completedStepNums);
  const anchorBlockers = checkDiskAnchorsAndSymbols(parsed.ops, workspaceRoot, parsed.createdSet, ctx.anirPatches);
  const headroom = checkFileAndFnHeadroom(parsed.editedFiles, workspaceRoot, parsed.createdSet, { ...ctx, planText });
  const coMutationWarnings = checkStaticCoMutationGraph(planText, parsed.editedFiles, parsed.createdFiles);
  const runnerWarnings = checkTestRunnerIdiomFingerprint(planText, workspaceRoot);
  const assertWarnings = checkAdversarialAssertCases(planText);
  const reqBlockers = checkAgreedRequirementsCoverage(planText, ctx);
  const premiseRes = checkPremiseAndFamilyInvariants(planText, workspaceRoot, ctx);
  const parityBlockers = [...anchorBlockers, ...headroom.blockers, ...reqBlockers, ...premiseRes.blockers];
  const parityWarnings = [...headroom.warnings, ...coMutationWarnings, ...runnerWarnings, ...assertWarnings, ...premiseRes.warnings];
  return { ok: parityBlockers.length === 0, checksRun: 7, parityBlockers, parityWarnings };
}

module.exports = {
  runModularCplanPreflightChecks,
  checkDiskAnchorsAndSymbols,
  checkFileAndFnHeadroom,
  checkStaticCoMutationGraph,
  checkTestRunnerIdiomFingerprint,
  checkAdversarialAssertCases,
  checkAgreedRequirementsCoverage,
  checkPremiseAndFamilyInvariants
};
