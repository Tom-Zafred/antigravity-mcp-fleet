'use strict';

/**
 * planning-guard v7.0.1 - Wave 2 Quality-Raising Gates Regression Suite (test_wave2_quality_gates.js)
 * Covers: env path expansion, checksums/telegraphic ANIR spec exemption, WAVE_PROGRAM deploy isolation,
 *         disk plan.md preservation, QUEUED/TODO/PLANNED -> PENDING wave sync, install.js companion scope
 *         & CMD_CHECKSUMS, and shift-left >400L file / >80L new JS function checks.
 * Author: Tom Zafred (Biomed Systems Limited)
 * Pure 7-bit ASCII, LF line endings, no BOM, zero empty catches.
 */

const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function loadLintHelpersWithHome(homeDir) {
  const keys = ['pg_state_constants.js', 'pg_state_workspace_paths.js', 'pg_state_receipts.js', 'pg_state.js', 'pg_compiler_lint_helpers.js'].map((f) => path.join(__dirname, f));
  const savedCache = new Map(keys.map((k) => [k, require.cache[k]]));
  const prevUser = process.env.USERPROFILE;
  const prevHome = process.env.HOME;
  try {
    process.env.USERPROFILE = homeDir;
    process.env.HOME = homeDir;
    for (const k of keys) delete require.cache[k];
    return require(keys[4]);
  } finally {
    if (prevUser === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUser;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    for (const k of keys) {
      if (savedCache.get(k)) require.cache[k] = savedCache.get(k);
      else delete require.cache[k];
    }
  }
}

function checkEnvPathExpansion(tmpWs, tmpHome) {
  const probeScript = path.join(tmpHome, 'scripts', 'probe.js');
  fs.mkdirSync(path.dirname(probeScript), { recursive: true });
  fs.writeFileSync(probeScript, 'module.exports = true;\n', 'utf8');
  const lintHelpers = loadLintHelpersWithHome(tmpHome);
  const forms = [
    '$env:USERPROFILE/scripts/probe.js',
    '${env:USERPROFILE}/scripts/probe.js',
    '%USERPROFILE%\\scripts\\probe.js',
    '$env:HOME/scripts/probe.js',
    '$HOME/scripts/probe.js'
  ];
  for (const form of forms) {
    const issues = [];
    lintHelpers.lintNodeScriptTargetsAndCmdSafety(
      [{ tag: 'CMD_1.1', cmd: `node ${form}`, isAssert: false, isVerify: false, stepNum: 1 }],
      tmpWs, false, {}, issues, 1
    );
    assert.strictEqual(issues.length, 0, `Expected ${form} to resolve and pass, got: ${issues.join('; ')}`);
  }
  const missingIssues = [];
  lintHelpers.lintNodeScriptTargetsAndCmdSafety(
    [{ tag: 'CMD_1.2', cmd: 'node $env:USERPROFILE/scripts/nope.js', isAssert: false, isVerify: false, stepNum: 1 }],
    tmpWs, false, {}, missingIssues, 1
  );
  assert.ok(missingIssues.some((m) => m.includes('BLOCKED_BY_MISSING_CMD_TARGET')), 'Missing expanded path must stay blocked');
}

function checkChecksumsAndTelegraphicSpecs() {
  const lintHelpers = require('./pg_compiler_lint_helpers');
  const longPad = 'alpha_beta_gamma_'.repeat(18);
  const baseAnir = (opMetaList) => ({ opMetaList, stepProbes: {} });
  const cksIssues = [];
  lintHelpers.lintCompiledPatchSizeAndFormat(baseAnir([{
    opId: 'OP_1.1', verb: 'EDIT', relFile: 'mcps/planning-guard/checksums.json', stepNum: 1,
    lineSpan: 260, hasAnchor: false, hasReplace: false, specText: 'Regenerate manifest hashes. ' + 'Long sentence here. '.repeat(18)
  }]), true, {}, cksIssues, []);
  assert.strictEqual(cksIssues.length, 0, `checksums.json must be exempt, got: ${cksIssues.join('; ')}`);

  const telIssues = [];
  lintHelpers.lintCompiledPatchSizeAndFormat(baseAnir([{
    opId: 'OP_1.2', verb: 'EDIT', relFile: 'src/app.js', stepNum: 1,
    lineSpan: 20, hasAnchor: true, hasReplace: false,
    specText: `EXPAND(${longPad}|alt)|UPDATE(foo_${longPad})|KEEP(strict)`
  }]), true, {}, telIssues, []);
  assert.strictEqual(telIssues.length, 0, `Pipe-delimited ANIR verb spec must pass, got: ${telIssues.join('; ')}`);

  const proseIssues = [];
  lintHelpers.lintCompiledPatchSizeAndFormat(baseAnir([{
    opId: 'OP_1.3', verb: 'EDIT', relFile: 'src/app.js', stepNum: 1,
    lineSpan: 20, hasAnchor: true, hasReplace: false,
    specText: `Please refactor this handler carefully across all callers so every edge case behaves nicely ${'with extra prose wording '.repeat(14)}`
  }]), true, {}, proseIssues, []);
  assert.ok(proseIssues.some((m) => m.includes('BLOCKED_BY_PROSE_SPEC_VIOLATION')), 'Long prose spec must still be blocked');

  const mixedIssues = [];
  lintHelpers.lintCompiledPatchSizeAndFormat(baseAnir([{
    opId: 'OP_1.4', verb: 'EDIT', relFile: 'src/app.js', stepNum: 1,
    lineSpan: 20, hasAnchor: true, hasReplace: false,
    specText: `ADD(foo) | This is a very long trailing prose paragraph without verb syntax ${'explaining details '.repeat(20)}`
  }]), true, {}, mixedIssues, []);
  assert.ok(mixedIssues.some((m) => m.includes('BLOCKED_BY_PROSE_SPEC_VIOLATION')), 'Mixed prose after pipe must still be blocked');
}

function checkWaveProgramDeployIsolation(tmpWs) {
  const { auditBlueprintPreflight } = require('./pg_compiler_preflight');
  const docFile = path.join(tmpWs, 'docs', 'guide.md');
  fs.mkdirSync(path.dirname(docFile), { recursive: true });
  fs.writeFileSync(docFile, '# Guide\n', 'utf8');
  const docPlanPath = path.join(tmpWs, 'plan_docs.md');
  const docPlan = [
    '[ANIR_PLAN | VER: 4.1 | PROFILE: HELIUM_XHIGH]',
    '[META: FEATURE := Docs Only Wave | WORKSPACE := ' + tmpWs + ']',
    '[WAVE_PROGRAM: W1=ACTIVE(Docs Only) | W2=PENDING(mcps/planning-guard/server.js)]',
    '[BLIND_SPOTS: BS_01: Keep docs accurate -> check heading]',
    '[STEP_1 | MODEL: HELIUM_XHIGH | TITLE: Update guide heading]',
    '[OP_1.1: EDIT docs/guide.md #L1-L1 | ANCHOR: "# Guide" | SPEC: UPDATE(heading)]'
  ].join('\n');
  fs.writeFileSync(docPlanPath, docPlan, 'utf8');
  const docAudit = auditBlueprintPreflight(['Edit docs/guide.md heading'], docPlanPath, ['docs/guide.md'], tmpWs, { enforce_deployment_gate: true, enforce_preflight_audit: true });
  assert.strictEqual(docAudit.ok, true, `WAVE_PROGRAM must not trigger deploy gate for docs wave: ${docAudit.errorText || ''}`);

  const mcpFile = path.join(tmpWs, 'mcps', 'planning-guard', 'sample.js');
  fs.mkdirSync(path.dirname(mcpFile), { recursive: true });
  fs.writeFileSync(mcpFile, 'const x = 1;\n', 'utf8');
  const mcpPlanPath = path.join(tmpWs, 'plan_mcp.md');
  const mcpPlan = [
    '[ANIR_PLAN | VER: 4.1 | PROFILE: HELIUM_XHIGH]',
    '[META: FEATURE := MCP Edit Wave | WORKSPACE := ' + tmpWs + ']',
    '[BLIND_SPOTS: BS_01: Deploy required -> enforce gate]',
    '[STEP_1 | MODEL: HELIUM_XHIGH | TITLE: Update sample.js]',
    '[OP_1.1: EDIT mcps/planning-guard/sample.js #L1-L1 | ANCHOR: "const x = 1;" | SPEC: UPDATE(x)]'
  ].join('\n');
  fs.writeFileSync(mcpPlanPath, mcpPlan, 'utf8');
  const mcpAudit = auditBlueprintPreflight(['Edit mcps/planning-guard/sample.js'], mcpPlanPath, ['mcps/planning-guard/sample.js'], tmpWs, { enforce_deployment_gate: true, enforce_preflight_audit: true });
  assert.strictEqual(mcpAudit.ok, false, 'Current-wave mcps edit without deploy must stay blocked');
  assert.ok(String(mcpAudit.errorText).includes('BLOCKED_BY_FINAL_STEP_DEPLOYMENT_GATE'), 'Must report BLOCKED_BY_FINAL_STEP_DEPLOYMENT_GATE');
}

function checkDiskPlanPreservation(tmpWs) {
  const { preparePlanContentAndCompile } = require('./pg_cplan_compile');
  const planFile = path.join(tmpWs, 'plan_keep.md');
  const orig = '[ANIR_PLAN | VER: 4.1]\n[META: FEATURE := Preserve Disk]\n[STEP_1 | TITLE: Keep]\n';
  fs.writeFileSync(planFile, orig, 'utf8');
  const entry = { workspaceRoot: tmpWs, laneId: 'default' };
  const state = {};
  const metaOnly = preparePlanContentAndCompile(
    { feature: 'Preserve Disk', plan_path: planFile, steps: [{ step: 1, title: 'Keep' }] },
    entry, state, { committedFromDraft: false, patchedLockedPlan: false }
  );
  assert.strictEqual(metaOnly.hasSqliteNativeBlueprint, false, 'Metadata-only steps on existing disk plan must not compile over disk');
  assert.strictEqual(fs.readFileSync(planFile, 'utf8'), orig, 'Existing disk plan.md must remain byte-identical');

  const withNestedOps = preparePlanContentAndCompile(
    { feature: 'Nested Ops', plan_path: planFile, steps: [{ step: 1, title: 'Op', ops: [{ verb: 'EDIT', file: 'a.js', anchor: 'a', spec: 'UPDATE(a)' }] }] },
    entry, state, { committedFromDraft: false, patchedLockedPlan: false }
  );
  assert.strictEqual(withNestedOps.hasSqliteNativeBlueprint, true, 'Nested structured ops must remain SQLite-native');
  fs.writeFileSync(planFile, orig, 'utf8');

  const missingPlan = preparePlanContentAndCompile(
    { feature: 'Missing Disk', plan_path: path.join(tmpWs, 'does_not_exist.md'), steps: [{ step: 1, title: 'New' }] },
    entry, state, { committedFromDraft: false, patchedLockedPlan: false }
  );
  assert.strictEqual(missingPlan.hasSqliteNativeBlueprint, true, 'Missing disk plan with step objects must remain SQLite-native');
}

function checkWaveStatusSyncAndCompanionScope(tmpWs) {
  const { syncWaveProgramState } = require('./pg_state_wave_sync');
  const { collectCompanionsForStep } = require('./pg_db_plan_norm');
  const { checkStepScopeBoundaryFence } = require('./pg_state_scope_fence');
  const state = {
    wave_program: {
      active_wave: 1,
      waves: [
        { wave_num: 1, label: 'W1', status: 'ACTIVE' },
        { wave_num: 2, label: 'W2', status: 'QUEUED' },
        { wave_num: 3, label: 'W3', status: 'TODO' },
        { wave_num: 4, label: 'W4', status: 'PLANNED' }
      ]
    }
  };
  const wp = syncWaveProgramState(state, { waveQueue: 'W5=QUEUED(Later) | W6=PLANNED(Final)', waveNum: 7, status: 'TODO' });
  const byN = new Map(wp.waves.map((w) => [w.wave_num, w.status]));
  assert.strictEqual(byN.get(1), 'ACTIVE', 'ACTIVE must stay unchanged');
  for (const k of [2, 3, 4, 5, 6, 7]) assert.strictEqual(byN.get(k), 'PENDING', `Wave ${k} must normalise to PENDING`);

  assert.strictEqual(collectCompanionsForStep([], []).length, 0, 'Zero PACKAGE_CHECKSUMS without cmd');
  assert.strictEqual(collectCompanionsForStep([], ['node -c mcps/planning-guard/install.js']).length, 0, 'Syntax check must not emit CMD_CHECKSUMS');
  const comps = collectCompanionsForStep([], ['node mcps/planning-guard/install.js']);
  assert.ok(comps.some((c) => c.companionFile === 'mcps/planning-guard/checksums.json' && c.companionKind === 'CMD_CHECKSUMS'), 'install.js must emit CMD_CHECKSUMS');

  const { snapshotWorkspaceCodeStatus } = require('./pg_state_vcs_audit');
  const relCks = 'mcps/planning-guard/checksums.json';
  const relOther = 'mcps/other-pkg/checksums.json';
  const f1 = path.join(tmpWs, relCks);
  const f2 = path.join(tmpWs, relOther);
  fs.mkdirSync(path.dirname(f1), { recursive: true });
  fs.mkdirSync(path.dirname(f2), { recursive: true });
  fs.writeFileSync(f1, '{"a":1}\n', 'utf8');
  fs.writeFileSync(f2, '{"b":1}\n', 'utf8');
  const startSnap = snapshotWorkspaceCodeStatus(tmpWs);
  fs.writeFileSync(f1, '{"a":2}\n', 'utf8');
  const okFence = checkStepScopeBoundaryFence(tmpWs, 1, startSnap, [], [], {}, null, ['node mcps/planning-guard/install.js']);
  assert.strictEqual(okFence.ok, true, `install.js companion checksums.json must pass scope fence, offenders: ${okFence.offenders.join(',')}`);
  fs.writeFileSync(f2, '{"b":2}\n', 'utf8');
  const badFence = checkStepScopeBoundaryFence(tmpWs, 1, startSnap, [], [], {}, null, ['node mcps/planning-guard/install.js']);
  assert.strictEqual(badFence.ok, false, 'Other package checksums.json must remain fenced');
  assert.ok(badFence.offenders.some((o) => o.toLowerCase().includes('other-pkg/checksums.json')), 'Expected other-pkg offender');
}

function checkShiftLeftModularity() {
  const { findShiftLeftModularityViolations } = require('./pg_step_shift_left');
  const lines = (n) => Array.from({ length: n }, (_, i) => `const v${i} = ${i};`).join('\n') + '\n';
  const mkFn = (header, bodyN) => `${header}\n${Array.from({ length: bodyN }, (_, i) => `  let x${i} = ${i};`).join('\n')}\n}\n`;

  assert.ok(findShiftLeftModularityViolations('src/new_big.js', lines(405), { isNewFile: true }).some((v) => v.includes('>400L')), 'New >400L JS must fail');
  assert.ok(findShiftLeftModularityViolations('src/cross.js', lines(405), { baselineText: lines(399), addedLineNumbers: new Set([400]) }).some((v) => v.includes('crossed from 399L')), 'Crossing <=400L to >400L must fail');
  assert.strictEqual(findShiftLeftModularityViolations('src/legacy.js', lines(452), { baselineText: lines(450), addedLineNumbers: new Set([451, 452]) }).length, 0, 'Legacy >400L file edit must not false-positive');
  assert.strictEqual(findShiftLeftModularityViolations('src/synth.js', lines(450) + mkFn('function bigSynth() {', 85), {}).length, 0, 'Synthetic call without baseline must not false-positive');
  assert.strictEqual(findShiftLeftModularityViolations('tests/test_big.js', lines(450) + mkFn('function bigTest() {', 85), { isNewFile: true }).length, 0, 'Test files must be exempt');
  assert.strictEqual(findShiftLeftModularityViolations('src/app.min.js', lines(450), { isNewFile: true }).length, 0, 'Minified files must be exempt');

  assert.ok(findShiftLeftModularityViolations('src/big_fn.js', mkFn('function bigDecl() {', 85), { isNewFile: true }).some((v) => v.includes('bigDecl') && v.includes('>80L')), 'New >80L function must fail');
  const arrowSrc = 'const top = 1;\n' + mkFn('const bigArrow = () => {', 85);
  assert.ok(findShiftLeftModularityViolations('src/arrow.js', arrowSrc, { baselineText: 'const top = 1;\n', addedLineNumbers: new Set([2]) }).some((v) => v.includes('bigArrow')), 'Newly added >80L arrow function must fail');
  assert.strictEqual(findShiftLeftModularityViolations('src/legacy_fn.js', mkFn('function oldBig() {', 90), { baselineText: mkFn('function oldBig() {', 90), addedLineNumbers: new Set([10]) }).length, 0, 'Editing body of existing >80L function must not false-positive');
  const commented = '/*\n' + mkFn('function fakeComment() {', 90) + '*/\nconst ok = "function fakeStr() {";\n';
  assert.strictEqual(findShiftLeftModularityViolations('src/comments.js', commented, { isNewFile: true }).length, 0, 'Comments/strings must be skipped');
}

function checkXplanWave2RemediationRegressions(tmpWs, tmpHome) {
  const lintHelpers = loadLintHelpersWithHome(tmpHome);
  for (const form of ['${HOME}/scripts/probe.js', '%HOME%\\scripts\\probe.js']) {
    const issues = [];
    lintHelpers.lintNodeScriptTargetsAndCmdSafety(
      [{ tag: 'CMD_R1', cmd: `node ${form}`, isAssert: false, isVerify: false, stepNum: 1 }],
      tmpWs, false, {}, issues, 1
    );
    assert.strictEqual(issues.length, 0, `Expected ${form} to resolve and pass, got: ${issues.join('; ')}`);
  }
  const missHome = [];
  lintHelpers.lintNodeScriptTargetsAndCmdSafety(
    [{ tag: 'CMD_R2', cmd: 'node ${HOME}/scripts/missing.js', isAssert: false, isVerify: false, stepNum: 1 }],
    tmpWs, false, {}, missHome, 1
  );
  assert.ok(missHome.some((m) => m.includes('BLOCKED_BY_MISSING_CMD_TARGET')), 'Missing ${HOME} path must stay blocked');

  const proseBypass = [];
  lintHelpers.lintCompiledPatchSizeAndFormat({ opMetaList: [{
    opId: 'OP_R1', verb: 'EDIT', relFile: 'src/a.js', stepNum: 1, lineSpan: 10, hasAnchor: true, hasReplace: false,
    specText: 'ADD(foo) | UPDATE(bar) trailing prose ' + 'wordy details '.repeat(28) + '(parenthetical note)'
  }], stepProbes: {} }, true, {}, proseBypass, []);
  assert.ok(proseBypass.some((m) => m.includes('BLOCKED_BY_PROSE_SPEC_VIOLATION')), 'Trailing prose with parenthetical must be blocked');

  const nestedOk = [];
  lintHelpers.lintCompiledPatchSizeAndFormat({ opMetaList: [{
    opId: 'OP_R2', verb: 'EDIT', relFile: 'src/a.js', stepNum: 1, lineSpan: 10, hasAnchor: true, hasReplace: false,
    specText: `ADD(foo(1)) | UPDATE("a|b(c)") | KEEP(${'z'.repeat(300)})`
  }], stepProbes: {} }, true, {}, nestedOk, []);
  assert.strictEqual(nestedOk.length, 0, `Balanced nested ANIR verbs must pass, got: ${nestedOk.join('; ')}`);

  const { preparePlanContentAndCompile } = require('./pg_cplan_compile');
  const waveFile = path.join(tmpWs, 'wave_02.md');
  const waveOrig = '[ANIR_PLAN | VER: 4.1]\n[META: FEATURE := Auto Wave]\n[STEP_1 | TITLE: Keep]\n';
  fs.writeFileSync(waveFile, waveOrig, 'utf8');
  const wpState = { wave_program: { active_wave: 2, waves: [{ wave_num: 2, label: 'W2', status: 'PENDING', wave_md_path: waveFile }] } };
  const autoRes = preparePlanContentAndCompile(
    { feature: 'Auto Wave', wave_num: 2, steps: [{ step: 1, title: 'Keep' }] },
    { workspaceRoot: tmpWs, laneId: 'default' }, wpState, { committedFromDraft: false, patchedLockedPlan: false }
  );
  assert.strictEqual(autoRes.hasSqliteNativeBlueprint, false, 'Auto-wave disk plan with metadata-only steps must not compile over disk');
  assert.strictEqual(autoRes.planPath, waveFile, 'Auto-wave disk plan path must be preserved');
  assert.strictEqual(fs.readFileSync(waveFile, 'utf8'), waveOrig, 'Auto-wave wave_02.md must remain byte-identical');

  const cksPath = path.join(__dirname, 'checksums.json');
  if (fs.existsSync(cksPath)) {
    const cks = JSON.parse(fs.readFileSync(cksPath, 'utf8'));
    const entry = (cks.files || cks)['test_wave2_quality_gates.js'];
    const selfNorm = fs.readFileSync(__filename, 'utf8').replace(/\r\n/g, '\n');
    const actualSha = crypto.createHash('sha256').update(selfNorm, 'utf8').digest('hex');
    assert.strictEqual(entry, actualSha, 'checksums.json must contain valid LF SHA-256 for test_wave2_quality_gates.js');
  }
  const bundleInstPath = path.resolve(__dirname, '..', '..', 'bundle', 'install.js');
  if (fs.existsSync(bundleInstPath)) {
    const bundleSrc = fs.readFileSync(bundleInstPath, 'utf8');
    assert.ok(bundleSrc.includes("'test_wave2_quality_gates.js'"), 'bundle/install.js must list test_wave2_quality_gates.js');
  }
}

function checkV7RemediationRegressions(tmpDb, tmpHome, lockedWs, hookCfg) {
  const pgDb = require('./pg_db');
  const { evaluateToolCall } = require('./planning_guard_stage1_hook');
  const { findShiftLeftModularityViolations } = require('./pg_step_shift_left');
  const synthWs = 'C:/Users/x/AppData/Local/Temp/waveb_audit_verify_rem/ws';
  const otherRealWs = process.platform === 'win32' ? 'D:/__pg_v7_other_real_ws__' : '/opt/__pg_v7_other_real_ws__';
  const db = pgDb.openPlansDb(tmpDb);
  try {
    pgDb.saveWorkspaceStateToSqlite(synthWs, { stage: 'STAGE_2_EXECUTION', workflow_phase: 'EXECUTION', plan: null }, { dbPath: tmpDb });
    const hNoCwdSynth = evaluateToolCall({ toolCall: { name: 'edit_file', args: { Path: hookCfg } } }, { userHome: tmpHome, plansDbPath: tmpDb });
    assert.ok(hNoCwdSynth.decision === 'deny' && hNoCwdSynth.reason.includes('BLOCKED_BY_STAGE1_HOOK_SELF_PROTECTION'), 'Omitted cwd must deny hooks.json when only synthetic Temp workspace is STAGE_2_EXECUTION');
    pgDb.saveWorkspaceStateToSqlite(otherRealWs, { stage: 'STAGE_2_EXECUTION', workflow_phase: 'EXECUTION', plan: null }, { dbPath: tmpDb });
    const hLockedCwd = evaluateToolCall({ cwd: lockedWs, toolCall: { name: 'edit_file', args: { Path: hookCfg } } }, { userHome: tmpHome, plansDbPath: tmpDb });
    assert.ok(hLockedCwd.decision === 'deny' && hLockedCwd.reason.includes('BLOCKED_BY_STAGE1_HOOK_SELF_PROTECTION'), 'Locked cwd must deny hooks.json even when another real workspace and synthetic Temp workspace are STAGE_2_EXECUTION');
    const siblingHook = path.join(tmpHome, '.gemini', 'config', 'hooks', 'windows_shell_guard_hook.js');
    const hSibling = evaluateToolCall({ cwd: lockedWs, toolCall: { name: 'edit_file', args: { Path: siblingHook } } }, { userHome: tmpHome, plansDbPath: tmpDb });
    assert.ok(hSibling.decision === 'deny' && hSibling.reason.includes('BLOCKED_BY_STAGE1_HOOK_SELF_PROTECTION'), 'Locked cwd must deny sibling hook scripts under .gemini/config/hooks/');
    const geminiMd = path.join(tmpHome, '.gemini', 'GEMINI.md');
    const prevAllowGemini = process.env.PLANNING_GUARD_ALLOW_RAW_GEMINI_MD;
    try {
      delete process.env.PLANNING_GUARD_ALLOW_RAW_GEMINI_MD;
      const gDeny = evaluateToolCall({ cwd: otherRealWs, toolCall: { name: 'edit_file', args: { Path: geminiMd } } }, { userHome: tmpHome, plansDbPath: tmpDb });
      assert.ok(gDeny.decision === 'deny' && gDeny.reason.includes('BLOCKED_BY_GLOBAL_RULES_PROTECTION'), 'Global GEMINI.md must be denied even when cwd is in STAGE_2_EXECUTION');
      process.env.PLANNING_GUARD_ALLOW_RAW_GEMINI_MD = '1';
      const gAllow = evaluateToolCall({ cwd: otherRealWs, toolCall: { name: 'edit_file', args: { Path: geminiMd } } }, { userHome: tmpHome, plansDbPath: tmpDb });
      assert.strictEqual(gAllow.decision, 'allow', 'Global GEMINI.md must be allowed with PLANNING_GUARD_ALLOW_RAW_GEMINI_MD=1');
    } finally {
      if (prevAllowGemini === undefined) delete process.env.PLANNING_GUARD_ALLOW_RAW_GEMINI_MD;
      else process.env.PLANNING_GUARD_ALLOW_RAW_GEMINI_MD = prevAllowGemini;
    }
  } finally {
    db.prepare('DELETE FROM workspace_state WHERE workspace_hash IN (?, ?)').run(pgDb.computeWorkspaceHash(synthWs), pgDb.computeWorkspaceHash(otherRealWs));
  }
  const body84 = '    const z = 1;\n'.repeat(84);
  const anonRes = findShiftLeftModularityViolations('src/rem.js', `arr.map(\n  function (x) {\n${body84}  }\n);\n`, { isNewFile: true });
  assert.ok(anonRes.some((v) => v.includes('<anonymous>') && v.includes('>80L')), `Expected indented anonymous fn violation as <anonymous>, got: ${anonRes.join('; ')}`);
  const asyncAnonRes = findShiftLeftModularityViolations('src/rem.js', `arr.map(\n  async function (x) {\n${body84}  }\n);\n`, { isNewFile: true });
  assert.ok(asyncAnonRes.some((v) => v.includes('<anonymous>') && v.includes('>80L')), `Expected indented async anonymous fn violation as <anonymous>, got: ${asyncAnonRes.join('; ')}`);
  const privRes = findShiftLeftModularityViolations('src/rem.js', `class Demo {\n  #privMethod() {\n${body84}  }\n}\n`, { isNewFile: true });
  assert.ok(privRes.some((v) => v.includes('#privMethod') && v.includes('>80L')), `Expected ES2022 #privMethod >80L violation, got: ${privRes.join('; ')}`);
}

function checkV7LiveHardeningRegressions(tmpWs, tmpHome) {
  const { spawnSync } = require('node:child_process');
  const pgDb = require('./pg_db');
  const { isSyntheticTestWorkspaceRow } = require('./pg_db_state_maint');
  const { applyXplanPassVerdict } = require('./pg_handler_status_xplan_pass');
  const { auditBlueprintPreflight } = require('./pg_compiler_preflight');
  const { evaluateToolCall } = require('./planning_guard_stage1_hook');
  const { findShiftLeftModularityViolations } = require('./pg_step_shift_left');
  const tmpDb = path.join(tmpHome, 'v7_plans.db');
  const prevDb = process.env.PLANNING_GUARD_PLANS_DB, prevHome = process.env.PLANNING_GUARD_HOME_DIR;
  let db = null;
  try {
    process.env.PLANNING_GUARD_PLANS_DB = tmpDb;
    process.env.PLANNING_GUARD_HOME_DIR = tmpHome;
    const base = { 1: { 'a.js': { existed: true, baselineText: 'x' } } };
    const st = {
      stage: 'STAGE_2_EXECUTION', workflow_phase: 'EXECUTION', active_feature: 'V7',
      plan: { steps: ['s1'] }, step_file_baselines: base, cplan_file_baselines: base
    };
    pgDb.saveWorkspaceStateToSqlite(tmpWs, st, { dbPath: tmpDb });
    applyXplanPassVerdict({ mark_xplan_verdict: 'PASS' }, { workspaceRoot: tmpWs, laneId: 'default' }, st, 1, 'conv-v7');
    assert.strictEqual(st.step_file_baselines, undefined, 'XPLAN PASS must clear state.step_file_baselines');
    assert.strictEqual(st.cplan_file_baselines, undefined, 'XPLAN PASS must clear state.cplan_file_baselines');
    pgDb.saveWorkspaceStateToSqlite(tmpWs, st, { dbPath: tmpDb });
    db = pgDb.openPlansDb(tmpDb);
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS c FROM step_baselines').get().c, 0, 'XPLAN PASS must leave 0 step_baselines rows');

    const pf = auditBlueprintPreflight(['S1'], null, [], tmpWs, { enforce_preflight_audit: true });
    assert.strictEqual(pf.ok, false, 'Missing diskPath/planPath must return ok:false without throwing');
    db.prepare('DELETE FROM workspace_state').run();
    const lockedWs = process.platform === 'win32' ? 'D:/__pg_v7_locked_ws__' : '/opt/__pg_v7_locked_ws__';
    pgDb.saveWorkspaceStateToSqlite(lockedWs, { stage: 'STAGE_1_DISCUSSION', workflow_phase: 'DISCUSSION', plan: null }, { dbPath: tmpDb });
    const hookCfg = path.join(tmpHome, '.gemini', 'config', 'hooks.json');
    const hAbs = evaluateToolCall({ toolCall: { name: 'edit_file', args: { Path: hookCfg } } }, { userHome: tmpHome, plansDbPath: tmpDb });
    assert.ok(hAbs.decision === 'deny' && hAbs.reason.includes('BLOCKED_BY_STAGE1_HOOK_SELF_PROTECTION'), 'Hook must deny hooks.json edit while locked');
    const hRel = evaluateToolCall({ cwd: lockedWs, toolCall: { name: 'edit_file', args: { Path: 'src/app.js' } } }, { userHome: tmpHome, plansDbPath: tmpDb });
    assert.ok(hRel.decision === 'deny' && hRel.reason.includes('BLOCKED_BY_STAGE1_LOCK'), 'Hook must resolve relative Path against cwd');
    const hCfgRel = evaluateToolCall({ cwd: path.dirname(hookCfg), toolCall: { name: 'write_file', args: { Path: 'hooks.json' } } }, { userHome: tmpHome, plansDbPath: tmpDb });
    assert.ok(hCfgRel.decision === 'deny' && hCfgRel.reason.includes('BLOCKED_BY_STAGE1_HOOK_SELF_PROTECTION'), 'Hook must deny relative hooks.json edit');
    checkV7RemediationRegressions(tmpDb, tmpHome, lockedWs, hookCfg);

    assert.strictEqual(isSyntheticTestWorkspaceRow('C:/Users/x/AppData/Local/Temp/waveb_audit_verify'), true, 'Synthetic waveb_audit_verify must match');
    assert.strictEqual(isSyntheticTestWorkspaceRow('C:/Users/x/AppData/Local/Temp/pg_gate41_ws'), true, 'Synthetic pg_gate41_ws must match');
    assert.strictEqual(isSyntheticTestWorkspaceRow('D:/Repo/RealProject'), false, 'Real workspace path must not match synthetic regex');

    const wsHash = pgDb.computeWorkspaceHash(tmpWs);
    const insTm = db.prepare('INSERT INTO verify_timings (workspace_hash, cmd_hash, cmd_preview, duration_ms, exit_code, recorded_at) VALUES (?, ?, ?, 5, 0, ?)');
    for (let i = 0; i < 260; i++) insTm.run(wsHash, `c${i}`, 'node -v', `2026-12-01T00:00:${String(i % 60).padStart(2, '0')}Z`);
    const insH = db.prepare('INSERT INTO session_handoffs (handoff_id, workspace_hash, lane_id, status, packet_json, ts_ms, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (let i = 0; i < 25; i++) insH.run(`hc-${i}`, wsHash, 'default', 'CONSUMED', '{}', 1000 + i, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
    for (let i = 0; i < 2; i++) insH.run(`hp-${i}`, wsHash, 'default', 'PENDING_RESUMPTION', '{}', 2000 + i, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
    pgDb.cleanupCompletedJob(tmpWs, { dbPath: tmpDb, skipArchive: true, skipSyntheticPurge: true });
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS c FROM verify_timings WHERE workspace_hash = ?').get(wsHash).c, 250, 'verify_timings must cap at 250');
    assert.strictEqual(db.prepare("SELECT COUNT(*) AS c FROM session_handoffs WHERE workspace_hash = ? AND status = 'CONSUMED'").get(wsHash).c, 20, 'CONSUMED handoffs must cap at 20');
    assert.strictEqual(db.prepare("SELECT COUNT(*) AS c FROM session_handoffs WHERE workspace_hash = ? AND status = 'PENDING_RESUMPTION'").get(wsHash).c, 2, 'PENDING_RESUMPTION handoffs must be preserved');

    const srv = spawnSync(process.execPath, [path.join(__dirname, 'server.js'), '--profile=session'], {
      input: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'planning_cplan', arguments: {} } }) + '\n',
      encoding: 'utf8', env: { ...process.env, PLANNING_GUARD_PLANS_DB: tmpDb, PLANNING_GUARD_HOME_DIR: tmpHome }
    });
    const srvResp = JSON.parse(String(srv.stdout || '').trim().split(/\r?\n/).pop() || '{}');
    assert.ok(srvResp.result && srvResp.result.isError === true && srvResp.result.content[0].text.includes('BLOCKED_BY_SESSION_PROFILE'), 'session profile must block planning_cplan');

    const clsSrc = `class Demo {\n  longMethod(a) {\n${'    const x = 1;\n'.repeat(84)}  }\n}\n`;
    const clsViol = findShiftLeftModularityViolations('src/demo.js', clsSrc, { isNewFile: true });
    assert.ok(clsViol.some((v) => v.includes('longMethod') && v.includes('>80L')), `Expected ES6 class method >80L violation, got: ${clsViol.join('; ')}`);
    const kwSrc = `const a = 1;\n  if (true) {\n${'    const y = 1;\n'.repeat(84)}  }\n`;
    assert.strictEqual(findShiftLeftModularityViolations('src/ok.js', kwSrc, { isNewFile: true }).length, 0, 'if block must not be flagged as method');
  } finally {
    if (prevDb === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevDb;
    if (prevHome === undefined) delete process.env.PLANNING_GUARD_HOME_DIR;
    else process.env.PLANNING_GUARD_HOME_DIR = prevHome;
    if (db) pgDb.closePlansDb(db, { force: true });
  }
}

function checkWave2TokenHeadroomRegressions(tmpWs) {
  const { TOOLS } = require('./pg_server_tools');
  const { validateStepEntryAndBounds } = require('./pg_step_entry_gates');
  const { buildCplanResponseText } = require('./pg_cplan_response');
  const { renderStatusResponse } = require('./pg_handler_status_render');
  const eager = TOOLS.filter((t) => t._meta && t._meta['antigravity/alwaysLoad']);
  assert.strictEqual(eager.length, 4, 'Expected exactly 4 eager planning-guard tools');
  const eagerBytes = Buffer.byteLength(JSON.stringify(eager), 'utf8');
  assert.ok(eagerBytes <= 3200, `4 eager tools ${eagerBytes}B exceeded 3200B`);
  const byName = Object.fromEntries(eager.map((t) => [t.name, t]));
  const cplanBytes = Buffer.byteLength(JSON.stringify(byName.planning_cplan), 'utf8');
  assert.ok(cplanBytes <= 1050, `planning_cplan ${cplanBytes}B exceeded 1050B`);
  for (const k of ['mark_ccplan_passed', 'verify_blueprint', 'verify_audit_chain', 'probe_baseline']) {
    assert.ok(byName.planning_get_status.inputSchema.properties[k], `Missing planning_get_status.${k}`);
  }
  for (const k of ['preserve_progress', 'force_takeover']) {
    assert.ok(byName.planning_cplan.inputSchema.properties[k], `Missing planning_cplan.${k}`);
  }
  for (const k of ['skip_delta_check', 'verify_timeout_ms']) {
    assert.ok(byName.planning_step_complete.inputSchema.properties[k], `Missing planning_step_complete.${k}`);
  }
  const entry = { workspaceRoot: tmpWs, laneId: 'default' };
  const st = {
    stage: 'STAGE_2_EXECUTION', workflow_phase: 'EXECUTING', active_feature: 'W2', plan_nonce: 'abc123',
    plan: { steps: ['[STEP_1 | TITLE: T1]'], plan_path: path.join(tmpWs, 'plan.md') },
    completed_steps: [], executed_steps: 0, allowed_steps: 1, updated_at: '2026-12-27T00:00:00Z'
  };
  const ent = validateStepEntryAndBounds({ step: 1, summary: 'Updated module via alias' }, entry, st, {}, {
    assertKernelTriggersIntact: () => null, findLowestUncompletedStepNum: () => 1
  });
  assert.ok(!ent.block && ent.stepNum === 1 && ent.summary === 'Updated module via alias', `step/summary aliases failed: ${JSON.stringify(ent)}`);
  const cplanOut = buildCplanResponseText({
    entry, state: { workflow_phase: 'PLAN_LOCKED' }, modelPhases: [], effectiveArgs: {}, structuredStepsInput: [], nextStepIdx: 1,
    autoVer: null, cplanTelemetry: { rawLabel: 'Gemini 4 Neon (High)' },
    preflight: { scorecard: 'OK', anir: {} }, steps: ['[STEP_1 | TITLE: T1]'], profile: 'helium_high',
    effectiveWsDefaults: {}, featureTitle: 'W2', harvestedFiles: [], cplanTPath: '', planPath: st.plan.plan_path,
    planBytes: 120, effectiveAffectedFiles: ['a.js'], redundantPlanContentPassed: false, effectivePlanVer: '4.1',
    planNonce: 'abc123', laneInitialTreeHash: 'deadbeef', targetOverlapWarning: '', supersededArchiveBanner: '',
    autoCcplanBanner: '', sqlitePlanBanner: '', effortUnifiedBanner: '', mixedEffortAdvisory: '',
    concurrentTakeoverBanner: '', formatLaneSummaryLine: () => ({ line: '[LANE: default]', summary: { activeCount: 1, maxLanes: 12, lanes: [] } })
  }).content[0].text;
  assert.ok(!cplanOut.includes('- ALTERNATIVES:') && !cplanOut.includes('- DO_NOT_RUN:'), `cplan must omit verbose footer lines: ${cplanOut}`);
  const sCtx = { isVerbose: false, statusExtras: '', telemetryAlerts: '', staleBanner: '', staleCheck: { stale: false }, phaseMarked: false, xplanVerdictArg: '', hasSchemaDrift: false };
  const defText = renderStatusResponse({}, entry, st, sCtx).content[0].text;
  assert.ok(defText.includes('- **Workflow Phase**:'), 'Default status must render Markdown');
  const memoBefore = entry.memoizedStatusCompact;
  const cmpText = renderStatusResponse({ compact: true }, entry, st, sCtx).content[0].text;
  assert.ok(cmpText.startsWith('[PG_STATUS |'), `status(compact:true) must emit [PG_STATUS |: ${cmpText}`);
  assert.strictEqual(entry.memoizedStatusCompact, memoBefore, 'compact status must not poison default Markdown memo');
  const pgState = require('./pg_state');
  const cid = `00000000-0000-4000-8000-${String(process.pid).padStart(12, '0')}`;
  const cidDir = path.join(pgState.RESOLVED_BRAIN_DIR, cid);
  const txDir = path.join(cidDir, '.system_generated', 'logs');
  fs.mkdirSync(txDir, { recursive: true });
  try {
    fs.writeFileSync(path.join(txDir, 'transcript.jsonl'), `${JSON.stringify({ type: 'USER_INPUT', content: 'resume' })}\n${JSON.stringify({ type: 'TOOL_RESULT', content: '[PG_GATE: STAGE := STAGE_2_EXECUTION | NONCE := abc123]' })}\n`, 'utf8');
    assert.ok(renderStatusResponse({ conversation_id: cid }, entry, st, sCtx).content[0].text.includes('PG_STATUS_DEDUP'), 'Plain Turn-1 status must dedup');
    assert.ok(renderStatusResponse({ conversation_id: cid, compact: true }, entry, st, sCtx).content[0].text.startsWith('[PG_STATUS |'), 'compact:true must bypass Turn-1 PG_STATUS_DEDUP');
    assert.ok(renderStatusResponse({ conversation_id: cid, format: 'anir' }, entry, st, sCtx).content[0].text.startsWith('[PG_STATUS |'), 'format:anir must bypass Turn-1 PG_STATUS_DEDUP');
  } finally {
    try { fs.rmSync(cidDir, { recursive: true, force: true }); } catch (rmErr) { void rmErr; }
  }
  const govInstallPath = path.join(__dirname, '..', 'governance-guard', 'install.js');
  if (fs.existsSync(govInstallPath)) {
    const govInstall = fs.readFileSync(govInstallPath, 'utf8');
    const gm = govInstall.match(/name: gov\r?\ndescription: "([^"]+)"/);
    assert.ok(gm && gm[1].length <= 160, `gov SKILL.md description missing or >160c: ${gm ? gm[1].length : -1}`);
  }
}

