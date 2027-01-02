/**
 * planning-guard v7.0.1 - Plan Normalisation & Companion Resolution (pg_db_plan_norm.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:path, ./pg_state, ./pg_db_core, ./pg_db_plan_parse)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const path = require('node:path');
const pgState = require('./pg_state');
const pgDbCore = require('./pg_db_core');
const pgDbPlanParse = require('./pg_db_plan_parse');

const { getPlansDbPath, normalizeLaneId } = pgDbCore;
const { parseStepDepsTokens, parseOpMeta } = pgDbPlanParse;

function collectCompanionsForStep(opsList = [], stepCmds = []) {
  const seen = new Set();
  const out = [];
  const addComp = (fileRel, kind, sourceFile) => {
    const clean = String(fileRel || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ companionFile: clean, companionKind: kind, sourceFile: sourceFile || null });
  };

  for (const op of opsList) {
    const target = op && op.targetFile ? op.targetFile : '';
    if (!target) continue;
    if (!pgState.QUICK_FIX_MINIFIED_FILE_REGEX.test(target) && typeof pgState.resolveCompanionBundleSiblings === 'function') {
      for (const sib of pgState.resolveCompanionBundleSiblings(target)) {
        if (pgState.QUICK_FIX_MINIFIED_FILE_REGEX.test(sib)) {
          addComp(sib, 'MINIFIED_BUNDLE', target);
        }
      }
    }
  }

  for (const cmdItem of (Array.isArray(stepCmds) ? stepCmds : [])) {
    const cmdStr = typeof cmdItem === 'string' ? cmdItem : String((cmdItem && cmdItem.cmd) || '');
    if (!cmdStr) continue;
    if (/refreshStandaloneChecksums|checksums\.json/i.test(cmdStr)) {
      const pkgMatches = cmdStr.matchAll(/mcps[\\\/]+([^\\\/\s"'`]+)[\\\/]+/gi);
      for (const m of pkgMatches) {
        addComp(`mcps/${m[1]}/checksums.json`, 'CMD_CHECKSUMS', null);
      }
    }
    const cmdWithoutSyntaxCheck = cmdStr.replace(/\bnode(?:\.exe)?\s+(?:-c|--check)\s+[^\s&|;]+/gi, '');
    for (const m of cmdWithoutSyntaxCheck.matchAll(/\bmcps[\\\/]+([^\\\/\s"'`]+)[\\\/]+install\.js\b/gi)) {
      addComp(`mcps/${m[1]}/checksums.json`, 'CMD_CHECKSUMS', null);
    }
  }
  return out;
}

function resolveSiblingPlanViewPath(planPath, workspaceRoot, dbPath, laneId) {
  if (planPath && typeof planPath === 'string' && planPath !== 'None') {
    const clean = planPath.trim().replace(/^file:\/\/\//i, '');
    if (clean && !/^sqlite:\/\//i.test(clean)) {
      const resolved = (typeof pgState.resolvePlanDiskPath === 'function' ? pgState.resolvePlanDiskPath(clean, workspaceRoot) : null) ||
        (path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(workspaceRoot || '.', clean));
      return path.join(path.dirname(resolved), 'plan_view.md');
    }
  }
  const resolvedDbPath = dbPath || (typeof getPlansDbPath === 'function' ? getPlansDbPath() : '');
  if (resolvedDbPath) {
    const safeLane = normalizeLaneId(laneId);
    const viewName = safeLane === 'default' ? 'plan_view.md' : `plan_view--${safeLane}.md`;
    return path.join(path.dirname(resolvedDbPath), viewName);
  }
  return '';
}

function pushNormalisedIrOp(byStep, raw, fallbackStep) {
  if (!raw) return;
  if (typeof raw === 'string') {
    const parsed = parseOpMeta(raw);
    if (parsed) {
      const sMatch = parsed.opCode.match(/^OP_(\d+)/);
      const sNum = Number.isFinite(parsed.stepNum) ? parsed.stepNum : (sMatch ? parseInt(sMatch[1], 10) : (fallbackStep || 1));
      if (!byStep.has(sNum)) byStep.set(sNum, []);
      byStep.get(sNum).push(parsed);
    }
    return;
  }
  if (typeof raw !== 'object') return;
  const rawStep = raw.step ?? raw.stepNum ?? raw.step_num ?? fallbackStep ?? 1;
  const stepNum = Math.max(1, parseInt(String(rawStep).replace(/^S/i, ''), 10) || 1);
  const seqVal = String(raw.seq || raw.opCode || raw.op_code || '').trim();
  const idx = (byStep.get(stepNum) ? byStep.get(stepNum).length : 0) + 1;
  const normSeq = seqVal.replace(/^OP_/i, '');
  const opCode = normSeq
    ? (normSeq.includes('.') ? `OP_${normSeq}` : `OP_${stepNum}.${normSeq}`)
    : `OP_${stepNum}.${idx}`;
  const verb = String(raw.verb || 'EDIT').toUpperCase();
  const targetFile = String(raw.file || raw.targetFile || raw.target_file || '').trim().replace(/\\/g, '/');
  if (!targetFile) return;
  let startLine = Number.isFinite(Number(raw.startLine ?? raw.start_line)) ? parseInt(raw.startLine ?? raw.start_line, 10) : null;
  let endLine = Number.isFinite(Number(raw.endLine ?? raw.end_line)) ? parseInt(raw.endLine ?? raw.end_line, 10) : startLine;
  if (startLine === null && typeof raw.lines === 'string') {
    const lm = raw.lines.trim().match(/^L?(\d+)(?:-L?(\d+))?$/i);
    if (lm) {
      startLine = parseInt(lm[1], 10);
      endLine = lm[2] ? parseInt(lm[2], 10) : startLine;
    }
  }
  const anchorRaw = raw.locator ?? raw.anchor ?? raw.anchorText ?? raw.anchor_text ?? null;
  const shaRaw = raw.sha ?? raw.expectedSha256 ?? raw.expected_sha256 ?? null;
  const specRaw = raw.spec ?? raw.specText ?? raw.spec_text ?? null;
  if (!byStep.has(stepNum)) byStep.set(stepNum, []);
  byStep.get(stepNum).push({
    opCode,
    stepNum,
    verb: /^(EDIT|WRITE|CREATE|DELETE)$/.test(verb) ? verb : 'EDIT',
    targetFile,
    startLine,
    endLine,
    anchorText: anchorRaw ? String(anchorRaw).trim() : null,
    expectedSha256: shaRaw ? String(shaRaw).trim().toLowerCase() : null,
    specText: specRaw ? String(specRaw).trim() : null
  });
}

function normaliseIrOpsInput(irOpsInput) {
  const byStep = new Map();
  if (!irOpsInput) return byStep;
  if (Array.isArray(irOpsInput)) {
    for (const item of irOpsInput) pushNormalisedIrOp(byStep, item, null);
  } else if (irOpsInput instanceof Map) {
    for (const [k, list] of irOpsInput.entries()) {
      const sNum = parseInt(String(k).replace(/^S/i, ''), 10) || 1;
      for (const item of (Array.isArray(list) ? list : [list])) pushNormalisedIrOp(byStep, item, sNum);
    }
  } else if (typeof irOpsInput === 'object') {
    for (const [k, list] of Object.entries(irOpsInput)) {
      const sNum = parseInt(String(k).replace(/^S/i, ''), 10) || 1;
      for (const item of (Array.isArray(list) ? list : [list])) pushNormalisedIrOp(byStep, item, sNum);
    }
  }
  return byStep;
}

function normaliseStepDepsInput(stepDepsInput) {
  const byStep = new Map();
  if (!stepDepsInput) return byStep;
  const addEdges = (stepKey, rawDeps) => {
    const sNum = parseInt(String(stepKey).replace(/^S/i, ''), 10);
    if (!Number.isFinite(sNum) || sNum < 1) return;
    const depList = Array.isArray(rawDeps) ? rawDeps : parseStepDepsTokens(String(rawDeps || ''));
    if (!byStep.has(sNum)) byStep.set(sNum, []);
    const arr = byStep.get(sNum);
    for (const d of depList) {
      const dn = parseInt(String(d).replace(/^S/i, ''), 10);
      if (Number.isFinite(dn) && dn >= 1 && !arr.includes(dn)) {
        arr.push(dn);
      }
    }
  };
  if (stepDepsInput instanceof Map) {
    for (const [k, v] of stepDepsInput.entries()) addEdges(k, v);
  } else if (Array.isArray(stepDepsInput)) {
    for (const entry of stepDepsInput) {
      if (Array.isArray(entry) && entry.length >= 2) {
        addEdges(entry[0], entry.slice(1));
      } else if (entry && typeof entry === 'object') {
        const sk = entry.step ?? entry.stepNum ?? entry.step_num;
        const dv = entry.deps ?? entry.depends_on ?? entry.dependsOn ?? [];
        if (sk !== undefined) addEdges(sk, Array.isArray(dv) ? dv : [dv]);
      }
    }
  } else if (typeof stepDepsInput === 'object') {
    for (const [k, v] of Object.entries(stepDepsInput)) addEdges(k, v);
  }
  return byStep;
}

function mergeStepDepsObjects(baseDeps, incomingDeps) {
  const out = {};
  const addFrom = (src) => {
    if (!src) return;
    const m = normaliseStepDepsInput(src);
    for (const [sNum, arr] of m.entries()) {
      const k = String(sNum);
      if (!out[k]) out[k] = [];
      for (const d of arr) {
        if (!out[k].includes(d)) out[k].push(d);
      }
    }
  };
  addFrom(baseDeps);
  addFrom(incomingDeps);
  return out;
}

function normaliseGuardList(val) {
  if (val === null || val === undefined) return [];
  const arr = Array.isArray(val) ? val : [val];
  return arr
    .map(item => {
      if (item === null || item === undefined) return '';
      if (typeof item === 'string') return item.trim();
      if (typeof item === 'object' && item.raw) return String(item.raw).trim();
      return String(item).trim();
    })
    .filter(Boolean);
}

function expandDefaultHygieneForStep(defaultHygiene, stepOpsList) {
  const rawList = normaliseGuardList(defaultHygiene);
  if (rawList.length === 0) return [];
  const out = [];
  const nonDeleteFiles = [];
  const seenFiles = new Set();
  for (const op of (Array.isArray(stepOpsList) ? stepOpsList : [])) {
    if (!op || String(op.verb || '').toUpperCase() === 'DELETE') continue;
    const f = String(op.targetFile || op.file || '').trim();
    if (!f) continue;
    const k = f.toLowerCase();
    if (seenFiles.has(k)) continue;
    seenFiles.add(k);
    nonDeleteFiles.push(f);
  }
  for (const rule of rawList) {
    if (/\bfile\s*=/i.test(rule)) {
      out.push(rule);
    } else if (nonDeleteFiles.length > 0) {
      for (const f of nonDeleteFiles) {
        out.push(`file="${f}" | ${rule}`);
      }
    }
  }
  return out;
}

module.exports = {
  collectCompanionsForStep,
  resolveSiblingPlanViewPath,
  normaliseIrOpsInput,
  normaliseStepDepsInput,
  mergeStepDepsObjects,
  normaliseGuardList,
  expandDefaultHygieneForStep,
  assertPlanArtifactPathAllowed: pgState.assertPlanArtifactPathAllowed
};
