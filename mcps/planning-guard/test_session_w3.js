'use strict';

/**
 * planning-guard v7.0.1 - Wave 3-5 Isolated-HOME Verification Suite (test_session_w3.js)
 * Tests: 14->9 tool fusion, 23 handlers, 5 exports, --profile=session stdio (3 tools, 1 eager<=650B),
 *        planning_session/cockpit/7 aliases, V3 [SG2] vs STAGE_1_DISCUSSION, V1 auto-handoffs+resume,
 *        V4 migration+skills+comm<=3400c+hook skip, W3-W5 remediation contracts.
 * Author: Tom Zafred (Biomed Systems Limited)
 * Pure 7-bit ASCII, LF line endings, no BOM, zero empty catches.
 */

const assert = require('node:assert');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PG_DIR = __dirname;
const SERVER_PATH = path.join(PG_DIR, 'server.js');

function checkSchemaAndExportContracts(srv, pgTools, pgHandlers) {
  const expectedExports = ['PUBLIC_API_EXPORTS', 'RUNTIME_MODULE_FILES', 'SERVER_VERSION', 'TOOLS', 'handleToolCall'];
  assert.deepStrictEqual([...srv.PUBLIC_API_EXPORTS].sort(), expectedExports, 'Frozen 5 PUBLIC_API_EXPORTS must remain unchanged');
  assert.deepStrictEqual(Object.keys(srv).sort(), [...srv.PUBLIC_API_EXPORTS].sort(), 'server.js exports must match PUBLIC_API_EXPORTS');
  assert.strictEqual(srv.TOOLS.length, 9, `Expected 9 TOOLS, got ${srv.TOOLS.length}`);
  const eager = srv.TOOLS.filter((t) => t && t._meta && t._meta['antigravity/alwaysLoad'] === true);
  assert.strictEqual(eager.length, 4, `Expected 4 eager tools, got ${eager.length}`);
  assert.strictEqual(srv.TOOLS.length - eager.length, 5, 'Expected 5 lazy tools');
  const eagerBytes = eager.reduce((sum, t) => sum + Buffer.byteLength(JSON.stringify(t), 'utf8'), 0);
  assert.ok(eagerBytes <= 5500, `4 eager tools exceed 5500B: ${eagerBytes}B`);
  const cplanBytes = Buffer.byteLength(JSON.stringify(eager.find((t) => t.name === 'planning_cplan')), 'utf8');
  assert.ok(cplanBytes <= 1800, `planning_cplan exceeds 1800B: ${cplanBytes}B`);
  assert.strictEqual(pgTools.SESSION_PROFILE_TOOLS.length, 3, 'SESSION_PROFILE_TOOLS must have 3 tools');
  const sessEager = pgTools.SESSION_PROFILE_TOOLS.filter((t) => t && t._meta && t._meta['antigravity/alwaysLoad'] === true);
  assert.strictEqual(sessEager.length, 1, 'SESSION_PROFILE_TOOLS must have exactly 1 eager tool');
  const sessEagerBytes = Buffer.byteLength(JSON.stringify(sessEager[0]), 'utf8');
  assert.ok(sessEagerBytes <= 650, `SESSION_HEALTH_TOOL exceeds 650B: ${sessEagerBytes}B`);
  assert.strictEqual(pgTools.resolvePlanningProfile(['--profile=session'], {}), 'session', 'resolvePlanningProfile arg check');
  assert.strictEqual(pgTools.resolvePlanningProfile(['--profile', 'session'], {}), 'session', 'resolvePlanningProfile split arg check');
  assert.strictEqual(pgTools.resolvePlanningProfile([], { AGY_PLANNING_PROFILE: 'session' }), 'session', 'resolvePlanningProfile env check');
  assert.strictEqual(pgTools.resolvePlanningProfile([], {}), 'full', 'resolvePlanningProfile default must be full');
  assert.strictEqual(Object.keys(pgHandlers.TOOL_HANDLERS).length, 23, `Expected 23 TOOL_HANDLERS, got ${Object.keys(pgHandlers.TOOL_HANDLERS).length}`);
  assert.strictEqual(Object.keys(pgHandlers.COMPAT_TOOL_ALIASES).length, 14, 'Expected 14 COMPAT_TOOL_ALIASES (7 planning + 7 session)');
  return { eagerBytes, cplanBytes, sessEagerBytes };
}

function checkStdioSessionProfile(tmpHome, tmpDb, tmpWs) {
  const reqs = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'planning_get_status', arguments: { workspace_path: tmpWs } } }
  ].map((r) => JSON.stringify(r)).join('\n') + '\n';
  const proc = cp.spawnSync(process.execPath, [SERVER_PATH, '--profile=session'], {
    input: reqs, encoding: 'utf8', timeout: 15000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
    env: { ...process.env, USERPROFILE: tmpHome, HOME: tmpHome, PLANNING_GUARD_PLANS_DB: tmpDb, AGY_SKIP_MCP_REFRESH: '1' }
  });
  assert.strictEqual(proc.status, 0, `stdio --profile=session exit ${proc.status}: ${proc.stderr}`);
  const messages = String(proc.stdout || '').split(/\r?\n/).filter((l) => l.trim().startsWith('{')).map((l) => JSON.parse(l));
  const listMsg = messages.find((m) => m.id === 2);
  assert.ok(listMsg && listMsg.result && Array.isArray(listMsg.result.tools), 'tools/list response required');
  const tools = listMsg.result.tools;
  assert.strictEqual(tools.length, 3, `--profile=session stdio must expose 3 tools, got ${tools.length}`);
  assert.deepStrictEqual(tools.map((t) => t.name), ['planning_get_status', 'planning_session', 'planning_cockpit']);
  const eager = tools.filter((t) => t && t._meta && t._meta['antigravity/alwaysLoad'] === true);
  assert.strictEqual(eager.length, 1, '--profile=session must have 1 eager tool');
  assert.ok(Buffer.byteLength(JSON.stringify(eager[0]), 'utf8') <= 650, 'stdio SESSION_HEALTH_TOOL <= 650B');
  const callMsg = messages.find((m) => m.id === 3);
  assert.ok(callMsg && callMsg.result && !callMsg.result.isError && callMsg.result.content[0].text.includes('[SG2|'), `stdio --profile=session bare planning_get_status must emit [SG2|]: ${JSON.stringify(callMsg)}`);
}