function checkWorkflowFrictionOptimisations(tmpWs, tmpHome) {
  const { validateApproveBatchModelsAndNonce } = require('./pg_handler_approve_gates');
  const { unifyOrAdviseMixedEffort } = require('./pg_cplan_state_prep');
  const { autoStageBoundaryHandoff } = require('./pg_handler_session');
  const { buildV7SkillsMap } = require('./pg_install_v7_migrate');
  const { lintCompiledPatchSizeAndFormat } = require('./pg_compiler_lint_helpers');
  const alignFleetPath = path.join(__dirname, '..', '..', 'scripts', 'align_fleet_versions.js');
  const alignFleet = fs.existsSync(alignFleetPath) ? require(alignFleetPath) : null;
  const pgDb = require('./pg_db');
  const heliumHighTel = { modelFamily: 'helium', isHelium: true, isNeon: false, isCarbon: false, isRetiredModel: false, isLowEffort: false, effortTier: 'high', rawLabel: 'Gemini Helium (High)' };
  const mixedSteps = ['[STEP_1 | MODEL: HELIUM_HIGH | TITLE: First]', '[STEP_2 | MODEL: HELIUM_XHIGH | TITLE: Second]'];
  const baseCtx = { activeProfile: 'helium_high', plannedSteps: mixedSteps, completedList: [], telemetry: heliumHighTel, approveBloat: { recentEofCount: 0 }, mode: 'BATCH_EXECUTION', allowedSteps: Infinity };
  const clamped = validateApproveBatchModelsAndNonce({}, {}, '', { ...baseCtx, confirmation: 'sprint' });
  assert.ok(!clamped.errorResult && clamped.mode === 'BOUNDED_SPRINT' && clamped.allowedSteps === 1, `sprint must auto-clamp: ${JSON.stringify(clamped)}`);
  assert.ok(String(clamped.clampedSprintBanner || '').includes('[AUTO_CLAMPED_SPRINT: S1 | pause before S2'), `Missing clamp banner: ${clamped.clampedSprintBanner}`);
  const blocked = validateApproveBatchModelsAndNonce({}, {}, '', { ...baseCtx, confirmation: 'go all' });
  assert.ok(blocked.errorResult && blocked.errorResult.content[0].text.includes('BLOCKED_BY_STEP_EFFORT_UNDERPROVISION'), 'go all must stay strictly blocked');
  const neonHighTel = { modelFamily: 'neon', isHelium: false, isNeon: true, isCarbon: false, isRetiredModel: false, isLowEffort: false, effortTier: 'high', rawLabel: 'Gemini 4 Neon (High)' };
  const crossSteps = ['[STEP_1 | MODEL: NEON_HIGH | TITLE: Design]', '[STEP_2 | MODEL: HELIUM_XHIGH | TITLE: Build]'];
  const crossGoAllBlocked = validateApproveBatchModelsAndNonce({}, {}, '', { ...baseCtx, activeProfile: 'neon_high', plannedSteps: crossSteps, telemetry: neonHighTel, confirmation: 'go all' });
  assert.ok(crossGoAllBlocked.errorResult && crossGoAllBlocked.errorResult.content[0].text.includes('go 1'), 'Cross-family NEON_HIGH->HELIUM_XHIGH go all must stay blocked recommending go 1');
  const crossClamped = validateApproveBatchModelsAndNonce({}, {}, '', { ...baseCtx, activeProfile: 'neon_high', plannedSteps: crossSteps, telemetry: neonHighTel, confirmation: 'sprint' });
  assert.ok(!crossClamped.errorResult && crossClamped.mode === 'BOUNDED_SPRINT' && crossClamped.allowedSteps === 1, `Cross-family sprint must auto-clamp at bi > 0: ${JSON.stringify(crossClamped)}`);
  assert.ok(String(crossClamped.clampedSprintBanner || '').includes('[AUTO_CLAMPED_SPRINT: S1 | pause before S2'), `Missing cross-family clamp banner: ${crossClamped.clampedSprintBanner}`);
  const revCrossSteps = ['[STEP_1 | MODEL: HELIUM_HIGH | TITLE: Build]', '[STEP_2 | MODEL: NEON_HIGH | TITLE: Design]'];
  const revCrossGoAllBlocked = validateApproveBatchModelsAndNonce({}, {}, '', { ...baseCtx, activeProfile: 'helium_high', plannedSteps: revCrossSteps, telemetry: heliumHighTel, confirmation: 'go all' });
  assert.ok(revCrossGoAllBlocked.errorResult && revCrossGoAllBlocked.errorResult.content[0].text.includes('BLOCKED_BY_STEP_MODEL_SENTRY'), 'Reverse cross-family HELIUM_HIGH->NEON_HIGH go all must stay blocked');
  const revCrossClamped = validateApproveBatchModelsAndNonce({}, {}, '', { ...baseCtx, activeProfile: 'helium_high', plannedSteps: revCrossSteps, telemetry: heliumHighTel, confirmation: 'sprint' });
  assert.ok(!revCrossClamped.errorResult && revCrossClamped.mode === 'BOUNDED_SPRINT' && revCrossClamped.allowedSteps === 1, `Reverse cross-family sprint must auto-clamp at bi > 0: ${JSON.stringify(revCrossClamped)}`);
  assert.ok(String(revCrossClamped.clampedSprintBanner || '').includes('[AUTO_CLAMPED_SPRINT: S1 | pause before S2'), `Missing reverse cross-family clamp banner: ${revCrossClamped.clampedSprintBanner}`);
  const unified = unifyOrAdviseMixedEffort(mixedSteps, 'helium_high', [{ step: 2, files: ['b.js'] }]);
  assert.strictEqual(unified.profile, 'helium_xhigh', '<=4-step risk escalation must unify profile to helium_xhigh');
  assert.ok(unified.steps[0].includes('MODEL: HELIUM_XHIGH') && unified.effortUnifiedBanner.includes('[EFFORT_UNIFIED:'), `Expected S1 upgraded: ${JSON.stringify(unified)}`);
  const fiveSteps = [1, 2, 3, 4].map((n) => `[STEP_${n} | MODEL: HELIUM_HIGH | TITLE: Step${n}]`).concat(['[STEP_5 | MODEL: HELIUM_XHIGH | TITLE: Step5]']);
  const kept = unifyOrAdviseMixedEffort(fiveSteps, 'helium_high', [{ step: 5, files: ['e.js'] }]);
  assert.ok(kept.steps[0].includes('MODEL: HELIUM_HIGH') && kept.mixedEffortAdvisory.includes('MIXED_EFFORT_ADVISORY'), '5-step explicit HELIUM_HIGH pins must stay HELIUM_HIGH with MIXED_EFFORT_ADVISORY');
  const prevDb = process.env.PLANNING_GUARD_PLANS_DB;
  const prevHome = process.env.PLANNING_GUARD_HOME_DIR;
  const isoDb = path.join(tmpHome, 'friction_plans.db');
  process.env.PLANNING_GUARD_PLANS_DB = isoDb;
  process.env.PLANNING_GUARD_HOME_DIR = tmpHome;
  const db = pgDb.openPlansDb(isoDb);
  try {
    const entry = { workspaceRoot: tmpWs, laneId: 'default' };
    const st = { active_feature: 'FRICTION', next_step: 1, next_step_model: 'HELIUM_HIGH', plan: { steps: mixedSteps }, completed_steps: [] };
    const hSprint = autoStageBoundaryHandoff(entry, st, { boundary: 'CPLAN_LOCKED' }, { dbPath: isoDb, skipVcs: true });
    assert.ok(hSprint.ok && hSprint.banner.includes('|NO_MIGRATE_NEEDED: open new chat & type "resume sprint"]'), `Bad CPLAN_LOCKED banner: ${hSprint.banner}`);
    const hXplan = autoStageBoundaryHandoff(entry, st, { boundary: 'GOAL_ACHIEVED' }, { dbPath: isoDb, skipVcs: true });
    assert.ok(hXplan.ok && hXplan.banner.includes('|NO_MIGRATE_NEEDED: open new chat & type "resume xplan"]'), `Bad GOAL_ACHIEVED banner: ${hXplan.banner}`);
  } finally {
    if (prevDb === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevDb;
    if (prevHome === undefined) delete process.env.PLANNING_GUARD_HOME_DIR;
    else process.env.PLANNING_GUARD_HOME_DIR = prevHome;
    if (db) pgDb.closePlansDb(db, { force: true });
  }
  const skills = buildV7SkillsMap();
  assert.ok(skills['chat-migrate'].includes('NO_MIGRATE_NEEDED') && skills['chat-migrate'].includes('!READ_SCHEMA_JSON'), 'chat-migrate missing handoff cues');
  assert.ok(skills['chat-migrate'].includes('call_mcp_tool(planning-guard, planning_session,'), 'chat-migrate missing inline planning_session signature');
  assert.ok(skills.xplan.includes('call_mcp_tool(workbench-guard, workbench_xplan_audit,'), 'xplan missing inline workbench_xplan_audit signature');
  const iss380 = [];
  lintCompiledPatchSizeAndFormat({ opMetaList: [{ opId: 'OP_1.1', stepNum: 1, verb: 'EDIT', relFile: 'src/a.js', lineSpan: 20, hasAnchor: true, hasReplace: false, specText: 'x'.repeat(380) }] }, true, {}, iss380, []);
  assert.strictEqual(iss380.length, 0, `380-char spec must pass 420 cap: ${iss380.join('; ')}`);
  const iss450 = [];
  lintCompiledPatchSizeAndFormat({ opMetaList: [{ opId: 'OP_1.1', stepNum: 1, verb: 'EDIT', relFile: 'src/a.js', lineSpan: 20, hasAnchor: true, hasReplace: false, specText: 'x'.repeat(450) }] }, true, {}, iss450, []);
  assert.ok(iss450.some((s) => s.includes('BLOCKED_BY_PROSE_SPEC_VIOLATION')), '450-char spec must trigger prose violation');
  if (alignFleet) {
    assert.deepStrictEqual(alignFleet.parseCliArgs(['--refresh-checksums', '--only', 'planning-guard,workbench-guard']).only, ['planning-guard', 'workbench-guard']);
    assert.deepStrictEqual(alignFleet.parseCliArgs(['--refresh-checksums', '--only=planning-guard']).only, ['planning-guard']);
    assert.throws(() => alignFleet.refreshAllChecksums({ rootDir: tmpWs, only: ['nonexistent-pkg'] }), /No standalone packages matched --only/);
  }
}

function checkWave3SprintFrictionRegressions(tmpWs, tmpHome) {
  const { validateHygieneDirectiveStrict } = require('./pg_verifier_directives');
  const { auditBlueprintPreflight } = require('./pg_compiler_preflight');
  const { TOOLS } = require('./pg_server_tools');
  const { getAdaptiveVerifyTimeoutMs } = require('./pg_db_timings');
  const { formatOperatorOptionsFooter } = require('./pg_telemetry_footer');
  const { handleStatusDefectActions } = require('./pg_handler_status_ops');
  const pgDefects = require('./pg_defects');

  const hAlias = validateHygieneDirectiveStrict('!EM_DASH | !NON_ASCII | !BOM', 1);
  assert.strictEqual(hAlias.ok, true, `Underscore hygiene aliases must pass: ${JSON.stringify(hAlias.errors)}`);
  assert.strictEqual(hAlias.parsed.noEmdash, true, '!EM_DASH must set noEmdash=true');
  assert.strictEqual(hAlias.parsed.noNonAscii, true, '!NON_ASCII must set noNonAscii=true');
  assert.strictEqual(hAlias.parsed.bom, 0, '!BOM must set bom=0');

  const dupFile = path.join(tmpWs, 'dup_target.js');
  fs.writeFileSync(dupFile, 'function a() {\n  const x = 1;\n  return x;\n}\nfunction b() {\n  const x = 1;\n  return x;\n}\n', 'utf8');
  const dupPlan = path.join(tmpWs, 'dup_plan.md');
  fs.writeFileSync(dupPlan, [
    '[ANIR_PLAN | VER: 4.1 | PROFILE: HELIUM]',
    `[META: FEATURE := DupPatchTest | WORKSPACE := ${tmpWs} | DEFER_GIST_SYNC]`,
    '[BLIND_SPOTS: BS_01: test duplicate target slice rejection]',
    '[STEP_1 | MODEL: HELIUM_HIGH | TITLE: Test dup slice]',
    '[OP_1.1: EDIT dup_target.js #L1-L4 | ANCHOR: "const x = 1;"]',
    'TARGET_START: `  const x = 1;`',
    'TARGET_END: `  const x = 1;`',
    '<<<' + 'REPLACE',
    '  const x = 2;',
    'REPLACE' + '>>>',
    '[HYGIENE_1: !EM_DASH | !NON_ASCII | !BOM]',
    '[VERIFY_1: node --check dup_target.js]',
    '[COMPLETE_1: auto_verify: true]'
  ].join('\n'), 'utf8');
  const pfDup = auditBlueprintPreflight(['[STEP_1 | MODEL: HELIUM_HIGH | TITLE: Test dup slice]'], dupPlan, ['dup_target.js'], tmpWs, { enforce_preflight_audit: true });
  assert.strictEqual(pfDup.ok, false, 'Preflight must reject non-unique compiled patch slice');
  assert.ok(String(pfDup.errorText || '').includes('BLOCKED_BY_NON_UNIQUE_TARGET'), `Expected BLOCKED_BY_NON_UNIQUE_TARGET, got: ${pfDup.errorText}`);

  const statusTool = TOOLS.find(t => t.name === 'planning_get_status');
  assert.ok(statusTool && statusTool.inputSchema.properties.resolve_defects, 'planning_get_status schema must expose resolve_defects');
  const eagerBytes = Buffer.byteLength(JSON.stringify(TOOLS.filter(t => t._meta && t._meta['antigravity/alwaysLoad'])), 'utf8');
  assert.ok(eagerBytes <= 5500, `Eager schema must remain <=5500B (got ${eagerBytes})`);

  const isoDb = path.join(tmpHome, 'w3_timings.db');
  const tUnittest = getAdaptiveVerifyTimeoutMs(tmpWs, 'python -m unittest discover -s tests/sample_suite -p "test_*.py"', { dbPath: isoDb });
  assert.strictEqual(tUnittest.timeoutMs, 180000, `Full unittest discover default must be 180000ms (got ${tUnittest.timeoutMs})`);
  const tFast = getAdaptiveVerifyTimeoutMs(tmpWs, 'node --check a.js', { dbPath: isoDb });
  assert.strictEqual(tFast.timeoutMs, 60000, `Fast single-file verify default must stay 60000ms (got ${tFast.timeoutMs})`);

  const footerTxt = formatOperatorOptionsFooter({
    stage: 'AWAITING_APPROVAL', workflowPhase: 'CCPLAN_PASSED', ccplanPassed: true, compact: true,
    workspaceRoot: tmpWs, activeModel: 'Gemini 4 Neon (High)', targetModel: 'Gemini Helium (High)',
    handoffMigrate: true, effectiveBytes: 170 * 1024
  });
  assert.ok(footerTxt.includes('NO /migrate needed') && footerTxt.includes('resume sprint'), `Footer must promote auto-staged resume sprint without /migrate: ${footerTxt}`);

  const prevHome = process.env.PLANNING_GUARD_HOME_DIR;
  process.env.PLANNING_GUARD_HOME_DIR = tmpHome;
  try {
    const { evaluatePreflightCompiledPatches } = require('./pg_compiler_preflight');
    const overwriteFile = path.join(tmpWs, 'overwrite_target.js');
    fs.writeFileSync(overwriteFile, 'const oldVal = 1;\n', 'utf8');
    const owIssues = [];
    evaluatePreflightCompiledPatches({
      patches: [
        { stepNum: 1, opId: 'OP_1.1', verb: 'WRITE', relFile: 'overwrite_target.js', fullPath: overwriteFile, content: 'const freshVal = 2;\n' },
        { stepNum: 1, opId: 'OP_1.2', verb: 'EDIT', relFile: 'overwrite_target.js', fullPath: overwriteFile, targetSlice: 'const freshVal = 2;', replacement: 'const freshVal = 3;' }
      ],
      createdByStep: {}
    }, tmpWs, new Set(), owIssues);
    assert.strictEqual(owIssues.length, 0, `WRITE-then-EDIT preflight simulation must validate against staged WRITE content: ${owIssues.join('; ')}`);

    const createdFile = path.join(tmpWs, 'created_target.js');
    const crIssues = [];
    evaluatePreflightCompiledPatches({
      patches: [
        { stepNum: 1, opId: 'OP_1.1', verb: 'CREATE', relFile: 'created_target.js', fullPath: createdFile, replacement: 'const createdVal = 10;\n' },
        { stepNum: 1, opId: 'OP_1.2', verb: 'EDIT', relFile: 'created_target.js', fullPath: createdFile, targetSlice: 'const missingVal = 99;', replacement: 'const createdVal = 20;' }
      ],
      createdByStep: { 'created_target.js': 1 }
    }, tmpWs, new Set(), crIssues);
    assert.ok(crIssues.some(msg => msg.includes('BLOCKED_BY_PATCH_TARGET_MISSING')), `CREATE-then-missing-EDIT must flag BLOCKED_BY_PATCH_TARGET_MISSING: ${crIssues.join('; ')}`);

    const staleTag = '\n[STALE_TEST_BANNER]';
    const rec = pgDefects.recordDefects(['[P2] fused close test defect', '[P2] fused single defect', '[P2] unfused single defect'], { workspaceRoot: tmpWs, laneId: 'default', source: 'test' });
    const did = rec.entries[0].id || rec.entries[0].defect_id;
    const didSingle = rec.entries[1].id || rec.entries[1].defect_id;
    const didUnfused = rec.entries[2].id || rec.entries[2].defect_id;
    const fused = handleStatusDefectActions({ resolve_defects: [did], mark_xplan_verdict: 'PASS' }, { workspaceRoot: tmpWs, laneId: 'default' }, staleTag);
    assert.strictEqual(fused.handled, false, 'Fused resolve_defects + mark_xplan_verdict must fall through to verdict handler');
    assert.ok(String(fused.defectBanner || '').includes('DEFECTS_RESOLVED_BATCH'), `Expected batch banner, got: ${fused.defectBanner}`);
    assert.ok(!String(fused.defectBanner || '').includes('[STALE_TEST_BANNER]'), `Fused resolve_defects must suppress duplicate staleBanner: ${fused.defectBanner}`);
    const fusedSingle = handleStatusDefectActions({ resolve_defect: didSingle, mark_xplan_verdict: 'PASS' }, { workspaceRoot: tmpWs, laneId: 'default' }, staleTag);
    assert.strictEqual(fusedSingle.handled, false, 'Fused resolve_defect + mark_xplan_verdict must fall through to verdict handler');
    assert.ok(!String(fusedSingle.defectBanner || '').includes('[STALE_TEST_BANNER]'), `Fused resolve_defect must suppress duplicate staleBanner: ${fusedSingle.defectBanner}`);
    const unfusedSingle = handleStatusDefectActions({ resolve_defect: didUnfused }, { workspaceRoot: tmpWs, laneId: 'default' }, staleTag);
    assert.strictEqual(unfusedSingle.handled, true, 'Standalone resolve_defect must still return early');
    assert.ok(String(unfusedSingle.result.content[0].text || '').includes('[STALE_TEST_BANNER]'), 'Standalone resolve_defect must preserve staleBanner');
  } finally {
    if (prevHome === undefined) delete process.env.PLANNING_GUARD_HOME_DIR;
    else process.env.PLANNING_GUARD_HOME_DIR = prevHome;
  }
}

function checkWave4FrictionKillerRegressions(tmpWs, tmpHome) {
  const { applyCompiledPatches } = require('./pg_compiler_patch_apply');
  const { lintCompiledPatchSizeAndFormat } = require('./pg_compiler_lint_helpers');
  const { autoStageBoundaryHandoff } = require('./pg_handler_session');
  const { validateApproveEntryAndTripwire } = require('./pg_handler_approve_gates');
  const { buildV7SkillsMap } = require('./pg_install_v7_migrate');
  const pgDb = require('./pg_db');

  // 1. applyCompiledPatches dryRun catches JS syntax error without modifying disk
  const synTarget = path.join(tmpWs, 'w4_syn_target.js');
  fs.writeFileSync(synTarget, 'const x = 1;\nmodule.exports = { x };\n', 'utf8');
  const badPatch = [{ stepNum: 1, opId: 'OP_1.1', relFile: 'w4_syn_target.js', targetSlice: 'const x = 1;', replacement: 'const x = (;' }];
  const dryFail = applyCompiledPatches(badPatch, tmpWs, null, { dryRun: true });
  assert.strictEqual(dryFail.ok, false, 'dryRun must reject JS syntax error');
  assert.ok(String(dryFail.error || '').includes('BLOCKED_BY_PATCH_SYNTAX_ERROR'), `Expected syntax error, got: ${dryFail.error}`);
  assert.strictEqual(fs.readFileSync(synTarget, 'utf8'), 'const x = 1;\nmodule.exports = { x };\n', 'dryRun must never mutate disk');
  const goodPatch = [{ stepNum: 1, opId: 'OP_1.1', relFile: 'w4_syn_target.js', targetSlice: 'const x = 1;', replacement: 'const x = 2;' }];
  const dryOk = applyCompiledPatches(goodPatch, tmpWs, null, { dryRun: true });
  assert.strictEqual(dryOk.ok, true, `Valid patch dryRun must pass: ${dryOk.error}`);
  assert.strictEqual(fs.readFileSync(synTarget, 'utf8'), 'const x = 1;\nmodule.exports = { x };\n', 'Valid dryRun must leave disk untouched');

  // 2. Behavioural [VERIFY_k] grounds test steps while ungrounded test steps still block
  const gIssues = [];
  lintCompiledPatchSizeAndFormat({
    opMetaList: [{ opId: 'OP_1.1', stepNum: 1, verb: 'EDIT', relFile: 'tests/a.test.js', lineSpan: 10, hasAnchor: true, hasReplace: true }],
    stepProbes: {},
    stepVerifyCmds: { 1: 'node mcps/planning-guard/test_wave2_quality_gates.js' }
  }, true, {}, gIssues, []);
  assert.strictEqual(gIssues.length, 0, `Test step with behavioural VERIFY must pass: ${gIssues.join('; ')}`);
  const uIssues = [];
  lintCompiledPatchSizeAndFormat({
    opMetaList: [{ opId: 'OP_1.1', stepNum: 1, verb: 'EDIT', relFile: 'tests/a.test.js', lineSpan: 10, hasAnchor: true, hasReplace: true }],
    stepProbes: {},
    stepVerifyCmds: {}
  }, true, {}, uIssues, []);
  assert.ok(uIssues.some((s) => s.includes('BLOCKED_BY_UNGROUNDED_TEST_STEP')), 'Test step without PROBE or test VERIFY must still block');

  // 3. stayWarm banner suppresses conflicting open-new-chat nudge
  const isoDb = path.join(tmpHome, 'w4_staywarm.db');
  const db = pgDb.openPlansDb(isoDb);
  try {
    const entry = { workspaceRoot: tmpWs, laneId: 'default' };
    const st = { active_feature: 'W4_STAY', next_step: 1, next_step_model: 'NEON_HIGH', plan: { steps: ['S1'] }, completed_steps: [] };
    const hWarm = autoStageBoundaryHandoff(entry, st, { boundary: 'CPLAN_LOCKED', stayWarm: true }, { dbPath: isoDb, skipVcs: true });
    assert.ok(hWarm.ok && hWarm.banner.includes('STAY_WARM') && !hWarm.banner.includes('open new chat'), `Expected STAY_WARM banner, got: ${hWarm.banner}`);
  } finally {
    if (db) pgDb.closePlansDb(db, { force: true });
  }

  // 4. xplan auto-remediate scope gate POS/NEG
  const remStateOk = {
    stage: 'AWAITING_APPROVAL', workflow_phase: 'CCPLAN_PASSED', completed_steps: [],
    wave_program: { active_wave: 1, waves: [{ wave_num: 1, remediation_pass_count: 1 }] },
    plan: { executor_profile: 'neon_high', xplan_remediation: true, steps: ['S1'] }
  };
  const okGate = validateApproveEntryAndTripwire({ developer_confirmation: 'xplan auto-remediate' }, remStateOk);
  assert.ok(!okGate.errorResult && okGate.confirmation === 'sprint', `Eligible xplan auto-remediate must normalise to sprint: ${JSON.stringify(okGate)}`);
  const nonRemState = { ...remStateOk, plan: { executor_profile: 'neon_high', xplan_remediation: false, steps: ['S1'] } };
  const badNonRem = validateApproveEntryAndTripwire({ developer_confirmation: 'xplan auto-remediate' }, nonRemState);
  assert.ok(badNonRem.errorResult && badNonRem.errorResult.content[0].text.includes('BLOCKED_BY_XPLAN_AUTO_REMEDIATE_SCOPE'), 'Non-remediation plan must block xplan auto-remediate');
  const pass3State = { ...remStateOk, wave_program: { active_wave: 1, waves: [{ wave_num: 1, remediation_pass_count: 3 }] } };
  const badPass3 = validateApproveEntryAndTripwire({ developer_confirmation: 'xplan auto-remediate' }, pass3State);
  assert.ok(badPass3.errorResult && badPass3.errorResult.content[0].text.includes('BLOCKED_BY_XPLAN_AUTO_REMEDIATE_SCOPE'), 'remediation_pass_count>=3 must block xplan auto-remediate');

  // 4b. Wave 2 autonomy_tier 0..3 normalisation and gating
  const { normaliseWorkspaceDefaultsPayload } = require('./pg_db_defaults');
  assert.strictEqual(normaliseWorkspaceDefaultsPayload({ autonomy_tier: 0 }).extras.autonomy_tier, 0);
  assert.strictEqual(normaliseWorkspaceDefaultsPayload({ autonomyTier: 3 }).extras.autonomy_tier, 3);
  for (const badTierVal of [-1, 4, 1.5, 'abc', null, '', '   ', '\t\n', [], [0], [2], true]) {
    const normBad = normaliseWorkspaceDefaultsPayload({ autonomy_tier: badTierVal });
    assert.strictEqual(normBad.extras.autonomy_tier, undefined, `Invalid autonomy_tier=${String(badTierVal)} must be stripped`);
    const wsBadTier = { ...remStateOk, plan: { ...remStateOk.plan, workspace_defaults: { autonomy_tier: badTierVal } } };
    const okWsBadTier = validateApproveEntryAndTripwire({ developer_confirmation: 'xplan auto-remediate' }, wsBadTier);
    assert.ok(!okWsBadTier.errorResult && okWsBadTier.confirmation === 'sprint', `Invalid autonomy_tier=${String(badTierVal)} must not coerce to tier 0`);
  }
  const tier1Rem = { ...remStateOk, plan: { ...remStateOk.plan, workspace_defaults: { autonomy_tier: 1 } } };
  const badTier1 = validateApproveEntryAndTripwire({ developer_confirmation: 'xplan auto-remediate' }, tier1Rem);
  assert.ok(badTier1.errorResult && badTier1.errorResult.content[0].text.includes('BLOCKED_BY_XPLAN_AUTO_REMEDIATE_SCOPE'), 'autonomy_tier=1 must block xplan auto-remediate');
  const tier2ThreeSteps = { ...remStateOk, plan: { ...remStateOk.plan, workspace_defaults: { autonomy_tier: 2 }, steps: ['S1', 'S2', 'S3'] } };
  const badTier2Steps = validateApproveEntryAndTripwire({ developer_confirmation: 'xplan auto-remediate' }, tier2ThreeSteps);
  assert.ok(badTier2Steps.errorResult && badTier2Steps.errorResult.content[0].text.includes('BLOCKED_BY_XPLAN_AUTO_REMEDIATE_SCOPE'), 'autonomy_tier=2 must reject 3-step xplan auto-remediate');
  const tier3ThreeSteps = { ...remStateOk, plan: { ...remStateOk.plan, workspace_defaults: { autonomy_tier: 3 }, steps: ['S1', 'S2', 'S3'] } };
  const okTier3Steps = validateApproveEntryAndTripwire({ developer_confirmation: 'xplan auto-remediate' }, tier3ThreeSteps);
  assert.ok(!okTier3Steps.errorResult && okTier3Steps.confirmation === 'sprint', 'autonomy_tier=3 must allow 3-step xplan auto-remediate');

  // 4c. quoted_go_quick_fix intent + autonomy_tier & <=3 source-file ceiling
  const { verifyQuickFixOperatorIntent } = require('./pg_telemetry_intent');
  const { tryHandleApproveFastPath } = require('./pg_handler_approve_fastpath');
  const qfTranscript = path.join(tmpWs, 'w2_quoted_go.jsonl');
  fs.writeFileSync(qfTranscript, [
    JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Found a small DEFERRED_P2 issue; shall we fix via quick_fix?' }),
    JSON.stringify({ type: 'USER_INPUT', content: '"go"' })
  ].join('\n') + '\n', 'utf8');
  const qfIntentOk = verifyQuickFixOperatorIntent(qfTranscript, 'Fix P2 typo');
  assert.ok(qfIntentOk.ok && qfIntentOk.matchedIntent === 'quoted_go_quick_fix', `Expected quoted_go_quick_fix, got: ${JSON.stringify(qfIntentOk)}`);
  const qfNoPropTranscript = path.join(tmpWs, 'w2_quoted_go_noprop.jsonl');
  fs.writeFileSync(qfNoPropTranscript, [
    JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'General status note with no proposal.' }),
    JSON.stringify({ type: 'USER_INPUT', content: '"go"' })
  ].join('\n') + '\n', 'utf8');
  assert.strictEqual(verifyQuickFixOperatorIntent(qfNoPropTranscript, 'Fix typo').ok, false, 'Bare quoted go without proposal signal must reject');
  const qfTooMany = tryHandleApproveFastPath(
    { fast_path: 'quick_fix', target_files: ['a.js', 'b.js', 'c.js', 'd.js'], action_summary: 'Fix 4 files' },
    { workspaceRoot: tmpWs, laneId: 'default' },
    {},
    qfTranscript,
    { validateFastPathModelGate: () => ({ ok: true, telemetry: { isNeon: false } }) }
  );
  assert.ok(qfTooMany.handled && qfTooMany.result.isError && qfTooMany.result.content[0].text.includes('BLOCKED_BY_QUICK_FIX_SCOPE'), 'quoted_go_quick_fix must reject >3 source files');
  const origGetDefaults = pgDb.getWorkspaceDefaultsInSqlite;
  try {
    pgDb.getWorkspaceDefaultsInSqlite = () => ({ found: true, defaults: { extras: { autonomy_tier: 1 } } });
    const qfTier1 = tryHandleApproveFastPath(
      { fast_path: 'quick_fix', target_files: ['a.js'], action_summary: 'Fix typo' },
      { workspaceRoot: tmpWs, laneId: 'default' },
      {},
      qfTranscript,
      { validateFastPathModelGate: () => ({ ok: true, telemetry: { isNeon: false } }) }
    );
    assert.ok(qfTier1.handled && qfTier1.result.isError && qfTier1.result.content[0].text.includes('BLOCKED_BY_AUTONOMY_TIER'), 'quoted_go_quick_fix must block autonomy_tier=1');
    for (const badQfTier of ['   ', []]) {
      pgDb.getWorkspaceDefaultsInSqlite = () => ({ found: true, defaults: { extras: { autonomy_tier: badQfTier } } });
      const qfBadTier = tryHandleApproveFastPath(
        { fast_path: 'quick_fix', target_files: ['a.js', 'b.js', 'c.js'], action_summary: 'Fix typo' },
        { workspaceRoot: tmpWs, laneId: 'default', stateFile: path.join(tmpWs, 'w2_qf_bad_state.json') },
        {},
        qfTranscript,
        { validateFastPathModelGate: () => ({ ok: true, telemetry: { isNeon: false } }) }
      );
      assert.ok(!qfBadTier.result || !qfBadTier.result.content[0].text.includes('BLOCKED_BY_AUTONOMY_TIER'), `quoted_go_quick_fix must not coerce ${JSON.stringify(badQfTier)} to tier 0`);
    }
    pgDb.getWorkspaceDefaultsInSqlite = () => ({ found: true, defaults: { extras: { autonomy_tier: 2 } } });
    const qfTier2State = { lane_id: 'default', completed_steps: [] };
    const qfTier2Ok = tryHandleApproveFastPath(
      { fast_path: 'quick_fix', target_files: ['a.js', 'b.js', 'c.js'], action_summary: 'Fix 3 files' },
      { workspaceRoot: tmpWs, laneId: 'default', stateFile: path.join(tmpWs, 'w2_qf_ok_state.json') },
      qfTier2State,
      qfTranscript,
      { validateFastPathModelGate: () => ({ ok: true, telemetry: { isNeon: false } }) }
    );
    assert.ok(qfTier2Ok.handled && (!qfTier2Ok.result || !qfTier2Ok.result.isError), `quoted_go_quick_fix must allow <=3 source files at autonomy_tier=2: ${JSON.stringify(qfTier2Ok)}`);
  } finally {
    pgDb.getWorkspaceDefaultsInSqlite = origGetDefaults;
  }

  // 4d. Conversation-to-lane affinity: plan_path UUID fallback and non-default resume lane bind
  const pgStateMod = require('./pg_state');
  const { resolveWorkspaceStateFile } = require('./pg_state_workspace_paths');
  const affDbPath = path.join(tmpHome, 'w2_affinity.db');
  const affUuid = '11111111-2222-3333-4444-555555555555';
  const affResumeUuid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const affDb = pgDb.openPlansDb(affDbPath);
  try {
    pgDb.bindConversationToLaneInSqlite(affUuid, tmpWs, 'lane-aff', { db: affDb });
    const prevResolver = (argsConv, argsWs) => pgDb.resolveConversationLaneInSqlite(argsConv, argsWs, { db: affDb });
    pgStateMod.registerSqliteLaneResolver(prevResolver);
    const resolvedByPlanPath = resolveWorkspaceStateFile({
      workspace_path: tmpWs,
      plan_path: path.join(tmpWs, 'brain', affUuid, 'plan.md')
    });
    assert.strictEqual(resolvedByPlanPath.laneId, 'lane-aff', `Expected plan_path UUID fallback to resolve lane-aff, got: ${resolvedByPlanPath.laneId}`);
    const { saveSessionHandoffInSqlite, gcStalePendingHandoffsInSqlite } = require('./pg_db_session');
    const { resumeSessionState } = require('./pg_sg_resume');
    const oldEpoch = Date.now() - (10 * 24 * 60 * 60 * 1000);
    saveSessionHandoffInSqlite(tmpWs, { module_name: 'SYNTH_KEEP', timestamp: '' }, { db: affDb, laneId: 'default', status: 'PENDING_RESUMPTION', handoffId: 'hnd-synth-2000', runGc: false, nowMs: 2000 });
    affDb.prepare('UPDATE session_handoffs SET ts_ms = 2000 WHERE handoff_id = ?').run('hnd-synth-2000');
    saveSessionHandoffInSqlite(tmpWs, { module_name: 'OLD_REAL', timestamp: '' }, { db: affDb, laneId: 'lane-gc', status: 'PENDING_RESUMPTION', handoffId: 'hnd-old-real', runGc: false, nowMs: oldEpoch });
    affDb.prepare('UPDATE session_handoffs SET ts_ms = ? WHERE handoff_id = ?').run(oldEpoch, 'hnd-old-real');
    saveSessionHandoffInSqlite(tmpWs, { module_name: 'SUP_PEND', timestamp: '' }, { db: affDb, laneId: 'lane-sup', status: 'PENDING_RESUMPTION', handoffId: 'hnd-sup-pend', runGc: false, nowMs: 1700000000000 });
    affDb.prepare('UPDATE session_handoffs SET ts_ms = ? WHERE handoff_id = ?').run(1700000000000, 'hnd-sup-pend');
    saveSessionHandoffInSqlite(tmpWs, { module_name: 'SUP_DONE', timestamp: '' }, { db: affDb, laneId: 'lane-sup', status: 'CONSUMED', handoffId: 'hnd-sup-done', runGc: false, nowMs: 1700000005000 });
    affDb.prepare('UPDATE session_handoffs SET ts_ms = ? WHERE handoff_id = ?').run(1700000005000, 'hnd-sup-done');
    const gcRes = gcStalePendingHandoffsInSqlite(tmpWs, { db: affDb, nowMs: Date.now() });
    assert.ok(gcRes.ok && gcRes.supersededCount >= 1 && gcRes.expiredCount >= 1, `Expected GC transitions, got: ${JSON.stringify(gcRes)}`);
    const rowStatus = (id) => affDb.prepare('SELECT status FROM session_handoffs WHERE handoff_id = ?').get(id).status;
    assert.strictEqual(rowStatus('hnd-synth-2000'), 'PENDING_RESUMPTION', 'Synthetic ts_ms=2000 row must be preserved by TTL GC');
    assert.strictEqual(rowStatus('hnd-old-real'), 'SUPERSEDED', 'Old real-epoch PENDING_RESUMPTION row must be superseded');
    assert.strictEqual(rowStatus('hnd-sup-pend'), 'SUPERSEDED', 'PENDING_RESUMPTION superseded by newer CONSUMED row must be superseded');
    saveSessionHandoffInSqlite(tmpWs, { module_name: 'RESUME_BIND', parent_conversation_id: 'parent-1' }, { db: affDb, laneId: 'lane-res', status: 'PENDING_RESUMPTION', handoffId: 'hnd-resume-bind', runGc: false });
    resumeSessionState({ workspace_path: tmpWs, lane: 'lane-res', conversation_id: affResumeUuid }, { db: affDb, dbPath: affDbPath });
    const boundLane = pgDb.resolveConversationLaneInSqlite(affResumeUuid, tmpWs, { db: affDb });
    assert.strictEqual(boundLane.laneId, 'lane-res', `Resuming non-default lane must bind resumingId, got: ${JSON.stringify(boundLane)}`);

    // Hash-only saveSessionHandoffInSqlite must not double-hash workspace_hash during GC
    const hashOnlyKey = 'deadbeef12345678';
    saveSessionHandoffInSqlite(null, { workspace_hash: hashOnlyKey, module_name: 'HASH_OLD', timestamp: '' }, { db: affDb, laneId: 'lane-h1', status: 'PENDING_RESUMPTION', handoffId: 'hnd-hash-old', runGc: false, nowMs: oldEpoch });
    affDb.prepare('UPDATE session_handoffs SET ts_ms = ? WHERE handoff_id = ?').run(oldEpoch, 'hnd-hash-old');
    saveSessionHandoffInSqlite(null, { workspace_hash: hashOnlyKey, module_name: 'HASH_NEW', timestamp: '' }, { db: affDb, laneId: 'lane-h2', status: 'PENDING_RESUMPTION', handoffId: 'hnd-hash-new', runGc: true, nowMs: Date.now() });
    assert.strictEqual(rowStatus('hnd-hash-old'), 'SUPERSEDED', 'Hash-only handoff GC must not double-hash workspace_hash');
  } finally {
    pgStateMod.registerSqliteLaneResolver((c, w) => pgDb.resolveConversationLaneInSqlite(c, w));
    pgDb.closePlansDb(affDb, { force: true });
  }

  // 4e. node --check downstream verify exemption in pg_compiler_linter.js
  const { runAnirV4CcplanLinter } = require('./pg_compiler_linter');
  const synAnirWithDownstream = {
    planVersion: '4.1',
    profile: 'helium',
    opMetaList: [{ opId: 'OP_1.1', stepNum: 1, verb: 'EDIT', relFile: 'src/a.js', executed: false, lineSpan: 5, hasAnchor: true, hasReplace: true }],
    stepVerifyCmds: { 1: 'node --check src/a.js', 2: 'node mcps/planning-guard/verify.js' },
    stepAsserts: {},
    stepMachineAsserts: {},
    stepSweeps: {}
  };
  const exemptIssues = runAnirV4CcplanLinter('[ANIR_PLAN | VER: 4.1 | PROFILE: HELIUM]', ['Step 1', 'Step 2'], synAnirWithDownstream, tmpWs, 'helium', { enforcePreflightAudit: true });
  assert.ok(!exemptIssues.some((s) => s.includes('BLOCKED_BY_SYNTAX_ONLY_VERIFY')), `Downstream behavioural verify must exempt Step 1 syntax-only check: ${exemptIssues.join('; ')}`);
  const synAnirNoDownstream = {
    planVersion: '4.1',
    profile: 'helium',
    opMetaList: [{ opId: 'OP_1.1', stepNum: 1, verb: 'EDIT', relFile: 'src/a.js', executed: false, lineSpan: 5, hasAnchor: true, hasReplace: true }],
    stepVerifyCmds: { 1: 'node --check src/a.js' },
    stepAsserts: {},
    stepMachineAsserts: {},
    stepSweeps: {}
  };
  const hardBlockIssues = runAnirV4CcplanLinter('[ANIR_PLAN | VER: 4.1 | PROFILE: HELIUM]', ['Step 1'], synAnirNoDownstream, tmpWs, 'helium', { enforcePreflightAudit: true });
  assert.ok(hardBlockIssues.some((s) => s.includes('BLOCKED_BY_SYNTAX_ONLY_VERIFY')), 'Syntax-only step without downstream behavioural verify must still block');
  const exemptBypassIssues = runAnirV4CcplanLinter('[ANIR_PLAN | VER: 4.1 | PROFILE: HELIUM]\n[TIERED_VERIFY_EXEMPT: true]', ['Step 1'], synAnirNoDownstream, tmpWs, 'helium', { enforcePreflightAudit: true });
  assert.ok(exemptBypassIssues.some((s) => s.includes('BLOCKED_BY_SYNTAX_ONLY_VERIFY')), 'TIERED_VERIFY_EXEMPT must not bypass BLOCKED_BY_SYNTAX_ONLY_VERIFY without downstream behavioural verify');

  // 4f. findReusableAutoVerifyReceipts canonicalises mixed-case/underscore lane IDs
  const { findReusableAutoVerifyReceipts } = require('./pg_step_receipt_lookup');
  const mixKey = path.resolve(tmpWs).toLowerCase().replace(/\\/g, '/');
  const mixStoreKey = `${mixKey}::lane-mix`;
  const mixCmd = 'node tests/sample_mix.js';
  const mixTree = 'tree-mix-1234';
  const mixTs = new Date().toISOString();
  const mixSig = pgStateMod.computeReceiptSignature(mixKey, mixTree, 'VERIFIED_PASS', 0, 1, 0, mixCmd, [], mixTs);
  const recPath = pgStateMod.RECEIPTS_FILE;
  const hadRecFile = recPath && fs.existsSync(recPath);
  const prevRecText = hadRecFile ? fs.readFileSync(recPath, 'utf8') : null;
  try {
    fs.mkdirSync(path.dirname(recPath), { recursive: true });
    const rStore = hadRecFile ? JSON.parse(prevRecText) : {};
    rStore[mixStoreKey] = {
      status: 'VERIFIED_PASS',
      working_tree_hash: mixTree,
      exit_code: 0,
      passed_count: 1,
      failed_count: 0,
      command: mixCmd,
      overrides_used: [],
      timestamp: mixTs,
      receipt_sig: mixSig
    };
    fs.writeFileSync(recPath, JSON.stringify(rStore, null, 2), 'utf8');
    const foundMix = findReusableAutoVerifyReceipts(
      { workspaceRoot: tmpWs, laneId: '  ___Lane-Mix___  ' },
      tmpWs,
      { plan: {} },
      mixCmd,
      mixCmd,
      { acceptedReceiptHashes: new Set([mixTree]), isMockWs: true, currHash: mixTree }
    );
    assert.ok(foundMix && foundMix.reusedDuplicateReceipt && foundMix.reusedDuplicateReceipt.rec.working_tree_hash === mixTree, 'Mixed-case/underscore lane ID must match canonicalised wsKey::lane-mix receipt');
  } finally {
    if (hadRecFile) fs.writeFileSync(recPath, prevRecText, 'utf8');
    else if (recPath && fs.existsSync(recPath)) fs.unlinkSync(recPath);
  }

  // 5. xplan skill template carries smart resume & bounded auto-remediate
  const skills = buildV7SkillsMap();
  assert.ok(skills.xplan.includes('xplan auto-remediate') && skills.xplan.includes('SMART_RESUME'), 'xplan skill missing auto-remediate directives');
}

