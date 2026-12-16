'use strict';

/**
 * planning-guard v5.4.0 - L1 Per-Wave SQLite KPI Telemetry Ledger (pg_kpi.js)
 * Architecture: Flat 11-File Acyclic DAG (L1: Node builtins + ./pg_state + ./plans_db_contract)
 * Author: Tom Zafred (Biomed Systems Limited)
 *
 * Strict invariants:
 *   - Imports strictly Node.js built-ins, ./pg_state, and ./plans_db_contract (never ./pg_db).
 *   - Pure 7-bit ASCII, LF line endings, no BOM.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const pgState = require('./pg_state');
const plansDbContract = require('./plans_db_contract');

const WAVE_KPI_EXTRA_COLUMNS = plansDbContract.WAVE_KPI_COLUMNS;

function sanitiseAscii(str) {
  return String(str == null ? '' : str)
    .replace(/\uFEFF/g, '')
    .replace(/\u2014/g, '-')
    .replace(/\u2013/g, '-')
    .replace(/[^\x09\x0A\x0D\x20-\x7E]/g, '-');
}

function coerceNonNegInt(val, fallback = 0) {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : fallback;
}

function coerceNonNegFloat(val, fallback = 0) {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(0, Number(n.toFixed(1))) : fallback;
}

function deriveTokensPerStep(rawVal, tokensTotal, stepsTotal) {
  const hasRaw = rawVal !== null && rawVal !== undefined && String(rawVal).trim() !== '';
  const parsed = hasRaw ? coerceNonNegFloat(rawVal, 0) : 0;
  if (parsed > 0) return parsed;
  return (stepsTotal > 0 && tokensTotal > 0) ? Number((tokensTotal / stepsTotal).toFixed(1)) : 0;
}

function getTableColumns(db, tableName) {
  if (!db || typeof db.prepare !== 'function') return new Set();
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all();
  return new Set(rows.map((r) => String(r && r.name || '').toLowerCase()).filter(Boolean));
}

function hasKpiColumns(db) {
  try {
    const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'job_metrics'").get();
    if (!tbl) return false;
    const cols = getTableColumns(db, 'job_metrics');
    return WAVE_KPI_EXTRA_COLUMNS.every((col) => cols.has(col.name.toLowerCase()));
  } catch (_) {
    return false;
  }
}

/**
 * Idempotently creates job_metrics (if absent) and migrates the 8 per-wave KPI columns.
 */