function checkSessionCockpitAndAliases(srv, tmpWs) {
  const expRes = srv.handleToolCall('planning_session', { action: 'export', conversation_id: 'w3-parent-conv', workspace_path: tmpWs, module_name: 'W3_TEST_EXPORT', completed_milestones: ['S1_DONE'], pending_tasks: ['Run W3 verification'], format: 'anir', force: true });
  assert.ok(!expRes.isError && expRes.content[0].text.includes('W3_TEST_EXPORT'), `planning_session export failed: ${expRes.content[0].text}`);
  const resRes = srv.handleToolCall('planning_session', { action: 'resume', workspace_path: tmpWs, resuming_conversation_id: 'w3-child-conv', format: 'anir' });
  assert.ok(!resRes.isError && resRes.content[0].text.includes('W3_TEST_EXPORT'), `planning_session resume failed: ${resRes.content[0].text}`);
  const linRes = srv.handleToolCall('planning_session', { action: 'lineage', workspace_path: tmpWs });
  assert.ok(!linRes.isError && linRes.content[0].text.includes('LINEAGE'), `planning_session lineage failed: ${linRes.content[0].text}`);
  const reaRes = srv.handleToolCall('planning_session', { action: 'reanchor', workspace_path: tmpWs, conversation_id: 'w3-child-conv', checkpoint_step: 4 });
  assert.ok(!reaRes.isError && reaRes.content[0].text.includes('REANCHOR_STATUS: SUCCESS'), `planning_session reanchor failed: ${reaRes.content[0].text}`);
  assert.strictEqual(srv.handleToolCall('planning_session', { action: 'bogus', workspace_path: tmpWs }).isError, true, 'Invalid planning_session action must set isError');
  const openRes = srv.handleToolCall('planning_cockpit', { action: 'open', workspace_path: tmpWs });
  assert.ok(!openRes.isError && openRes.structuredContent && openRes.structuredContent.revision, 'planning_cockpit open must return structuredContent');
  const refRes = srv.handleToolCall('planning_cockpit', { action: 'refresh', workspace_path: tmpWs });
  assert.ok(!refRes.isError && refRes.structuredContent && refRes.structuredContent.revision, 'planning_cockpit refresh must return structuredContent');
  const aliases = [
    ['session_get_health', { workspace_path: tmpWs, health_only: true }, '[SG2|'],
    ['session_export_state', { conversation_id: 'w3-alias-p', workspace_path: tmpWs, module_name: 'ALIAS_MOD', completed_milestones: ['M1'], pending_tasks: ['T1'], force: true }, 'ALIAS_MOD'],
    ['session_resume_state', { workspace_path: tmpWs, resuming_conversation_id: 'w3-alias-c' }, 'ALIAS_MOD'],
    ['session_inspect_lineage', { workspace_path: tmpWs }, 'LINEAGE'],
    ['session_reanchor_constraints', { workspace_path: tmpWs, conversation_id: 'w3-alias-c', checkpoint_step: 6 }, 'REANCHOR_STATUS: SUCCESS'],
    ['session_open_cockpit', { workspace_path: tmpWs }, 'Session Cockpit opened'],
    ['session_refresh_cockpit', { workspace_path: tmpWs }, 'Session Cockpit refreshed']
  ];
  for (const [toolName, args, expected] of aliases) {
    const r = srv.handleToolCall(toolName, args);
    assert.ok(r && !r.isError && r.content[0].text.includes(expected), `Alias ${toolName} failed: ${r && r.content[0] && r.content[0].text}`);
  }
}

function checkV3CleanStatusRouting(srv, tmpWs) {
  const bare = srv.handleToolCall('planning_get_status', { workspace_path: tmpWs });
  assert.ok(!bare.isError && bare.content[0].text.includes('STAGE_1_DISCUSSION'), `Bare status must preserve STAGE_1_DISCUSSION: ${bare.content[0].text}`);
  const hOnly = srv.handleToolCall('planning_get_status', { workspace_path: tmpWs, health_only: true });
  assert.ok(!hOnly.isError && hOnly.content[0].text.includes('[SG2|'), `health_only must emit [SG2|]: ${hOnly.content[0].text}`);
  const adv = srv.handleToolCall('planning_get_status', { workspace_path: tmpWs, desk_mode: 'advisory' });
  assert.ok(!adv.isError && adv.content[0].text.includes('[SG2|'), `advisory must emit [SG2|]: ${adv.content[0].text}`);
  const cmp = srv.handleToolCall('planning_get_status', { workspace_path: tmpWs, compact: true });
  assert.ok(!cmp.isError && cmp.content[0].text.includes('[SG2|'), `compact with no active plan must emit [SG2|]: ${cmp.content[0].text}`);
  const resCall = srv.handleToolCall('planning_get_status', { workspace_path: tmpWs, conversation_id: 'w3-res-conv', resume: true });
  assert.ok(!resCall.isError && resCall.content[0].text.includes('[SG2|') && resCall.content[0].text.includes('[RESUME_NOTICE:'), `resume=true must combine [SG2|] and resume: ${resCall.content[0].text}`);
}

