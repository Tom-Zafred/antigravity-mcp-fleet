/**
 * planning-guard v7.0.1 - Adaptive Verify Timing Persistence and Bounds (pg_db_timings.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_db_core, ./pg_db_schema, ./pg_db_conn, ./pg_db_defaults + Node builtins)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const crypto = require('node:crypto');
const pgDbCore = require('./pg_db_core');
const pgDbSchema = require('./pg_db_schema');
const pgDbConn = require('./pg_db_conn');
const pgDbDefaults = require('./pg_db_defaults');

const {
  prep,
  closePlansDb,
  computeWorkspaceHash,
  sanitiseAscii
} = pgDbCore;

const { ensureV5SqliteNativePlanningTables } = pgDbSchema;
const { openPlansDb } = pgDbConn;
const { getWorkspaceDefaultsInSqlite } = pgDbDefaults;

function computeVerifyCmdHash(verifyCmd) {
  const norm = sanitiseAscii(String(verifyCmd || '').replace(/\s+/g, ' ').trim()).toLowerCase();
  return crypto.createHash('sha256').update(norm, 'utf8').digest('hex').slice(0, 24);
}

function recordVerifyTimingInSqlite(workspaceRoot, verifyCmd, durationMs, opts = {}) {
  const cmdStr = sanitiseAscii(String(verifyCmd || '').trim());
  if (!cmdStr) return { ok: false, available: false, recorded: false };
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, recorded: false };
  try {
    ensureV5SqliteNativePlanningTables(db);
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const cmdHash = computeVerifyCmdHash(cmdStr);
    const preview = cmdStr.slice(0, 200);
    const dur = Math.max(0, Math.trunc(Number(durationMs) || 0));
    const exitCode = Number.isFinite(Number(opts.exitCode)) ? Math.trunc(Number(opts.exitCode)) : 0;
    const nowIso = opts.nowIso || new Date().toISOString();
    prep(db, `
      INSERT INTO verify_timings (workspace_hash, cmd_hash, cmd_preview, duration_ms, exit_code, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(wsHash, cmdHash, preview, dur, exitCode, nowIso);
    prep(db, `
      DELETE FROM verify_timings
      WHERE workspace_hash = ? AND cmd_hash = ?
        AND timing_id NOT IN (
          SELECT timing_id FROM verify_timings
          WHERE workspace_hash = ? AND cmd_hash = ?
          ORDER BY recorded_at DESC, timing_id DESC
          LIMIT 50
        )
    `).run(wsHash, cmdHash, wsHash, cmdHash);
    return { ok: true, available: true, recorded: true, workspaceHash: wsHash, cmdHash, durationMs: dur };
  } catch (err) {
    return { ok: false, available: false, recorded: false, error: String((err && err.message) || err) };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function resolveAdaptiveTimingSamples(db, workspaceRoot, wsHash, verifyCmd) {
  const cmdStr = sanitiseAscii(String(verifyCmd || '').trim());
  let wsDefaultMs = null;
  try {
    const defRes = getWorkspaceDefaultsInSqlite(workspaceRoot, { db });
    if (defRes && defRes.found && defRes.defaults && Number.isFinite(Number(defRes.defaults.verify_timeout_ms))) {
      wsDefaultMs = Math.max(5000, Math.min(240000, Math.trunc(Number(defRes.defaults.verify_timeout_ms))));
    }
  } catch (defErr) {
    void defErr;
  }
  const tbl = prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'verify_timings'").get();
  let samples = [];
  if (tbl && cmdStr) {
    const cmdHash = computeVerifyCmdHash(cmdStr);
    const rows = prep(db, `
      SELECT duration_ms FROM verify_timings
      WHERE workspace_hash = ? AND cmd_hash = ?
      ORDER BY recorded_at DESC, timing_id DESC
      LIMIT 30
    `).all(wsHash, cmdHash);
    samples = rows.map(r => Number(r.duration_ms)).filter(n => Number.isFinite(n) && n >= 0);
  }
  return { wsDefaultMs, samples };
}

function computeBoundedTimeoutResult(samples, clampedReq, minFloor, maxCeil, wsDefaultMs, opts) {
  if (samples.length > 0) {
    const sorted = samples.slice().sort((a, b) => a - b);
    const p95Idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
    const p95Ms = sorted[p95Idx];
    const adaptiveMs = Math.max(minFloor, Math.min(maxCeil, Math.ceil(p95Ms * 1.5)));
    let finalMs = adaptiveMs;
    let source = 'adaptive_p95';
    if (clampedReq !== null) {
      if (clampedReq < 60000 && opts.overrideExplicit !== true) {
        finalMs = clampedReq;
        source = 'explicit_low';
      } else {
        finalMs = Math.max(clampedReq, adaptiveMs);
        source = finalMs > clampedReq ? 'adaptive_p95' : 'explicit';
      }
    } else if (wsDefaultMs !== null && wsDefaultMs > finalMs) {
      finalMs = Math.min(maxCeil, wsDefaultMs);
      source = 'workspace_default';
    }
    return { ok: true, available: true, timeoutMs: finalMs, p95Ms, adaptiveMs, sampleCount: samples.length, workspaceDefaultMs: wsDefaultMs, source };
  }
  if (clampedReq !== null) {
    return { ok: true, available: true, timeoutMs: clampedReq, p95Ms: null, sampleCount: 0, workspaceDefaultMs: wsDefaultMs, source: 'explicit' };
  }
  if (wsDefaultMs !== null) {
    return { ok: true, available: true, timeoutMs: wsDefaultMs, p95Ms: null, sampleCount: 0, workspaceDefaultMs: wsDefaultMs, source: 'workspace_default' };
  }
  return { ok: true, available: true, timeoutMs: minFloor, p95Ms: null, sampleCount: 0, workspaceDefaultMs: null, source: 'default' };
}

function getAdaptiveVerifyTimeoutMs(workspaceRoot, verifyCmd, opts = {}) {
  const isFullSuiteDiscovery = /\b(?:unittest\s+discover|pytest\b|dotnet\s+test|npm\s+test)\b/i.test(String(verifyCmd || ''));
  const defaultFloor = isFullSuiteDiscovery ? 180000 : 60000;
  const minFloor = Number.isFinite(Number(opts.minMs))
    ? Math.max(5000, Math.min(240000, Math.trunc(Number(opts.minMs))))
    : defaultFloor;
  const maxCeil = Number.isFinite(Number(opts.maxMs))
    ? Math.max(minFloor, Math.min(240000, Math.trunc(Number(opts.maxMs))))
    : 240000;
  const reqRaw = opts.requestedTimeoutMs !== undefined ? Number(opts.requestedTimeoutMs) : NaN;
  const clampedReq = Number.isFinite(reqRaw) ? Math.max(5000, Math.min(240000, Math.trunc(reqRaw))) : null;
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) {
    return { ok: true, available: false, timeoutMs: clampedReq !== null ? clampedReq : minFloor, p95Ms: null, sampleCount: 0, source: clampedReq !== null ? 'explicit' : 'default' };
  }
  try {
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const { wsDefaultMs, samples } = resolveAdaptiveTimingSamples(db, workspaceRoot, wsHash, verifyCmd);
    return computeBoundedTimeoutResult(samples, clampedReq, minFloor, maxCeil, wsDefaultMs, opts);
  } catch (err) {
    void err;
    return { ok: true, available: false, timeoutMs: clampedReq !== null ? clampedReq : minFloor, p95Ms: null, sampleCount: 0, source: 'fallback' };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

module.exports = {
  computeVerifyCmdHash,
  recordVerifyTimingInSqlite,
  getAdaptiveVerifyTimeoutMs
};
