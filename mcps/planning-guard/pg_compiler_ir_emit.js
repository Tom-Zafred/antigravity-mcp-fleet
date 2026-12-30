/**
 * planning-guard v7.0.1 - L2 Compiler ANIR-ISA v5.0 Plan Emitter (pg_compiler_ir_emit.js)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const { encodePipeAnchorToken } = require('./pg_compiler_tokens');
const { parsePatchBlockToTargetReplacement } = require('./pg_compiler_anchors');
const { parseSweepDirective, inferSweepDirFromStepOps } = require('./pg_compiler_directives');
const {
  parseStepDepsField,
  formatCompleteDirectiveValue,
  expandDefaultHygieneRulesForCompiler
} = require('./pg_compiler_ir_helpers');

function groupIrOpsByStep(rawOps) {
  const opsByStep = new Map();
  if (!Array.isArray(rawOps)) return opsByStep;
  rawOps.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const rawStep = item.step ?? item.stepNum ?? item.step_num ?? 1;
    const sNum = Math.max(1, parseInt(String(rawStep).replace(/^S/i, ''), 10) || 1);
    if (!opsByStep.has(sNum)) opsByStep.set(sNum, []);
    const bucket = opsByStep.get(sNum);
    const seq = String(item.seq || item.opCode || item.op_code || `${sNum}.${bucket.length + 1}`).replace(/^OP_/i, '').trim();
    const verb = String(item.verb || 'EDIT').toUpperCase();
    const file = String(item.file || item.targetFile || item.target_file || '').trim().replace(/\\/g, '/');
    if (!file) return;
    const locator = encodePipeAnchorToken(String(item.locator ?? item.anchor ?? item.anchorText ?? item.anchor_text ?? '').trim());
    let lineRange = '';
    if (item.lines && /^L?\d+(?:-L?\d+)?$/i.test(String(item.lines).trim())) {
      lineRange = `L${String(item.lines).trim().replace(/^L/i, '').replace(/-L/i, '-')}`;
    } else if (Number.isFinite(Number(item.startLine ?? item.start_line))) {
      const sL = parseInt(item.startLine ?? item.start_line, 10);
      const eL = Number.isFinite(Number(item.endLine ?? item.end_line)) ? parseInt(item.endLine ?? item.end_line, 10) : sL;
      lineRange = `L${sL}-${eL}`;
    }
    const shaVal = String(item.sha || item.expectedSha256 || item.expected_sha256 || '').trim().toLowerCase();
    const specVal = String(item.spec || item.specText || item.spec_text || `Execute ${verb} on ${file}`).replace(/[\r\n\]]+/g, ' ').trim();
    let rawTarget = item.target !== undefined ? item.target : item.old_text;
    let rawReplacement = item.replacement !== undefined ? item.replacement : item.new_text;
    if (rawTarget === undefined && rawReplacement === undefined && typeof item.patch === 'string' && item.patch.trim()) {
      const parsedPatch = parsePatchBlockToTargetReplacement(item.patch);
      if (parsedPatch) { rawTarget = parsedPatch.target; rawReplacement = parsedPatch.replacement; }
    }
    bucket.push({
      seq: seq.includes('.') ? seq : `${sNum}.${seq || (bucket.length + 1)}`,
      stepNum: sNum,
      verb: /^(EDIT|WRITE|CREATE|DELETE)$/.test(verb) ? verb : 'EDIT',
      file, locator, lineRange,
      sha: /^[a-f0-9]{6,64}$/.test(shaVal) ? shaVal : '',
      spec: specVal,
      target: typeof rawTarget === 'string' ? rawTarget : null,
      replacement: typeof rawReplacement === 'string' ? rawReplacement : null,
      content: typeof item.content === 'string' ? item.content : null,
      idx
    });
  });
  return opsByStep;
}

function collectIrDepsAndSteps(rawDeps, stepsMetaInput) {
  const depsByStep = new Map();
  const addDeps = (k, val) => {
    const sNum = parseInt(String(k).replace(/^S/i, ''), 10);
    if (!Number.isFinite(sNum) || sNum < 1) return;
    const list = Array.isArray(val) ? val : parseStepDepsField(String(val || ''));
    if (!depsByStep.has(sNum)) depsByStep.set(sNum, []);
    const arr = depsByStep.get(sNum);
    for (const d of list) {
      const dn = parseInt(String(d).replace(/^S/i, ''), 10);
      if (Number.isFinite(dn) && !arr.includes(dn)) arr.push(dn);
    }
  };
  if (rawDeps instanceof Map) {
    for (const [k, v] of rawDeps.entries()) addDeps(k, v);
  } else if (Array.isArray(rawDeps)) {
    for (const row of rawDeps) {
      if (Array.isArray(row) && row.length >= 2) addDeps(row[0], row.slice(1));
      else if (row && typeof row === 'object') addDeps(row.step ?? row.stepNum ?? row.step_num, row.deps ?? row.depends_on ?? row.dependsOn ?? []);
    }
  } else if (rawDeps && typeof rawDeps === 'object') {
    for (const [k, v] of Object.entries(rawDeps)) addDeps(k, v);
  }
  const stepCfgByNum = new Map();
  let maxExplicitStep = 0;
  for (let idx = 0; idx < stepsMetaInput.length; idx++) {
    const st = stepsMetaInput[idx];
    if (!st) continue;
    const explicitNum = (st && typeof st === 'object') ? parseInt(st.step ?? st.step_num ?? st.stepNum, 10) : NaN;
    const sNum = (Number.isFinite(explicitNum) && explicitNum >= 1) ? explicitNum : (idx + 1);
    if (sNum > maxExplicitStep) maxExplicitStep = sNum;
    stepCfgByNum.set(sNum, st);
    if (st && typeof st === 'object' && (st.deps || st.depends_on || st.dependsOn)) addDeps(sNum, st.deps || st.depends_on || st.dependsOn);
  }
  return { depsByStep, stepCfgByNum, maxExplicitStep };
}

function buildIrPlanHeaderLines(specObj, opts, profileLabel, titleText, wsPath, wsDefaults) {
  const vcsVal = String((wsDefaults && wsDefaults.extras && wsDefaults.extras.vcs) || opts.vcs || specObj.vcs || 'SVN').replace(/[\r\n|\]]+/g, '').trim() || 'SVN';
  const deferGist = Boolean(
    opts.deferGistSync === true || specObj.deferGistSync === true ||
    (wsDefaults && wsDefaults.extras && wsDefaults.extras.defer_gist_sync === true)
  );
  const lines = [
    `[ANIR_PLAN | VER: 5.0 | PROFILE: ${profileLabel} | GROUNDING: VERIFIED]`,
    `[META: FEATURE := ${titleText} | WORKSPACE := ${wsPath} | VCS := ${vcsVal}${deferGist ? ' | DEFER_GIST_SYNC' : ''}]`
  ];
  const waveProg = opts.waveProgram || specObj.waveProgram || specObj.wave_program;
  if (typeof waveProg === 'string' && waveProg.trim()) {
    lines.push(waveProg.trim().startsWith('[') ? waveProg.trim() : `[WAVE_PROGRAM: ${waveProg.trim()}]`);
  }
  const rawBs = opts.blindSpots || opts.blind_spots || specObj.blindSpots || specObj.blind_spots;
  const bsList = (Array.isArray(rawBs) && rawBs.length > 0)
    ? rawBs.map((x, i) => {
      if (x && typeof x === 'object') {
        const id = x.id || `BS_${String(i + 1).padStart(2, '0')}`;
        return `${id}: ${String(x.text || x.detail || x.description || '').replace(/[\r\n\]]+/g, ' ').trim()}`;
      }
      return String(x).replace(/[\r\n\]]+/g, ' ').trim();
    }).filter(Boolean)
    : ['BS_01: Structured ISA v5.0 opcodes compiled deterministically in memory with step_deps DAG cycle checks and line/anchor guards'];
  lines.push(`[BLIND_SPOTS: ${bsList.join(' | ')}]`);
  return lines;
}

function renderIrStepOpsLines(stepOpsList, sNum) {
  const out = [];
  for (const op of stepOpsList) {
    const segs = [op.seq, `S${sNum}`, op.verb, op.file, op.locator || ''];
    if (op.lineRange) segs.push(op.lineRange);
    if (op.sha) segs.push(`SHA:${op.sha}`);
    segs.push(`SPEC:${op.spec}`);
    out.push(`[ISA_OP|${segs.join('|')}]`);
    if (op.verb === 'EDIT' && typeof op.target === 'string' && op.target.length > 0 && typeof op.replacement === 'string') {
      const targetNorm = op.target.replace(/\r\n/g, '\n');
      const replacementNorm = op.replacement.replace(/\r\n/g, '\n');
      const nonEmptyTargetLines = targetNorm.split('\n').map(l => l.trim()).filter(Boolean);
      if (nonEmptyTargetLines.length > 0) {
        out.push(`TARGET_START: ${nonEmptyTargetLines[0]}`);
        if (nonEmptyTargetLines.length > 1) out.push(`TARGET_END: ${nonEmptyTargetLines[nonEmptyTargetLines.length - 1]}`);
        const canEmitDual =
          !/^===[ \t]*$/m.test(targetNorm) &&
          !/^[ \t]*REPLACE>>>[ \t]*$/m.test(targetNorm) &&
          !/^[ \t]*REPLACE>>>[ \t]*$/m.test(replacementNorm);
        out.push('<<<REPLACE');
        if (canEmitDual) { out.push(targetNorm); out.push('==='); }
        out.push(replacementNorm);
        out.push('REPLACE>>>');
      }
    }
  }
  return out;
}

function inferIrProbeDirective(stepOpsList) {
  const testJsFiles = [];
  for (const op of stepOpsList) {
    if (!op || op.verb === 'DELETE' || !op.file) continue;
    if (/\.(?:js|mjs|cjs)$/i.test(op.file) && /(?:^|[\\/])(?:tests?|__tests__|spec)[\\/]|(?:verify|test_[^\\/]*|[^\\/]*[._-](?:test|spec))\.(?:js|mjs|cjs)$/i.test(op.file)) {
      if (!testJsFiles.includes(op.file)) testJsFiles.push(op.file);
    }
  }
  return testJsFiles.length > 0 ? testJsFiles.map(f => `node --check ${f}`).join(' && ') : null;
}

function renderIrStepGuardDirectives(sNum, stepCfg, isStepObj, stepOpsList, maps, wsDefaults) {
  const out = [];
  const pushArr = (val, fn) => {
    if (!val) return;
    let outIdx = 0;
    for (const item of (Array.isArray(val) ? val : [val])) {
      const trimmed = (item !== null && item !== undefined) ? String(item).trim() : '';
      if (trimmed) out.push(fn(trimmed, outIdx++));
    }
  };
  const ex = (wsDefaults && wsDefaults.extras && typeof wsDefaults.extras === 'object') ? wsDefaults.extras : {};
  const wsDefHyg = wsDefaults ? (wsDefaults.hygiene !== undefined ? wsDefaults.hygiene : wsDefaults.default_hygiene) : null;
  const wsDefSwp = wsDefaults ? (wsDefaults.sweep !== undefined ? wsDefaults.sweep : wsDefaults.default_sweep) : null;
  const wsDefCmp = wsDefaults ? (wsDefaults.complete !== undefined ? wsDefaults.complete : wsDefaults.default_complete) : null;
  const explicitHyg = (isStepObj && stepCfg.hygiene) || maps.hygieneMap[sNum] || null;
  const effProbe = (isStepObj && stepCfg.probe) || maps.probeMap[sNum] || ex.probe || inferIrProbeDirective(stepOpsList);
  const effVerify = (isStepObj && stepCfg.verify) || maps.verifyMap[sNum] || null;
  const effFastVerify = (isStepObj && (stepCfg.fast_verify ?? stepCfg.fastVerify)) || maps.fastVerifyMap[sNum] || ex.fast_verify || null;
  const effCompleteRaw = (isStepObj && stepCfg.complete !== undefined) ? stepCfg.complete : (maps.completeMap[sNum] !== undefined ? maps.completeMap[sNum] : wsDefCmp);
  pushArr((isStepObj && stepCfg.contract) || maps.contractMap[sNum] || ex.contract || null, v => `[CONTRACT_${sNum}: ${v}]`);
  pushArr((isStepObj && (stepCfg.no_collision ?? stepCfg.noCollision)) || maps.noCollisionMap[sNum] || ex.no_collision || null, (v, i) => i === 0 ? `[NO_COLLISION_${sNum}: ${v}]` : `[NO_COLLISION_${sNum}.${i + 1}: ${v}]`);
  pushArr(effProbe, (v, i) => i === 0 ? `[PROBE_${sNum}: ${v}]` : `[PROBE_${sNum}.${i + 1}: ${v}]`);
  pushArr(explicitHyg || (wsDefHyg ? expandDefaultHygieneRulesForCompiler(wsDefHyg, stepOpsList) : null), (v, i) => i === 0 ? `[HYGIENE_${sNum}: ${v}]` : `[HYGIENE_${sNum}.${i + 1}: ${v}]`);
  const inferredSweepDir = inferSweepDirFromStepOps(stepOpsList);
  pushArr((isStepObj && stepCfg.sweep) || maps.sweepMap[sNum] || wsDefSwp || null, (v, i) => {
    const parsedSw = inferredSweepDir ? parseSweepDirective(v, sNum) : null;
    const sweepBody = (parsedSw && !parsedSw.hasExplicitDir) ? `dir="${inferredSweepDir}" | ${v}` : v;
    return i === 0 ? `[SWEEP_${sNum}: ${sweepBody}]` : `[SWEEP_${sNum}.${i + 1}: ${sweepBody}]`;
  });
  pushArr((isStepObj && stepCfg.assert) || maps.assertMap[sNum] || ex.assert || null, v => `[ASSERT_${sNum}: ${v}]`);
  pushArr((isStepObj && (stepCfg.cmd ?? stepCfg.cmds)) || maps.cmdMap[sNum] || null, (v, i) => `[CMD_${sNum}.${i + 1}: ${v}]`);
  if (effFastVerify) out.push(`[FAST_VERIFY_${sNum}: ${String(effFastVerify).trim()}]`);
  if (effVerify) out.push(`[VERIFY_${sNum}: ${String(effVerify).trim()}]`);
  else if (stepOpsList.length > 0) {
    const firstJs = stepOpsList.find(o => /\.js$/i.test(o.file) && o.verb !== 'DELETE');
    if (firstJs) out.push(`[VERIFY_${sNum}: node --check ${firstJs.file}]`);
  }
  const completeText = formatCompleteDirectiveValue(effCompleteRaw);
  out.push(completeText ? `[COMPLETE_${sNum}: ${completeText}]` : `[COMPLETE_${sNum}: auto_verify: true | verify_tree_change: true]`);
  return out;
}

function compileIrOpsToAnirPlan(irSpec, featureTitle = 'Structured ANIR-ISA v5.0 Blueprint', opts = {}) {
  const isArr = Array.isArray(irSpec);
  const specObj = isArr ? {} : ((irSpec && typeof irSpec === 'object') ? irSpec : {});
  const rawOps = isArr ? irSpec : (specObj.ir_ops || specObj.irOps || specObj.ops || opts.ir_ops || opts.irOps || []);
  const wsDefaults = opts.workspaceDefaults || opts.workspace_defaults || specObj.workspaceDefaults || specObj.workspace_defaults || null;
  const wsDefProfile = (wsDefaults && typeof wsDefaults === 'object' && (wsDefaults.executor_profile || wsDefaults.default_executor_profile))
    ? String(wsDefaults.executor_profile || wsDefaults.default_executor_profile)
    : 'helium';
  const profileLabel = String(opts.profile || opts.executor_profile || specObj.profile || specObj.executor_profile || wsDefProfile).toUpperCase() === 'NEON_HIGH' ? 'NEON_HIGH' : 'HELIUM';
  const titleText = String(featureTitle || specObj.feature || 'Structured ANIR-ISA v5.0 Blueprint').replace(/[\r\n|\]]+/g, ' ').trim();
  const wsPath = String(opts.workspace || specObj.workspace || '.').replace(/\\/g, '/');
  const opsByStep = groupIrOpsByStep(rawOps);
  const stepsMetaInput = Array.isArray(opts.steps || specObj.steps) ? (opts.steps || specObj.steps) : [];
  const { depsByStep, stepCfgByNum, maxExplicitStep } = collectIrDepsAndSteps(opts.step_deps || opts.stepDeps || specObj.step_deps || specObj.stepDeps || null, stepsMetaInput);
  const totalSteps = Math.max(1, stepsMetaInput.length, maxExplicitStep, opsByStep.size > 0 ? Math.max(...opsByStep.keys()) : 0, depsByStep.size > 0 ? Math.max(...depsByStep.keys()) : 0);
  const lines = buildIrPlanHeaderLines(specObj, opts, profileLabel, titleText, wsPath, wsDefaults);
  const maps = {
    verifyMap: { ...(opts.verifyByStep || specObj.verifyByStep || specObj.verify_by_step || {}) },
    fastVerifyMap: { ...(opts.fastVerifyByStep || specObj.fastVerifyByStep || specObj.fast_verify_by_step || {}) },
    contractMap: { ...(opts.contractByStep || specObj.contractByStep || specObj.contract_by_step || {}) },
    assertMap: { ...(opts.assertByStep || specObj.assertByStep || specObj.assert_by_step || {}) },
    hygieneMap: { ...(opts.hygieneByStep || specObj.hygieneByStep || specObj.hygiene_by_step || {}) },
    sweepMap: { ...(opts.sweepByStep || specObj.sweepByStep || specObj.sweep_by_step || {}) },
    probeMap: { ...(opts.probeByStep || specObj.probeByStep || specObj.probe_by_step || {}) },
    cmdMap: { ...(opts.cmdByStep || specObj.cmdByStep || specObj.cmd_by_step || {}) },
    noCollisionMap: { ...(opts.noCollisionByStep || specObj.noCollisionByStep || specObj.no_collision_by_step || {}) },
    completeMap: { ...(opts.completeByStep || specObj.completeByStep || specObj.complete_by_step || {}) }
  };
  for (let sNum = 1; sNum <= totalSteps; sNum++) {
    const stepCfg = stepCfgByNum.get(sNum);
    const stepOpsList = opsByStep.get(sNum) || [];
    const isStepObj = Boolean(stepCfg && typeof stepCfg === 'object');
    const stepModel = (isStepObj && (stepCfg.model || stepCfg.modelTier)) ? String(stepCfg.model || stepCfg.modelTier).toUpperCase() : (profileLabel === 'NEON_HIGH' ? 'NEON_HIGH' : 'HELIUM_HIGH');
    let stepTitle = `Execute step ${sNum}`;
    if (typeof stepCfg === 'string' && stepCfg.trim()) stepTitle = stepCfg.trim().replace(/^Step\s+\d+\s*:\s*/i, '');
    else if (isStepObj && stepCfg.title) stepTitle = String(stepCfg.title).trim();
    else if (stepOpsList.length > 0) stepTitle = `${stepOpsList[0].verb} ${stepOpsList.map(o => o.file).slice(0, 3).join(', ')}`;
    const depsList = depsByStep.get(sNum) || [];
    lines.push('', `[STEP_${sNum} | MODEL: ${stepModel} | TITLE: ${stepTitle.replace(/[\r\n|\]]+/g, ' ')}${depsList.length > 0 ? ` | DEPS: ${depsList.map(d => `S${d}`).join(', ')}` : ''}]`);
    lines.push(...renderIrStepOpsLines(stepOpsList, sNum), ...renderIrStepGuardDirectives(sNum, stepCfg, isStepObj, stepOpsList, maps, wsDefaults));
  }
  return lines.join('\n') + '\n';
}

module.exports = { compileIrOpsToAnirPlan };
