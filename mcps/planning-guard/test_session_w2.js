/**
 * planning-guard v7.0.1 - Wave 2 Isolated Handoff & Resume Suite (test_session_w2.js)
 * Tests LOC/hygiene, ANIR codec round-trip & 6KB cap, 60s dedupe, strict channel+lane
 * isolation, Line-1 banners, wave/drift warnings, warm SQLite resume, and lineage clamp.
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const pgDb = require('./pg_db');
const { openPlansDb } = require('./pg_db_conn');
const { closePlansDb } = require('./pg_db_core');
const { ensureV8SessionTables } = require('./pg_db_migrations_v8');
const anir = require('./pg_sg_anir');
const { exportSessionState, inspectSessionLineage, resetExportIdempotencyCache } = require('./pg_sg_handoff');
const { resumeSessionState, computeHealthWithResume } = require('./pg_sg_resume');

const WAVE2_FILES = [
  'pg_sg_anir.js', 'pg_sg_handoff.js', 'pg_sg_resume.js',
  'pg_sg_cockpit_plans.js', 'pg_sg_cockpit.js', 'pg_sg_resources.js',
  'test_session_w2.js', 'test_session_w2_cockpit.js'
];

function measureMaxFnLoc(text) {
  const lines = text.split('\n');
  let maxLen = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*(?:async\s+)?function\s+[A-Za-z0-9_]+\s*\(/.test(lines[i])) continue;
    let depth = 0;
    let started = false;
    for (let j = i; j < lines.length; j++) {
      for (const ch of lines[j]) {
        if (ch === '{') { depth++; started = true; }
        else if (ch === '}') depth--;
      }
      if (started && depth === 0) {
        const span = j - i + 1;
        if (span > maxLen) maxLen = span;
        break;
      }
    }
  }
  return maxLen;
}

function checkWave2HygieneAndLoc() {
  for (const fname of WAVE2_FILES) {
    const full = path.join(__dirname, fname);
    assert.ok(fs.existsSync(full), `Missing Wave 2 file: ${fname}`);
    const raw = fs.readFileSync(full);
    assert.ok(!(raw.length >= 3 && raw[0] === 0xEF && raw[1] === 0xBB && raw[2] === 0xBF), `BOM forbidden in ${fname}`);
    const text = raw.toString('utf8');
    assert.ok(!text.includes('\r\n'), `CRLF forbidden in ${fname}`);
    assert.ok(!/[^\x00-\x7F]/.test(text), `Non-ASCII byte forbidden in ${fname}`);
    assert.ok(!/catch\s*\([^)]*\)\s*\{\s*\}/.test(text), `Empty catch block forbidden in ${fname}`);
    assert.ok(!/C:\\Users\\|\/Users\/[A-Za-z0-9._-]+\/\.gemini/i.test(text), `Personal path leak forbidden in ${fname}`);
    const lineCount = text.split('\n').length;
    assert.ok(lineCount <= 380, `LOC cap exceeded (${lineCount} > 380): ${fname}`);
    const maxFn = measureMaxFnLoc(text);
    assert.ok(maxFn <= 80, `Function LOC cap exceeded (${maxFn} > 80): ${fname}`);
  }
}

function checkAnirCodecAndBudget() {
  assert.strictEqual(anir.sanitizeAnirToken('The quick test for the gate', 4), 'QUICK_TEST_GATE');
  const redacted = anir.redactBeforeTruncate('Bearer eyJhbGciOiJIUzI1NiJ9.abcdef1234567890.sig1234567890 ok', 14);
  assert.ok(redacted.includes('Bearer') && !redacted.includes('eyJhbGci'), 'Bearer secret must be redacted');
  const apiKey = anir.redactBeforeTruncate('api_key=AIzaSyA123456789012345678901234567890123 done', 24);
  assert.ok(!apiKey.includes('AIzaSyA'), 'API key must be redacted before truncation');

  const bigPacket = {
    version: '2.10.1',
    module_name: 'Wave 2 Big Budget Test',
    status: 'PENDING_RESUMPTION',
    parent_conversation_id: '11111111-2222-3333-4444-555555555555',
    vcs_status: { system: 'svn', has_conflicts: false, files_under_test: Array.from({ length: 40 }, (_, i) => `mcps/file_${i}.js`), unversioned_files: ['a.tmp', 'b.tmp'] },
    completed_milestones: Array.from({ length: 20 }, (_, i) => `Completed milestone item number ${i} `.repeat(4)),
    pending_tasks: Array.from({ length: 20 }, (_, i) => `Pending roadmap task number ${i} `.repeat(4)),
    active_constraints: ['!EM_DASH', '!GIT_COMMANDS', '!PROPRIETARY_TOKENS'],
    model_routing: { active_tier: 'HE4H', next_dropdown: 'Gemini Helium (High)' },
    sprint_ready: {
      active_feature: 'W2_TEST', stage: 'AWAITING_APPROVAL', next_step: 2, total_steps: 7,
      recommended_dropdown: 'Gemini Helium (High)', lane_id: 'default',
      plan_path: 'plan.md', working_tree_hash: 'abc12345', plan_nonce: 'nonce999'
    },
    wave_program: {
      program_slug: 'v7-test', program_md_path: 'program.md', active_wave: 2, total_waves: 5,
      waves: [
        { wave_num: 1, status: 'XPLAN_PASSED', label: 'Wave 1' },
        { wave_num: 2, status: 'ACTIVE', label: 'Wave 2', wave_md_path: 'wave_02.md' },
        { wave_num: 3, status: 'PENDING', label: 'Wave 3' }
      ]
    }
  };
  const budgeted = anir.enforceHandoffBudget(bigPacket, 6144);
  assert.ok(budgeted.bytes <= 6144, `Expected <= 6144B, got ${budgeted.bytes}B`);
  assert.strictEqual(budgeted.compacted, true, 'Oversized packet should compact');
  const parsed = anir.parseAnirTuples(budgeted.packet.anir_state);
  assert.strictEqual(parsed.vcs_system, 'SVN');
  assert.strictEqual(parsed.sprint_ready.next_step, 2);
  assert.strictEqual(parsed.sprint_ready.plan_nonce, 'nonce999');
  assert.strictEqual(anir.resolveNextDropdown([], { pgState: { stage: 'AWAITING_APPROVAL', workflow_phase: 'AWAITING_XPLAN' } }), 'Gemini 4 Neon (High)');
  assert.ok(anir.formatProgramRehydrateTag(bigPacket.wave_program).includes('PROGRAM_REHYDRATE'));
  assert.ok(anir.formatWaveQueueSummary(bigPacket.wave_program).includes('WAVE_QUEUE'));
}

function createIsolatedEnv() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-w2-handoff-'));
  const dbPath = path.join(tmpDir, 'plans.db');
  const wsPath = path.join(tmpDir, 'workspace');
  const convId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const transcriptDir = path.join(tmpDir, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs');
  fs.mkdirSync(wsPath, { recursive: true });
  fs.mkdirSync(transcriptDir, { recursive: true });
  const transcriptPath = path.join(transcriptDir, 'transcript.jsonl');
  fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'user_message', text: 'test' }) + '\n', 'utf8');
  const db = openPlansDb(dbPath);
  ensureV8SessionTables(db);
  return { tmpDir, dbPath, wsPath, convId, transcriptPath, db };
}

function checkExportDedupeAndIsolation(env) {
  resetExportIdempotencyCache();
  const baseArgs = {
    conversation_id: env.convId,
    workspace_path: env.wsPath,
    module_name: 'W2_ALPHA',
    lane: 'alpha',
    channel_name: 'chan-alpha',
    completed_milestones: ['Built codec'],
    pending_tasks: ['Wire server']
  };
  const errRes = exportSessionState({ conversation_id: env.convId }, { db: env.db, dbPath: env.dbPath, skipVcs: true });
  assert.strictEqual(errRes.ok, false);
  assert.strictEqual(errRes.isError, true);

  const first = exportSessionState(baseArgs, { db: env.db, dbPath: env.dbPath, homeDir: env.tmpDir, skipVcs: true, nowMs: 1000000 });
  assert.strictEqual(first.ok, true);
  assert.strictEqual(first.deduped, false);
  assert.ok(first.bytes <= 6144, `Export exceeded 6KB: ${first.bytes}`);
  assert.ok(first.text.split('\n')[0].startsWith('**NEXT MODEL DROPDOWN:'), 'Line 1 must declare NEXT MODEL DROPDOWN');

  const second = exportSessionState(baseArgs, { db: env.db, dbPath: env.dbPath, homeDir: env.tmpDir, skipVcs: true, nowMs: 1015000 });
  assert.strictEqual(second.ok, true);
  assert.strictEqual(second.deduped, true);
  assert.ok(second.text.includes('[EXPORT_DEDUPED|'), '60s dedupe must emit [EXPORT_DEDUPED]');
  assert.ok(second.text.split('\n')[0].startsWith('**NEXT MODEL DROPDOWN:'), 'Deduped Line 1 must declare NEXT MODEL DROPDOWN');

  const wrongLane = resumeSessionState({ workspace_path: env.wsPath, lane: 'beta' }, { db: env.db, dbPath: env.dbPath, homeDir: env.tmpDir, nowMs: 1020000 });
  assert.strictEqual(wrongLane.found, false, 'Strict lane match must not leak alpha into beta');
  assert.ok(wrongLane.text.includes('[RESUME_NOTICE:'));

  const wrongChan = resumeSessionState({ workspace_path: env.wsPath, lane: 'alpha', channel_name: 'chan-other' }, { db: env.db, dbPath: env.dbPath, homeDir: env.tmpDir, nowMs: 1020000 });
  assert.strictEqual(wrongChan.found, false, 'Strict channel match must reject mismatched channel');

  const matched = resumeSessionState({
    workspace_path: env.wsPath, lane: 'alpha', channel_name: 'chan-alpha',
    resuming_conversation_id: 'ffffffff-1111-2222-3333-444444444444'
  }, { db: env.db, dbPath: env.dbPath, homeDir: env.tmpDir, nowMs: 1025000 });
  assert.strictEqual(matched.found, true);
  assert.strictEqual(matched.consumed, true);
  assert.ok(matched.text.split('\n')[0].startsWith('**REQUIRED MODEL:'), 'Line 1 must declare REQUIRED MODEL');
}

function checkWaveDriftWarmResumeAndLineage(env) {
  pgDb.saveWorkspaceStateToSqlite(env.wsPath, {
    stage: 'AWAITING_APPROVAL', workflow_phase: 'PLANNING_LOCKED', active_feature: 'W2_DRIFT',
    plan_nonce: 'live-nonce', working_tree_hash: 'livetree1111', next_step: 2, next_step_model: 'HELIUM_HIGH',
    plan: { plan_path: 'plan.md', plan_nonce: 'live-nonce', steps: ['S1', 'S2', 'S3'] },
    completed_steps: [{ step: 1, status: 'OK' }],
    wave_program: {
      program_slug: 'v7-prog', program_md_path: 'program.md', active_wave: 2, total_waves: 3,
      waves: [
        { wave_num: 1, status: 'XPLAN_PASSED', label: 'W1' },
        { wave_num: 2, status: 'ACTIVE', label: 'W2', wave_md_path: 'wave_02.md' },
        { wave_num: 3, status: 'PENDING', label: 'W3' }
      ]
    }
  }, { db: env.db, dbPath: env.dbPath, laneId: 'driftlane' });

  const exp = exportSessionState({
    conversation_id: env.convId, workspace_path: env.wsPath, module_name: 'W2_DRIFT',
    lane: 'driftlane', force: true, completed_milestones: ['S1 done'], pending_tasks: ['Run S2']
  }, { db: env.db, dbPath: env.dbPath, homeDir: env.tmpDir, skipVcs: true, nowMs: 2000000 });
  assert.strictEqual(exp.ok, true);
  assert.ok(exp.packet.sprint_ready && exp.packet.sprint_ready.recommended_dropdown === 'Gemini Helium (High)');

  const res = resumeSessionState({
    workspace_path: env.wsPath, lane: 'driftlane', resuming_conversation_id: '22222222-3333-4444-5555-666666666666'
  }, { db: env.db, dbPath: env.dbPath, homeDir: env.tmpDir, consume: false, liveWorkingTreeHash: 'different999', nowMs: 2005000 });
  assert.strictEqual(res.found, true);
  assert.ok(res.driftWarnings.length > 0, 'Expected BS07 drift warning on tree mismatch');
  assert.ok(res.text.includes('[BS07_DRIFT_WARNING:'));
  assert.ok(res.text.includes('[WAVE_QUEUE:'));
  assert.ok(res.text.includes('[PROGRAM_REHYDRATE:'));

  const warm = resumeSessionState({
    workspace_path: env.wsPath, lane: 'driftlane'
  }, { db: env.db, dbPath: env.dbPath, homeDir: env.tmpDir, consume: false, nowMs: 2006000 });
  assert.ok(warm.elapsedMs <= 250, `Warm SQLite resume took ${warm.elapsedMs}ms`);

  const hwr = computeHealthWithResume({
    conversation_id: env.convId, workspace_path: env.wsPath, lane: 'driftlane', resume: true
  }, { db: env.db, dbPath: env.dbPath, homeDir: env.tmpDir, transcriptPath: env.transcriptPath, consume: false, nowMs: 2007000 });
  assert.ok(hwr.text.includes('[SG2|') && hwr.text.includes('**REQUIRED MODEL:'));

  const linMin = inspectSessionLineage({ workspace_path: env.wsPath, max_entries: 0 }, { db: env.db, dbPath: env.dbPath, skipBrainFallback: true });
  assert.strictEqual(linMin.maxEntries, 1, 'max_entries must clamp min to 1');
  assert.strictEqual(linMin.source, 'sqlite');
  const linMax = inspectSessionLineage({ workspace_path: env.wsPath, max_entries: 999 }, { db: env.db, dbPath: env.dbPath, skipBrainFallback: true });
  assert.strictEqual(linMax.maxEntries, 200, 'max_entries must clamp max to 200');
}

function checkW2RemediationCases(env) {
  const midPgState = {
    stage: 'STAGE_1_DISCUSSION', workflow_phase: 'EXECUTING', active_feature: 'W2_MID',
    plan_nonce: 'mid-nonce', working_tree_hash: 'midtree', next_step: 3, next_step_model: 'HELIUM_XHIGH',
    plan: { plan_path: 'plan.md', plan_nonce: 'mid-nonce', steps: ['S1', 'S2', 'S3'] },
    completed_steps: [{ step: 1, status: 'OK' }, { step: 2, status: 'OK' }]
  };
  assert.strictEqual(anir.resolveNextDropdown([], { pgState: midPgState }), 'Gemini Helium (Extra)');
  assert.strictEqual(anir.resolveNextDropdown([], { packet: { model_routing: { next_dropdown: 'Gemini Helium (High)' } } }), 'Gemini Helium (High)');
  pgDb.saveWorkspaceStateToSqlite(env.wsPath, midPgState, { db: env.db, dbPath: env.dbPath, laneId: 'midlane' });
  const midExp = exportSessionState({
    conversation_id: env.convId, workspace_path: env.wsPath, module_name: 'W2_MID',
    lane: 'midlane', force: true, completed_milestones: ['S1-S2 done'], pending_tasks: ['Run S3']
  }, { db: env.db, dbPath: env.dbPath, homeDir: env.tmpDir, skipVcs: true, nowMs: 3000000 });
  assert.strictEqual(midExp.ok, true);
  assert.ok(midExp.packet.sprint_ready && midExp.packet.sprint_ready.recommended_dropdown === 'Gemini Helium (Extra)');
  assert.ok(String(midExp.packet.unclosed_step_warning || '').includes('STAGE_1_DISCUSSION'));

  const bigVcsErr = anir.enforceHandoffBudget({
    module_name: 'W2_ERR', status: 'PENDING_RESUMPTION',
    vcs_status: {
      system: 'svn', has_conflicts: true, vcs_error: 'ERR api_key=AIzaSyA123456789012345678901234567890123 ' + 'X'.repeat(10240),
      conflicted_files: ['a/'.repeat(90) + 'file.js'], files_under_test: []
    },
    active_constraints: Array.from({ length: 12 }, (_, i) => `!CONSTRAINT_${i}_` + 'C'.repeat(90)),
    completed_milestones: [], pending_tasks: ['Fix VCS']
  }, 6144);
  assert.ok(bigVcsErr.bytes <= 6144, `10KB vcs_error budget exceeded: ${bigVcsErr.bytes}`);
  assert.strictEqual(bigVcsErr.compacted, true);
  assert.ok(!bigVcsErr.serialized.includes('AIzaSyA'), 'Secret in vcs_error must be redacted');
  assert.ok(!bigVcsErr.packet.vcs_status.vcs_error || bigVcsErr.packet.vcs_status.vcs_error.length <= 240);
  assert.ok(bigVcsErr.packet.vcs_status.conflicted_files[0].length <= 120);

  const linNeg = inspectSessionLineage({ workspace_path: env.wsPath, max_entries: -5 }, { db: env.db, dbPath: env.dbPath, skipBrainFallback: true });
  assert.strictEqual(linNeg.maxEntries, 1, 'Negative max_entries must clamp to 1');

  const jsonRes = resumeSessionState({ workspace_path: env.wsPath, lane: 'midlane', format: 'json' }, { db: env.db, dbPath: env.dbPath, homeDir: env.tmpDir, consume: false, nowMs: 3001000 });
  assert.strictEqual(jsonRes.found, true);
  assert.ok(jsonRes.text.includes('TURN 1 CONTEXT REHYDRATION: JSON') && jsonRes.text.includes('"module_name": "W2_MID"') && !jsonRes.text.includes('\n# --- ANIR SESSION STATE'));

  resetExportIdempotencyCache();
  const isoArgs = { conversation_id: env.convId, workspace_path: env.wsPath, module_name: 'W2_ISO', lane: 'isolane', completed_milestones: ['M1'], pending_tasks: ['P1'] };
  const origSave = pgDb.saveSessionHandoffInSqlite;
  let failedExp;
  try {
    pgDb.saveSessionHandoffInSqlite = () => ({ ok: false, error: 'simulated_io_fail' });
    failedExp = exportSessionState(isoArgs, { db: env.db, dbPath: env.dbPath, homeDir: env.tmpDir, skipVcs: true, nowMs: 3010000 });
  } finally { pgDb.saveSessionHandoffInSqlite = origSave; }
  assert.strictEqual(failedExp.ok, false, 'Failed save must return ok:false');
  const retryExp = exportSessionState(isoArgs, { db: env.db, dbPath: env.dbPath, homeDir: env.tmpDir, skipVcs: true, nowMs: 3015000 });
  assert.strictEqual(retryExp.ok, true);
  assert.strictEqual(retryExp.deduped, false, 'Failed save must not populate idempotency cache');

  const dbPath2 = path.join(env.tmpDir, 'plans2.db');
  const db2 = openPlansDb(dbPath2);
  try {
    ensureV8SessionTables(db2);
    const otherDbExp = exportSessionState(isoArgs, { db: db2, dbPath: dbPath2, homeDir: env.tmpDir, skipVcs: true, nowMs: 3020000 });
    assert.strictEqual(otherDbExp.ok, true);
    assert.strictEqual(otherDbExp.deduped, false, 'Dedupe cache must isolate distinct dbPath values');
  } finally { closePlansDb(db2); }
}

function runSessionW2Checks() {
  checkWave2HygieneAndLoc();
  checkAnirCodecAndBudget();
  const env = createIsolatedEnv();
  try {
    checkExportDedupeAndIsolation(env);
    checkWaveDriftWarmResumeAndLineage(env);
    checkW2RemediationCases(env);
  } finally {
    closePlansDb(env.db);
    resetExportIdempotencyCache();
    fs.rmSync(env.tmpDir, { recursive: true, force: true });
  }
  return { ok: true, suite: 'test_session_w2' };
}

if (require.main === module) {
  const res = runSessionW2Checks();
  console.log(`PASS ${res.suite} (${WAVE2_FILES.length} files audited)`);
}

module.exports = { runSessionW2Checks };
