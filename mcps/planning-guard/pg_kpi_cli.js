'use strict';

/**
 * planning-guard v7.0.1 - L1 Wave KPI Self-Test & Workspace Report CLI (pg_kpi_cli.js)
 * Architecture: Flat 185-File Acyclic DAG (L1: Node builtins + ./pg_state + ./plans_db_contract + ./pg_kpi_store)
 * Author: Tom Zafred (Biomed Systems Limited)
 * Pure 7-bit ASCII, LF line endings, no BOM.
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pgState = require('./pg_state');
const plansDbContract = require('./plans_db_contract');
const {
  WAVE_KPI_EXTRA_COLUMNS,
  hasKpiColumns,
  ensureKpiSchema,
  normaliseWaveKpiRow,
  recordWaveKpiInSqlite,
  queryWaveKpiLedgerInSqlite,
  formatWaveKpiAnirSummary
} = require('./pg_kpi_store');

function verifyKpiBaselineWaves(rwDb, dbPath, mockWs) {
  const mig1 = ensureKpiSchema(rwDb);
  assert.strictEqual(mig1.ok, true, 'Initial ensureKpiSchema must succeed');
  assert.strictEqual(hasKpiColumns(rwDb), true, 'hasKpiColumns must report true after migration');
  const mig2 = ensureKpiSchema(rwDb);
  assert.strictEqual(mig2.ok, true, 'Second ensureKpiSchema must be idempotent');
  assert.strictEqual(mig2.addedColumns.length, 0, 'Idempotent re-run must add 0 columns');
  assert.strictEqual(
    pgState.computeWorkspaceHash(mockWs),
    plansDbContract.computeWorkspaceHash(mockWs),
    'pg_state and plans_db_contract computeWorkspaceHash must match'
  );

  const w1 = recordWaveKpiInSqlite(rwDb, mockWs, {
    metric_id: 'MET-W1', feature: 'Wave 1 Baseline', wave_num: 1,
    steps_total: 4, first_pass_steps: 3, retry_count: 1, duration_ms: 12000,
    turn1_tokens: 34000, tokens_total: 120000, self_heal_count: 1,
    phase_transitions: 4, plan_bytes: 9500, verify_ms_total: 8400,
    xplan_verdict: 'PASS', completed_at: '2026-12-15T18:00:00.000Z'
  });
  assert.strictEqual(w1.ok && w1.saved, true, 'Wave 1 KPI insert must succeed');
  assert.strictEqual(w1.kpi.tokens_per_step, 30000, 'Wave 1 tokens_per_step must derive cleanly');

  const w2 = recordWaveKpiInSqlite(rwDb, mockWs, {
    metric_id: 'MET-W2', feature: 'Wave 2 Optimised', wave_num: 2,
    steps_total: 5, first_pass_steps: 5, retry_count: 0, duration_ms: 7000,
    turn1_tokens: 22000, tokens_total: 80000, self_heal_count: 0,
    phase_transitions: 3, plan_bytes: 7200, verify_ms_total: 2900,
    xplan_verdict: 'PASS', completed_at: '2026-12-15T19:00:00.000Z'
  });
  assert.strictEqual(w2.ok && w2.saved, true, 'Wave 2 KPI insert must succeed');
  assert.strictEqual(w2.kpi.tokens_per_step, 16000, 'Wave 2 tokens_per_step must derive cleanly');

  const roDb = plansDbContract.openPlansDbReadOnly(dbPath);
  assert.ok(roDb, 'Read-only plans_db_contract open must succeed against active WAL writer');
  try {
    const ledger = queryWaveKpiLedgerInSqlite(roDb, mockWs);
    assert.strictEqual(ledger.ok, true, 'KPI query must succeed');
    assert.strictEqual(ledger.entries.length, 2, 'KPI query must return 2 waves');
    assert.strictEqual(ledger.latest.wave_num, 2, 'Latest wave must be Wave 2');
    assert.strictEqual(ledger.prior.wave_num, 1, 'Prior wave must be Wave 1');
    assert.strictEqual(ledger.delta.tokens_total, -40000, 'Delta tokens_total must be -40000');
    assert.strictEqual(ledger.delta.verify_ms_total, -5500, 'Delta verify_ms_total must be -5500');
    assert.strictEqual(ledger.rollingAverages.avg_tokens_total, 100000, 'Rolling avg tokens_total must be 100000');
    const anir = formatWaveKpiAnirSummary(ledger);
    assert.ok(anir.startsWith('[WAVE_KPI: WAVES=2 | LAST_W=2 |'), `Unexpected ANIR summary: ${anir}`);
    assert.ok(anir.includes('DELTA_TOK=-40000(-33.3%)'), `ANIR summary missing DELTA_TOK: ${anir}`);
    assert.ok(!/[^\x00-\x7F]/.test(anir), 'ANIR summary must be pure 7-bit ASCII');
  } finally {
    try { roDb.close(); } catch (err) { void err; }
  }
}

function verifyKpiEdgeCases(rwDb, tmpDir) {
  const normEmpty = normaliseWaveKpiRow({ tokens_per_step: '', tokens_total: 9000, steps_total: 3 });
  assert.strictEqual(normEmpty.tokens_per_step, 3000, 'normaliseWaveKpiRow must derive tokens_per_step when empty string');
  const normZero = normaliseWaveKpiRow({ tokens_per_step: 0, tokens_total: 9000, steps_total: 3 });
  assert.strictEqual(normZero.tokens_per_step, 3000, 'normaliseWaveKpiRow must derive tokens_per_step when <= 0');

  const edgeWs = path.join(tmpDir, 'ws-edge');
  fs.mkdirSync(edgeWs, { recursive: true });
  const wEdgeEmpty = recordWaveKpiInSqlite(rwDb, edgeWs, {
    metric_id: 'MET-EDGE-EMPTY', wave_num: 1, steps_total: 4, tokens_total: 10000, tokens_per_step: ''
  });
  assert.strictEqual(wEdgeEmpty.ok && wEdgeEmpty.saved, true, 'Empty-string tokens_per_step insert must succeed');
  assert.strictEqual(wEdgeEmpty.kpi.tokens_per_step, 2500, 'recordWaveKpiInSqlite must derive tokens_per_step when empty string');
  const wEdgeZero = recordWaveKpiInSqlite(rwDb, edgeWs, {
    metric_id: 'MET-EDGE-ZERO', wave_num: 2, steps_total: 5, tokens_total: 10000, tokens_per_step: 0
  });
  assert.strictEqual(wEdgeZero.ok && wEdgeZero.saved, true, 'Zero tokens_per_step insert must succeed');
  assert.strictEqual(wEdgeZero.kpi.tokens_per_step, 2000, 'recordWaveKpiInSqlite must derive tokens_per_step when <= 0');
}

function runSelfTest() {
  const DatabaseSync = plansDbContract.getNodeDatabaseSync();
  assert.ok(DatabaseSync, 'node:sqlite DatabaseSync must be available for pg_kpi self-test');
  assert.strictEqual(WAVE_KPI_EXTRA_COLUMNS.length, 8, 'WAVE_KPI_EXTRA_COLUMNS must define 8 columns');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pg-kpi-selftest-'));
  const dbPath = path.join(tmpDir, 'plans.db');
  const mockWs = path.join(tmpDir, 'MockWorkspace');
  fs.mkdirSync(mockWs, { recursive: true });
  let rwDb = null;
  try {
    rwDb = new DatabaseSync(dbPath);
    rwDb.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    verifyKpiBaselineWaves(rwDb, dbPath, mockWs);
    verifyKpiEdgeCases(rwDb, tmpDir);
    rwDb.close();
    rwDb = null;
    console.log('[PG_KPI_SELF_TEST|PASS|COLUMNS:8|WAVES:2|DELTA:-40000|PARITY:OK]');
  } finally {
    if (rwDb) { try { rwDb.close(); } catch (err) { void err; } }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (err) { void err; }
  }
}

function runWorkspaceReportCli(argv) {
  let wsPath = process.cwd();
  let dbOverride = '';
  let limit = 20;
  const asJson = argv.includes('--json');

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--workspace' || arg.startsWith('--workspace=')) {
      wsPath = arg === '--workspace' ? (argv[++i] || wsPath) : arg.slice('--workspace='.length);
    } else if (arg === '--db' || arg.startsWith('--db=')) {
      dbOverride = arg === '--db' ? (argv[++i] || '') : arg.slice('--db='.length);
    } else if (arg === '--limit' || arg.startsWith('--limit=')) {
      limit = parseInt(arg === '--limit' ? argv[++i] : arg.slice('--limit='.length), 10) || 20;
    }
  }

  const roDb = plansDbContract.openPlansDbReadOnly(dbOverride || undefined);
  if (!roDb) {
    const emptyRes = { ok: true, available: false, workspace: path.resolve(wsPath), summary: null };
    if (asJson) console.log(JSON.stringify(emptyRes, null, 2));
    else console.log('[WAVE_KPI: NONE | REASON=PLANS_DB_UNAVAILABLE]');
    return 0;
  }

  try {
    const res = queryWaveKpiLedgerInSqlite(roDb, wsPath, { limit });
    const line = formatWaveKpiAnirSummary(res) || '[WAVE_KPI: WAVES=0]';
    if (asJson) console.log(JSON.stringify({ ...res, anir: line }, null, 2));
    else console.log(line);
    return 0;
  } finally {
    try { roDb.close(); } catch (err) { void err; }
  }
}

module.exports = { runSelfTest, runWorkspaceReportCli };
