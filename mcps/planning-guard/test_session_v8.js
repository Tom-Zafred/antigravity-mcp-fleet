/**
 * planning-guard v7.0.1 - Wave 1 Isolated Verification Suite (test_session_v8.js)
 * Tests v8 schema/migration, legacy import idempotency, pg_db_session CRUD/dedupe,
 * multi-channel isolation, pg_sg_scanner delta/EOF flush/KV, pg_telemetry_bloat parity,
 * pg_sg_host reaper, pg_sg_reanchor watermark sync, pg_sg_health, and <=380L LOC.
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pgDb = require('./pg_db');
const { openPlansDb } = require('./pg_db_conn');
const { PLANS_DB_SCHEMA_VERSION, closePlansDb } = require('./pg_db_core');
const { ensureV8SessionTables, importLegacySessionFilesOnce } = require('./pg_db_migrations_v8');
const { classifyModelSelectionLabel, scanTranscriptIncremental, resetScannerCache } = require('./pg_sg_scanner');
const { scanTranscriptBloatTelemetry } = require('./pg_telemetry_bloat');
const {
  parseTasklistCsvMemory, parsePosixPsMemory, buildHostMemorySnapshot,
  reapOrphanedSidecarsAsync, compactRetiredConversationAsync, passiveCheckpointWalAsync
} = require('./pg_sg_host');
const {
  harvestWorkspaceConstraints, loadReanchorWatermarks, persistReanchorWatermarks, handleReanchorConstraints
} = require('./pg_sg_reanchor');
const { computeSessionHealth } = require('./pg_sg_health');

const WAVE1_MODULES = [
  'pg_db_migrations_v8.js', 'pg_db_session.js', 'pg_sg_scanner.js', 'pg_sg_config.js',
  'pg_sg_host.js', 'pg_sg_reanchor.js', 'pg_sg_health_core.js', 'pg_sg_health.js', 'test_session_v8.js'
];

function checkModuleHygieneAndLoc() {
  for (const fname of WAVE1_MODULES) {
    const full = path.join(__dirname, fname);
    assert.ok(fs.existsSync(full), `Missing Wave 1 module: ${fname}`);
    const raw = fs.readFileSync(full);
    assert.ok(!(raw.length >= 3 && raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF), `BOM forbidden in ${fname}`);
    const text = raw.toString('utf8');
    assert.ok(!text.includes('\r\n'), `CRLF forbidden in ${fname}`);
    assert.ok(!/[^\x00-\x7F]/.test(text), `Non-ASCII byte forbidden in ${fname}`);
    const lineCount = text.split('\n').length;
    assert.ok(lineCount <= 380, `LOC cap exceeded (${lineCount} > 380): ${fname}`);
  }
}

function testV8MigrationAndLegacyImport(tmpHome, dbPath) {
  assert.strictEqual(PLANS_DB_SCHEMA_VERSION, 8, 'PLANS_DB_SCHEMA_VERSION must be 8');
  const db = openPlansDb({ dbPath });
  assert.ok(db, 'openPlansDb must succeed');
  try {
    db.exec('DROP TABLE IF EXISTS session_handoffs; DROP TABLE IF EXISTS session_lineage; DROP TABLE IF EXISTS session_health_cache;');
    db.exec('PRAGMA user_version = 7;');
    const mig = ensureV8SessionTables(db);
    assert.strictEqual(mig.ok && mig.created, true, 'v7->v8 ensureV8SessionTables must recreate 3 tables');
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session_handoffs','session_lineage','session_health_cache') ORDER BY name"
    ).all().map((r) => r.name);
    assert.deepStrictEqual(tables, ['session_handoffs', 'session_health_cache', 'session_lineage']);

    const cfgDir = path.join(tmpHome, '.gemini', 'config', 'chat-migrate');
    const chanDir = path.join(cfgDir, 'channels');
    const healthDir = path.join(tmpHome, '.gemini', 'antigravity', 'session-guard');
    fs.mkdirSync(chanDir, { recursive: true });
    fs.mkdirSync(healthDir, { recursive: true });
    const wsPath = path.join(tmpHome, 'ws_alpha');
    fs.writeFileSync(path.join(cfgDir, 'latest.json'), JSON.stringify({
      workspace_path: wsPath, module_name: 'MOD_A', parent_conversation_id: 'parent-1',
      timestamp: '2026-12-26T10:00:00.000Z', status: 'PENDING_RESUMPTION'
    }) + '\n', 'utf8');
    fs.writeFileSync(path.join(chanDir, 'alpha-chan.json'), JSON.stringify({
      workspace_path: wsPath, module_name: 'MOD_CHAN', lane_id: 'lane-a', parent_conversation_id: 'parent-2',
      timestamp: '2026-12-26T10:05:00.000Z', status: 'PENDING_RESUMPTION'
    }) + '\n', 'utf8');
    fs.writeFileSync(path.join(cfgDir, 'lineage_ledger.jsonl'), JSON.stringify({
      workspace_path: wsPath, event: 'HANDOFF', parent_conversation_id: 'parent-1',
      child_conversation_id: 'child-1', timestamp: '2026-12-26T10:06:00.000Z'
    }) + '\n', 'utf8');
    fs.writeFileSync(path.join(healthDir, 'reanchor_watermarks.json'), JSON.stringify({ 'conv-wm': 42 }) + '\n', 'utf8');

    const imp1 = importLegacySessionFilesOnce(db, { homeDir: tmpHome, configDir: cfgDir, healthDir });
    assert.strictEqual(imp1.ok && imp1.handoffs === 2 && imp1.lineage === 1 && imp1.watermarks === 1, true);
    const imp2 = importLegacySessionFilesOnce(db, { homeDir: tmpHome, configDir: cfgDir, healthDir });
    assert.strictEqual(imp2.handoffs === 0 && imp2.lineage === 0 && imp2.watermarks === 0, true, 'Second import must be idempotent');
  } finally {
    closePlansDb(db);
  }
}

function testPgDbSessionCrud(tmpHome, dbPath) {
  const ws = path.join(tmpHome, 'ws_crud');
  const s1 = pgDb.saveSessionHandoffInSqlite(ws, { module_name: 'FIRST', parent_conversation_id: 'p1', timestamp: '2026-12-26T11:00:00.000Z' }, { dbPath, channel_name: 'sprint' });
  const s2 = pgDb.saveSessionHandoffInSqlite(ws, { module_name: 'SECOND', parent_conversation_id: 'p2', timestamp: '2026-12-26T11:05:00.000Z' }, { dbPath, channel_name: 'sprint' });
  assert.strictEqual(s1.ok && s2.ok, true);
  const list = pgDb.listPendingSessionHandoffsInSqlite(ws, { dbPath });
  assert.strictEqual(list.ok && list.handoffs.length === 1 && list.handoffs[0].module_name === 'SECOND', true, 'Same-channel save must supersede');
  const consumed = pgDb.loadPendingSessionHandoffFromSqlite(ws, { dbPath, channel_name: 'sprint', consume: true, resumingConversationId: 'child-2' });
  assert.strictEqual(consumed.ok && consumed.found && consumed.handoff.status === 'CONSUMED', true);
  assert.strictEqual(pgDb.listPendingSessionHandoffsInSqlite(ws, { dbPath }).handoffs.length, 0, 'Consumed handoff must not remain pending');

  const lin = pgDb.appendSessionLineageInSqlite({
    workspace_path: ws, event: 'RESUME', parent_conversation_id: 'p2', child_conversation_id: 'child-2', timestamp: '2026-12-26T11:06:00.000Z'
  }, { dbPath });
  assert.strictEqual(lin.ok && lin.inserted, true);
  assert.strictEqual(pgDb.querySessionLineageFromSqlite({ dbPath, workspaceRoot: ws, maxEntries: 5 }).entries.length, 1);
  assert.strictEqual(pgDb.upsertSessionHealthCacheInSqlite('conv-h1', { workspaceRoot: ws, status: 'HEALTHY', modelTier: 'HE4H', reanchorCheckpointStep: 7 }, { dbPath, sg2Line: '[SG2|ST:OK]' }).ok, true);
  const rd = pgDb.readSessionHealthCacheFromSqlite('conv-h1', { dbPath });
  assert.strictEqual(rd.ok && rd.found && rd.entry.reanchor_checkpoint_step === 7, true);
}

function testMultiChannelIsolation(tmpHome, dbPath) {
  const ws = path.join(tmpHome, 'ws_multichan');
  const c1 = pgDb.saveSessionHandoffInSqlite(ws, { module_name: 'COMM_1', parent_conversation_id: 'pm', timestamp: '2026-12-26T11:10:00.000Z' }, { dbPath, channel_name: 'comm' });
  const d1 = pgDb.saveSessionHandoffInSqlite(ws, { module_name: 'DEV_1', parent_conversation_id: 'pm', timestamp: '2026-12-26T11:10:00.000Z' }, { dbPath, channel_name: 'dev' });
  assert.strictEqual(c1.ok && d1.ok && c1.handoffId !== d1.handoffId, true, 'Distinct channels must not share handoffId');
  const both = pgDb.listPendingSessionHandoffsInSqlite(ws, { dbPath });
  assert.strictEqual(both.handoffs.length, 2, 'Distinct named channels on default lane must both remain pending');
  const c2 = pgDb.saveSessionHandoffInSqlite(ws, { module_name: 'COMM_2', parent_conversation_id: 'pm', timestamp: '2026-12-26T11:12:00.000Z' }, { dbPath, channel_name: 'comm' });
  assert.strictEqual(c2.ok, true);
  const afterSup = pgDb.listPendingSessionHandoffsInSqlite(ws, { dbPath });
  assert.deepStrictEqual(afterSup.handoffs.map((h) => h.module_name).sort(), ['COMM_2', 'DEV_1'], 'Supersede must isolate per channel');
  const cons = pgDb.loadPendingSessionHandoffFromSqlite(ws, { dbPath, channel_name: 'comm', consume: true, resumingConversationId: 'child-c' });
  assert.strictEqual(cons.ok && cons.found && cons.handoff.module_name === 'COMM_2', true);
  const remain = pgDb.listPendingSessionHandoffsInSqlite(ws, { dbPath });
  assert.deepStrictEqual(remain.handoffs.map((h) => h.module_name), ['DEV_1'], 'Consuming comm must not suppress dev');
  const noFallback = pgDb.loadPendingSessionHandoffFromSqlite(ws, { dbPath, channel_name: 'comm', lane: 'default', consume: true, resumingConversationId: 'child-c2' });
  assert.strictEqual(noFallback.ok && !noFallback.found, true, 'Consumed channel+lane lookup must not fall back to sibling channel');
  assert.deepStrictEqual(pgDb.listPendingSessionHandoffsInSqlite(ws, { dbPath }).handoffs.map((h) => h.module_name), ['DEV_1']);
}

function testScannerAndBloatParity(tmpHome) {
  assert.strictEqual(classifyModelSelectionLabel('Gemini Helium (High)'), 'HE4H');
  assert.strictEqual(classifyModelSelectionLabel('Gemini 4 Neon (High)'), 'N4H');
  assert.strictEqual(classifyModelSelectionLabel('Gemini 4 Hydrogen (High)'), 'RET');
  const tPath = path.join(tmpHome, 'transcript.jsonl');
  const lines = [
    JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini Helium (High). No need to comment.' }),
    JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-helium', input_tokens: 1000, cache_read_tokens: 40000, output_tokens: 300, created_at: '2026-12-26T12:00:00.000Z', tool_calls: [{ name: 'read_file' }] }),
    JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'next' }),
    JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-helium', input_tokens: 30000, cache_read_tokens: 0, output_tokens: 200, created_at: '2026-12-26T12:01:00.000Z' }),
    JSON.stringify({ step_index: 4, source: 'SYSTEM', type: 'ERROR_MESSAGE', content: 'stream reading error: unexpected EOF' })
  ];
  fs.writeFileSync(tPath, lines.join('\n') + '\n', 'utf8');
  resetScannerCache(tPath);
  const s1 = scanTranscriptIncremental(tPath);
  assert.strictEqual(s1.exists && s1.userTurns === 2 && s1.parentReadFileCalls === 1, true);
  assert.strictEqual(s1.kvCollapse && s1.eofErrorCount === 1 && s1.recentEofCount === 1, true);
  assert.strictEqual(scanTranscriptIncremental(tPath).cacheHit, true, 'Identical scan must hit cursor cache');

  const extra = [
    JSON.stringify({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-helium', input_tokens: 1000, cache_read_tokens: 42000, output_tokens: 100, created_at: '2026-12-26T12:10:00.000Z' }),
    JSON.stringify({ step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-helium', input_tokens: 1000, cache_read_tokens: 43000, output_tokens: 100, created_at: '2026-12-26T12:11:00.000Z' }),
    JSON.stringify({ step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-helium', input_tokens: 1000, cache_read_tokens: 44000, output_tokens: 100, created_at: '2026-12-26T12:12:00.000Z' })
  ];
  fs.appendFileSync(tPath, extra.join('\n') + '\n', 'utf8');
  const s3 = scanTranscriptIncremental(tPath);
  assert.strictEqual(s3.recentEofCount === 0 && s3.eofErrorCount === 1, true, '3 clean turns clear recentEofCount');
  const bloat = scanTranscriptBloatTelemetry(tPath);
  for (const k of ['exists', 'transcriptBytes', 'fullTranscriptBytes', 'effectiveBytes', 'thresholdBytes', 'exceedsBloatThreshold', 'parentReadFileCalls', 'plannerTurns', 'eofErrorCount', 'recentEofCount', 'cleanTurnsSinceEof', 'livePromptTokens']) {
    assert.ok(Object.prototype.hasOwnProperty.call(bloat, k), `pg_telemetry_bloat missing key ${k}`);
  }
  assert.strictEqual(bloat.parentReadFileCalls === 1 && bloat.recentEofCount === 0 && bloat.livePromptTokens === 45000, true);
  fs.writeFileSync(tPath, lines[0] + '\n', 'utf8');
  assert.strictEqual(scanTranscriptIncremental(tPath).userTurns, 1, 'Truncation must reset cursor cache');
}

function testScannerEofNoTrailingNewline(tmpHome) {
  const eofPath = path.join(tmpHome, 'eof_no_nl.jsonl');
  const l0 = JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'first' });
  const l1 = JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-helium', input_tokens: 1200, cache_read_tokens: 9000, output_tokens: 150, created_at: '2026-12-26T12:30:00.000Z' });
  fs.writeFileSync(eofPath, `${l0}\n${l1}`, 'utf8');
  resetScannerCache(eofPath);
  const r1 = scanTranscriptIncremental(eofPath);
  assert.strictEqual(r1.linesCount, 2, 'Complete final JSONL line without trailing newline must be scanned');
  assert.strictEqual(r1.livePromptTokens, 10200);
  const l2 = JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'second' });
  fs.appendFileSync(eofPath, `\n${l2}\n{"step_index":3,"partial`, 'utf8');
  const r2 = scanTranscriptIncremental(eofPath);
  assert.strictEqual(r2.linesCount, 3, 'Appending newline+line must not double-count and must hold incomplete fragment');
  assert.strictEqual(r2.userTurns, 2);
}

async function testHostReaperAndReanchor(tmpHome, dbPath) {
  const csv = '"Antigravity.exe","100","Console","1","102,400 K"\n"language_server.exe","101","Console","1","204,800 K"\n';
  assert.strictEqual(parseTasklistCsvMemory(csv, 'Antigravity.exe').bytes, 102400 * 1024);
  const ps = parsePosixPsMemory('51200 Antigravity\n102400 language_server\n');
  assert.strictEqual(buildHostMemorySnapshot(ps.ideBytes, ps.ideCount, ps.lspBytes, ps.lspCount, 123).combinedStatus, 'Healthy');
  const daemonDir = path.join(tmpHome, '.gemini', 'antigravity', 'daemon');
  fs.mkdirSync(daemonDir, { recursive: true });
  fs.writeFileSync(path.join(daemonDir, 'hub_dead.json'), JSON.stringify({ pid: 999999 }), 'utf8');
  const killed = [];
  const reap = await reapOrphanedSidecarsAsync({
    force: true, homeDir: tmpHome, killFn: (pid) => { killed.push(pid); }, isPidAliveFn: (pid) => pid === 2000,
    processListFn: async () => [
      { ProcessId: 2000, ParentProcessId: 10, Name: 'language_server.exe', CommandLine: 'ls', CreatedMs: 100000 },
      { ProcessId: 2001, ParentProcessId: 1, Name: 'Antigravity.exe', CommandLine: 'node sidecar_sdk/register_loader.js', CreatedMs: 50000 },
      { ProcessId: 2002, ParentProcessId: 9999, Name: 'node.exe', CommandLine: 'node /mock/.gemini/mcp-servers/demo/server.js', CreatedMs: 50000 },
      { ProcessId: 2003, ParentProcessId: 2000, Name: 'node.exe', CommandLine: 'node /mock/.gemini/mcp-servers/demo/server.js', CreatedMs: 100001 }
    ]
  });
  assert.deepStrictEqual(reap.reapedSidecarPids, [2001]);
  assert.deepStrictEqual(reap.reapedMcpPids, [2002]);
  assert.strictEqual(reap.prunedHubFiles.length, 1);
  assert.deepStrictEqual(killed, [2001, 2002]);
  assert.strictEqual(compactRetiredConversationAsync('conv-x', { homeDir: tmpHome }).lockedExternalSqlite, false);
  assert.strictEqual(passiveCheckpointWalAsync('conv-x', { homeDir: tmpHome, force: true }).lockedExternalSqlite, false);
  const ws = path.join(tmpHome, 'ws_reanchor');
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, 'AGENTS.md'), '[GATE: TEST !CUSTOM_BAN_TOKEN]\nNEVER_DROP_TABLES\n', 'utf8');
  const constraints = harvestWorkspaceConstraints(ws, { homeDir: tmpHome });
  assert.ok(constraints.includes('!CUSTOM_BAN_TOKEN') && constraints.includes('!NEVER_DROP_TABLES'));
  persistReanchorWatermarks(new Map([['conv-r', 9]]), { homeDir: tmpHome });
  assert.strictEqual(loadReanchorWatermarks({ homeDir: tmpHome, dbPath }).get('conv-r'), 9);
  const res = handleReanchorConstraints({ conversation_id: 'conv-r', workspace_path: ws, checkpoint_step: 12 }, { homeDir: tmpHome, dbPath });
  assert.strictEqual(res.ok && res.checkpointStep === 12 && res.text.includes('REANCHOR_STATUS: SUCCESS'), true);
}

function testPgSgHealthAndReanchorSync(tmpHome, dbPath) {
  const ws = path.join(tmpHome, 'ws_health');
  fs.mkdirSync(ws, { recursive: true });
  pgDb.saveSessionHandoffInSqlite(ws, { module_name: 'HEALTH_TEST', parent_conversation_id: 'p-h', timestamp: '2026-12-26T12:20:00.000Z' }, { dbPath, channel_name: 'adv' });
  const convId = '11111111-2222-3333-4444-555555555555';
  const tPath = path.join(tmpHome, 'health_t.jsonl');
  fs.writeFileSync(tPath, [
    JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'changed setting `Model Selection` from None to Gemini Helium (High). No need.' }),
    JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-helium', input_tokens: 1500, cache_read_tokens: 12000, output_tokens: 200, created_at: '2026-12-26T12:21:00.000Z' })
  ].join('\n') + '\n', 'utf8');
  const fast = computeSessionHealth({ conversation_id: convId, workspace_path: ws, channel_name: 'adv', desk_mode: 'advisory', health_only: true }, { homeDir: tmpHome, dbPath, transcriptPath: tPath });
  assert.strictEqual(fast.ok && fast.advisory && fast.healthOnly && fast.pendingHandoffs.skipped && fast.sg2.startsWith('[SG2|'), true);
  const full = computeSessionHealth({ conversation_id: convId, workspace_path: ws, channel_name: 'adv', desk_mode: 'advisory', format: 'markdown' }, { homeDir: tmpHome, dbPath, transcriptPath: tPath });
  assert.strictEqual(full.ok && full.pendingHandoffs.found && full.text.includes('HANDOFF_QUEUE: PENDING=1|CHANNEL:adv|MATCH:YES'), true);
  const miss = computeSessionHealth({ conversation_id: convId, workspace_path: ws, channel_name: 'missing-chan', lane: 'default', desk_mode: 'advisory' }, { homeDir: tmpHome, dbPath, transcriptPath: tPath });
  assert.strictEqual(miss.ok && !miss.pendingHandoffs.found && miss.pendingHandoffs.pendingCount === 1, true, 'Missing channel+lane must not match sibling channel');
  assert.strictEqual(pgDb.readSessionHealthCacheFromSqlite(convId, { dbPath }).found, true);

  const reConv = '22222222-3333-4444-5555-666666666666';
  const rePath = path.join(tmpHome, 'reanchor_t.jsonl');
  fs.writeFileSync(rePath, [
    JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'changed setting `Model Selection` from None to Gemini Helium (High). No need.' }),
    JSON.stringify({ step_index: 1, source: 'SYSTEM', type: 'CHECKPOINT', content: '{{ CHECKPOINT 1 }}' })
  ].join('\n') + '\n', 'utf8');
  const before = computeSessionHealth({ conversation_id: reConv, workspace_path: ws, health_only: true }, { homeDir: tmpHome, dbPath, transcriptPath: rePath });
  assert.strictEqual(before.metrics.reanchorRequired, true, 'Unreanchored checkpoint must require reanchor');
  handleReanchorConstraints({ conversation_id: reConv, workspace_path: ws, checkpoint_step: 1 }, { homeDir: tmpHome, dbPath });
  const after = computeSessionHealth({ conversation_id: reConv, workspace_path: ws, health_only: true }, { homeDir: tmpHome, dbPath, transcriptPath: rePath });
  assert.strictEqual(after.metrics.reanchorRequired, false, 'Standalone handleReanchorConstraints must clear reanchorRequired');
}

async function runSessionV8Checks() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-session-v8-'));
  const dbPath = path.join(tmpHome, 'plans.db');
  const prevUser = process.env.USERPROFILE;
  const prevHome = process.env.HOME;
  process.env.USERPROFILE = tmpHome;
  process.env.HOME = tmpHome;
  try {
    checkModuleHygieneAndLoc();
    testV8MigrationAndLegacyImport(tmpHome, dbPath);
    testPgDbSessionCrud(tmpHome, dbPath);
    testMultiChannelIsolation(tmpHome, dbPath);
    testScannerAndBloatParity(tmpHome);
    testScannerEofNoTrailingNewline(tmpHome);
    await testHostReaperAndReanchor(tmpHome, dbPath);
    testPgSgHealthAndReanchorSync(tmpHome, dbPath);
    return { ok: true, checks: 8 };
  } finally {
    resetScannerCache();
    if (prevUser === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUser;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch (rmErr) { void rmErr; }
  }
}

if (require.main === module) {
  runSessionV8Checks().then((r) => {
    console.log(`[TEST_SESSION_V8|PASS|CHECKS:${r.checks}]`);
    process.exit(0);
  }).catch((err) => {
    console.error(`[TEST_SESSION_V8|FAIL] ${err && err.stack ? err.stack : err}`);
    process.exit(1);
  });
}

module.exports = { runSessionV8Checks };