function checkV1BoundaryAutoHandoffs(pgSessionHandler, pgStepFinalise, tmpWs, tmpDb) {
  const entry = { workspaceRoot: tmpWs, laneId: 'default', state: {} };
  const baseState = { active_feature: 'W3_BOUNDARY_TEST', last_conversation_id: 'w3-boundary-conv', next_step: 2, next_step_model: 'HELIUM_XHIGH', completed_steps: [{ step_number: 1, summary: 'Built module', status: 'VERIFIED' }], plan: { steps: [{ title: 'Step one' }, { title: 'Step two' }] } };
  for (const boundary of ['CPLAN_LOCKED', 'GOAL_ACHIEVED', 'PAUSE_SPRINT_NOW', 'CROSS_FAMILY_PAUSE', 'STEP_RATCHET']) {
    const staged = pgSessionHandler.autoStageBoundaryHandoff(entry, baseState, { boundary }, { dbPath: tmpDb });
    assert.ok(staged.ok && staged.staged && staged.banner.includes(`[HANDOFF_STAGED|BOUNDARY=${boundary}|`), `Boundary ${boundary} must stage: ${JSON.stringify(staged)}`);
  }
  const resumeRes = pgSessionHandler.handlePlanningSession({ action: 'resume', workspace_path: tmpWs }, entry, baseState, { dbPath: tmpDb });
  assert.ok(!resumeRes.isError && resumeRes.content[0].text.includes('W3_BOUNDARY_TEST'), `Resume after boundary staging failed: ${resumeRes.content[0].text}`);
  const fakeDeps = { setWorkflowPhase: (st, p) => { st.workflow_phase = p; }, saveWorkspaceState: () => {}, autoStageBoundaryHandoff: (e, st, bCtx) => pgSessionHandler.autoStageBoundaryHandoff(e, st, bCtx, { dbPath: tmpDb }) };
  const stepCtx = {
    outputText: '[OK] step done', completedList: [{ step_number: 1, status: 'VERIFIED' }], plannedSteps: [{ title: 'S1' }, { title: 'S2' }],
    allPlannedStepsDone: false, hasPhaseTransition: true, isCrossFamilyTransition: false,
    currentTier: 'HELIUM_HIGH', nextTier: 'HELIUM_XHIGH', nextStepNumVal: 2,
    nextTierMeta: { primaryDropdown: 'Gemini Helium (Extra)' }, phaseSwitchDirective: '',
    stepTelemetry: { rawLabel: 'Gemini Helium (High)' }, stepBloat: { effectiveBytes: 1000 },
    defectFinalLine: '', postSprintResetBanner: '', waveArchiveBanner: '', xplanGateBanner: ''
  };
  const pauseOut = pgStepFinalise.finaliseStepStageTransition({}, entry, { ...baseState, execution_mode: 'BATCH_EXECUTION', executed_steps: 1, allowed_steps: 2 }, 1, stepCtx, fakeDeps);
  assert.ok(pauseOut.outputText.includes('[HANDOFF_STAGED|BOUNDARY=CROSS_FAMILY_PAUSE|'), 'CROSS_FAMILY_PAUSE must append [HANDOFF_STAGED] banner');
  const goalCtx = { ...stepCtx, allPlannedStepsDone: true, hasPhaseTransition: false, completedList: [{ step_number: 1, status: 'VERIFIED' }, { step_number: 2, status: 'VERIFIED' }] };
  const goalOut = pgStepFinalise.finaliseStepStageTransition({}, entry, { ...baseState, execution_mode: 'BATCH_EXECUTION' }, 2, goalCtx, fakeDeps);
  assert.ok(goalOut.outputText.includes('[HANDOFF_STAGED|BOUNDARY=GOAL_ACHIEVED|'), 'GOAL_ACHIEVED must append [HANDOFF_STAGED] banner');
  assert.ok(goalOut.outputText.includes('-> Gemini 4 Neon (High)'), 'Default GOAL_ACHIEVED xplan router must target Gemini 4 Neon (High)');
  const carbonState = { ...baseState, execution_mode: 'BATCH_EXECUTION', wave_program: { waves: [{ wave_num: 1, status: 'PASSED' }, { wave_num: 2, status: 'PASSED' }, { wave_num: 3, status: 'ACTIVE', pass: 2 }] } };
  const carbonOut = pgStepFinalise.finaliseStepStageTransition({}, entry, carbonState, 2, { ...goalCtx, waveCount: 3, layerCount: 3, highRiskDomain: true, xplanPass: 2 }, fakeDeps);
  assert.ok(carbonOut.outputText.includes('-> Gemini 4 Carbon (High)'), 'Multi-wave/multi-layer GOAL_ACHIEVED xplan router must target Gemini 4 Carbon (High)');
  const rOut = pgStepFinalise.finaliseStepStageTransition({}, entry, { ...baseState, execution_mode: 'STEP_BY_STEP' }, 1, stepCtx, fakeDeps);
  assert.ok(rOut.outputText.includes('[HANDOFF_STAGED|BOUNDARY=STEP_RATCHET|'), 'STEP_RATCHET must append [HANDOFF_STAGED] banner');
}

