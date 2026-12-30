/**
 * planning-guard v7.0.1 - Verifier Blueprint Orchestrator & DAG/Defect Checks (pg_verifier_blueprint.js)
 * Architecture: Flat 185-File Acyclic DAG (imports pg_verifier leaf/mid modules only)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const { parseStepDepsTokensVerifier } = require('./pg_verifier_tokens');
const { detectStrictAutoCcplanMode, collectActiveExemptions } = require('./pg_verifier_postcheck');
const { parsePlanStructure } = require('./pg_verifier_plan_parse');
const { checkTargetFileHygienePreflight, verifyOpSpanCoverage } = require('./pg_verifier_hygiene_span');
const { probeBaselineVerifyCommands } = require('./pg_verifier_probes');
const {
  validateBlueprintHeaderAndSteps,
  collectStepMetadataAndValidate,
  validateTieredAndSmokePolicies,
  validateBlueprintCmdFirewall
} = require('./pg_verifier_bp_directives');
const { runBlueprintContractGates } = require('./pg_verifier_bp_contracts');

function checkManifestParity(steps, hasExemption, blockers) {
  if (hasExemption('MANIFEST_PARITY_EXEMPT')) return 1;
  const createdPgModules = [];
  const allPlannedTargets = new Set();
  for (const bucket of steps.values()) {
    for (const op of bucket.ops) {
      if (!op || !op.file) continue;
      const normFile = String(op.file).replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
      if (op.verb !== 'DELETE') allPlannedTargets.add(normFile);
      if (op.verb === 'WRITE' && /^mcps\/planning-guard\/pg_[a-z0-9_]+\.js$/i.test(normFile)) {
        createdPgModules.push(op.file);
      }
    }
  }
  if (createdPgModules.length > 0) {
    const missing = [];
    if (!allPlannedTargets.has('mcps/planning-guard/server.js')) missing.push('mcps/planning-guard/server.js');
    if (!allPlannedTargets.has('mcps/planning-guard/install.js')) missing.push('mcps/planning-guard/install.js');
    if (missing.length > 0) {
      blockers.push(`MANIFEST_PARITY_MISSING: Blueprint creates ${createdPgModules.join(', ')} via WRITE without updating ${missing.join(' and ')} (or declaring [MANIFEST_PARITY_EXEMPT]).`);
    }
  }
  return 1;
}

function isOpenDefectAddressed(def, allOps, allCmds, allStepsArr) {
  const matchCmdFile = (normCmd, target) => {
    if (!normCmd || !target) return false;
    if (normCmd.includes(target)) return true;
    const base = target.split('/').pop();
    if (base && base.length >= 4) {
      const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?:^|[^a-z0-9_./-])${escaped}(?:$|[^a-z0-9_.-])`, 'i').test(normCmd);
    }
    return false;
  };
  const matchFile = (opFile, target) => {
    if (!opFile || !target) return false;
    const a = opFile.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    return a === target || a.endsWith('/' + target) || target.endsWith('/' + a);
  };
  const defId = String(def.id || def.defect_id || '').trim();
  const defFileRaw = String(def.file || def.target_file || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  const summaryFiles = [];
  if (!defFileRaw && def.summary) {
    const mFiles = String(def.summary).match(/\b[A-Za-z0-9_.\-\/\\]+\.(?:js|mjs|cjs|ts|cs|sql|py|json|md)\b/gi) || [];
    for (const mf of mFiles) summaryFiles.push(mf.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase());
  }
  const isFileless = !defFileRaw && summaryFiles.length === 0;
  const remediationRx = /\b(?:remediat\w*|fix(?:ing|ed)?|defect|regression|bug)\b/i;
  if (allOps.some(({ op, bucket }) => {
    if (defId && ((op.spec && op.spec.includes(defId)) || (op.anchor && op.anchor.includes(defId)) || (bucket.header && bucket.header.includes(defId)))) return true;
    if (defFileRaw && matchFile(op.file, defFileRaw)) return true;
    if (summaryFiles.some(sf => matchFile(op.file, sf))) return true;
    if (isFileless) {
      if (def.step != null && Number(def.step) === Number(bucket.stepNum)) return true;
      if ((op.spec && remediationRx.test(op.spec)) || (bucket.header && remediationRx.test(bucket.header))) return true;
    }
    return false;
  })) return true;
  if (allCmds.some(({ cmdObj, bucket }) => {
    const rawCmd = String(cmdObj.cmd || '');
    const normCmd = rawCmd.replace(/\\+/g, '/').toLowerCase();
    if (defId && rawCmd.includes(defId)) return true;
    if (defFileRaw && matchCmdFile(normCmd, defFileRaw)) return true;
    if (summaryFiles.some(sf => matchCmdFile(normCmd, sf))) return true;
    if (isFileless) {
      if (def.step != null && Number(def.step) === Number(bucket.stepNum)) return true;
      if ((bucket.header && remediationRx.test(bucket.header)) || remediationRx.test(rawCmd)) return true;
    }
    return false;
  })) return true;
  return Boolean(defId && allStepsArr.some(b => b.header && b.header.includes(defId)));
}

function checkUnaddressedOpenDefects(steps, opts, blockers) {
  const openDefectsList = Array.isArray(opts.openDefects)
    ? opts.openDefects.filter(d => d && String(d.status || 'OPEN').toUpperCase() !== 'RESOLVED')
    : [];
  if (openDefectsList.length === 0) return 1;
  const allOps = [];
  const allStepsArr = [];
  const allCmds = [];
  for (const bucket of steps.values()) {
    allStepsArr.push(bucket);
    for (const op of bucket.ops) if (op) allOps.push({ op, bucket });
    for (const cmdObj of (bucket.cmds || [])) if (cmdObj && cmdObj.cmd) allCmds.push({ cmdObj, bucket });
  }
  const unaddressed = [];
  for (const def of openDefectsList) {
    if (!isOpenDefectAddressed(def, allOps, allCmds, allStepsArr)) {
      unaddressed.push(String(def.id || def.defect_id || '').trim() || String(def.summary || 'OPEN_DEFECT').slice(0, 60));
    }
  }
  if (unaddressed.length > 0) {
    blockers.push(`BLOCKED_BY_UNADDRESSED_OPEN_DEFECTS: Open workspace defect(s) unaddressed by planned [OP]s: ${unaddressed.join(', ')}.`);
  }
  return 1;
}

function addExternalStepDeps(adj, stepDeps, blockers) {
  if (!stepDeps || typeof stepDeps !== 'object') return;
  const addEntry = (stepKey, rawDeps) => {
    const skClean = String(stepKey === null || stepKey === undefined ? '' : stepKey).trim();
    const sNum = parseInt(skClean.replace(/^S/i, ''), 10);
    if (!Number.isFinite(sNum)) {
      if (skClean) blockers.push(`BLOCKED_BY_STEP_DAG_CYCLE: Invalid source step key "${skClean}" in stepDeps.`);
      return;
    }
    if (!adj.has(sNum)) adj.set(sNum, []);
    const arr = adj.get(sNum);
    const parsedBucket = { deps: [], invalidDeps: [] };
    if (Array.isArray(rawDeps)) {
      for (const d of rawDeps) {
        if (d !== null && d !== undefined) parseStepDepsTokensVerifier(String(d), parsedBucket);
      }
    } else if (rawDeps !== null && rawDeps !== undefined) {
      parseStepDepsTokensVerifier(String(rawDeps), parsedBucket);
    }
    for (const badTok of parsedBucket.invalidDeps) {
      blockers.push(`BLOCKED_BY_STEP_DAG_CYCLE [Step ${sNum}]: Invalid dependency reference "${badTok}".`);
    }
    for (const dn of parsedBucket.deps) if (!arr.includes(dn)) arr.push(dn);
  };
  if (stepDeps instanceof Map) {
    for (const [k, v] of stepDeps.entries()) addEntry(k, v);
  } else if (Array.isArray(stepDeps)) {
    for (const row of stepDeps) {
      if (Array.isArray(row) && row.length >= 2) {
        addEntry(row[0], (row.length === 2 && Array.isArray(row[1])) ? row[1] : row.slice(1));
      } else if (row && typeof row === 'object') {
        const sk = row.step ?? row.stepNum ?? row.step_num;
        if (sk !== undefined && sk !== null) addEntry(sk, row.deps ?? row.depends_on ?? row.dependsOn ?? []);
      }
    }
  } else {
    for (const [k, v] of Object.entries(stepDeps)) addEntry(k, v);
  }
}

function detectStepDagCycles(adj, steps, sortedStepNums, blockers) {
  for (const [sNum, depNums] of adj.entries()) {
    if (!Number.isFinite(sNum) || sNum < 1 || !steps.has(sNum)) {
      blockers.push(`BLOCKED_BY_STEP_DAG_CYCLE [Step ${sNum}]: Step dependency entry references invalid or non-existent step "${sNum}".`);
    }
    for (const depNum of depNums) {
      if (!Number.isFinite(depNum) || depNum < 1 || !steps.has(depNum)) {
        blockers.push(`BLOCKED_BY_STEP_DAG_CYCLE [Step ${sNum}]: Dependency references invalid or non-existent step "${depNum}".`);
      } else if (depNum === sNum) {
        blockers.push(`BLOCKED_BY_STEP_DAG_CYCLE [Step ${sNum}]: Self-dependency detected (S${sNum} -> S${sNum}).`);
      }
    }
  }
  const dfsState = new Map();
  const dfsStack = [];
  const reportedCycles = new Set();
  const visitDag = (u) => {
    dfsState.set(u, 1);
    dfsStack.push(u);
    for (const v of (adj.get(u) || [])) {
      if (!steps.has(v) || v === u) continue;
      const st = dfsState.get(v) || 0;
      if (st === 1) {
        const chain = [...dfsStack.slice(dfsStack.indexOf(v)), v].map(n => `S${n}`).join(' -> ');
        if (!reportedCycles.has(chain)) {
          reportedCycles.add(chain);
          blockers.push(`BLOCKED_BY_STEP_DAG_CYCLE: Cyclic step dependency detected (${chain}).`);
        }
      } else if (st === 0) {
        visitDag(v);
      }
    }
    dfsStack.pop();
    dfsState.set(u, 2);
  };
  for (const sNum of sortedStepNums) {
    if ((dfsState.get(sNum) || 0) === 0) visitDag(sNum);
  }
}

function verifyStepDepsDag(steps, opts, blockers) {
  const adj = new Map();
  const sortedStepNums = Array.from(steps.keys()).sort((a, b) => a - b);
  for (const sNum of sortedStepNums) {
    const bucket = steps.get(sNum);
    for (const badTok of (bucket.invalidDeps || [])) {
      blockers.push(`BLOCKED_BY_STEP_DAG_CYCLE [Step ${sNum}]: Invalid dependency reference "${badTok}".`);
    }
    adj.set(sNum, [...(bucket.deps || [])]);
  }
  addExternalStepDeps(adj, opts.stepDeps, blockers);
  detectStepDagCycles(adj, steps, sortedStepNums, blockers);
  return 1;
}

function verifyBlueprintDeterministic(mdText, workspaceRoot = '', opts = {}) {
  const text = String(mdText || '');
  const blockers = [];
  const warnings = [];
  const steps = parsePlanStructure(text);
  const strictMode = detectStrictAutoCcplanMode(workspaceRoot, opts);
  const exemptionInfo = collectActiveExemptions(text);
  const exemptions = exemptionInfo.list;
  const hasExemption = (tag) => exemptionInfo.tags.has(String(tag || '').toUpperCase());
  const fileRiskHistory = [];
  let checksRun = validateBlueprintHeaderAndSteps(text, steps, blockers);

  const sortedStepEntries = Array.from(steps.entries()).sort((a, b) => a[0] - b[0]);
  const state = collectStepMetadataAndValidate(sortedStepEntries, workspaceRoot, blockers);
  checksRun += validateTieredAndSmokePolicies(sortedStepEntries, steps, state, strictMode, hasExemption, blockers, warnings);

  checksRun++;
  const spanRes = verifyOpSpanCoverage(text, workspaceRoot);
  if (!spanRes.ok) blockers.push(...spanRes.issues);
  if (spanRes.checkedOps === 0 && state.totalCmds === 0) {
    blockers.push('BLUEPRINT_ZERO_OPS: Blueprint declares zero executable [OP] or [CMD] directives.');
  }
  checksRun++;
  const preHyg = checkTargetFileHygienePreflight(text, workspaceRoot);
  if (!preHyg.ok) blockers.push(...preHyg.issues);

  checksRun += runBlueprintContractGates(text, workspaceRoot, opts, {
    sortedStepEntries, state, strictMode, hasExemption, blockers, warnings, fileRiskHistory
  });
  checksRun += validateBlueprintCmdFirewall(steps, hasExemption, blockers);
  checksRun += checkManifestParity(steps, hasExemption, blockers);
  checksRun += checkUnaddressedOpenDefects(steps, opts, blockers);

  let probeResults = [];
  if (opts.probeBaseline === true) {
    const pr = probeBaselineVerifyCommands(text, workspaceRoot, opts);
    probeResults = pr.results;
    if (!pr.ok) {
      for (const r of pr.results.filter(x => !x.ok)) blockers.push(`PROBE_FAILED [Step ${r.stepNum}]: ${r.error}`);
    }
  }
  checksRun += verifyStepDepsDag(steps, opts, blockers);

  const ok = blockers.length === 0;
  const blockersAnir = blockers.slice(0, 12).map((b, idx) => `[BLOCKER_${idx + 1}: ${String(b || '').replace(/\s+/g, ' ').trim().slice(0, 220)}]`);
  const exemptionLabel = exemptions.length > 0 ? exemptions.join(', ') : 'NONE';
  const preflightReceiptAnir = `[PREFLIGHT_RECEIPT | MODE: ${strictMode ? 'STRICT' : 'STANDARD'} | CHECKS: ${checksRun} | BLOCKERS: ${blockers.length} | WARNINGS: ${warnings.length} | EXEMPTIONS: ${exemptionLabel}]`;
  const summaryAnir = `[VERIFY_BLUEPRINT | STATUS: ${ok ? 'PASS' : 'FAIL'} | OPS: ${spanRes.checkedOps} | BLOCKERS: ${blockers.length} | WARNINGS: ${warnings.length}]`;
  return {
    ok, blockers, blockersAnir, warnings, exemptions, fileRiskHistory, strictMode,
    checksRun, preflightReceiptAnir, checkedOps: spanRes.checkedOps, probeResults, summaryAnir
  };
}

module.exports = {
  verifyBlueprintDeterministic
};
