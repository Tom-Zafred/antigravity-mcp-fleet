'use strict';

/**
 * planning-guard v7.0.1 - L1 SQLite Wave KPI Store (pg_kpi_store.js)
 * Architecture: Flat 185-File Acyclic DAG (L1: node:crypto + ./plans_db_contract)
 * Author: Tom Zafred (Biomed Systems Limited)
 * Pure 7-bit ASCII, LF line endings, no BOM.
 */

const crypto = require('node:crypto');
const plansDbContract = require('./plans_db_contract');

const WAVE_KPI_EXTRA_COLUMNS = plansDbContract.WAVE_KPI_COLUMNS;

const KPI_UPSERT_SQL = `INSERT INTO job_metrics (
  metric_id, workspace_hash, workspace_root, program_id, feature, wave_num,
  executor_profile, steps_total, first_pass_steps, retry_count, amendments_count,
  remediation_passes, defects_caught, defects_resolved, slice_cache_hits,
  duration_ms, completed_at, turn1_tokens, tokens_total, tokens_per_step,
  self_heal_count, phase_transitions, plan_bytes, verify_ms_total, xplan_verdict
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(metric_id) DO UPDATE SET
  feature = COALESCE(excluded.feature, job_metrics.feature), wave_num = excluded.wave_num,
  executor_profile = COALESCE(excluded.executor_profile, job_metrics.executor_profile),
  steps_total = excluded.steps_total, first_pass_steps = excluded.first_pass_steps,
  retry_count = excluded.retry_count, amendments_count = excluded.amendments_count,
  remediation_passes = excluded.remediation_passes, defects_caught = excluded.defects_caught,
  defects_resolved = excluded.defects_resolved, slice_cache_hits = excluded.slice_cache_hits,
  duration_ms = excluded.duration_ms, completed_at = excluded.completed_at,
  turn1_tokens = excluded.turn1_tokens, tokens_total = excluded.tokens_total,
  tokens_per_step = excluded.tokens_per_step, self_heal_count = excluded.self_heal_count,
  phase_transitions = excluded.phase_transitions, plan_bytes = excluded.plan_bytes,
  verify_ms_total = excluded.verify_ms_total,
  xplan_verdict = COALESCE(excluded.xplan_verdict, job_metrics.xplan_verdict)`;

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
  return new Set(rows.map((r) => String((r && r.name) || '').toLowerCase()).filter(Boolean));
}

function hasKpiColumns(db) {
  try {
    const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'job_metrics'").get();
    if (!tbl) return false;
    const cols = getTableColumns(db, 'job_metrics');
    return WAVE_KPI_EXTRA_COLUMNS.every((col) => cols.has(col.name.toLowerCase()));
  } catch (err) {
    void err;
    return false;
  }
}

function ensureKpiSchema(db) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    return { ok: false, addedColumns: [] };
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS job_metrics (
      metric_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, workspace_root TEXT,
      program_id TEXT, feature TEXT, wave_num INTEGER NOT NULL DEFAULT 1,
      executor_profile TEXT, steps_total INTEGER NOT NULL DEFAULT 0,
      first_pass_steps INTEGER NOT NULL DEFAULT 0, retry_count INTEGER NOT NULL DEFAULT 0,
      amendments_count INTEGER NOT NULL DEFAULT 0, remediation_passes INTEGER NOT NULL DEFAULT 0,
      defects_caught INTEGER NOT NULL DEFAULT 0, defects_resolved INTEGER NOT NULL DEFAULT 0,
      slice_cache_hits INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER NOT NULL DEFAULT 0,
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
  const tokensTotal = coerceNonNegInt(row.tokens_total, 0);
  return {
    metric_id: row.metric_id || '', workspace_hash: row.workspace_hash || '',
    workspace_root: row.workspace_root || '', program_id: row.program_id || '',
    feature: row.feature || null, wave_num: Math.max(1, coerceNonNegInt(row.wave_num, 1)),
    executor_profile: row.executor_profile || 'hydrogen',
    steps_total: stepsTotal, first_pass_steps: firstPassSteps,
    first_pass_rate: stepsTotal > 0 ? Number(((firstPassSteps / stepsTotal) * 100).toFixed(1)) : 100,
    retry_count: coerceNonNegInt(row.retry_count, 0), amendments_count: coerceNonNegInt(row.amendments_count, 0),
    remediation_passes: coerceNonNegInt(row.remediation_passes, 0), defects_caught: coerceNonNegInt(row.defects_caught, 0),
    defects_resolved: coerceNonNegInt(row.defects_resolved, 0), slice_cache_hits: coerceNonNegInt(row.slice_cache_hits, 0),
    duration_ms: coerceNonNegInt(row.duration_ms, 0), turn1_tokens: coerceNonNegInt(row.turn1_tokens, 0),
    tokens_total: tokensTotal, tokens_per_step: deriveTokensPerStep(row.tokens_per_step, tokensTotal, stepsTotal),
    self_heal_count: coerceNonNegInt(row.self_heal_count, 0), phase_transitions: coerceNonNegInt(row.phase_transitions, 0),
    plan_bytes: coerceNonNegInt(row.plan_bytes, 0), verify_ms_total: coerceNonNegInt(row.verify_ms_total, 0),
    xplan_verdict: row.xplan_verdict ? sanitiseAscii(row.xplan_verdict) : null, completed_at: row.completed_at || ''
  };
}

