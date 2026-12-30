'use strict';

/**
 * planning-guard v7.0.1 - L1 SQLite Plan Archive Pin & Delete Mutations (pg_db_archives_mutate.js)
 * Architecture: Flat 185-File Acyclic DAG (L1: zero local imports, pure functions over ctx)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

function pinPlanArchiveInSqlite(ctx, workspaceRoot, archiveId, collectionName, opts = {}) {
  const cleanId = ctx.sanitiseAscii(archiveId || '').trim();
  const cleanColl = ctx.sanitiseAscii(collectionName || '').trim();
  if (!cleanId) return { ok: false, available: true, error: 'ARCHIVE_ID_REQUIRED', detail: 'archive_id is required to pin an archive.' };
  if (!cleanColl) return { ok: false, available: true, error: 'COLLECTION_REQUIRED', detail: 'A non-empty collection name is required to pin an archive permanently.' };
  const localDb = !opts.db;
  const db = opts.db || ctx.openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, error: 'DB_UNAVAILABLE' };
  try {
    const laneId = ctx.resolveLaneOpt(opts);
    const wsHash = ctx.computeLanePartitionKey(workspaceRoot, laneId);
    const existing = ctx.prep(db, 'SELECT archive_id, compression_codec, stored_bytes, raw_bytes FROM plan_archives WHERE archive_id = ? AND workspace_hash = ?').get(cleanId, wsHash);
    if (!existing) {
      return { ok: false, available: true, error: 'ARCHIVE_NOT_FOUND', archiveId: cleanId };
    }
    const nowIso = opts.nowIso || new Date().toISOString();
    ctx.prep(db, `
      UPDATE plan_archives
      SET collection_name = ?,
          retention_mode = 'permanent',
          ttl_days = NULL,
          expires_at = NULL,
          updated_at = ?
      WHERE archive_id = ? AND workspace_hash = ?
    `).run(cleanColl, nowIso, cleanId, wsHash);

    const brotliUpgrade = ctx.upgradeCollectionToBrotliInSqlite(workspaceRoot, cleanColl, { db, nowIso, laneId, force: opts.forceBrotli === true });
    const updated = ctx.prep(db, 'SELECT compression_codec, stored_bytes, raw_bytes FROM plan_archives WHERE archive_id = ? AND workspace_hash = ?').get(cleanId, wsHash);
    return {
      ok: true,
      available: true,
      pinned: true,
      archiveId: cleanId,
      collectionName: cleanColl,
      retentionMode: 'permanent',
      expiresAt: null,
      codec: updated ? updated.compression_codec : existing.compression_codec,
      storedBytes: updated ? Number(updated.stored_bytes) : Number(existing.stored_bytes),
      rawBytes: updated ? Number(updated.raw_bytes) : Number(existing.raw_bytes),
      brotliUpgrade
    };
  } finally {
    if (localDb) ctx.closePlansDb(db);
  }
}

function deletePlanArchiveInSqlite(ctx, workspaceRoot, opts = {}) {
  const cleanId = opts.archiveId ? ctx.sanitiseAscii(opts.archiveId).trim() : '';
  const cleanColl = opts.collection ? ctx.sanitiseAscii(opts.collection).trim() : '';
  if (!cleanId && !cleanColl) {
    return { ok: false, available: true, error: 'TARGET_REQUIRED', detail: 'Provide archive_id or collection to delete.' };
  }
  const localDb = !opts.db;
  const db = opts.db || ctx.openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, error: 'DB_UNAVAILABLE' };
  try {
    const wsHash = ctx.computeLanePartitionKey(workspaceRoot, ctx.resolveLaneOpt(opts));
    const rows = cleanId
      ? ctx.prep(db, `
          SELECT archive_id, collection_name, feature, wave_num, status, retention_mode, stored_bytes, archived_at
          FROM plan_archives
          WHERE workspace_hash = ? AND archive_id = ?
        `).all(wsHash, cleanId)
      : ctx.prep(db, `
          SELECT archive_id, collection_name, feature, wave_num, status, retention_mode, stored_bytes, archived_at
          FROM plan_archives
          WHERE workspace_hash = ? AND collection_name = ?
          ORDER BY archived_at DESC
        `).all(wsHash, cleanColl);

    if (rows.length === 0) {
      return { ok: false, available: true, error: 'ARCHIVE_NOT_FOUND', matchedCount: 0 };
    }

    const targets = rows.map(r => ({
      archive_id: r.archive_id,
      collection_name: r.collection_name || null,
      feature: r.feature,
      wave_num: Number(r.wave_num) || 1,
      status: r.status,
      retention_mode: r.retention_mode,
      stored_bytes: Number(r.stored_bytes) || 0,
      archived_at: r.archived_at
    }));

    if (opts.confirm !== true) {
      return {
        ok: true,
        available: true,
        dryRun: true,
        deleted: false,
        confirmRequired: true,
        matchedCount: targets.length,
        targets,
        warning: `DRY-RUN PREVIEW ONLY: Zero rows deleted. ${targets.length} archive(s) matched. Re-run with confirm: true to permanently delete.`
      };
    }

    const delRes = cleanId
      ? ctx.prep(db, 'DELETE FROM plan_archives WHERE workspace_hash = ? AND archive_id = ?').run(wsHash, cleanId)
      : ctx.prep(db, 'DELETE FROM plan_archives WHERE workspace_hash = ? AND collection_name = ?').run(wsHash, cleanColl);
    return {
      ok: true,
      available: true,
      dryRun: false,
      deleted: true,
      confirmRequired: false,
      deletedCount: Number(delRes && delRes.changes) || 0,
      targets
    };
  } finally {
    if (localDb) ctx.closePlansDb(db);
  }
}

module.exports = {
  pinPlanArchiveInSqlite,
  deletePlanArchiveInSqlite
};
