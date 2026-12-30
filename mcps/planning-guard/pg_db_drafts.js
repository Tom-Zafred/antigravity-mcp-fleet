/**
 * planning-guard v7.0.1 - Plan Draft SQLite Persistence (pg_db_drafts.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_db_core, ./pg_db_schema, ./pg_db_conn, ./pg_db_defaults, ./pg_db_draft_helpers)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const pgDbCore = require('./pg_db_core');
const pgDbSchema = require('./pg_db_schema');
const pgDbConn = require('./pg_db_conn');
const pgDbDefaults = require('./pg_db_defaults');
const pgDbDraftHelpers = require('./pg_db_draft_helpers');

const {
  prep,
  closePlansDb,
  normaliseWorkspaceRoot,
  resolveLaneOpt,
  computeLanePartitionKey
} = pgDbCore;

const { ensureV5SqliteNativePlanningTables } = pgDbSchema;
const { openPlansDb } = pgDbConn;
const { safeJsonParseOrNull } = pgDbDefaults;
const {
  buildDraftStartObject,
  buildDraftAppendObject,
  buildDraftPatchStepObject,
  buildDraftPatchOpObject
} = pgDbDraftHelpers;

function loadPlanDraftFromSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: true, available: false, found: false, draft: null };
  try {
    const tbl = prep(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'plan_drafts'").get();
    if (!tbl) return { ok: true, available: true, found: false, draft: null };
    const laneId = resolveLaneOpt(opts);
    const wsHash = computeLanePartitionKey(workspaceRoot, laneId);
    const row = prep(db, 'SELECT * FROM plan_drafts WHERE workspace_hash = ?').get(wsHash);
    if (!row) return { ok: true, available: true, found: false, draft: null, laneId };
    return {
      ok: true,
      available: true,
      found: true,
      laneId,
      workspaceHash: wsHash,
      draft: {
        draft_id: row.draft_id,
        workspace_hash: row.workspace_hash,
        workspace_root: row.workspace_root,
        feature: row.feature,
        wave_num: Number(row.wave_num) || 1,
        executor_profile: row.executor_profile || 'helium',
        wave_program: safeJsonParseOrNull(row.wave_program_json),
        blind_spots: safeJsonParseOrNull(row.blind_spots_json) || [],
        workspace_defaults: safeJsonParseOrNull(row.workspace_defaults_json),
        step_deps: safeJsonParseOrNull(row.step_deps_json) || {},
        steps: safeJsonParseOrNull(row.steps_json) || [],
        ir_ops: safeJsonParseOrNull(row.ir_ops_json) || [],
        compiled_patches: safeJsonParseOrNull(row.compiled_patches_json) || [],
        meta: safeJsonParseOrNull(row.meta_json) || {},
        chunk_count: Number(row.chunk_count) || 1,
        created_at: row.created_at,
        updated_at: row.updated_at
      }
    };
  } catch (err) {
    return { ok: false, available: false, found: false, draft: null, error: String((err && err.message) || err) };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function deletePlanDraftFromSqlite(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, deleted: false };
  try {
    ensureV5SqliteNativePlanningTables(db);
    const laneId = resolveLaneOpt(opts);
    const wsHash = computeLanePartitionKey(workspaceRoot, laneId);
    const info = prep(db, 'DELETE FROM plan_drafts WHERE workspace_hash = ?').run(wsHash);
    return { ok: true, available: true, deleted: Number(info && info.changes) > 0, workspaceHash: wsHash, laneId };
  } catch (err) {
    return { ok: false, available: false, deleted: false, error: String((err && err.message) || err) };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function persistPlanDraftRow(db, wsHash, wsNorm, nextDraft) {
  prep(db, `
    INSERT INTO plan_drafts (
      workspace_hash, workspace_root, draft_id, feature, wave_num, executor_profile,
      wave_program_json, blind_spots_json, workspace_defaults_json, step_deps_json,
      steps_json, ir_ops_json, compiled_patches_json, meta_json, chunk_count,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(workspace_hash) DO UPDATE SET
      workspace_root = excluded.workspace_root,
      draft_id = excluded.draft_id,
      feature = excluded.feature,
      wave_num = excluded.wave_num,
      executor_profile = excluded.executor_profile,
      wave_program_json = excluded.wave_program_json,
      blind_spots_json = excluded.blind_spots_json,
      workspace_defaults_json = excluded.workspace_defaults_json,
      step_deps_json = excluded.step_deps_json,
      steps_json = excluded.steps_json,
      ir_ops_json = excluded.ir_ops_json,
      compiled_patches_json = excluded.compiled_patches_json,
      meta_json = excluded.meta_json,
      chunk_count = excluded.chunk_count,
      updated_at = excluded.updated_at
  `).run(
    wsHash, wsNorm, nextDraft.draft_id, nextDraft.feature, nextDraft.wave_num, nextDraft.executor_profile,
    nextDraft.wave_program !== null && nextDraft.wave_program !== undefined ? JSON.stringify(nextDraft.wave_program) : null,
    JSON.stringify(nextDraft.blind_spots || []),
    nextDraft.workspace_defaults !== null && nextDraft.workspace_defaults !== undefined ? JSON.stringify(nextDraft.workspace_defaults) : null,
    JSON.stringify(nextDraft.step_deps || {}),
    JSON.stringify(nextDraft.steps || []),
    JSON.stringify(nextDraft.ir_ops || []),
    JSON.stringify(nextDraft.compiled_patches || []),
    JSON.stringify(nextDraft.meta || {}),
    nextDraft.chunk_count, nextDraft.created_at, nextDraft.updated_at
  );
}

function savePlanDraftInSqlite(workspaceRoot, payload = {}, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, error: 'SQLite DatabaseSync unavailable' };
  try {
    ensureV5SqliteNativePlanningTables(db);
    const laneId = resolveLaneOpt(opts, payload);
    const wsHash = computeLanePartitionKey(workspaceRoot, laneId);
    const wsNorm = normaliseWorkspaceRoot(workspaceRoot);
    const nowIso = opts.nowIso || new Date().toISOString();
    const mode = String(opts.mode || payload.mode || 'draft_start').toLowerCase();
    const existingRes = loadPlanDraftFromSqlite(workspaceRoot, { db, laneId });
    const prev = (existingRes && existingRes.found) ? existingRes.draft : null;
    if ((mode === 'draft_append' || mode === 'patch_step' || mode === 'patch_op') && !prev) {
      return {
        ok: false,
        available: true,
        code: 'DRAFT_NOT_FOUND',
        error: `No active plan draft found for workspace; invoke mode="draft_start" before "${mode}".`
      };
    }
    let nextDraft;
    if (mode === 'draft_start') {
      nextDraft = buildDraftStartObject(wsHash, wsNorm, payload, nowIso);
    } else if (mode === 'draft_append') {
      nextDraft = buildDraftAppendObject(prev, payload, nowIso);
    } else if (mode === 'patch_step') {
      const res = buildDraftPatchStepObject(prev, payload, opts, nowIso);
      if (res.errorResult) return res.errorResult;
      nextDraft = res.nextDraft;
    } else if (mode === 'patch_op') {
      const res = buildDraftPatchOpObject(prev, payload, opts, nowIso);
      if (res.errorResult) return res.errorResult;
      nextDraft = res.nextDraft;
    } else {
      return {
        ok: false,
        available: true,
        code: 'INVALID_DRAFT_MODE',
        error: `Unsupported draft mode "${mode}".`
      };
    }
    persistPlanDraftRow(db, wsHash, wsNorm, nextDraft);
    return {
      ok: true,
      available: true,
      draftId: nextDraft.draft_id,
      workspaceHash: wsHash,
      laneId,
      mode,
      chunkCount: nextDraft.chunk_count,
      stepCount: nextDraft.steps.filter(Boolean).length,
      opCount: nextDraft.ir_ops.length,
      draft: nextDraft
    };
  } catch (err) {
    return { ok: false, available: false, error: String((err && err.message) || err) };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

module.exports = {
  loadPlanDraftFromSqlite,
  deletePlanDraftFromSqlite,
  savePlanDraftInSqlite
};
