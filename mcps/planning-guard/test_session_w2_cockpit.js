/**
 * planning-guard v7.0.1 - Wave 2 Isolated Cockpit & SEP-1865 Suite (test_session_w2_cockpit.js)
 * Tests in-process plans/lanes reader, DualCap/anonymisedDiagnostic/last_revision fast-path,
 * missing transcript handling, and live stdio JSON-RPC initialize/resources/list/read/-32002.
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const pgDb = require('./pg_db');
const { openPlansDb } = require('./pg_db_conn');
const { closePlansDb } = require('./pg_db_core');
const { ensureV8SessionTables } = require('./pg_db_migrations_v8');
const cockpitPlans = require('./pg_sg_cockpit_plans');
const cockpit = require('./pg_sg_cockpit');
const resources = require('./pg_sg_resources');

function createCockpitEnv() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-w2-cockpit-'));
  const dbPath = path.join(tmpDir, 'plans.db');
  const wsPath = path.join(tmpDir, 'workspace');
  const convId = '12345678-1234-1234-1234-1234567890ab';
  const transcriptDir = path.join(tmpDir, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(wsPath, { recursive: true });
  fs.mkdirSync(transcriptDir, { recursive: true });
  fs.writeFileSync(path.join(wsPath, 'AGENTS.md'), '# Rules\n', 'utf8');
  const transcriptPath = path.join(transcriptDir, 'transcript.jsonl');
  fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'user_message', text: 'hello' }) + '\n', 'utf8');
  const db = openPlansDb(dbPath);
  ensureV8SessionTables(db);
  pgDb.saveWorkspaceStateToSqlite(wsPath, {
    stage: 'STAGE_2_EXECUTION', workflow_phase: 'EXECUTING', active_feature: 'W2_COCKPIT_TEST',
    plan_nonce: 'ck-nonce-1', working_tree_hash: 'cktree1', next_step: 1, next_step_model: 'HELIUM_HIGH',
    plan: { plan_path: path.join(wsPath, 'AGENTS.md'), plan_nonce: 'ck-nonce-1', steps: ['Step 1', 'Step 2'] },
    completed_steps: []
  }, { db, dbPath, laneId: 'default' });
  pgDb.upsertWorkspaceLaneInSqlite(wsPath, { laneId: 'default', stage: 'STAGE_2_EXECUTION', feature: 'W2_COCKPIT_TEST' }, { db, dbPath });
  return { tmpDir, dbPath, wsPath, convId, transcriptPath, db };
}

function checkCockpitPlansReader(env) {
  const sig = cockpitPlans.computePlansDbRevisionSignature(env.wsPath, { dbPath: env.dbPath });
  assert.ok(typeof sig === 'string' && sig.includes('|'), 'Revision signature must be formatted');
  const lanes = cockpitPlans.readInProcessWorkspaceLanes(env.wsPath, { db: env.db, dbPath: env.dbPath });
  assert.strictEqual(lanes.ok, true);
  assert.ok(lanes.lanes.length >= 1, 'Expected at least 1 registered lane');
  const data = cockpitPlans.readInProcessCockpitPlansAndArchives(env.wsPath, { db: env.db, dbPath: env.dbPath });
  assert.strictEqual(data.ok, true);
  assert.strictEqual(data.available, true);
  assert.ok(data.activePlan && data.activePlan.feature === 'W2_COCKPIT_TEST');
  assert.strictEqual(data.activePlan.totalSteps, 2);
}

function checkCockpitSnapshotAndFastPath(env) {
  cockpit.resetCockpitCaches();
  const opts = { db: env.db, dbPath: env.dbPath, homeDir: env.tmpDir, transcriptPath: env.transcriptPath };
  const convs = cockpit.listRecentConversations(8, { homeDir: env.tmpDir, bypassCache: true });
  assert.strictEqual(convs.length, 1);
  assert.strictEqual(convs[0].active, true);
  const quickFiles = cockpit.resolveCockpitQuickFiles(env.wsPath, opts);
  assert.ok(quickFiles.length >= 1, 'Expected AGENTS.md quick file');
  const snap1 = cockpit.buildCockpitSnapshot({ conversation_id: env.convId, workspace_path: env.wsPath }, opts);
  assert.strictEqual(snap1.unchanged, false);
  assert.ok(snap1.dualCap && typeof snap1.dualCap.economicCeilingTokens === 'number');
  assert.ok(snap1.anonymisedDiagnostic && snap1.anonymisedDiagnostic.schema === 'planning-guard-diag-v1');
  assert.ok(!JSON.stringify(snap1.anonymisedDiagnostic).includes(env.tmpDir), 'Diagnostic must not leak host path');

  const snap2 = cockpit.buildCockpitSnapshot({ conversation_id: env.convId, workspace_path: env.wsPath, last_revision: snap1.revision }, opts);
  assert.strictEqual(snap2.unchanged, true, 'Matching last_revision must hit unchanged fast-path');
  assert.strictEqual(snap2.revision, snap1.revision);

  cockpit.resetCockpitCaches();
  const openRes = cockpit.handleOpenCockpit({ conversation_id: env.convId, workspace_path: env.wsPath }, opts);
  assert.ok(!openRes.isError && openRes.structuredContent.revision);
  const refRes = cockpit.handleRefreshCockpit({ conversation_id: env.convId, workspace_path: env.wsPath, last_revision: openRes.structuredContent.revision }, opts);
  assert.ok(!refRes.isError && refRes.structuredContent.unchanged === true);

  const badRes = cockpit.handleOpenCockpit({ conversation_id: '../escape', workspace_path: env.wsPath }, { homeDir: env.tmpDir, dbPath: env.dbPath });
  assert.strictEqual(badRes.isError, true, 'Invalid conversation_id must return isError');
}

function checkResourcesModule(env) {
  resources.resetResourceHtmlCache();
  assert.strictEqual(resources.COCKPIT_RESOURCE_URI, 'ui://planning-guard/cockpit.html');
  assert.strictEqual(resources.LEGACY_COCKPIT_RESOURCE_URI, 'ui://session-guard/cockpit.html');
  assert.strictEqual(resources.COCKPIT_MIME_TYPE, 'text/html;profile=mcp-app');
  const list = resources.handleResourcesList();
  assert.strictEqual(list.resources.length, 2);

  const fakeHtml = path.join(env.tmpDir, 'cockpit.html');
  fs.writeFileSync(fakeHtml, '<!doctype html><title>Test Cockpit</title>', 'utf8');
  const okRead = resources.handleResourcesRead({ uri: resources.COCKPIT_RESOURCE_URI }, { htmlPath: fakeHtml });
  assert.ok(okRead.contents && okRead.contents[0].text.includes('Test Cockpit'));

  const legacyRead = resources.handleResourcesRead({ uri: resources.LEGACY_COCKPIT_RESOURCE_URI }, { htmlPath: fakeHtml });
  assert.ok(legacyRead.contents && legacyRead.contents[0].uri === resources.LEGACY_COCKPIT_RESOURCE_URI);

  const notFound = resources.handleResourcesRead({ uri: 'ui://planning-guard/missing.html' }, { htmlPath: fakeHtml });
  assert.ok(notFound.error && notFound.error.code === -32002, 'Unknown URI must return -32002');

  const ioFail = resources.handleResourcesRead({ uri: resources.COCKPIT_RESOURCE_URI }, { htmlPath: path.join(env.tmpDir, 'nope.html') });
  assert.ok(ioFail.error && ioFail.error.code === -32603, 'Missing HTML file must return -32603');
}

function checkStdioJsonRpcSep1865() {
  const serverPath = path.join(__dirname, 'server.js');
  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'test-harness' } } },
    { jsonrpc: '2.0', id: 2, method: 'resources/list', params: {} },
    { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'ui://planning-guard/cockpit.html' } },
    { jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'ui://session-guard/cockpit.html' } },
    { jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'ui://planning-guard/unknown.html' } }
  ];
  const proc = spawnSync(process.execPath, [serverPath], {
    input: requests.map((r) => JSON.stringify(r)).join('\n') + '\n',
    encoding: 'utf8',
    timeout: 15000,
    env: { ...process.env, PLANNING_GUARD_TEST_MODE: '1' }
  });
  assert.strictEqual(proc.status, 0, `server.js exited ${proc.status}: ${proc.stderr}`);
  const replies = new Map();
  for (const line of String(proc.stdout || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { const obj = JSON.parse(line); if (obj.id != null) replies.set(obj.id, obj); } catch (err) { void err; }
  }
  assert.ok(replies.get(1).result.capabilities.resources, 'initialize must advertise resources capability');
  assert.strictEqual(replies.get(1).result.capabilities.resources.listChanged, true, 'initialize must advertise resources.listChanged=true');
  assert.strictEqual(replies.get(2).result.resources.length, 2, 'resources/list must return 2 resources');
  assert.ok(replies.get(3).result.contents[0].text.length > 100, 'Primary cockpit URI must return HTML');
  assert.ok(replies.get(4).result.contents[0].text.length > 100, 'Legacy cockpit URI must return HTML');
  assert.strictEqual(replies.get(5).error.code, -32002, 'Unknown URI over stdio must return -32002');
}

function checkCockpitRemediationCases(env) {
  const srvSrc = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8');
  assert.ok(!srvSrc.includes('_pgSgResources'), 'server.js must not cache _pgSgResources');

  cockpit.resetCockpitCaches();
  const opts = { db: env.db, dbPath: env.dbPath, homeDir: env.tmpDir, transcriptPath: env.transcriptPath };
  const snapA = cockpit.buildCockpitSnapshot({ conversation_id: env.convId, workspace_path: env.wsPath }, opts);
  const t0 = Date.now();
  while (Date.now() === t0) { /* advance clock for fetchedAtMs stability check */ }
  cockpit.resetCockpitCaches();
  const snapB = cockpit.buildCockpitSnapshot({ conversation_id: env.convId, workspace_path: env.wsPath }, opts);
  assert.strictEqual(snapB.revision, snapA.revision, 'Revision must be independent of fetchedAtMs across cache reset');

  const lanePlan = path.join(env.wsPath, 'LANE_PLAN.md');
  fs.writeFileSync(lanePlan, '# Alt Lane Plan\n', 'utf8');
  const t1 = Date.now();
  while (Date.now() === t1) { /* advance mtime for plans.db invalidation */ }
  pgDb.saveWorkspaceStateToSqlite(env.wsPath, {
    stage: 'STAGE_2_EXECUTION', workflow_phase: 'EXECUTING', active_feature: 'W2_ALT_LANE',
    plan_nonce: 'ck-nonce-alt', working_tree_hash: 'cktree-alt', next_step: 1, next_step_model: 'HELIUM_XHIGH',
    plan: { plan_path: lanePlan, plan_nonce: 'ck-nonce-alt', steps: ['Alt 1'] }, completed_steps: []
  }, { db: env.db, dbPath: env.dbPath, laneId: 'altlane' });
  pgDb.upsertWorkspaceLaneInSqlite(env.wsPath, { laneId: 'altlane', stage: 'STAGE_2_EXECUTION', feature: 'W2_ALT_LANE' }, { db: env.db, dbPath: env.dbPath });

  const defQf = cockpit.resolveCockpitQuickFiles(env.wsPath, opts);
  const altQf = cockpit.resolveCockpitQuickFiles(env.wsPath, { ...opts, laneId: 'altlane' });
  assert.ok(!defQf.some((f) => f.uri.includes('LANE_PLAN.md')), 'Default lane must not include altlane plan');
  assert.ok(altQf.some((f) => f.uri.includes('LANE_PLAN.md')), 'altlane must include LANE_PLAN.md');

  const altSnap = cockpit.buildCockpitSnapshot({ conversation_id: env.convId, workspace_path: env.wsPath, lane_id: 'altlane' }, opts);
  assert.notStrictEqual(altSnap.revision, snapA.revision, 'Distinct lane must produce distinct revision');

  pgDb.saveWorkspaceStateToSqlite(env.wsPath, {
    stage: 'AWAITING_APPROVAL', workflow_phase: 'AWAITING_XPLAN', active_feature: 'W2_MUTATED_FEATURE',
    plan_nonce: 'ck-nonce-mutated', working_tree_hash: 'cktree-mutated', next_step: 2, next_step_model: 'NEON_HIGH',
    plan: { plan_path: path.join(env.wsPath, 'AGENTS.md'), plan_nonce: 'ck-nonce-mutated', steps: ['Step 1', 'Step 2', 'Step 3'] },
    completed_steps: [{ step: 1, status: 'OK' }]
  }, { db: env.db, dbPath: env.dbPath, laneId: 'default' });
  const mutated = cockpit.buildCockpitSnapshot({ conversation_id: env.convId, workspace_path: env.wsPath, last_revision: snapA.revision }, opts);
  assert.strictEqual(mutated.unchanged, false, 'plans.db mutation must invalidate last_revision');
  assert.notStrictEqual(mutated.revision, snapA.revision, 'plans.db mutation must change revision');
}

function runSessionW2CockpitChecks() {
  const env = createCockpitEnv();
  try {
    checkCockpitPlansReader(env);
    checkCockpitSnapshotAndFastPath(env);
    checkCockpitRemediationCases(env);
    checkResourcesModule(env);
    checkStdioJsonRpcSep1865();
  } finally {
    closePlansDb(env.db);
    cockpit.resetCockpitCaches();
    resources.resetResourceHtmlCache();
    fs.rmSync(env.tmpDir, { recursive: true, force: true });
  }
  return { ok: true, suite: 'test_session_w2_cockpit' };
}

if (require.main === module) {
  const res = runSessionW2CockpitChecks();
  console.log(`PASS ${res.suite}`);
}

module.exports = { runSessionW2CockpitChecks };