function ensureKpiSchema(db) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    return { ok: false, addedColumns: [] };
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS job_metrics (
      metric_id TEXT PRIMARY KEY,
      workspace_hash TEXT NOT NULL,
      workspace_root TEXT,
      program_id TEXT,
      feature TEXT,
      wave_num INTEGER NOT NULL DEFAULT 1,
      executor_profile TEXT,
      steps_total INTEGER NOT NULL DEFAULT 0,
      first_pass_steps INTEGER NOT NULL DEFAULT 0,
      retry_count INTEGER NOT NULL DEFAULT 0,
      amendments_count INTEGER NOT NULL DEFAULT 0,
      remediation_passes INTEGER NOT NULL DEFAULT 0,
      defects_caught INTEGER NOT NULL DEFAULT 0,
      defects_resolved INTEGER NOT NULL DEFAULT 0,
      slice_cache_hits INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      completed_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS idx_job_metrics_ws ON job_metrics(workspace_hash, completed_at DESC);
  `);

  const existingCols = getTableColumns(db, 'job_metrics');
  const addedColumns = [];
  for (const col of WAVE_KPI_EXTRA_COLUMNS) {
    if (!existingCols.has(col.name.toLowerCase())) {
      db.exec(`ALTER TABLE job_metrics ADD COLUMN ${col.name} ${col.ddl};`);
      addedColumns.push(col.name);
    }
  }
  return { ok: true, addedColumns };
}

function normaliseWaveKpiRow(row) {
  const stepsTotal = coerceNonNegInt(row.steps_total, 0);
  const firstPassSteps = coerceNonNegInt(row.first_pass_steps, 0);
  const firstPassRate = stepsTotal > 0 ? Number(((firstPassSteps / stepsTotal) * 100).toFixed(1)) : 100;
  const tokensTotal = coerceNonNegInt(row.tokens_total, 0);
  const tokensPerStep = deriveTokensPerStep(row.tokens_per_step, tokensTotal, stepsTotal);

  return {
    metric_id: row.metric_id || '',
    workspace_hash: row.workspace_hash || '',
    workspace_root: row.workspace_root || '',
    program_id: row.program_id || '',
    feature: row.feature || null,
    wave_num: Math.max(1, coerceNonNegInt(row.wave_num, 1)),
    executor_profile: row.executor_profile || 'hydrogen',
    steps_total: stepsTotal,
    first_pass_steps: firstPassSteps,
    first_pass_rate: firstPassRate,
    retry_count: coerceNonNegInt(row.retry_count, 0),
    amendments_count: coerceNonNegInt(row.amendments_count, 0),
    remediation_passes: coerceNonNegInt(row.remediation_passes, 0),
    defects_caught: coerceNonNegInt(row.defects_caught, 0),
    defects_resolved: coerceNonNegInt(row.defects_resolved, 0),
    slice_cache_hits: coerceNonNegInt(row.slice_cache_hits, 0),
    duration_ms: coerceNonNegInt(row.duration_ms, 0),
    turn1_tokens: coerceNonNegInt(row.turn1_tokens, 0),
    tokens_total: tokensTotal,
    tokens_per_step: tokensPerStep,
    self_heal_count: coerceNonNegInt(row.self_heal_count, 0),
    phase_transitions: coerceNonNegInt(row.phase_transitions, 0),
    plan_bytes: coerceNonNegInt(row.plan_bytes, 0),
    verify_ms_total: coerceNonNegInt(row.verify_ms_total, 0),
    xplan_verdict: row.xplan_verdict ? sanitiseAscii(row.xplan_verdict) : null,
    completed_at: row.completed_at || ''
  };
}

/**
 * Persists one per-wave KPI record (including the 8 extended telemetry fields)
 * into SQLite job_metrics.
 */
function recordWaveKpiInSqlite(db, workspaceRoot, payload = {}, opts = {}) {
  if (!db || typeof db.prepare !== 'function') {
    return { ok: false, available: false, saved: false };
  }
  try {
    if (!opts.skipEnsureSchema) {
      ensureKpiSchema(db);
    }
    const p = (payload && typeof payload === 'object') ? payload : {};
    const wsHash = plansDbContract.computeWorkspaceHash(workspaceRoot);
    const wsNorm = plansDbContract.normaliseWorkspaceRoot(workspaceRoot);
    const laneOpt = p.lane_id || p.laneId || (opts && opts.laneId);
    const partitionKey = plansDbContract.computeLanePartitionKey(workspaceRoot, laneOpt);
    const programId = p.program_id ? sanitiseAscii(p.program_id) : `PRG-${partitionKey}`;
    const nowIso = (opts && opts.nowIso) || p.completed_at || new Date().toISOString();
    const metricId = p.metric_id
      ? sanitiseAscii(p.metric_id)
      : `MET-${wsHash}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    const feature = p.feature ? sanitiseAscii(p.feature).slice(0, 240) : null;
    const waveNum = Math.max(1, coerceNonNegInt(p.wave_num, 1));
    const execProfile = p.executor_profile ? sanitiseAscii(p.executor_profile) : 'hydrogen';
    const stepsTotal = coerceNonNegInt(p.steps_total, 0);
    const firstPassSteps = Math.min(stepsTotal > 0 ? stepsTotal : Number.MAX_SAFE_INTEGER, coerceNonNegInt(p.first_pass_steps, 0));
    const retryCount = coerceNonNegInt(p.retry_count, 0);
    const amendmentsCount = coerceNonNegInt(p.amendments_count, 0);
    const remediationPasses = coerceNonNegInt(p.remediation_passes, 0);
    const defectsCaught = coerceNonNegInt(p.defects_caught, 0);
    const defectsResolved = coerceNonNegInt(p.defects_resolved, 0);
    const sliceCacheHits = coerceNonNegInt(p.slice_cache_hits, 0);
    const durationMs = coerceNonNegInt(p.duration_ms, 0);

    const turn1Tokens = coerceNonNegInt(p.turn1_tokens, 0);
    const tokensTotal = coerceNonNegInt(p.tokens_total, 0);
    const tokensPerStep = deriveTokensPerStep(p.tokens_per_step, tokensTotal, stepsTotal);
    const selfHealCount = coerceNonNegInt(p.self_heal_count, 0);
    const phaseTransitions = coerceNonNegInt(p.phase_transitions, 0);
    const planBytes = coerceNonNegInt(p.plan_bytes, 0);
    const verifyMsTotal = coerceNonNegInt(p.verify_ms_total, 0);
    const xplanVerdict = (p.xplan_verdict !== null && p.xplan_verdict !== undefined && String(p.xplan_verdict).trim())
      ? sanitiseAscii(String(p.xplan_verdict).trim()).slice(0, 64)
      : null;

    db.prepare(`
      INSERT INTO job_metrics (
        metric_id, workspace_hash, workspace_root, program_id, feature, wave_num,
        executor_profile, steps_total, first_pass_steps, retry_count, amendments_count,
        remediation_passes, defects_caught, defects_resolved, slice_cache_hits,
        duration_ms, completed_at,
        turn1_tokens, tokens_total, tokens_per_step, self_heal_count,
        phase_transitions, plan_bytes, verify_ms_total, xplan_verdict
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(metric_id) DO UPDATE SET
        feature = COALESCE(excluded.feature, job_metrics.feature),
        wave_num = excluded.wave_num,
        executor_profile = COALESCE(excluded.executor_profile, job_metrics.executor_profile),
        steps_total = excluded.steps_total,
        first_pass_steps = excluded.first_pass_steps,
        retry_count = excluded.retry_count,
        amendments_count = excluded.amendments_count,
        remediation_passes = excluded.remediation_passes,
        defects_caught = excluded.defects_caught,
        defects_resolved = excluded.defects_resolved,
        slice_cache_hits = excluded.slice_cache_hits,
        duration_ms = excluded.duration_ms,
        completed_at = excluded.completed_at,
        turn1_tokens = excluded.turn1_tokens,
        tokens_total = excluded.tokens_total,
        tokens_per_step = excluded.tokens_per_step,
        self_heal_count = excluded.self_heal_count,
        phase_transitions = excluded.phase_transitions,
        plan_bytes = excluded.plan_bytes,
        verify_ms_total = excluded.verify_ms_total,
        xplan_verdict = COALESCE(excluded.xplan_verdict, job_metrics.xplan_verdict)
    `).run(
      metricId, wsHash, wsNorm, programId, feature, waveNum,
      execProfile, stepsTotal, firstPassSteps, retryCount, amendmentsCount,
      remediationPasses, defectsCaught, defectsResolved, sliceCacheHits,
      durationMs, nowIso,
      turn1Tokens, tokensTotal, tokensPerStep, selfHealCount,
      phaseTransitions, planBytes, verifyMsTotal, xplanVerdict
    );

    return {
      ok: true,
      available: true,
      saved: true,
      metricId,
      workspaceHash: wsHash,
      waveNum,
      kpi: {
        turn1_tokens: turn1Tokens,
        tokens_total: tokensTotal,
        tokens_per_step: tokensPerStep,
        self_heal_count: selfHealCount,
        phase_transitions: phaseTransitions,
        plan_bytes: planBytes,
        verify_ms_total: verifyMsTotal,
        xplan_verdict: xplanVerdict
      }
    };
  } catch (err) {
    return {
      ok: false,
      available: false,
      saved: false,
      error: err && err.message ? sanitiseAscii(err.message) : 'kpi_write_error'
    };
  }
}

