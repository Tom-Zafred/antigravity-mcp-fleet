/**
 * planning-guard v7.0.1 - Workspace Defaults Persistence (pg_db_defaults.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_db_core, ./pg_db_schema, ./pg_db_conn)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const pgDbCore = require('./pg_db_core');
const pgDbSchema = require('./pg_db_schema');
const pgDbConn = require('./pg_db_conn');

const {
  prep,
  closePlansDb,
  normaliseWorkspaceRoot,
  computeWorkspaceHash
} = pgDbCore;

const { ensureV5SqliteNativePlanningTables } = pgDbSchema;
const { openPlansDb } = pgDbConn;

const EXTRAS_DIRECT_KEYS = [
  'probe', 'fast_verify', 'assert', 'vcs', 'contract', 'no_collision', 'defer_gist_sync'
];

const EXTRAS_ALIAS_PAIRS = [
  ['bom', 'BOM'],
  ['shift_left_mode', 'shiftLeftMode'],
  ['shift_left_exempt', 'shiftLeftExempt'],
  ['post_edit_minify_cmd', 'postEditMinifyCmd'],
  ['companion_rules', 'companionRules'],
  ['build_cmd', 'buildCmd'],
  ['uat_profile', 'uatProfile'],
  ['autonomy_tier', 'autonomyTier']
];

function safeJsonParseOrNull(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') return raw;
  try { return JSON.parse(raw); } catch (_) { return null; }
}

function normaliseCompanionRules(rawRules) {
  if (Array.isArray(rawRules)) {
    const cleaned = [];
    for (const item of rawRules) {
      if (typeof item === 'string') {
        const s = item.trim();
        if (s) cleaned.push(s);
      } else if (item && typeof item === 'object') {
        const trigger = String(item.trigger || item.match || item.pattern || '').trim();
        const rawComps = Array.isArray(item.companions)
          ? item.companions
          : (typeof item.companions === 'string'
            ? item.companions.split(/[,;]/)
            : (item.companion ? [item.companion] : []));
        const companions = rawComps.map(c => String(c || '').trim()).filter(Boolean);
        if (trigger && companions.length > 0) {
          cleaned.push({ trigger, companions });
        }
      }
    }
    return cleaned;
  }
  if (typeof rawRules === 'string') {
    const s = rawRules.trim();
    return s ? [s] : [];
  }
  return undefined;
}

function normaliseWorkspaceDefaultsExtras(src, prev) {
  const extras = { ...(prev.extras && typeof prev.extras === 'object' ? prev.extras : {}) };
  for (const k of EXTRAS_DIRECT_KEYS) {
    if (src[k] !== undefined) extras[k] = src[k];
  }
  for (const [canonKey, altKey] of EXTRAS_ALIAS_PAIRS) {
    if (src[canonKey] !== undefined) {
      extras[canonKey] = src[canonKey];
      delete extras[altKey];
    } else if (src[altKey] !== undefined) {
      extras[canonKey] = src[altKey];
      delete extras[altKey];
    }
  }
  if (src.extras && typeof src.extras === 'object') {
    Object.assign(extras, src.extras);
    for (const [canonKey, altKey] of EXTRAS_ALIAS_PAIRS) {
      if (src.extras[altKey] !== undefined && extras[canonKey] === undefined) {
        extras[canonKey] = src.extras[altKey];
      }
      delete extras[altKey];
    }
  }
  if (extras.companion_rules !== undefined) {
    const normRules = normaliseCompanionRules(extras.companion_rules);
    if (normRules !== undefined) extras.companion_rules = normRules;
    else delete extras.companion_rules;
  }
  if (extras.build_cmd !== undefined) {
    const b = String(extras.build_cmd || '').trim();
    if (b) extras.build_cmd = b;
    else delete extras.build_cmd;
  }
  if (extras.uat_profile !== undefined) {
    if (typeof extras.uat_profile === 'string') {
      const u = extras.uat_profile.trim();
      if (u) extras.uat_profile = u;
      else delete extras.uat_profile;
    } else if (!extras.uat_profile || typeof extras.uat_profile !== 'object') {
      delete extras.uat_profile;
    }
  }
  if (extras.autonomy_tier !== undefined) {
    const rawTier = extras.autonomy_tier;
    const numTier = (typeof rawTier === 'number' || (typeof rawTier === 'string' && rawTier.trim() !== '')) ? Number(rawTier) : NaN;
    if (Number.isInteger(numTier) && numTier >= 0 && numTier <= 3) {
      extras.autonomy_tier = numTier;
    } else {
      delete extras.autonomy_tier;
    }
  }
  return extras;
}

function normaliseWorkspaceDefaultsPayload(rawDefaults = {}, prevDefaults = null) {
  const src = (rawDefaults && typeof rawDefaults === 'object') ? rawDefaults : {};
  const prev = (prevDefaults && typeof prevDefaults === 'object') ? prevDefaults : {};
  const pick = (a, b, fallback) => {
    if (a !== undefined) return a;
    if (b !== undefined) return b;
    return fallback;
  };
  const hygieneVal = pick(src.hygiene, src.default_hygiene, prev.hygiene !== undefined ? prev.hygiene : null);
  const sweepVal = pick(src.sweep, src.default_sweep, prev.sweep !== undefined ? prev.sweep : null);
  const completeVal = pick(src.complete, src.default_complete, prev.complete !== undefined ? prev.complete : null);
  const rawTimeout = pick(src.verify_timeout_ms, src.default_verify_timeout_ms, prev.verify_timeout_ms !== undefined ? prev.verify_timeout_ms : 60000);
  const parsedTimeout = Number(rawTimeout);
  const verifyTimeoutMs = Number.isFinite(parsedTimeout)
    ? Math.max(5000, Math.min(240000, Math.trunc(parsedTimeout)))
    : 60000;
  const rawProfile = String(pick(src.executor_profile, src.default_executor_profile, prev.executor_profile || 'helium')).toLowerCase();
  const executorProfile = rawProfile === 'neon_high' ? 'neon_high' : (rawProfile === 'hydrogen' ? 'hydrogen' : 'helium');
  const extras = normaliseWorkspaceDefaultsExtras(src, prev);
  return {
    hygiene: hygieneVal,
    sweep: sweepVal,
    complete: completeVal,
    verify_timeout_ms: verifyTimeoutMs,
    executor_profile: executorProfile,
    extras
  };
}

function getWorkspaceDefaultsInSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: true, available: false, found: false, defaults: null };
  try {
    const tbl = prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'workspace_defaults'").get();
    if (!tbl) return { ok: true, available: true, found: false, defaults: null };
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const row = prep(db, 'SELECT * FROM workspace_defaults WHERE workspace_hash = ?').get(wsHash);
    if (!row) return { ok: true, available: true, found: false, defaults: null };
    return {
      ok: true,
      available: true,
      found: true,
      workspaceHash: wsHash,
      defaults: {
        hygiene: safeJsonParseOrNull(row.default_hygiene_json),
        sweep: safeJsonParseOrNull(row.default_sweep_json),
        complete: safeJsonParseOrNull(row.default_complete_json),
        verify_timeout_ms: Number(row.default_verify_timeout_ms) || 60000,
        executor_profile: row.default_executor_profile || 'helium',
        extras: safeJsonParseOrNull(row.extras_json) || {},
        updated_at: row.updated_at
      }
    };
  } catch (_) {
    return { ok: false, available: false, found: false, defaults: null };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function upsertWorkspaceDefaultsInSqlite(workspaceRoot, defaultsObj = {}, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, saved: false, defaults: null };
  try {
    ensureV5SqliteNativePlanningTables(db);
    const wsHash = computeWorkspaceHash(workspaceRoot);
    const wsNorm = normaliseWorkspaceRoot(workspaceRoot);
    const nowIso = opts.nowIso || new Date().toISOString();
    const prev = (opts.merge !== false)
      ? (getWorkspaceDefaultsInSqlite(workspaceRoot, { db }).defaults || null)
      : null;
    const norm = normaliseWorkspaceDefaultsPayload(defaultsObj, prev);
    prep(db, `
      INSERT INTO workspace_defaults (
        workspace_hash, workspace_root, default_hygiene_json, default_sweep_json,
        default_complete_json, default_verify_timeout_ms, default_executor_profile,
        extras_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(workspace_hash) DO UPDATE SET
        workspace_root = excluded.workspace_root,
        default_hygiene_json = excluded.default_hygiene_json,
        default_sweep_json = excluded.default_sweep_json,
        default_complete_json = excluded.default_complete_json,
        default_verify_timeout_ms = excluded.default_verify_timeout_ms,
        default_executor_profile = excluded.default_executor_profile,
        extras_json = excluded.extras_json,
        updated_at = excluded.updated_at
    `).run(
      wsHash,
      wsNorm,
      norm.hygiene !== null && norm.hygiene !== undefined ? JSON.stringify(norm.hygiene) : null,
      norm.sweep !== null && norm.sweep !== undefined ? JSON.stringify(norm.sweep) : null,
      norm.complete !== null && norm.complete !== undefined ? JSON.stringify(norm.complete) : null,
      norm.verify_timeout_ms,
      norm.executor_profile,
      Object.keys(norm.extras || {}).length > 0 ? JSON.stringify(norm.extras) : null,
      nowIso
    );
    return { ok: true, available: true, saved: true, workspaceHash: wsHash, defaults: norm };
  } catch (err) {
    return { ok: false, available: false, saved: false, error: String((err && err.message) || err) };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

module.exports = {
  safeJsonParseOrNull,
  normaliseWorkspaceDefaultsPayload,
  getWorkspaceDefaultsInSqlite,
  upsertWorkspaceDefaultsInSqlite
};