function checkWave4XplanRemediationFixes(tmpWs) {
  const { lintCompiledPatchSizeAndFormat } = require('./pg_compiler_lint_helpers');
  const { validateApproveEntryAndTripwire } = require('./pg_handler_approve_gates');
  const { runCplanPreflightAndAutoVerify } = require('./pg_cplan_preflight');

  const synOnlyIssues = [];
  lintCompiledPatchSizeAndFormat({
    opMetaList: [{ opId: 'OP_1.1', stepNum: 1, verb: 'EDIT', relFile: 'tests/a.test.js', lineSpan: 10, hasAnchor: true, hasReplace: true }],
    stepProbes: {},
    stepVerifyCmds: { 1: 'node --check mcps/planning-guard/test_wave2_quality_gates.js' }
  }, true, {}, synOnlyIssues, []);
  assert.ok(synOnlyIssues.some((s) => s.includes('BLOCKED_BY_UNGROUNDED_TEST_STEP')), 'node --check must not ground test step');

  const legacyPass3 = {
    stage: 'AWAITING_APPROVAL', workflow_phase: 'CCPLAN_PASSED', completed_steps: [],
    wave_program: { active_wave: 1, waves: [{ wave_num: 1, xplan_pass: 3 }] },
    plan: { executor_profile: 'neon_high', xplan_remediation: true, steps: ['S1'] }
  };
  const badLegacy = validateApproveEntryAndTripwire({ developer_confirmation: 'xplan auto-remediate' }, legacyPass3);
  assert.ok(badLegacy.errorResult && badLegacy.errorResult.content[0].text.includes('BLOCKED_BY_XPLAN_AUTO_REMEDIATE_SCOPE'), 'legacy xplan_pass>=3 must block');

  const synTarget = path.join(tmpWs, 'w4_stale_target.js');
  fs.writeFileSync(synTarget, 'const z = 1;\nmodule.exports = { z };\n', 'utf8');
  const staleMd = [
    '[ANIR_PLAN | VER: 4.1 | PROFILE: NEON_HIGH]',
    `[META: FEATURE := Stale Completed Steps Check | WORKSPACE := ${tmpWs}]`,
    '[BLIND_SPOTS: BS_01 := w4_stale_target.js syntax check must run despite prior completed_steps]',
    '[STEP_1 | MODEL: NEON_HIGH | TITLE: Bad Syntax Patch | FILES: 1]',
    '[OP_1.1: EDIT w4_stale_target.js #L1-L2 | ANCHOR: "const z = 1;" | SPEC: Replace z]',
    'TARGET_START: `const z = 1;`',
    'TARGET_END: `const z = 1;`',
    '<<<' + 'REPLACE',
    'const z = (;',
    'REPLACE' + '>>>',
    '[VERIFY_1: node --check w4_stale_target.js]',
    '[COMPLETE_1: auto_verify: true]'
  ].join('\n');
  const stalePlanPath = path.join(tmpWs, 'w4_stale_plan.md');
  fs.writeFileSync(stalePlanPath, staleMd, 'utf8');
  const pfStale = runCplanPreflightAndAutoVerify({
    args: { auto_ccplan: true, preserve_progress: false, plan_content: staleMd },
    entry: { workspaceRoot: tmpWs, laneId: 'default' },
    state: { completed_steps: [{ step: 1, status: 'COMPLETED' }] },
    steps: ['S1: Bad Syntax Patch'],
    planPath: stalePlanPath,
    diskPlanFile: stalePlanPath,
    planDiskText: staleMd,
    hasDirectIrOps: false,
    normalisedIrOpsInput: [],
    pendingPlanDiskWrite: null,
    inMemoryCompiledMd: staleMd,
    hasSqliteNativeBlueprint: false,
    effectiveWsDefaults: {},
    deps: { collectBlueprintTargetFiles: () => ['w4_stale_target.js'] }
  });
  assert.strictEqual(pfStale.ok, false, 'New cplan with preserve_progress:false must dryRun Step 1 despite stale completed_steps');
  assert.ok(pfStale.errorResult && pfStale.errorResult.content[0].text.includes('BLOCKED_BY_PATCH_SYNTAX_ERROR'), `Expected syntax blocker, got: ${pfStale.errorResult && pfStale.errorResult.content[0].text}`);
}