function computeWaveDelta(latest, prior) {
  if (!latest || !prior) return null;
  const pct = (curr, prev) => (prev > 0 ? Number((((curr - prev) / prev) * 100).toFixed(1)) : null);
  return {
    from_wave: prior.wave_num,
    to_wave: latest.wave_num,
    turn1_tokens: latest.turn1_tokens - prior.turn1_tokens,
    tokens_total: latest.tokens_total - prior.tokens_total,
    tokens_per_step: Number((latest.tokens_per_step - prior.tokens_per_step).toFixed(1)),
    self_heal_count: latest.self_heal_count - prior.self_heal_count,
    phase_transitions: latest.phase_transitions - prior.phase_transitions,
    plan_bytes: latest.plan_bytes - prior.plan_bytes,
    verify_ms_total: latest.verify_ms_total - prior.verify_ms_total,
    retry_count: latest.retry_count - prior.retry_count,
    duration_ms: latest.duration_ms - prior.duration_ms,
    first_pass_rate: Number((latest.first_pass_rate - prior.first_pass_rate).toFixed(1)),
    tokens_total_pct: pct(latest.tokens_total, prior.tokens_total),
    verify_ms_pct: pct(latest.verify_ms_total, prior.verify_ms_total)
  };
}

function computeRollingAverages(entriesAsc, windowSizeOpt) {
  if (!Array.isArray(entriesAsc) || entriesAsc.length === 0) return null;
  const winLimit = (windowSizeOpt && Number.isFinite(Number(windowSizeOpt)) && Number(windowSizeOpt) > 0)
    ? Math.min(entriesAsc.length, Math.trunc(Number(windowSizeOpt)))
    : entriesAsc.length;
  const slice = entriesAsc.slice(-winLimit);
  const count = slice.length;
  const sum = (fn) => slice.reduce((acc, item) => acc + fn(item), 0);
  const avgInt = (fn) => Math.round(sum(fn) / count);
  const avgDec = (fn) => Number((sum(fn) / count).toFixed(1));

  return {
    window_size: count,
    avg_turn1_tokens: avgInt((r) => r.turn1_tokens),
    avg_tokens_total: avgInt((r) => r.tokens_total),
    avg_tokens_per_step: avgDec((r) => r.tokens_per_step),
    avg_self_heal_count: avgDec((r) => r.self_heal_count),
    avg_phase_transitions: avgDec((r) => r.phase_transitions),
    avg_plan_bytes: avgInt((r) => r.plan_bytes),
    avg_verify_ms_total: avgInt((r) => r.verify_ms_total),
    avg_duration_ms: avgInt((r) => r.duration_ms),
    avg_first_pass_rate: avgDec((r) => r.first_pass_rate)
  };
}