function extractWaveKpiFields(workspaceRoot, payload = {}, opts = {}) {
  const p = (payload && typeof payload === 'object') ? payload : {};
  const wsHash = plansDbContract.computeWorkspaceHash(workspaceRoot);
  const wsNorm = plansDbContract.normaliseWorkspaceRoot(workspaceRoot);
  const laneOpt = p.lane_id || p.laneId || (opts && opts.laneId);
  const partitionKey = plansDbContract.computeLanePartitionKey(workspaceRoot, laneOpt);
  const stepsTotal = coerceNonNegInt(p.steps_total, 0);
  const tokensTotal = coerceNonNegInt(p.tokens_total, 0);
  const rawVerdict = (p.xplan_verdict !== null && p.xplan_verdict !== undefined)
    ? String(p.xplan_verdict).trim() : '';
  return {
    metricId: p.metric_id
      ? sanitiseAscii(p.metric_id)
      : `MET-${wsHash}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
    wsHash, wsNorm,
    programId: p.program_id ? sanitiseAscii(p.program_id) : `PRG-${partitionKey}`,
    feature: p.feature ? sanitiseAscii(p.feature).slice(0, 240) : null,
    waveNum: Math.max(1, coerceNonNegInt(p.wave_num, 1)),
    execProfile: p.executor_profile ? sanitiseAscii(p.executor_profile) : 'hydrogen',
    stepsTotal,
    firstPassSteps: Math.min(stepsTotal > 0 ? stepsTotal : Number.MAX_SAFE_INTEGER, coerceNonNegInt(p.first_pass_steps, 0)),
    retryCount: coerceNonNegInt(p.retry_count, 0), amendmentsCount: coerceNonNegInt(p.amendments_count, 0),
    remediationPasses: coerceNonNegInt(p.remediation_passes, 0), defectsCaught: coerceNonNegInt(p.defects_caught, 0),
    defectsResolved: coerceNonNegInt(p.defects_resolved, 0), sliceCacheHits: coerceNonNegInt(p.slice_cache_hits, 0),
    durationMs: coerceNonNegInt(p.duration_ms, 0),
    nowIso: (opts && opts.nowIso) || p.completed_at || new Date().toISOString(),
    turn1Tokens: coerceNonNegInt(p.turn1_tokens, 0), tokensTotal,
    tokensPerStep: deriveTokensPerStep(p.tokens_per_step, tokensTotal, stepsTotal),
    selfHealCount: coerceNonNegInt(p.self_heal_count, 0), phaseTransitions: coerceNonNegInt(p.phase_transitions, 0),
    planBytes: coerceNonNegInt(p.plan_bytes, 0), verifyMsTotal: coerceNonNegInt(p.verify_ms_total, 0),
    xplanVerdict: rawVerdict ? sanitiseAscii(rawVerdict).slice(0, 64) : null
  };
}

function recordWaveKpiInSqlite(db, workspaceRoot, payload = {}, opts = {}) {
  if (!db || typeof db.prepare !== 'function') {
    return { ok: false, available: false, saved: false };
  }
  try {
    if (!opts.skipEnsureSchema) ensureKpiSchema(db);
    const f = extractWaveKpiFields(workspaceRoot, payload, opts);
    db.prepare(KPI_UPSERT_SQL).run(
      f.metricId, f.wsHash, f.wsNorm, f.programId, f.feature, f.waveNum,
      f.execProfile, f.stepsTotal, f.firstPassSteps, f.retryCount, f.amendmentsCount,
      f.remediationPasses, f.defectsCaught, f.defectsResolved, f.sliceCacheHits,
      f.durationMs, f.nowIso, f.turn1Tokens, f.tokensTotal, f.tokensPerStep,
      f.selfHealCount, f.phaseTransitions, f.planBytes, f.verifyMsTotal, f.xplanVerdict
    );
    return {
      ok: true, available: true, saved: true,
      metricId: f.metricId, workspaceHash: f.wsHash, waveNum: f.waveNum,
      kpi: {
        turn1_tokens: f.turn1Tokens, tokens_total: f.tokensTotal,
        tokens_per_step: f.tokensPerStep, self_heal_count: f.selfHealCount,
        phase_transitions: f.phaseTransitions, plan_bytes: f.planBytes,
        verify_ms_total: f.verifyMsTotal, xplan_verdict: f.xplanVerdict
      }
    };
  } catch (err) {
    return {
      ok: false, available: false, saved: false,
      error: err && err.message ? sanitiseAscii(err.message) : 'kpi_write_error'
    };
  }
}

function computeWaveDelta(latest, prior) {
  if (!latest || !prior) return null;
  const pct = (curr, prev) => (prev > 0 ? Number((((curr - prev) / prev) * 100).toFixed(1)) : null);
  return {
    from_wave: prior.wave_num, to_wave: latest.wave_num,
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

function buildEmptyKpiLedgerResult(ok, available, withSummary, error) {
  const res = {
    ok, available, entries: [], latest: null, prior: null,
    delta: null, rollingAverages: null,
    summary: withSummary ? { totalWaves: 0, latest: null, prior: null, delta: null, rollingAverages: null } : null
  };
  if (error) res.error = error;
  return res;
}

function queryWaveKpiLedgerInSqlite(db, workspaceRoot, opts = {}) {
  if (!db || typeof db.prepare !== 'function') {
    return buildEmptyKpiLedgerResult(true, false, false);
  }
  try {
    const tbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'job_metrics'").get();
    if (!tbl) return buildEmptyKpiLedgerResult(true, true, true);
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
    const summary = { totalWaves: entries.length, latest, prior, delta, rollingAverages };
    return { ok: true, available: true, workspaceHash: wsHash, entries, latest, prior, delta, rollingAverages, summary };
  } catch (err) {
    const msg = err && err.message ? sanitiseAscii(err.message) : 'kpi_query_error';
    return buildEmptyKpiLedgerResult(false, false, false, msg);
  }
}

function formatSignedNumber(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return 'n/a';
  const num = Number(n);
  return num > 0 ? `+${num}` : String(num);
}

function formatWaveKpiAnirSummary(summaryOrResult) {
  if (!summaryOrResult || typeof summaryOrResult !== 'object') return '';
  const summary = (summaryOrResult.summary && typeof summaryOrResult.summary === 'object')
    ? summaryOrResult.summary : summaryOrResult;
  const totalWaves = coerceNonNegInt(summary.totalWaves, summary.latest ? 1 : 0);
  const latest = summary.latest;
  if (!totalWaves || !latest) return '';
  const avg = summary.rollingAverages || {};
  const delta = summary.delta || null;
  const parts = [
    `WAVES=${totalWaves}`, `LAST_W=${latest.wave_num}`,
    `TOK_T1=${latest.turn1_tokens}`, `TOK_TOT=${latest.tokens_total}`,
    `TOK_STEP=${latest.tokens_per_step}`, `HEALS=${latest.self_heal_count}`,
    `PHASES=${latest.phase_transitions}`, `PLAN_B=${latest.plan_bytes}`,
    `VERIFY_MS=${latest.verify_ms_total}`, `VERDICT=${latest.xplan_verdict || 'NONE'}`
  ];
  if (delta) {
    const pctPart = delta.tokens_total_pct !== null ? `(${formatSignedNumber(delta.tokens_total_pct)}%)` : '';
    parts.push(`DELTA_TOK=${formatSignedNumber(delta.tokens_total)}${pctPart}`);
    parts.push(`DELTA_VMS=${formatSignedNumber(delta.verify_ms_total)}`);
  }
  if (avg.avg_tokens_total !== undefined) {
    parts.push(`AVG_TOK=${avg.avg_tokens_total}`, `AVG_VMS=${avg.avg_verify_ms_total}`);
  }
  return `[WAVE_KPI: ${parts.join(' | ')}]`;
}

module.exports = {
  WAVE_KPI_EXTRA_COLUMNS, sanitiseAscii, coerceNonNegInt, coerceNonNegFloat,
  deriveTokensPerStep, getTableColumns, hasKpiColumns, ensureKpiSchema,
  normaliseWaveKpiRow, recordWaveKpiInSqlite, computeWaveDelta,
  computeRollingAverages, queryWaveKpiLedgerInSqlite, formatSignedNumber,
  formatWaveKpiAnirSummary
};