function checkWave5PolishRegressions(tmpWs) {
  const { isSmallXplanRemediationEligible } = require('./pg_cplan_patch_validate');
  const { applyCompiledPatches } = require('./pg_compiler_patch_apply');

  const remState = { workflow_phase: 'XPLAN_REMEDIATE' };
  const ok3Plus1 = isSmallXplanRemediationEligible(
    { xplan_remediation: true, affected_files: ['a.py', 'b.py', 'c.py', 'tests/test_a.py'] },
    remState, ['S1', 'S2'], null, '', tmpWs
  );
  assert.strictEqual(ok3Plus1, true, '3 source + 1 test file xplan_remediation must stay eligible for NEON_HIGH');

  const bad4Src = isSmallXplanRemediationEligible(
    { xplan_remediation: true, affected_files: ['a.py', 'b.py', 'c.py', 'd.py'] },
    remState, ['S1', 'S2'], null, '', tmpWs
  );
  assert.strictEqual(bad4Src, false, '4 non-test source files must still reject unprompted NEON_HIGH');

  const badInspectSubstr = isSmallXplanRemediationEligible(
    { xplan_remediation: true, affected_files: ['a.py', 'b.py', 'c.py', 'inspect.py'] },
    remState, ['S1', 'S2'], null, '', tmpWs
  );
  assert.strictEqual(badInspectSubstr, false, 'inspect.py must NOT be misclassified as a test file via spec substring');

  const badLatestSubstr = isSmallXplanRemediationEligible(
    { xplan_remediation: true, affected_files: ['a.py', 'b.py', 'c.py', 'latest.js'] },
    remState, ['S1', 'S2'], null, '', tmpWs
  );
  assert.strictEqual(badLatestSubstr, false, 'latest.js must NOT be misclassified as a test file via test substring');

  const pyTarget = path.join(tmpWs, 'w5_py_target.py');
  fs.writeFileSync(pyTarget, 'def ok():\n    return 1\n', 'utf8');
  const badPy = [{ stepNum: 1, opId: 'OP_1.1', relFile: 'w5_py_target.py', targetSlice: 'return 1', replacement: 'return (1 +' }];
  const pyFail = applyCompiledPatches(badPy, tmpWs, null, { dryRun: true });
  assert.strictEqual(pyFail.ok, false, 'Python syntax error must block dryRun');
  assert.ok(String(pyFail.error || '').includes('BLOCKED_BY_PATCH_SYNTAX_ERROR'), `Expected py syntax error, got: ${pyFail.error}`);
  assert.strictEqual(fs.readFileSync(pyTarget, 'utf8'), 'def ok():\n    return 1\n', 'Python dryRun must never touch disk');

  const goodPy = [{ stepNum: 1, opId: 'OP_1.1', relFile: 'w5_py_target.py', targetSlice: 'return 1', replacement: 'return "\u03b1"' }];
  const pyOk = applyCompiledPatches(goodPy, tmpWs, null, { dryRun: true });
  assert.strictEqual(pyOk.ok, true, `Valid UTF-8 Python patch must pass dryRun: ${pyOk.error}`);

  const { validatePatchedBuffersSyntax } = require('./pg_verifier_buffers');
  const pyBuf = { 'w5_py_target.py': 'def ok():\n    return 1\n' };
  const enoent = () => Object.assign(new Error('not found'), { code: 'ENOENT' });

  const pollutedRes = validatePatchedBuffersSyntax(pyBuf, tmpWs, { exec: () => 'Downloading Python...\n[]' });
  assert.strictEqual(pollutedRes.ok, false, 'Polluted stdout banner must fail closed');
  assert.ok(pollutedRes.errors.some((e) => e.includes('BLOCKED_BY_PATCH_SYNTAX_ERROR') && e.includes('python_verifier_error')), `Expected python_verifier_error for polluted stdout: ${pollutedRes.errors.join(';')}`);

  const nzThenEnoent = validatePatchedBuffersSyntax(pyBuf, tmpWs, {
    exec: (bin) => { if (bin === 'python') throw Object.assign(new Error('exit 1'), { status: 1, stderr: 'boom' }); throw enoent(); }
  });
  assert.strictEqual(nzThenEnoent.ok, false, 'Non-zero exit followed by ENOENT must fail closed');
  assert.ok(nzThenEnoent.errors.some((e) => e.includes('BLOCKED_BY_PATCH_SYNTAX_ERROR') && e.includes('python_verifier_error')), `Expected python_verifier_error for non-zero exit: ${nzThenEnoent.errors.join(';')}`);

  const fbOk = validatePatchedBuffersSyntax(pyBuf, tmpWs, {
    exec: (bin) => (bin === 'python' ? 'banner garbage' : '[]')
  });
  assert.strictEqual(fbOk.ok, true, `Fallback valid candidate must pass: ${fbOk.errors.join(';')}`);

  const fbSynErr = validatePatchedBuffersSyntax(pyBuf, tmpWs, {
    exec: (bin) => { if (bin === 'python') throw Object.assign(new Error('fail'), { status: 1 }); return JSON.stringify(['w5_py_target.py:L1: bad']); }
  });
  assert.strictEqual(fbSynErr.ok, false, 'Fallback candidate syntax errors must block');
  assert.ok(fbSynErr.errors.some((e) => e.includes('BLOCKED_BY_PATCH_SYNTAX_ERROR [w5_py_target.py:L1: bad]')), `Unexpected fallback error: ${fbSynErr.errors.join(';')}`);

  const allEnoent = validatePatchedBuffersSyntax(pyBuf, tmpWs, { exec: () => { throw enoent(); } });
  assert.strictEqual(allEnoent.ok, true, `All-ENOENT must preserve graceful skip: ${allEnoent.errors.join(';')}`);
}