/**
 * Queries per-wave KPI ledger from SQLite, returning chronological entries,
 * latest/prior snapshots, before/after delta, and rolling averages.
 */
function queryWaveKpiLedgerInSqlite(db, workspaceRoot, opts = {}) {
  if (!db || typeof db.prepare !== 'function') {
    return {
      ok: true,
      available: false,
      entries: [],
      latest: null,
      prior: null,
      delta: null,
      rollingAverages: null,
      summary: null
    };
  }
  try {
    const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'job_metrics'").get();
    if (!tbl) {
      return {
        ok: true,
        available: true,
        entries: [],
        latest: null,
        prior: null,
        delta: null,
        rollingAverages: null,
        summary: {
          totalWaves: 0,
          latest: null,
          prior: null,
          delta: null,
          rollingAverages: null
        }
      };
    }

    const wsHash = plansDbContract.computeWorkspaceHash(workspaceRoot);
    const includeAll = Boolean(opts && opts.includeAllWorkspaces === true);
    const limit = Math.max(1, Math.min(200, parseInt(opts && opts.limit, 10) || 20));
    const rawRows = db.prepare(`
      SELECT * FROM job_metrics
      WHERE (? = 1 OR workspace_hash = ?)
      ORDER BY completed_at DESC, rowid DESC
      LIMIT ?
    `).all(includeAll ? 1 : 0, wsHash, limit);

    const entries = rawRows.map(normaliseWaveKpiRow);
    const asc = entries.slice().reverse();
    const latest = asc.length > 0 ? asc[asc.length - 1] : null;
    const prior = asc.length > 1 ? asc[asc.length - 2] : null;
    const delta = computeWaveDelta(latest, prior);
    const rollingAverages = computeRollingAverages(asc, opts && opts.windowSize);

    const summary = {
      totalWaves: entries.length,
      latest,
      prior,
      delta,
      rollingAverages
    };

    return {
      ok: true,
      available: true,
      workspaceHash: wsHash,
      entries,
      latest,
      prior,
      delta,
      rollingAverages,
      summary
    };
  } catch (err) {
    return {
      ok: false,
      available: false,
      entries: [],
      latest: null,
      prior: null,
      delta: null,
      rollingAverages: null,
      summary: null,
      error: err && err.message ? sanitiseAscii(err.message) : 'kpi_query_error'
    };
  }
}