function checkV4MigrationSkillsAndHookSkip(pgMigrate, pgInstallRt, tmpBase) {
  assert.strictEqual(/require\(\s*['"]\./.test(fs.readFileSync(path.join(PG_DIR, 'pg_install_v7_migrate.js'), 'utf8')), false, 'pg_install_v7_migrate.js must be L0 with zero local imports');
  const isoHome = path.join(tmpBase, 'v4-home');
  const agyDir = path.join(isoHome, '.gemini', 'antigravity');
  const cfgDir = path.join(isoHome, '.gemini', 'config');
  const sgDir = path.join(agyDir, 'session-guard');
  fs.mkdirSync(sgDir, { recursive: true });
  fs.mkdirSync(cfgDir, { recursive: true });
  const cfgPath = path.join(agyDir, 'mcp_config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ mcpServers: { 'session-guard': { command: 'node', args: ['old.js'] }, 'workbench-guard': { command: 'node', args: ['wb.js'] } } }, null, 2), 'utf8');
  fs.writeFileSync(path.join(sgDir, 'last_ls_exit_tail.log'), 'tail-sample\n', 'utf8');
  fs.writeFileSync(path.join(sgDir, 'reanchor_watermarks.json'), '{"c1":3}\n', 'utf8');
  const m1 = pgMigrate.migrateLegacySessionGuardToV7(isoHome, { mcpConfigPaths: [cfgPath], profile: 'session' });
  assert.ok(m1.ok && m1.removedConfigEntries.length === 1 && m1.copiedFiles.includes('last_ls_exit_tail.log'), `Unexpected v7 migration: ${JSON.stringify(m1)}`);
  assert.ok(fs.existsSync(`${cfgPath}.v6.bak`), 'Backup .v6.bak must be created');
  const updatedCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.strictEqual(Object.prototype.hasOwnProperty.call(updatedCfg.mcpServers, 'session-guard'), false, 'Legacy session-guard entry must be removed');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(updatedCfg.mcpServers, 'workbench-guard'), true, 'Other MCP servers must be preserved');
  assert.ok(fs.existsSync(path.join(agyDir, 'planning-guard', 'last_ls_exit_tail.log')), 'Exit tail log must migrate to planning-guard dir');
  assert.strictEqual(pgMigrate.migrateLegacySessionGuardToV7(isoHome, { mcpConfigPaths: [cfgPath], profile: 'session' }).alreadyMigrated, true, 'Second migration run must be idempotent');
  pgMigrate.deployV7GeminiInvariants(isoHome);
  const gemMd = fs.readFileSync(path.join(isoHome, '.gemini', 'GEMINI.md'), 'utf8');
  assert.ok(gemMd.includes('RFC-003 v7.0.1') && gemMd.includes('plans.db v8'), 'GEMINI.md must carry v7.0.1 invariants');
  assert.strictEqual(pgMigrate.deployV7Skills(isoHome).updated.length, 4, 'All 4 v7 skills must be deployed');
  for (const name of ['chat-migrate', 'ccplan', 'xplan', 'comm']) {
    const raw = fs.readFileSync(path.join(cfgDir, 'skills', name, 'SKILL.md'), 'utf8');
    assert.ok(!raw.startsWith('\uFEFF') && !/[\u2013\u2014]/.test(raw) && /^[\x09\x0a\x0d\x20-\x7e]*$/.test(raw), `${name}/SKILL.md must be pure 7-bit ASCII without BOM/em-dash`);
    if (name !== 'comm') assert.ok(raw.includes('Gemini Carbon (High/Medium)') || raw.includes('Gemini Carbon (High / Medium)'), `${name}/SKILL.md must whitelist Gemini Carbon (H/M)`);
    if (name === 'comm') assert.ok(raw.length <= 3400, `comm/SKILL.md exceeds 3400 chars: ${raw.length}`);
  }
  assert.strictEqual(pgInstallRt.generateToolSchemaManifests(PG_DIR, path.join(tmpBase, 'session-schemas'), 'planning-guard', { profile: 'session' }), 3, 'generateToolSchemaManifests(--profile=session) must emit 3 schemas');
  const regCfg = path.join(tmpBase, 'reg_mcp_config.json');
  pgInstallRt.registerMcpConfigs([regCfg], 'planning-guard', SERVER_PATH, { profile: 'session' });
  assert.ok(JSON.parse(fs.readFileSync(regCfg, 'utf8')).mcpServers['planning-guard'].args.includes('--profile=session'), 'registerMcpConfigs must write --profile=session arg');
  const instSrc = fs.readFileSync(path.join(PG_DIR, 'install.js'), 'utf8');
  assert.ok(instSrc.includes('if (!isSessionProfile)') && instSrc.includes('installStage1HostHook'), 'install.js must skip Stage-1 hook for --profile=session');
}

async function checkW3RemediationContracts(pgSgConfig, pgStepFinalise, pgSessionHandler, pgMigrate, pgInstallRt, pgInstall, tmpBase, tmpWs, tmpDb) {
  const wmHome = path.join(tmpBase, 'wm-home');
  const wmLegacyDir = path.join(wmHome, '.gemini', 'antigravity', 'session-guard');
  const wmPgDir = path.join(wmHome, '.gemini', 'antigravity', 'planning-guard');
  fs.mkdirSync(wmLegacyDir, { recursive: true });
  fs.writeFileSync(path.join(wmLegacyDir, 'reanchor_watermarks.json'), '{"legacy":1}\n', 'utf8');
  const wmPaths1 = pgSgConfig.getSessionConfigPaths({ homeDir: wmHome });
  assert.strictEqual(wmPaths1.healthDir, wmPgDir, 'healthDir must target planningGuardDir');
  assert.strictEqual(wmPaths1.watermarksFile, path.join(wmLegacyDir, 'reanchor_watermarks.json'), 'watermarksFile must fall back to legacyHealthDir');
  fs.mkdirSync(wmPgDir, { recursive: true });
  fs.writeFileSync(path.join(wmPgDir, 'reanchor_watermarks.json'), '{"pg":2}\n', 'utf8');
  assert.strictEqual(pgSgConfig.getSessionConfigPaths({ homeDir: wmHome }).watermarksFile, path.join(wmPgDir, 'reanchor_watermarks.json'), 'watermarksFile must prefer planningGuardDir');

  const entry = { workspaceRoot: tmpWs, laneId: 'default', state: {} };
  const baseState = { active_feature: 'W3_REM_TEST', last_conversation_id: 'w3-rem-conv', next_step: 2, next_step_model: 'HELIUM_XHIGH', execution_mode: 'BATCH_EXECUTION', executed_steps: 1, allowed_steps: 3, completed_steps: [{ step_number: 1, status: 'VERIFIED' }], plan: { steps: [{ title: 'S1' }, { title: 'S2' }] } };
  const fakeDeps = { setWorkflowPhase: (st, p) => { st.workflow_phase = p; }, saveWorkspaceState: () => {}, createSliceCacheAdapter: () => ({}), autoStageBoundaryHandoff: (e, st, bCtx) => pgSessionHandler.autoStageBoundaryHandoff(e, st, bCtx, { dbPath: tmpDb }) };
  const pgStepHandler = require(path.join(PG_DIR, 'pg_handler_step.js'));
  const pgVcsAudit = require(path.join(PG_DIR, 'pg_state_vcs_audit.js'));
  const radarProg = { stepTelemetry: { isHelium: true, effortTier: 'xhigh' }, stepBloat: { effectiveBytes: 260 * 1024 }, activeProfile: 'helium_xhigh', currentTier: 'HELIUM_XHIGH' };
  const radarOut = pgStepHandler.finaliseStepOutputWithRadarHandoff('[OK] S1', entry, baseState, radarProg, fakeDeps);
  assert.ok(radarOut.includes('[CONTEXT_RADAR: PAUSE_SPRINT_NOW') && radarOut.includes('[HANDOFF_STAGED|BOUNDARY=PAUSE_SPRINT_NOW|'), `Live radar pipeline must emit PAUSE_SPRINT_NOW and stage handoff: ${radarOut}`);
  const preStagedOut = pgStepHandler.finaliseStepOutputWithRadarHandoff('[OK] S1\n[HANDOFF_STAGED|BOUNDARY=GOAL_ACHIEVED|ID=1]', entry, baseState, radarProg, fakeDeps);
  assert.strictEqual((preStagedOut.match(/\[HANDOFF_STAGED\|/g) || []).length, 1, `Existing [HANDOFF_STAGED|] must not duplicate: ${preStagedOut}`);
  const rxStripped = pgVcsAudit.stripDiffStringsAndComments('const rx = /name:\\s*[\'"]planning_[a-z_]+[\'"]/g;\nassert.strictEqual(a, b);');
  assert.ok(rxStripped.includes('assert.strictEqual(a, b)') && !rxStripped.includes('planning_'), `Quote-bearing regex literal desynchronised stripping: ${rxStripped}`);
  const divStripped = pgVcsAudit.stripDiffStringsAndComments('const v = a / b / c;\nassert.ok(x);');
  assert.ok(divStripped.includes('a / b / c') && divStripped.includes('assert.ok(x)'), `Division must remain intact before assertions: ${divStripped}`);

  const pruneDir = path.join(tmpBase, 'prune-schemas');
  fs.mkdirSync(pruneDir, { recursive: true });
  for (const f of ['planning_cplan.json', 'session_get_health.json', 'unrelated_keep.json']) fs.writeFileSync(path.join(pruneDir, f), '{}', 'utf8');
  assert.strictEqual(pgInstallRt.generateToolSchemaManifests(PG_DIR, pruneDir, 'planning-guard', { profile: 'session' }), 3, 'session schema generation must return 3');
  assert.strictEqual(fs.existsSync(path.join(pruneDir, 'planning_cplan.json')), false, 'stale planning_cplan.json must be pruned');
  assert.strictEqual(fs.existsSync(path.join(pruneDir, 'session_get_health.json')), false, 'stale session_get_health.json must be pruned');
  assert.strictEqual(fs.existsSync(path.join(pruneDir, 'unrelated_keep.json')), true, 'unrelated schema files must be preserved');

  const customHome = path.join(tmpBase, 'custom-comm-home');
  const customCommPath = path.join(customHome, '.gemini', 'config', 'skills', 'comm', 'SKILL.md');
  fs.mkdirSync(path.dirname(customCommPath), { recursive: true });
  fs.writeFileSync(customCommPath, '---\nname: comm\ndescription: "Custom"\n---\nCUSTOM_COMM_RULE\nCall mcp_session-guard_session_export_state or session_get_health.\n', 'utf8');
  const cRes1 = pgMigrate.deployV7Skills(customHome);
  const cText = fs.readFileSync(customCommPath, 'utf8');
  assert.ok(cRes1.updated.includes('comm') && cText.includes('CUSTOM_COMM_RULE') && cText.includes('mcp_planning-guard_planning_session') && cText.includes('planning_get_status') && !cText.includes('session_export_state') && !cText.includes('session_get_health'), 'custom comm/SKILL.md must be preserved and legacy tokens migrated');
  assert.strictEqual(pgMigrate.deployV7Skills(customHome).updated.includes('comm'), false, 'second deployV7Skills on custom comm must be idempotent');

  const isoDeployDir = path.join(tmpBase, 'iso-deploy');
  fs.mkdirSync(isoDeployDir, { recursive: true });
  await pgInstall.deployRuntimePackage(isoDeployDir, [PG_DIR]);
  for (const rf of require(path.join(PG_DIR, 'pg_runtime_manifest.js')).RUNTIME_MODULE_FILES) {
    assert.strictEqual(fs.existsSync(path.join(isoDeployDir, rf)), true, `deployRuntimePackage missing manifest module: ${rf}`);
  }
  assert.strictEqual(fs.existsSync(path.join(isoDeployDir, 'test_session_w3.js')), true, 'deployRuntimePackage must copy test_session_w3.js');

  const pgHandlers = require(path.join(PG_DIR, 'pg_handlers.js'));
  const pgSgHealth = require(path.join(PG_DIR, 'pg_sg_health.js'));
  const hpHome = path.join(tmpBase, 'health-fast-home');
  const hpConv = '33333333-4444-5555-6666-777777777777';
  const hpTr = path.join(hpHome, 'tr.jsonl');
  fs.mkdirSync(hpHome, { recursive: true });
  fs.writeFileSync(hpTr, '{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"Model Selection to Gemini Helium (Extra)."}\n{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","input_tokens":1000,"cache_read_tokens":500,"output_tokens":100}\n', 'utf8');
  const hpFast = pgHandlers.handleToolCall('planning_get_status', { workspace_path: tmpWs, health_only: true, conversation_id: hpConv, transcript_path: hpTr });
  assert.ok(hpFast && !hpFast.isError && hpFast.content[0].text.startsWith('[SG2|'), `health_only fast-path must return [SG2|...]: ${hpFast && hpFast.content[0].text}`);
  const hpGuarded = pgHandlers.handleToolCall('planning_get_status', { workspace_path: tmpWs, health_only: true, mark_ccplan_passed: true });
  assert.ok(hpGuarded && !hpGuarded.content[0].text.startsWith('[SG2|'), 'health_only with mutating planning flag must NOT bypass planning handler');
  const hp1 = pgSgHealth.computeSessionHealth({ conversation_id: hpConv, workspace_path: tmpWs, health_only: true }, { homeDir: hpHome, dbPath: tmpDb, transcriptPath: hpTr });
  fs.appendFileSync(hpTr, '{"step_index":2,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"turn two"}\n{"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","input_tokens":2000,"cache_read_tokens":1500,"output_tokens":150}\n', 'utf8');
  const hp2 = pgSgHealth.computeSessionHealth({ conversation_id: hpConv, workspace_path: tmpWs, health_only: true, bypassCache: true }, { homeDir: hpHome, dbPath: tmpDb, transcriptPath: hpTr, bypassCache: true });
  assert.ok(hp1.ok && hp2.ok && hp2.metrics.userTurns > hp1.metrics.userTurns, 'bypassCache health poll must observe appended transcript turns immediately');
}

function checkW4RemediationContracts(pgHandlers, pgDb, tmpBase, tmpDb) {
  const { computeHealthWithResume } = require(path.join(PG_DIR, 'pg_sg_resume.js'));
  const w4Ws = path.join(tmpBase, 'w4-ws');
  fs.mkdirSync(w4Ws, { recursive: true });
  const alphaNonce = 'w4-alpha-nonce-001';
  pgDb.saveWorkspaceStateToSqlite(w4Ws, { stage: 'AWAITING_APPROVAL', active_feature: 'W4_ALPHA_FEAT', plan_nonce: alphaNonce, total_steps: 2, completed_steps: [], next_step: 1, next_step_model: 'HELIUM_HIGH', plan: { plan_nonce: alphaNonce, steps: [{ title: 'Alpha S1' }, { title: 'Alpha S2' }] } }, { dbPath: tmpDb, laneId: 'lane-alpha' });
  const expAlpha = pgHandlers.handleToolCall('planning_session', { action: 'export', conversation_id: 'w4-alpha-parent', workspace_path: w4Ws, lane: 'lane-alpha', module_name: 'W4_ALPHA_MOD', completed_milestones: ['ALPHA_LOCKED'], pending_tasks: ['Run alpha sprint'] });
  assert.ok(!expAlpha.isError, `lane-alpha export failed: ${expAlpha.content[0].text}`);
  const stRes = pgHandlers.handleToolCall('planning_get_status', { workspace_path: w4Ws, resume: true });
  const stText = stRes.content && stRes.content[0] ? stRes.content[0].text : '';
  assert.ok(!stRes.isError && stText.includes('W4_ALPHA_MOD') && stText.includes(`NONCE := ${alphaNonce}`), `planning_get_status{resume:true} without explicit lane must consume lane-alpha handoff and hydrate PG_GATE: ${stText}`);
  assert.strictEqual(Boolean(pgDb.loadPendingSessionHandoffFromSqlite(w4Ws, { dbPath: tmpDb, lane: 'lane-alpha', consume: false }).found), false, 'lane-alpha handoff must be consumed');

  const warmWs = path.join(tmpBase, 'w4-warm-ws');
  fs.mkdirSync(warmWs, { recursive: true });
  const convWarm = 'w4-warm-conv-001';
  assert.ok(!pgHandlers.handleToolCall('planning_session', { action: 'export', conversation_id: convWarm, workspace_path: warmWs, module_name: 'W4_WARM_MOD', completed_milestones: ['WARM_SEEDED'], pending_tasks: ['Warm resume'] }).isError, 'warm export failed');
  assert.strictEqual(computeHealthWithResume({ conversation_id: convWarm, workspace_path: warmWs, health_only: true }, { dbPath: tmpDb, nowMs: 1000000 }).ok, true, 'warm cache seed must succeed');
  assert.strictEqual(computeHealthWithResume({ conversation_id: '../invalid/id', workspace_path: warmWs, resume: true }, { dbPath: tmpDb, nowMs: 1001000 }).ok, false, 'invalid conversation_id must return ok===false');
  assert.strictEqual(Boolean(pgDb.loadPendingSessionHandoffFromSqlite(warmWs, { dbPath: tmpDb, consume: false }).found), true, 'invalid conversation_id must not consume pending handoff');
  const warmConsumed = computeHealthWithResume({ conversation_id: convWarm, workspace_path: warmWs, resume: true, health_only: true }, { dbPath: tmpDb, nowMs: 1001000 });
  assert.ok(warmConsumed.ok === true && warmConsumed.found === true && warmConsumed.resume && warmConsumed.resume.consumed === true, 'health_only+resume on warm cache must consume pending handoff');
  assert.strictEqual(Boolean(pgDb.loadPendingSessionHandoffFromSqlite(warmWs, { dbPath: tmpDb, consume: false }).found), false, 'warm cache health_only+resume must leave 0 remaining pending handoffs');
}

function checkW5RemediationContracts(pgStepFinalise, pgSessionHandler, tmpBase, tmpWs, tmpDb) {
  // (a) resolveXplanTargetModel matches wave_num === active_wave + remediation_pass_count without ctx.xplanPass or status==='ACTIVE'
  const entry = { workspaceRoot: tmpWs, laneId: 'default', state: {} };
  const fakeDeps = { setWorkflowPhase: (st, p) => { st.workflow_phase = p; }, saveWorkspaceState: () => {}, autoStageBoundaryHandoff: (e, st, bCtx) => pgSessionHandler.autoStageBoundaryHandoff(e, st, bCtx, { dbPath: tmpDb }) };
  const w5State = {
    active_feature: 'W5_PASS_LOOKUP', last_conversation_id: 'w5-conv', next_step: 2, next_step_model: 'HELIUM_XHIGH', execution_mode: 'BATCH_EXECUTION',
    completed_steps: [{ step_number: 1, status: 'VERIFIED' }, { step_number: 2, status: 'VERIFIED' }], plan: { steps: [{ title: 'S1' }, { title: 'S2' }] },
    wave_program: { active_wave: 2, waves: [{ wave_num: 1, status: 'PASSED', remediation_pass_count: 0 }, { wave_num: 2, status: 'XPLAN_FAILED', remediation_pass_count: 2 }, { wave_num: 3, status: 'PENDING', remediation_pass_count: 0 }] }
  };
  const w5Ctx = {
    outputText: '[OK] S2', completedList: w5State.completed_steps, plannedSteps: w5State.plan.steps, allPlannedStepsDone: true, hasPhaseTransition: false,
    isCrossFamilyTransition: false, currentTier: 'HELIUM_XHIGH', nextTier: 'HELIUM_XHIGH', nextStepNumVal: 2, nextTierMeta: { primaryDropdown: 'Gemini Helium (Extra)' },
    phaseSwitchDirective: '', stepTelemetry: { rawLabel: 'Gemini Helium (Extra)' }, stepBloat: { effectiveBytes: 1000 },
    defectFinalLine: '', postSprintResetBanner: '', waveArchiveBanner: '', xplanGateBanner: '', waveCount: 3, layerCount: 1, highRiskDomain: false
  };
  const w5Out = pgStepFinalise.finaliseStepStageTransition({}, entry, w5State, 2, w5Ctx, fakeDeps);
  assert.ok(w5Out.outputText.includes('-> Gemini 4 Carbon (High)'), `resolveXplanTargetModel must read active_wave + remediation_pass_count: ${w5Out.outputText}`);
  const w5NegState = { ...w5State, wave_program: { active_wave: 2, waves: [{ wave_num: 1, status: 'PASSED', remediation_pass_count: 0 }, { wave_num: 2, status: 'XPLAN_FAILED', remediation_pass_count: 1 }, { wave_num: 3, status: 'PENDING', remediation_pass_count: 0 }] } };
  const w5NegOut = pgStepFinalise.finaliseStepStageTransition({}, entry, w5NegState, 2, w5Ctx, fakeDeps);
  assert.ok(w5NegOut.outputText.includes('-> Gemini 4 Neon (High)'), `remediation_pass_count=1 with waveCount=3 alone must stay Neon (High): ${w5NegOut.outputText}`);

  // (c) auditStepLocalJsImportExportDrift allows missing relative require in try/catch while blocking unguarded missing require
  const avChecks = require(path.join(PG_DIR, 'pg_step_auto_verify_checks.js'));
  const avDir = path.join(tmpBase, 'av-trycatch');
  fs.mkdirSync(avDir, { recursive: true });
  fs.writeFileSync(path.join(avDir, 'opt_ok.js'), 'let m = null;\ntry { m = require("./missing_opt.js"); } catch (err) { void err; }\nmodule.exports = { m };\n', 'utf8');
  fs.writeFileSync(path.join(avDir, 'opt_bad.js'), 'const m = require("./missing_req.js");\nmodule.exports = { m };\n', 'utf8');
  assert.strictEqual(avChecks.auditStepLocalJsImportExportDrift(['opt_ok.js'], avDir).ok, true, 'Missing relative require inside try/catch must be allowed');
  const avBad = avChecks.auditStepLocalJsImportExportDrift(['opt_bad.js'], avDir);
  assert.ok(!avBad.ok && avBad.violations.some((v) => v.includes('Missing relative require target')), 'Unguarded missing relative require must be blocked');
  fs.writeFileSync(path.join(avDir, 'opt_str_brace.js'), 'let m = null;\ntry { const s = "}"; m = require("./missing_opt.js"); } catch (err) { void err; }\nmodule.exports = { m };\n', 'utf8');
  fs.writeFileSync(path.join(avDir, 'opt_rx_brace.js'), 'let m = null;\ntry { const r = /}/; m = require("./missing_opt.js"); } catch (err) { void err; }\nmodule.exports = { m };\n', 'utf8');
  fs.writeFileSync(path.join(avDir, 'opt_fake_try.js'), 'const a = "try {"; const m = require("./missing_req.js"); const b = "} catch (e) {}";\nmodule.exports = { a, m, b };\n', 'utf8');
  assert.strictEqual(avChecks.auditStepLocalJsImportExportDrift(['opt_str_brace.js'], avDir).ok, true, 'Guarded require after string unbalanced brace must be allowed');
  assert.strictEqual(avChecks.auditStepLocalJsImportExportDrift(['opt_rx_brace.js'], avDir).ok, true, 'Guarded require after regex unbalanced brace must be allowed');
  assert.strictEqual(avChecks.auditStepLocalJsImportExportDrift(['opt_fake_try.js'], avDir).ok, false, 'Unguarded require wrapped by string try/catch tokens must be blocked');

  // (d) session-guard/uninstall.js isChatMigrateOwnedByPlanningGuardV7 guarded for host-dir portability
  const sgUninstallPath = path.resolve(PG_DIR, '..', 'session-guard', 'uninstall.js');
  if (fs.existsSync(sgUninstallPath)) {
    const { isChatMigrateOwnedByPlanningGuardV7 } = require(sgUninstallPath);
    const hEmpty = path.join(tmpBase, 'sg-home-empty');
    const hMig = path.join(tmpBase, 'sg-home-mig');
    const hSkill = path.join(tmpBase, 'sg-home-skill');
    fs.mkdirSync(hEmpty, { recursive: true });
    fs.mkdirSync(path.join(hMig, '.gemini', 'antigravity', 'planning-guard'), { recursive: true });
    fs.writeFileSync(path.join(hMig, '.gemini', 'antigravity', 'planning-guard', 'v7_migration.json'), '{}', 'utf8');
    fs.mkdirSync(path.join(hSkill, '.gemini', 'config', 'skills', 'chat-migrate'), { recursive: true });
    fs.writeFileSync(path.join(hSkill, '.gemini', 'config', 'skills', 'chat-migrate', 'SKILL.md'), 'planning-guard v7\n', 'utf8');
    assert.strictEqual(isChatMigrateOwnedByPlanningGuardV7(hEmpty), false, 'Empty home must not be treated as v7-owned');
    assert.strictEqual(isChatMigrateOwnedByPlanningGuardV7(hMig), true, 'v7_migration.json must mark chat-migrate as v7-owned');
    assert.strictEqual(isChatMigrateOwnedByPlanningGuardV7(hSkill), true, 'SKILL.md v7 header must mark chat-migrate as v7-owned');
  }
}

async function runSessionW3Checks() {
  const srv = require(SERVER_PATH);
  const pgTools = require(path.join(PG_DIR, 'pg_server_tools.js'));
  const pgHandlers = require(path.join(PG_DIR, 'pg_handlers.js'));
  const pgSessionHandler = require(path.join(PG_DIR, 'pg_handler_session.js'));
  const pgStepFinalise = require(path.join(PG_DIR, 'pg_step_finalise.js'));
  const pgSgConfig = require(path.join(PG_DIR, 'pg_sg_config.js'));
  const pgMigrate = require(path.join(PG_DIR, 'pg_install_v7_migrate.js'));
  const pgInstallRt = require(path.join(PG_DIR, 'pg_install_runtime.js'));
  const pgInstall = require(path.join(PG_DIR, 'install.js'));
  const pgDb = require(path.join(PG_DIR, 'pg_db.js'));
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'pg_w3_suite_'));
  const tmpHome = path.join(tmpBase, 'home');
  const tmpWs = path.join(tmpBase, 'ws');
  const tmpDb = path.join(tmpBase, 'plans.db');
  const prevHome = process.env.HOME;
  const prevUser = process.env.USERPROFILE;
  const prevDb = process.env.PLANNING_GUARD_PLANS_DB;
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.mkdirSync(tmpWs, { recursive: true });
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  process.env.PLANNING_GUARD_PLANS_DB = tmpDb;
  try {
    const sizes = checkSchemaAndExportContracts(srv, pgTools, pgHandlers);
    checkStdioSessionProfile(tmpHome, tmpDb, tmpWs);
    checkSessionCockpitAndAliases(srv, tmpWs);
    checkV3CleanStatusRouting(srv, tmpWs);
    checkV1BoundaryAutoHandoffs(pgSessionHandler, pgStepFinalise, tmpWs, tmpDb);
    checkV4MigrationSkillsAndHookSkip(pgMigrate, pgInstallRt, tmpBase);
    await checkW3RemediationContracts(pgSgConfig, pgStepFinalise, pgSessionHandler, pgMigrate, pgInstallRt, pgInstall, tmpBase, tmpWs, tmpDb);
    checkW4RemediationContracts(pgHandlers, pgDb, tmpBase, tmpDb);
    checkW5RemediationContracts(pgStepFinalise, pgSessionHandler, tmpBase, tmpWs, tmpDb);
    return { ok: true, ...sizes, tools: srv.TOOLS.length, handlers: Object.keys(pgHandlers.TOOL_HANDLERS).length };
  } finally {
    try { pgDb.closeAllPlansDbs(); } catch (err) { void err; }
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUser === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUser;
    if (prevDb === undefined) delete process.env.PLANNING_GUARD_PLANS_DB; else process.env.PLANNING_GUARD_PLANS_DB = prevDb;
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch (err) { void err; }
  }
}

if (require.main === module) {
  runSessionW3Checks().then((res) => {
    console.log(`[TEST_SESSION_W3|PASS|TOOLS:${res.tools}|HANDLERS:${res.handlers}|EAGER_B:${res.eagerBytes}|CPLAN_B:${res.cplanBytes}|SESS_EAGER_B:${res.sessEagerBytes}]`);
  }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { runSessionW3Checks };