function checkAlignFleetApplyScopeFenceAllowance(tmpWs) {
  const { checkStepScopeBoundaryFence } = require('./pg_state_scope_fence');
  const { snapshotWorkspaceCodeStatus } = require('./pg_state_vcs_audit');

  const alignWs = path.join(tmpWs, 'align_apply_scope_ws');
  const managedJs = path.join(alignWs, 'mcps', 'planning-guard', 'pg_state_constants.js');
  const managedDoc = path.join(alignWs, 'docs', 'INDEX.md');
  const unmanagedFile = path.join(alignWs, 'tools', 'custom_app', 'cli.js');
  for (const fp of [managedJs, managedDoc, unmanagedFile]) {
    fs.mkdirSync(path.dirname(fp), { recursive: true });
  }
  fs.writeFileSync(managedJs, "const SERVER_VERSION = '5.4.0';\n", 'utf8');
  fs.writeFileSync(managedDoc, '# Index v7.0.0\n', 'utf8');
  fs.writeFileSync(unmanagedFile, 'console.log(1);\n', 'utf8');

  const startSnap = snapshotWorkspaceCodeStatus(alignWs);

  fs.writeFileSync(managedJs, "const SERVER_VERSION = '7.0.1';\n", 'utf8');
  fs.writeFileSync(managedDoc, '# Index v7.0.1\n', 'utf8');

  const okApply = checkStepScopeBoundaryFence(
    alignWs, 1, startSnap, [], [], {}, null,
    ['node scripts/align_fleet_versions.js --apply --set planning-guard=7.0.1 --refresh-checksums']
  );
  assert.strictEqual(okApply.ok, true, `align_fleet_versions --apply must allow managed fleet targets, offenders: ${okApply.offenders.join(',')}`);

  const blockedCheckOnly = checkStepScopeBoundaryFence(
    alignWs, 1, startSnap, [], [], {}, null,
    ['node scripts/align_fleet_versions.js --check']
  );
  assert.strictEqual(blockedCheckOnly.ok, false, 'align_fleet_versions without --apply must keep managed targets fenced');
  assert.ok(blockedCheckOnly.offenders.some((o) => o.toLowerCase().includes('pg_state_constants.js')), 'Expected pg_state_constants.js offender without --apply');

  const blockedSyntaxOnly = checkStepScopeBoundaryFence(
    alignWs, 1, startSnap, [], [], {}, null,
    ['node --check scripts/align_fleet_versions.js --apply']
  );
  assert.strictEqual(blockedSyntaxOnly.ok, false, 'Syntax-check command must not activate align_fleet_versions --apply allowance');

  fs.writeFileSync(unmanagedFile, 'console.log(2);\n', 'utf8');
  const blockedUnmanaged = checkStepScopeBoundaryFence(
    alignWs, 1, startSnap, [], [], {}, null,
    ['node scripts/align_fleet_versions.js --apply --set planning-guard=7.0.1']
  );
  assert.strictEqual(blockedUnmanaged.ok, false, 'Non-managed files like tools/custom_app/cli.js must stay blocked even with --apply');
  assert.ok(blockedUnmanaged.offenders.some((o) => o.toLowerCase().includes('tools/custom_app/cli.js')), 'Expected tools/custom_app/cli.js offender');
  assert.ok(!blockedUnmanaged.offenders.some((o) => o.toLowerCase().includes('pg_state_constants.js')), 'Managed fleet target must remain allowed');
}