function formatSignedNumber(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return 'n/a';
  const num = Number(n);
  return num > 0 ? `+${num}` : String(num);
}

/**
 * Formats a compact, pure 7-bit ASCII ANIR line summarising wave KPI telemetry,
 * before/after delta vs prior wave, and rolling averages.
 */
function formatWaveKpiAnirSummary(summaryOrResult) {
  if (!summaryOrResult || typeof summaryOrResult !== 'object') return '';
  const summary = (summaryOrResult.summary && typeof summaryOrResult.summary === 'object')
    ? summaryOrResult.summary
    : summaryOrResult;
  const totalWaves = coerceNonNegInt(summary.totalWaves, summary.latest ? 1 : 0);
  const latest = summary.latest;
  if (!totalWaves || !latest) return '';

  const avg = summary.rollingAverages || {};
  const delta = summary.delta || null;
  const parts = [
    `WAVES=${totalWaves}`,
    `LAST_W=${latest.wave_num}`,
    `TOK_T1=${latest.turn1_tokens}`,
    `TOK_TOT=${latest.tokens_total}`,
    `TOK_STEP=${latest.tokens_per_step}`,
    `HEALS=${latest.self_heal_count}`,
    `PHASES=${latest.phase_transitions}`,
    `PLAN_B=${latest.plan_bytes}`,
    `VERIFY_MS=${latest.verify_ms_total}`,
    `VERDICT=${latest.xplan_verdict || 'NONE'}`
  ];
  if (delta) {
    const pctPart = delta.tokens_total_pct !== null ? `(${formatSignedNumber(delta.tokens_total_pct)}%)` : '';
    parts.push(`DELTA_TOK=${formatSignedNumber(delta.tokens_total)}${pctPart}`);
    parts.push(`DELTA_VMS=${formatSignedNumber(delta.verify_ms_total)}`);
  }
  if (avg.avg_tokens_total !== undefined) {
    parts.push(`AVG_TOK=${avg.avg_tokens_total}`);
    parts.push(`AVG_VMS=${avg.avg_verify_ms_total}`);
  }
  return `[WAVE_KPI: ${parts.join(' | ')}]`;
}