function checkXplanW2PolishRegressions(tmpWs) {
  const serverSrc = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  const serverLines = serverSrc.replace(/\r?\n$/, '').split(/\r?\n/).length;
  assert.ok(serverLines <= 400, `server.js must stay <= 400 lines (got ${serverLines})`);
  assert.ok(serverSrc.includes("rl.once('close'"), "server.js must use compact rl.once('close') stdout-drain handler");
  const { checkUnsafePwshCmd } = require(path.join(__dirname, 'pg_compiler_lint_helpers.js'));
  const diag = checkUnsafePwshCmd('node -e \'console.log("hi")\'');
  assert.ok(typeof diag === 'string' && diag.includes('node -e/--eval; PowerShell 5.1 strips them'), `Expected clean grammar diagnostic, got: ${diag}`);
  assert.ok(!diag.includes('with ('), `Diagnostic must not contain broken "with (" grammar, got: ${diag}`);

  const receiptLookupSrc = fs.readFileSync(path.join(__dirname, 'pg_step_receipt_lookup.js'), 'utf8');
  assert.ok(receiptLookupSrc.includes('loadLocalForbiddenPublicPatterns'), 'pg_step_receipt_lookup.js must dynamically load local forbidden public patterns');
  const hardcodedScriptRegexes = receiptLookupSrc.match(/\/\^scripts\\\/(?:\\.|[^/\r\n])+\/[a-z]*/g) || [];
  assert.deepStrictEqual(
    hardcodedScriptRegexes,
    ['/^scripts\\/verify_private\\.js$/i'],
    `pg_step_receipt_lookup.js must not hardcode local script exemptions beyond verify_private.js (got: ${hardcodedScriptRegexes.join(', ')})`
  );

  const { runAutoVerifyFirewallAndDiffAudit } = require(path.join(__dirname, 'pg_step_receipt_lookup.js'));
  const fwWs = path.join(tmpWs, 'fw_dynamic_patterns_ws');
  fs.mkdirSync(path.join(fwWs, 'tests', 'lib'), { recursive: true });
  fs.mkdirSync(path.join(fwWs, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(fwWs, 'docs'), { recursive: true });
  fs.writeFileSync(
    path.join(fwWs, 'tests', 'lib', 'private_asset_firewall.js'),
    "module.exports = { scanPayload(p) { const h = []; for (const [f, t] of Object.entries(p || {})) { if (String(t).includes('SYNTHETIC_LEAK_MARKER')) h.push({ file: f, label: 'synthetic', match: 'SYNTHETIC_LEAK_MARKER' }); } return h; } };\n",
    'utf8'
  );
  fs.writeFileSync(
    path.join(fwWs, 'tests', 'sync_public_repo.js'),
    'module.exports = { FORBIDDEN_PUBLIC_PATH_PATTERNS: [/^scripts\\/local_only_helper\\.py$/i, /^docs\\//i] };\n',
    'utf8'
  );
  fs.writeFileSync(path.join(fwWs, 'scripts', 'local_only_helper.py'), '# SYNTHETIC_LEAK_MARKER\n', 'utf8');
  fs.writeFileSync(path.join(fwWs, 'scripts', 'public_helper.js'), '// SYNTHETIC_LEAK_MARKER\n', 'utf8');
  fs.writeFileSync(path.join(fwWs, 'docs', 'GitHub_Profile_README.md'), 'SYNTHETIC_LEAK_MARKER\n', 'utf8');

  const fwEntry = { workspaceRoot: fwWs, laneId: 'default' };
  const fwCtx = { isMockWs: true, sharedVcsStatus: '', isSiblingLeasedPath: () => false };
  const exemptRes = runAutoVerifyFirewallAndDiffAudit(fwEntry, 1, ['scripts/local_only_helper.py'], fwWs, fwCtx);
  assert.strictEqual(exemptRes.block, null, 'Dynamic FORBIDDEN_PUBLIC_PATH_PATTERNS entry must exempt private local script');

  const publicLeakRes = runAutoVerifyFirewallAndDiffAudit(fwEntry, 1, ['scripts/public_helper.js'], fwWs, fwCtx);
  assert.ok(publicLeakRes.block && publicLeakRes.block.isError, 'Public script leak must still be blocked by firewall');
  assert.ok(publicLeakRes.block.content[0].text.includes('BLOCKED_BY_PRIVATE_ASSET_FIREWALL'), 'Expected BLOCKED_BY_PRIVATE_ASSET_FIREWALL for public script');

  const publicDocLeakRes = runAutoVerifyFirewallAndDiffAudit(fwEntry, 1, ['docs/GitHub_Profile_README.md'], fwWs, fwCtx);
  assert.ok(publicDocLeakRes.block && publicDocLeakRes.block.isError, 'Public profile doc leak must remain blocked even when FORBIDDEN_PUBLIC_PATH_PATTERNS contains /^docs\\//i');
}

function checkWave3AnchorAndSg2(tmpWs) {
  const { handleGetStep } = require(path.join(__dirname, 'pg_handler_step_fail.js'));
  const { evaluateSessionMetrics, formatHealthOutput } = require(path.join(__dirname, 'pg_sg_health_core.js'));

  const gsWs = path.join(tmpWs, 'w3_get_step_ws');
  fs.mkdirSync(gsWs, { recursive: true });
  const sampleLines = [];
  for (let i = 1; i <= 25; i++) {
    sampleLines.push(i === 10 ? 'function targetAnchorFn(x) {' : `const line_${i} = ${i};`);
  }
  fs.writeFileSync(path.join(gsWs, 'mod.js'), sampleLines.join('\n') + '\n', 'utf8');
  const gsEntry = { workspaceRoot: gsWs, laneId: 'default' };
  const gsState = {
    next_step: 1,
    plan_nonce: 'w3nonce123',
    plan: {
      plan_nonce: 'w3nonce123',
      executor_profile: 'helium',
      steps: [{ step_num: 1, title: 'Edit mod', status: 'PENDING' }],
      anir_ops_by_step: { 1: ['[ANCHOR: mod.js | "function targetAnchorFn(x) {"]'] }
    }
  };
  const gsDefault = handleGetStep({ step_number: 1 }, gsEntry, gsState);
  const gsDefaultText = gsDefault.content[0].text;
  assert.ok(Buffer.byteLength(gsDefaultText, 'utf8') < 1024, `Default get_step must stay <1024B (got ${Buffer.byteLength(gsDefaultText, 'utf8')})`);
  assert.ok(gsDefaultText.includes('[ANCHOR_WINDOW:'), 'Default get_step must emit [ANCHOR_WINDOW:]');
  assert.ok(!gsDefaultText.includes('[TARGET_SLICE:'), 'Default get_step must omit [TARGET_SLICE:]');
  assert.ok(gsDefaultText.includes('function targetAnchorFn(x) {'), 'Anchor window must include anchor line');
  assert.ok(!handleGetStep({ step_number: 1, include_anchors: false }, gsEntry, gsState).content[0].text.includes('[ANCHOR_WINDOW:'), 'include_anchors:false must suppress anchor window');
  assert.ok(handleGetStep({ step_number: 1, include_anchors: true }, gsEntry, gsState).content[0].text.includes('[ANCHOR_WINDOW:'), 'include_anchors:true must emit [ANCHOR_WINDOW:]');
  assert.ok(handleGetStep({ step_number: 1, include_slices: true }, gsEntry, gsState).content[0].text.includes('[TARGET_SLICE:'), 'include_slices:true must preserve full [TARGET_SLICE:]');

  const sgMetrics = evaluateSessionMetrics({
    modelInfo: { tierCode: 'HE4H', rawLabel: 'Gemini Helium (High)', source: 'test' },
    userTurns: 4, linesCount: 20, effectiveBytes: 130000, latestPromptTokens: 121000,
    totalInputTokens: 40000, totalCacheReadTokens: 80000, totalOutputTokens: 5000
  });
  assert.strictEqual(sgMetrics.cumulativeTokens, 125000);
  assert.strictEqual(sgMetrics.detourCostGuard, true);
  assert.ok(sgMetrics.sg2.includes('|BURN:125K'), `Expected |BURN:125K in ${sgMetrics.sg2}`);
  assert.ok(sgMetrics.sg2.includes('|DETOUR:120KB'), `Expected |DETOUR:120KB in ${sgMetrics.sg2}`);
  assert.ok(formatHealthOutput(sgMetrics, { format: 'anir' }).includes('[SG2_DETOUR_GUARD:'), 'Expected [SG2_DETOUR_GUARD:] in ANIR health output');
  const advMetrics = evaluateSessionMetrics({
    modelInfo: { tierCode: 'HE4H', rawLabel: 'Gemini Helium (High)', source: 'test' },
    userTurns: 4, effectiveBytes: 130000, latestPromptTokens: 121000
  }, { advisory: true });
  assert.strictEqual(advMetrics.detourCostGuard, false, 'Advisory desk mode must suppress detourCostGuard');
  return gsWs;
}

function checkWave3AutonomyFeatures(tmpWs) {
  const gsWs = checkWave3AnchorAndSg2(tmpWs);
  const pgDb = require(path.join(__dirname, 'pg_db.js'));
  const { buildTier1GroundingHooksBanner } = require(path.join(__dirname, 'pg_cplan_response.js'));

  assert.strictEqual(typeof pgDb.buildFleetLockMap, 'function', 'pg_db.js must re-export buildFleetLockMap');
  const lockCollision = pgDb.buildFleetLockMap(gsWs, 'lane_a', {
    lanes: [
      { lane_id: 'lane_a', stage: 'STAGE_2_EXECUTION', leased_files: ['src/shared.js', 'src/a.js'] },
      { lane_id: 'lane_b', stage: 'STAGE_2_EXECUTION', leased_files: ['src/shared.js', 'src/b.js'] }
    ]
  });
  assert.strictEqual(lockCollision.ok, false);
  assert.strictEqual(lockCollision.hasCollisions, true);
  assert.strictEqual(lockCollision.collisionCount, 1);
  assert.ok(lockCollision.anirBanner.includes('[FLEET_LOCK_MAP | LANES=2 | FILES=3 | COLLISIONS=1'), `Unexpected banner: ${lockCollision.anirBanner}`);

  const lockClean = pgDb.buildFleetLockMap(gsWs, 'lane_a', {
    lanes: [
      { lane_id: 'lane_a', stage: 'STAGE_2_EXECUTION', leased_files: ['src/a.js'] },
      { lane_id: 'lane_b', stage: 'STAGE_2_EXECUTION', leased_files: ['src/b.js'] }
    ]
  });
  assert.strictEqual(lockClean.ok, true);
  assert.strictEqual(lockClean.collisionCount, 0);
  assert.ok(lockClean.anirBanner.includes('COLLISIONS=0'), `Unexpected clean banner: ${lockClean.anirBanner}`);

  const lockSingle = pgDb.buildFleetLockMap(gsWs, 'lane_a', {
    lanes: [{ lane_id: 'lane_a', stage: 'STAGE_2_EXECUTION', leased_files: ['src/a.js'] }]
  });
  assert.strictEqual(lockSingle.anirBanner, '', 'Single lane without collisions must emit empty banner');

  const t1Banner = buildTier1GroundingHooksBanner({ autonomy_tier: 1 }, ['db/migration_01.sql', 'Pages/Dashboard.aspx'], {});
  assert.ok(t1Banner.includes('[AUTONOMY_TIER: 1 | GUARDED_APPROVAL]'), `Missing autonomy tier tag: ${t1Banner}`);
  assert.ok(t1Banner.includes('[TIER1_SCHEMA_HOOK:'), `Missing SQL schema hook: ${t1Banner}`);
  assert.ok(t1Banner.includes('[TIER1_UI_HOOK:'), `Missing WebForms/UI hook: ${t1Banner}`);

  const t0Banner = buildTier1GroundingHooksBanner({ autonomyTier: '0' }, ['src/plain.js'], {});
  assert.ok(t0Banner.includes('[AUTONOMY_TIER: 0 | GUARDED_APPROVAL]'), 'autonomyTier="0" must emit guarded approval');
  assert.ok(!t0Banner.includes('[TIER1_SCHEMA_HOOK:'), 'Plain JS target must not emit schema hook');
  assert.ok(!t0Banner.includes('[TIER1_UI_HOOK:'), 'Plain JS target must not emit UI hook');

  assert.strictEqual(buildTier1GroundingHooksBanner({ autonomy_tier: 2 }, ['db/migration_01.sql', 'Pages/Dashboard.aspx'], {}), '', 'Tier-2 must stay silent');
  assert.strictEqual(buildTier1GroundingHooksBanner({}, ['db/migration_01.sql'], {}), '', 'Missing autonomy_tier must stay silent');
  assert.strictEqual(buildTier1GroundingHooksBanner({ autonomy_tier: -1 }, ['db/migration_01.sql', 'Pages/Dashboard.aspx'], {}), '', 'Negative numeric autonomy_tier must stay silent');
  assert.strictEqual(buildTier1GroundingHooksBanner({ autonomyTier: '-1' }, ['db/migration_01.sql', 'Pages/Dashboard.aspx'], {}), '', 'Negative string autonomyTier must stay silent');
}

function checkBlindOverwriteGuardTests(tmpWs, tmpHome) {
  const pgDb = require('./pg_db');
  const { evaluateToolCall } = require('./planning_guard_stage1_hook');
  const tmpDb = path.join(tmpWs, 'blind_overwrite_plans.db');
  const realWs = __dirname;
  const existingEditFile = path.join(realWs, 'planning_guard_stage1_hook.js');
  const existingWriteFile = path.join(realWs, 'test_wave2_quality_gates.js');
  const existingFullRewriteFile = path.join(realWs, 'pg_db.js');
  const existingUnlistedFile = path.join(realWs, 'pg_db_core.js');
  const newFile = path.join(realWs, '__nonexistent_blind_overwrite_probe__.js');
  const brainFile = path.join(tmpHome, '.gemini', 'antigravity', 'brain', 'conv-1', 'plan.md');
  const fakeTmpDir = path.join(tmpWs, '__fake_tmp__');
  const tmpFile = path.join(fakeTmpDir, 'scratch_overwrite.txt');
  fs.mkdirSync(path.dirname(brainFile), { recursive: true });
  fs.mkdirSync(fakeTmpDir, { recursive: true });
  fs.writeFileSync(brainFile, '# existing brain\n', 'utf8');
  fs.writeFileSync(tmpFile, 'existing tmp\n', 'utf8');

  const db = pgDb.openPlansDb(tmpDb);
  const now = new Date().toISOString();
  const wsHash = pgDb.computeWorkspaceHash(realWs);
  pgDb.saveWorkspaceStateToSqlite(realWs, { stage: 'STAGE_2_EXECUTION', workflow_phase: 'EXECUTING', plan: null }, { dbPath: tmpDb });
  db.prepare('INSERT INTO programs (program_id, workspace_hash, workspace_root, feature, workflow_phase, active_wave, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('prog-bo', wsHash, realWs, 'BLIND_OW', 'EXECUTING', 1, now, now);
  db.prepare('INSERT INTO waves (wave_id, program_id, wave_num, label, status, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run('wave-bo-1', 'prog-bo', 1, 'W1', 'ACTIVE', now);
  db.prepare('INSERT INTO steps (step_id, wave_id, program_id, step_num, title, status) VALUES (?, ?, ?, ?, ?, ?)').run('step-bo-1', 'wave-bo-1', 'prog-bo', 1, 'S1', 'IN_PROGRESS');
  const insOp = db.prepare('INSERT INTO ops (op_id, step_id, program_id, op_code, verb, target_file, spec_text, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  insOp.run('op-bo-1', 'step-bo-1', 'prog-bo', 'OP_1.1', 'EDIT', 'planning_guard_stage1_hook.js', 'surgical update', 'PENDING');
  insOp.run('op-bo-2', 'step-bo-1', 'prog-bo', 'OP_1.2', 'WRITE', 'test_wave2_quality_gates.js', 'explicit write', 'PENDING');
  insOp.run('op-bo-3', 'step-bo-1', 'prog-bo', 'OP_1.3', 'EDIT', 'pg_db.js', 'FULL_REWRITE justified', 'PENDING');

  const opts = { userHome: tmpHome, plansDbPath: tmpDb, tmpDir: fakeTmpDir };
  const callWrite = (p, extra) => evaluateToolCall({ cwd: realWs, toolCall: { name: 'write_file', args: { Path: p, Overwrite: true, ...(extra || {}) } } }, opts);

  const rEditDeny = callWrite(existingEditFile);
  assert.ok(rEditDeny.decision === 'deny' && rEditDeny.reason.includes('BLOCKED_BY_BLIND_OVERWRITE_GUARD'), `Expected deny for existing EDIT file, got: ${JSON.stringify(rEditDeny)}`);
  const rUnlistedDeny = callWrite(existingUnlistedFile);
  assert.ok(rUnlistedDeny.decision === 'deny' && rUnlistedDeny.reason.includes('BLOCKED_BY_BLIND_OVERWRITE_GUARD'), `Expected deny for existing unlisted file, got: ${JSON.stringify(rUnlistedDeny)}`);
  assert.strictEqual(callWrite(existingWriteFile).decision, 'allow', 'verb=WRITE op must allow write_file(Overwrite:true)');
  assert.strictEqual(callWrite(existingFullRewriteFile).decision, 'allow', 'FULL_REWRITE in spec_text must allow write_file(Overwrite:true)');
  assert.strictEqual(callWrite(newFile).decision, 'allow', 'New non-existent file must remain allowed');
  assert.strictEqual(callWrite(existingEditFile, { Append: true }).decision, 'allow', 'Append=true must remain allowed');
  assert.strictEqual(callWrite(brainFile).decision, 'allow', 'brain/ path must remain allowed');
  assert.strictEqual(callWrite(tmpFile).decision, 'allow', 'os.tmpdir() path must remain allowed');

  const prevAllow = process.env.PLANNING_GUARD_ALLOW_BLIND_OVERWRITE;
  try {
    process.env.PLANNING_GUARD_ALLOW_BLIND_OVERWRITE = '1';
    assert.strictEqual(callWrite(existingEditFile).decision, 'allow', 'PLANNING_GUARD_ALLOW_BLIND_OVERWRITE=1 must allow');
  } finally {
    if (prevAllow === undefined) delete process.env.PLANNING_GUARD_ALLOW_BLIND_OVERWRITE;
    else process.env.PLANNING_GUARD_ALLOW_BLIND_OVERWRITE = prevAllow;
  }

  pgDb.saveWorkspaceStateToSqlite(realWs, { stage: 'STAGE_1_DISCUSSION', workflow_phase: 'DISCUSSION', plan: null }, { dbPath: tmpDb });
  const rStage1 = callWrite(existingWriteFile);
  assert.ok(rStage1.decision === 'deny' && rStage1.reason.includes('BLOCKED_BY_STAGE1_LOCK'), `STAGE_1_LOCK must be preserved, got: ${JSON.stringify(rStage1)}`);

  // Historical COMPLETED ops and XPLAN_PASSED/COMPLETED/ARCHIVED programs must NOT authorise blind overwrite
  const tmpHistDb = path.join(tmpWs, 'blind_overwrite_hist.db');
  const { DatabaseSync } = require('node:sqlite');
  const histDb = new DatabaseSync(tmpHistDb);
  try {
    histDb.exec('CREATE TABLE workspace_state (workspace_root TEXT, workspace_hash TEXT, lane TEXT, stage TEXT);');
    histDb.exec('CREATE TABLE programs (program_id TEXT PRIMARY KEY, workspace_hash TEXT, workspace_root TEXT, workflow_phase TEXT);');
    histDb.exec('CREATE TABLE ops (op_id TEXT PRIMARY KEY, program_id TEXT, verb TEXT, target_file TEXT, spec_text TEXT, status TEXT);');
    histDb.prepare('INSERT INTO workspace_state (workspace_root, workspace_hash, lane, stage) VALUES (?, ?, ?, ?)').run(realWs, wsHash, 'default', 'STAGE_2_EXECUTION');
    histDb.prepare('INSERT INTO programs (program_id, workspace_hash, workspace_root, workflow_phase) VALUES (?, ?, ?, ?)').run('p-active', wsHash, realWs, 'EXECUTING');
    histDb.prepare('INSERT INTO programs (program_id, workspace_hash, workspace_root, workflow_phase) VALUES (?, ?, ?, ?)').run('p-done', wsHash, realWs, 'COMPLETED');
    histDb.prepare('INSERT INTO programs (program_id, workspace_hash, workspace_root, workflow_phase) VALUES (?, ?, ?, ?)').run('p-arch', wsHash, realWs, 'ARCHIVED');
    histDb.prepare('INSERT INTO programs (program_id, workspace_hash, workspace_root, workflow_phase) VALUES (?, ?, ?, ?)').run('p-xpass', wsHash, realWs, 'XPLAN_PASSED');
    histDb.prepare('INSERT INTO programs (program_id, workspace_hash, workspace_root, workflow_phase) VALUES (?, ?, ?, ?)').run('p-sibling', `${wsHash}--sibling-lane`, realWs, 'EXECUTING');
    const insH = histDb.prepare('INSERT INTO ops (op_id, program_id, verb, target_file, spec_text, status) VALUES (?, ?, ?, ?, ?, ?)');
    insH.run('oh-done', 'p-active', 'WRITE', 'planning_guard_stage1_hook.js', 'done write', 'DONE');
    insH.run('oh-sib', 'p-sibling', 'WRITE', 'planning_guard_stage1_hook.js', 'sibling lane pending write', 'PENDING');
    insH.run('oh-comp', 'p-done', 'WRITE', 'pg_db.js', 'completed prog write', 'PENDING');
    insH.run('oh-arch', 'p-arch', 'WRITE', 'pg_db_core.js', 'archived prog write', 'PENDING');
    insH.run('oh-xp', 'p-xpass', 'EDIT', 'test_wave2_quality_gates.js', 'FULL_REWRITE old', 'PENDING');
  } finally {
    histDb.close();
  }
  const histOpts = { userHome: tmpHome, plansDbPath: tmpHistDb, tmpDir: fakeTmpDir };
  const callHist = (p) => evaluateToolCall({ cwd: realWs, toolCall: { name: 'write_file', args: { Path: p, Overwrite: true } } }, histOpts);
  for (const [label, target] of [
    ['DONE op', existingEditFile],
    ['COMPLETED program', existingFullRewriteFile],
    ['ARCHIVED program', existingUnlistedFile],
    ['XPLAN_PASSED program', existingWriteFile]
  ]) {
    const r = callHist(target);
    assert.ok(r.decision === 'deny' && r.reason.includes('BLOCKED_BY_BLIND_OVERWRITE_GUARD'), `${label} must NOT authorise blind overwrite, got: ${JSON.stringify(r)}`);
  }
}

function runWave2QualityGatesChecks() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pg_w2_gates_'));
  const tmpWs = path.join(tmpRoot, 'ws');
  const tmpHome = path.join(tmpRoot, 'home');
  fs.mkdirSync(tmpWs, { recursive: true });
  fs.mkdirSync(tmpHome, { recursive: true });
  try {
    checkEnvPathExpansion(tmpWs, tmpHome);
    checkChecksumsAndTelegraphicSpecs();
    checkWaveProgramDeployIsolation(tmpWs);
    checkDiskPlanPreservation(tmpWs);
    checkWaveStatusSyncAndCompanionScope(tmpWs);
    checkShiftLeftModularity();
    checkXplanWave2RemediationRegressions(tmpWs, tmpHome);
    checkV7LiveHardeningRegressions(tmpWs, tmpHome);
    checkWave2TokenHeadroomRegressions(tmpWs);
    checkWorkflowFrictionOptimisations(tmpWs, tmpHome);
    checkWave3SprintFrictionRegressions(tmpWs, tmpHome);
    checkWave4FrictionKillerRegressions(tmpWs, tmpHome);
    checkWave4XplanRemediationFixes(tmpWs);
    checkWave5PolishRegressions(tmpWs);
    checkAlignFleetApplyScopeFenceAllowance(tmpWs);
    checkXplanW2PolishRegressions(tmpWs);
    checkWave3AutonomyFeatures(tmpWs);
    checkBlindOverwriteGuardTests(tmpWs, tmpHome);
    return { ok: true };
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (rmErr) { void rmErr; }
  }
}

module.exports = { runWave2QualityGatesChecks };
if (require.main === module) {
  runWave2QualityGatesChecks();
  console.log('[OK] test_wave2_quality_gates PASSED.');
}