function runSelfTest() {
  const assert = require('node:assert');
  const DatabaseSync = plansDbContract.getNodeDatabaseSync();
  assert.ok(DatabaseSync, 'node:sqlite DatabaseSync must be available for pg_kpi self-test');
  assert.strictEqual(WAVE_KPI_EXTRA_COLUMNS.length, 8, 'WAVE_KPI_EXTRA_COLUMNS must define 8 columns');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pg-kpi-selftest-'));
  const dbPath = path.join(tmpDir, 'plans.db');
  const mockWs = path.join(tmpDir, 'MockWorkspace');
  fs.mkdirSync(mockWs, { recursive: true });
  let rwDb = null;
  let roDb = null;
  try {
    rwDb = new DatabaseSync(dbPath);
    rwDb.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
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
      metric_id: 'MET-W1',
      feature: 'Wave 1 Baseline',
      wave_num: 1,
      steps_total: 4,
      first_pass_steps: 3,
      retry_count: 1,
      duration_ms: 12000,
      turn1_tokens: 34000,
      tokens_total: 120000,
      self_heal_count: 1,
      phase_transitions: 4,
      plan_bytes: 9500,
      verify_ms_total: 8400,
      xplan_verdict: 'PASS',
      completed_at: '2026-12-15T18:00:00.000Z'
    });
    assert.strictEqual(w1.ok && w1.saved, true, 'Wave 1 KPI insert must succeed');
    assert.strictEqual(w1.kpi.tokens_per_step, 30000, 'Wave 1 tokens_per_step must derive cleanly');

    const w2 = recordWaveKpiInSqlite(rwDb, mockWs, {
      metric_id: 'MET-W2',
      feature: 'Wave 2 Optimised',
      wave_num: 2,
      steps_total: 5,
      first_pass_steps: 5,
      retry_count: 0,
      duration_ms: 7000,
      turn1_tokens: 22000,
      tokens_total: 80000,
      self_heal_count: 0,
      phase_transitions: 3,
      plan_bytes: 7200,
      verify_ms_total: 2900,
      xplan_verdict: 'PASS',
      completed_at: '2026-12-15T19:00:00.000Z'
    });
    assert.strictEqual(w2.ok && w2.saved, true, 'Wave 2 KPI insert must succeed');
    assert.strictEqual(w2.kpi.tokens_per_step, 16000, 'Wave 2 tokens_per_step must derive cleanly');

    roDb = plansDbContract.openPlansDbReadOnly(dbPath);
    assert.ok(roDb, 'Read-only plans_db_contract open must succeed against active WAL writer');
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

    const normEmpty = normaliseWaveKpiRow({ tokens_per_step: '', tokens_total: 9000, steps_total: 3 });
    assert.strictEqual(normEmpty.tokens_per_step, 3000, 'normaliseWaveKpiRow must derive tokens_per_step when empty string');
    const normZero = normaliseWaveKpiRow({ tokens_per_step: 0, tokens_total: 9000, steps_total: 3 });
    assert.strictEqual(normZero.tokens_per_step, 3000, 'normaliseWaveKpiRow must derive tokens_per_step when <= 0');

    const edgeWs = path.join(tmpDir, 'ws-edge');
    fs.mkdirSync(edgeWs, { recursive: true });
    const wEdgeEmpty = recordWaveKpiInSqlite(rwDb, edgeWs, {
      metric_id: 'MET-EDGE-EMPTY',
      wave_num: 1,
      steps_total: 4,
      tokens_total: 10000,
      tokens_per_step: ''
    });
    assert.strictEqual(wEdgeEmpty.ok && wEdgeEmpty.saved, true, 'Empty-string tokens_per_step insert must succeed');
    assert.strictEqual(wEdgeEmpty.kpi.tokens_per_step, 2500, 'recordWaveKpiInSqlite must derive tokens_per_step when empty string');
    const wEdgeZero = recordWaveKpiInSqlite(rwDb, edgeWs, {
      metric_id: 'MET-EDGE-ZERO',
      wave_num: 2,
      steps_total: 5,
      tokens_total: 10000,
      tokens_per_step: 0
    });
    assert.strictEqual(wEdgeZero.ok && wEdgeZero.saved, true, 'Zero tokens_per_step insert must succeed');
    assert.strictEqual(wEdgeZero.kpi.tokens_per_step, 2000, 'recordWaveKpiInSqlite must derive tokens_per_step when <= 0');

    roDb.close();
    roDb = null;
    rwDb.close();
    rwDb = null;
    console.log('[PG_KPI_SELF_TEST|PASS|COLUMNS:8|WAVES:2|DELTA:-40000|PARITY:OK]');
  } finally {
    if (roDb) { try { roDb.close(); } catch (err) { void err; } }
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
    if (asJson) {
      console.log(JSON.stringify({ ...res, anir: line }, null, 2));
    } else {
      console.log(line);
    }
    return 0;
  } finally {
    try { roDb.close(); } catch (err) { void err; }
  }
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('--self-test')) {
    runSelfTest();
  } else if (argv.some((a) => a === '--workspace' || a.startsWith('--workspace='))) {
    process.exitCode = runWorkspaceReportCli(argv);
  }
}

module.exports = {
  WAVE_KPI_EXTRA_COLUMNS,
  hasKpiColumns,
  ensureKpiSchema,
  normaliseWaveKpiRow,
  recordWaveKpiInSqlite,
  queryWaveKpiLedgerInSqlite,
  formatWaveKpiAnirSummary
};
