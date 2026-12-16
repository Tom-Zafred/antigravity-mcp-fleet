'use strict';

/**
 * planning-guard v5.4.0 - L1 SQLite Plan Archive, Invariant, UI Baseline & Precision Browser Plan Store (pg_db_archives.js)
 * Architecture: Flat 14-File Acyclic DAG (L1: Node builtins + ./pg_state + ./plans_db_contract)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const pgState = require('./pg_state');
const plansDbContract = require('./plans_db_contract');

function createArchiveStore(deps = {}) {
  const safeDeps = (deps && typeof deps === 'object') ? deps : {};

  const openPlansDb = typeof safeDeps.openPlansDb === 'function'
    ? safeDeps.openPlansDb
    : () => null;
  const closePlansDb = typeof safeDeps.closePlansDb === 'function'
    ? safeDeps.closePlansDb
    : () => false;
  const prep = typeof safeDeps.prep === 'function'
    ? safeDeps.prep
    : (db, sql) => (db && typeof db.prepare === 'function' ? db.prepare(sql) : null);
  const hasWave2Tables = typeof safeDeps.hasWave2Tables === 'function'
    ? safeDeps.hasWave2Tables
    : () => false;
  const normaliseWorkspaceRoot = typeof safeDeps.normaliseWorkspaceRoot === 'function'
    ? safeDeps.normaliseWorkspaceRoot
    : (workspaceRoot) => plansDbContract.normaliseWorkspaceRoot(workspaceRoot);
  const computeWorkspaceHash = typeof safeDeps.computeWorkspaceHash === 'function'
    ? safeDeps.computeWorkspaceHash
    : (workspaceRoot) => plansDbContract.computeWorkspaceHash(workspaceRoot);
  const computeLanePartitionKey = typeof safeDeps.computeLanePartitionKey === 'function'
    ? safeDeps.computeLanePartitionKey
    : (workspaceRoot, laneId) => plansDbContract.computeLanePartitionKey(workspaceRoot, laneId);
  const resolveLaneOpt = typeof safeDeps.resolveLaneOpt === 'function'
    ? safeDeps.resolveLaneOpt
    : (opts, fallbackObj) => {
        const o = (opts && typeof opts === 'object') ? opts : {};
        const f = (fallbackObj && typeof fallbackObj === 'object') ? fallbackObj : {};
        const raw = o.laneId || o.lane_id || o.lane || o.channel_name || f.laneId || f.lane_id || f.lane || f.channel_name || '';
        return plansDbContract.normalizeLaneId(raw);
      };
  const sanitiseAscii = typeof safeDeps.sanitiseAscii === 'function'
    ? safeDeps.sanitiseAscii
    : (str) => String(str == null ? '' : str)
        .replace(/\uFEFF/g, '')
        .replace(/\u2014/g, '-')
        .replace(/\u2013/g, '-')
        .replace(/[^\x09\x0A\x0D\x20-\x7E]/g, '-');
  const formatBytesCompact = typeof safeDeps.formatBytesCompact === 'function'
    ? safeDeps.formatBytesCompact
    : (bytes) => {
        const n = Number(bytes) || 0;
        if (n < 1024) return `${n} B`;
        if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
        return `${(n / (1024 * 1024)).toFixed(2)} MB`;
      };
  const decompressArchivePayload = typeof safeDeps.decompressArchivePayload === 'function'
    ? safeDeps.decompressArchivePayload
    : () => ({ ok: false, error: 'DECOMPRESS_UNAVAILABLE', detail: 'decompressArchivePayload helper not configured.' });
  const purgeExpiredRollingArchives = typeof safeDeps.purgeExpiredRollingArchives === 'function'
    ? safeDeps.purgeExpiredRollingArchives
    : () => ({ ok: false, available: false, purged: 0 });
  const upgradeCollectionToBrotliInSqlite = typeof safeDeps.upgradeCollectionToBrotliInSqlite === 'function'
    ? safeDeps.upgradeCollectionToBrotliInSqlite
    : () => ({ ok: false, available: false, upgraded: 0 });

  const SHARED_ADVERSARIAL_DOM_AUDIT_VIEWPORTS = Array.isArray(safeDeps.SHARED_ADVERSARIAL_DOM_AUDIT_VIEWPORTS)
    ? safeDeps.SHARED_ADVERSARIAL_DOM_AUDIT_VIEWPORTS
    : Object.freeze(['1920x1080', '1366x768']);
  const SHARED_ADVERSARIAL_DOM_AUDIT_RUBRIC = typeof safeDeps.SHARED_ADVERSARIAL_DOM_AUDIT_RUBRIC === 'string'
    ? safeDeps.SHARED_ADVERSARIAL_DOM_AUDIT_RUBRIC
    : '';
  const SHARED_ADVERSARIAL_DOM_AUDIT_PROBE = typeof safeDeps.SHARED_ADVERSARIAL_DOM_AUDIT_PROBE === 'string'
    ? safeDeps.SHARED_ADVERSARIAL_DOM_AUDIT_PROBE
    : '';

  function listPlanArchivesInSqlite(workspaceRoot, opts = {}) {
    const readonly = Boolean(opts && opts.readonly);
    const localDb = !opts.db;
    const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly });
    if (!db) {
      return {
        ok: true,
        available: false,
        archives: [],
        totals: {
          count: 0,
          pinnedCount: 0,
          rollingCount: 0,
          expiringSoonCount: 0,
          collections: [],
          totalRawBytes: 0,
          totalStoredBytes: 0,
          totalSavedBytes: 0,
          totalSavingsPct: 0
        },
        savingsSummary: 'No plan archives stored.'
      };
    }
    try {
      if (!hasWave2Tables(db)) {
        return {
          ok: true,
          available: true,
          archives: [],
          totals: {
            count: 0,
            pinnedCount: 0,
            rollingCount: 0,
            expiringSoonCount: 0,
            collections: [],
            totalRawBytes: 0,
            totalStoredBytes: 0,
            totalSavedBytes: 0,
            totalSavingsPct: 0
          },
          savingsSummary: 'No plan archives stored.'
        };
      }
      if (!readonly && opts.skipPurge !== true) {
        try { purgeExpiredRollingArchives(workspaceRoot, { db, nowIso: opts.nowIso, laneId: resolveLaneOpt(opts) }); } catch (err) { void err; }
      }
      const wsHash = computeLanePartitionKey(workspaceRoot, resolveLaneOpt(opts));
      const clauses = ['workspace_hash = ?'];
      const params = [wsHash];
      if (opts.collection) {
        clauses.push('collection_name = ?');
        params.push(sanitiseAscii(String(opts.collection).trim()));
      }
      if (opts.retentionMode === 'rolling' || opts.retentionMode === 'permanent') {
        clauses.push('retention_mode = ?');
        params.push(opts.retentionMode);
      }
      if (opts.status) {
        clauses.push('status = ?');
        params.push(String(opts.status).toUpperCase());
      }
      const limit = Math.max(1, Math.min(200, Number(opts.limit) || 50));
      params.push(limit);

      const rows = prep(db, `
        SELECT archive_id, workspace_hash, workspace_root, collection_name, feature,
               wave_num, total_waves, status, retention_mode, ttl_days, expires_at,
               executor_profile, steps_total, steps_completed, defects_caught, defects_resolved,
               coverage_json, compression_codec, raw_bytes, stored_bytes, payload_sha256,
               plan_path, archived_at, updated_at
        FROM plan_archives
        WHERE ${clauses.join(' AND ')}
        ORDER BY archived_at DESC, archive_id DESC
        LIMIT ?
      `).all(...params);

      const nowMs = Date.parse(opts.nowIso || new Date().toISOString()) || Date.now();
      const soonThresholdMs = nowMs + 7 * 86400000;
      let totalRawBytes = 0;
      let totalStoredBytes = 0;
      let pinnedCount = 0;
      let rollingCount = 0;
      let expiringSoonCount = 0;
      const collSet = new Set();

      const archives = rows.map(r => {
        const rawB = Number(r.raw_bytes) || 0;
        const storedB = Number(r.stored_bytes) || 0;
        const savedB = Math.max(0, rawB - storedB);
        const savingsPct = rawB > 0 ? Math.round((savedB / rawB) * 100) : 0;
        totalRawBytes += rawB;
        totalStoredBytes += storedB;
        if (r.retention_mode === 'permanent') {
          pinnedCount++;
          if (r.collection_name) collSet.add(r.collection_name);
        } else {
          rollingCount++;
        }
        if (r.retention_mode === 'rolling' && r.expires_at) {
          const expMs = Date.parse(r.expires_at);
          if (Number.isFinite(expMs) && expMs <= soonThresholdMs) expiringSoonCount++;
        }
        let coverage = null;
        try { coverage = JSON.parse(r.coverage_json || '{}'); } catch (err) { void err; }
        return {
          archive_id: r.archive_id,
          collection_name: r.collection_name || null,
          feature: r.feature,
          wave_num: Number(r.wave_num) || 1,
          total_waves: Number(r.total_waves) || 1,
          status: r.status,
          retention_mode: r.retention_mode,
          ttl_days: r.ttl_days != null ? Number(r.ttl_days) : null,
          expires_at: r.expires_at || null,
          executor_profile: r.executor_profile,
          steps_total: Number(r.steps_total) || 0,
          steps_completed: Number(r.steps_completed) || 0,
          defects_caught: Number(r.defects_caught) || 0,
          defects_resolved: Number(r.defects_resolved) || 0,
          compression_codec: r.compression_codec,
          raw_bytes: rawB,
          stored_bytes: storedB,
          savings_pct: savingsPct,
          savings_line: `${r.compression_codec}: ${formatBytesCompact(storedB)} vs ${formatBytesCompact(rawB)} raw (${savingsPct}% saved)`,
          payload_sha256: r.payload_sha256,
          plan_path: r.plan_path || null,
          archived_at: r.archived_at,
          updated_at: r.updated_at,
          coverage
        };
      });

      const totalSavedBytes = Math.max(0, totalRawBytes - totalStoredBytes);
      const totalSavingsPct = totalRawBytes > 0 ? Math.round((totalSavedBytes / totalRawBytes) * 100) : 0;
      const collections = Array.from(collSet).sort();
      const savingsSummary = archives.length > 0
        ? `Stored ${formatBytesCompact(totalStoredBytes)} vs ${formatBytesCompact(totalRawBytes)} raw (${totalSavingsPct}% saved across ${archives.length} archive(s): ${pinnedCount} pinned, ${rollingCount} rolling)`
        : 'No plan archives stored for this workspace.';

      return {
        ok: true,
        available: true,
        archives,
        totals: {
          count: archives.length,
          pinnedCount,
          rollingCount,
          expiringSoonCount,
          collections,
          totalRawBytes,
          totalStoredBytes,
          totalSavedBytes,
          totalSavingsPct
        },
        savingsSummary
      };
    } finally {
      if (localDb) closePlansDb(db);
    }
  }

  function getPlanArchiveInSqlite(workspaceRoot, archiveId, opts = {}) {
    const cleanId = sanitiseAscii(archiveId || '').trim();
    if (!cleanId) return { ok: false, available: true, error: 'ARCHIVE_ID_REQUIRED', detail: 'archive_id is required.' };
    const localDb = !opts.db;
    const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
    if (!db) return { ok: false, available: false, error: 'DB_UNAVAILABLE' };
    try {
      if (!hasWave2Tables(db)) {
        return { ok: false, available: true, error: 'ARCHIVE_NOT_FOUND', archiveId: cleanId };
      }
      const wsHash = computeLanePartitionKey(workspaceRoot, resolveLaneOpt(opts));
      const row = opts.anyWorkspace === true
        ? prep(db, 'SELECT * FROM plan_archives WHERE archive_id = ?').get(cleanId)
        : prep(db, 'SELECT * FROM plan_archives WHERE archive_id = ? AND workspace_hash = ?').get(cleanId, wsHash);
      if (!row) {
        return { ok: false, available: true, error: 'ARCHIVE_NOT_FOUND', archiveId: cleanId };
      }
      const dec = decompressArchivePayload(row.payload_blob, row.compression_codec, row.payload_sha256);
      if (!dec.ok) {
        return {
          ok: false,
          available: true,
          error: dec.error,
          detail: dec.detail,
          expectedSha256: dec.expectedSha256 || row.payload_sha256,
          actualSha256: dec.actualSha256 || null,
          archiveId: cleanId
        };
      }
      let coverage = null;
      let payload = null;
      try { coverage = JSON.parse(row.coverage_json || '{}'); } catch (err) { void err; }
      try { payload = JSON.parse(dec.rawText); } catch (err) { void err; payload = { raw: dec.rawText }; }
      const rawB = Number(row.raw_bytes) || dec.rawBytes;
      const storedB = Number(row.stored_bytes) || 0;
      const savingsPct = rawB > 0 ? Math.round((Math.max(0, rawB - storedB) / rawB) * 100) : 0;

      return {
        ok: true,
        available: true,
        archive: {
          archive_id: row.archive_id,
          workspace_root: row.workspace_root,
          collection_name: row.collection_name || null,
          feature: row.feature,
          wave_num: Number(row.wave_num) || 1,
          total_waves: Number(row.total_waves) || 1,
          status: row.status,
          retention_mode: row.retention_mode,
          ttl_days: row.ttl_days != null ? Number(row.ttl_days) : null,
          expires_at: row.expires_at || null,
          executor_profile: row.executor_profile,
          steps_total: Number(row.steps_total) || 0,
          steps_completed: Number(row.steps_completed) || 0,
          defects_caught: Number(row.defects_caught) || 0,
          defects_resolved: Number(row.defects_resolved) || 0,
          compression_codec: row.compression_codec,
          raw_bytes: rawB,
          stored_bytes: storedB,
          savings_pct: savingsPct,
          payload_sha256: row.payload_sha256,
          verified_sha256: dec.actualSha256,
          plan_path: row.plan_path || null,
          archived_at: row.archived_at,
          updated_at: row.updated_at,
          coverage,
          payload,
          rawText: dec.rawText
        }
      };
    } finally {
      if (localDb) closePlansDb(db);
    }
  }

  function pinPlanArchiveInSqlite(workspaceRoot, archiveId, collectionName, opts = {}) {
    const cleanId = sanitiseAscii(archiveId || '').trim();
    const cleanColl = sanitiseAscii(collectionName || '').trim();
    if (!cleanId) return { ok: false, available: true, error: 'ARCHIVE_ID_REQUIRED', detail: 'archive_id is required to pin an archive.' };
    if (!cleanColl) return { ok: false, available: true, error: 'COLLECTION_REQUIRED', detail: 'A non-empty collection name is required to pin an archive permanently.' };
    const localDb = !opts.db;
    const db = opts.db || openPlansDb(opts.dbPath);
    if (!db) return { ok: false, available: false, error: 'DB_UNAVAILABLE' };
    try {
      const laneId = resolveLaneOpt(opts);
      const wsHash = computeLanePartitionKey(workspaceRoot, laneId);
      const existing = prep(db, 'SELECT archive_id, compression_codec, stored_bytes, raw_bytes FROM plan_archives WHERE archive_id = ? AND workspace_hash = ?').get(cleanId, wsHash);
      if (!existing) {
        return { ok: false, available: true, error: 'ARCHIVE_NOT_FOUND', archiveId: cleanId };
      }
      const nowIso = opts.nowIso || new Date().toISOString();
      prep(db, `
        UPDATE plan_archives
        SET collection_name = ?,
            retention_mode = 'permanent',
            ttl_days = NULL,
            expires_at = NULL,
            updated_at = ?
        WHERE archive_id = ? AND workspace_hash = ?
      `).run(cleanColl, nowIso, cleanId, wsHash);

      const brotliUpgrade = upgradeCollectionToBrotliInSqlite(workspaceRoot, cleanColl, { db, nowIso, laneId, force: opts.forceBrotli === true });
      const updated = prep(db, 'SELECT compression_codec, stored_bytes, raw_bytes FROM plan_archives WHERE archive_id = ? AND workspace_hash = ?').get(cleanId, wsHash);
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
      if (localDb) closePlansDb(db);
    }
  }

  function deletePlanArchiveInSqlite(workspaceRoot, opts = {}) {
    const cleanId = opts.archiveId ? sanitiseAscii(opts.archiveId).trim() : '';
    const cleanColl = opts.collection ? sanitiseAscii(opts.collection).trim() : '';
    if (!cleanId && !cleanColl) {
      return { ok: false, available: true, error: 'TARGET_REQUIRED', detail: 'Provide archive_id or collection to delete.' };
    }
    const localDb = !opts.db;
    const db = opts.db || openPlansDb(opts.dbPath);
    if (!db) return { ok: false, available: false, error: 'DB_UNAVAILABLE' };
    try {
      const wsHash = computeLanePartitionKey(workspaceRoot, resolveLaneOpt(opts));
      const rows = cleanId
        ? prep(db, `
            SELECT archive_id, collection_name, feature, wave_num, status, retention_mode, stored_bytes, archived_at
            FROM plan_archives
            WHERE workspace_hash = ? AND archive_id = ?
          `).all(wsHash, cleanId)
        : prep(db, `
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
        ? prep(db, 'DELETE FROM plan_archives WHERE workspace_hash = ? AND archive_id = ?').run(wsHash, cleanId)
        : prep(db, 'DELETE FROM plan_archives WHERE workspace_hash = ? AND collection_name = ?').run(wsHash, cleanColl);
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
      if (localDb) closePlansDb(db);
    }
  }

  function isPathInsideRoot(candidatePath, rootDir) {
    if (!candidatePath || !rootDir) return false;
    const resolvedCand = path.resolve(candidatePath);
    const resolvedRoot = path.resolve(rootDir);
    const normCand = process.platform === 'win32' ? resolvedCand.toLowerCase() : resolvedCand;
    const normRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
    const rel = path.relative(normRoot, normCand);
    return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
  }

  function getAllowedExportRoots(workspaceRoot, extraRoots = []) {
    const roots = [];
    if (workspaceRoot) roots.push(path.resolve(String(workspaceRoot)));
    const userHome = (pgState && pgState.USER_HOME) || process.env.USERPROFILE || process.env.HOME || '';
    if (userHome) {
      roots.push(path.resolve(path.join(userHome, '.gemini', 'antigravity', 'brain')));
    }
    if (Array.isArray(extraRoots)) {
      for (const r of extraRoots) {
        if (r && String(r).trim()) roots.push(path.resolve(String(r).trim()));
      }
    }
    return roots;
  }

  function exportPlanArchiveMarkdown(workspaceRoot, opts = {}) {
    const rawOutPath = opts.outPath || opts.out_path || '';
    if (!rawOutPath || typeof rawOutPath !== 'string' || rawOutPath.includes('\0')) {
      return { ok: false, available: true, error: 'INVALID_OUT_PATH', detail: 'A valid out_path inside the workspace or brain directory is required.' };
    }
    const resolvedOut = path.isAbsolute(rawOutPath)
      ? path.resolve(rawOutPath)
      : path.resolve(String(workspaceRoot || '.'), rawOutPath);
    const allowedRoots = getAllowedExportRoots(workspaceRoot, opts.allowedRoots);
    const isAllowed = allowedRoots.some(root => isPathInsideRoot(resolvedOut, root));
    if (!isAllowed) {
      return {
        ok: false,
        available: true,
        error: 'PATH_TRAVERSAL_BLOCKED',
        outPath: resolvedOut,
        detail: 'out_path must reside strictly inside the active workspace or Antigravity brain directory.'
      };
    }

    const cleanId = opts.archiveId ? sanitiseAscii(opts.archiveId).trim() : '';
    const cleanColl = opts.collection ? sanitiseAscii(opts.collection).trim() : '';
    if (!cleanId && !cleanColl) {
      return { ok: false, available: true, error: 'TARGET_REQUIRED', detail: 'Provide archive_id or collection to export.' };
    }

    const localDb = !opts.db;
    const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
    if (!db) return { ok: false, available: false, error: 'DB_UNAVAILABLE' };
    try {
      const wsHash = computeWorkspaceHash(workspaceRoot);
      const idRows = cleanId
        ? prep(db, 'SELECT archive_id FROM plan_archives WHERE workspace_hash = ? AND archive_id = ?').all(wsHash, cleanId)
        : prep(db, 'SELECT archive_id FROM plan_archives WHERE workspace_hash = ? AND collection_name = ? ORDER BY archived_at ASC, archive_id ASC').all(wsHash, cleanColl);

      if (idRows.length === 0) {
        return { ok: false, available: true, error: 'ARCHIVE_NOT_FOUND' };
      }

      const loaded = [];
      for (const r of idRows) {
        const res = getPlanArchiveInSqlite(workspaceRoot, r.archive_id, { db });
        if (!res.ok) return res;
        loaded.push(res.archive);
      }

      const lines = [
        `# Plan Archive Export${cleanColl ? `: ${cleanColl}` : ''}`,
        '',
        `- **Workspace**: \`${normaliseWorkspaceRoot(workspaceRoot)}\``,
        `- **Exported At**: ${new Date().toISOString()}`,
        `- **Archives Included**: ${loaded.length}`,
        ''
      ];

      for (const arc of loaded) {
        const cov = arc.coverage || {};
        const files = Array.isArray(cov.files_touched) ? cov.files_touched : [];
        const steps = Array.isArray(cov.step_titles) ? cov.step_titles : [];
        lines.push(`## ${sanitiseAscii(arc.feature)} (${arc.archive_id})`);
        lines.push('');
        lines.push(`- **Collection**: ${arc.collection_name || 'rolling (unassigned)'}`);
        lines.push(`- **Wave**: ${arc.wave_num}/${arc.total_waves} | **Status**: ${arc.status} | **Retention**: ${arc.retention_mode}`);
        lines.push(`- **Compression**: ${arc.compression_codec} (${arc.stored_bytes} B stored vs ${arc.raw_bytes} B raw, ${arc.savings_pct}% saved)`);
        lines.push(`- **Verified SHA-256**: \`${arc.verified_sha256}\``);
        lines.push(`- **Steps**: ${arc.steps_completed}/${arc.steps_total} | **Defects**: ${arc.defects_resolved}/${arc.defects_caught} resolved`);
        lines.push(`- **Archived At**: ${arc.archived_at}`);
        if (files.length > 0) {
          lines.push(`- **Files Touched (${files.length})**: ${files.map(f => `\`${sanitiseAscii(f)}\``).join(', ')}`);
        }
        if (steps.length > 0) {
          lines.push('');
          lines.push('### Steps');
          for (const s of steps) {
            lines.push(`- [W${s.wave_num || arc.wave_num} S${s.step_num}] (${s.status}) ${sanitiseAscii(s.title)}`);
          }
        }
        const mdBody = arc.payload && typeof arc.payload.plan_markdown === 'string' ? arc.payload.plan_markdown.trim() : '';
        if (mdBody) {
          lines.push('');
          lines.push('### Original Blueprint');
          lines.push('```markdown');
          lines.push(sanitiseAscii(mdBody));
          lines.push('```');
        }
        lines.push('');
      }

      const outContent = sanitiseAscii(lines.join('\n').replace(/\r\n/g, '\n')) + '\n';
      const parentDir = path.dirname(resolvedOut);
      if (!fs.existsSync(parentDir)) {
        fs.mkdirSync(parentDir, { recursive: true });
      }
      fs.writeFileSync(resolvedOut, outContent, 'utf8');
      const outBuf = Buffer.from(outContent, 'utf8');
      const fileSha256 = crypto.createHash('sha256').update(outBuf).digest('hex');

      return {
        ok: true,
        available: true,
        exported: true,
        outPath: resolvedOut,
        archiveCount: loaded.length,
        bytesWritten: outBuf.length,
        fileSha256
      };
    } finally {
      if (localDb) closePlansDb(db);
    }
  }

  function saveModuleInvariantInSqlite(workspaceRoot, invariantObj = {}, opts = {}) {
    const targetPattern = sanitiseAscii(invariantObj.target_pattern || invariantObj.targetPattern || '').trim();
    const ruleText = sanitiseAscii(invariantObj.rule_text || invariantObj.ruleText || '').trim();
    if (!targetPattern || !ruleText) {
      return { ok: false, available: true, error: 'INVARIANT_FIELDS_REQUIRED', detail: 'Both target_pattern and rule_text are required.' };
    }
    const sevRaw = String(invariantObj.severity || 'P1').toUpperCase();
    const severity = (sevRaw === 'P0' || sevRaw === 'P1' || sevRaw === 'P2') ? sevRaw : 'P1';
    const rawColl = invariantObj.collection_name != null ? invariantObj.collection_name : invariantObj.collection;
    const collectionName = rawColl ? sanitiseAscii(String(rawColl).trim()) : null;
    const active = invariantObj.active === false || invariantObj.active === 0 ? 0 : 1;

    const localDb = !opts.db;
    const db = opts.db || openPlansDb(opts.dbPath);
    if (!db) return { ok: false, available: false, error: 'DB_UNAVAILABLE' };
    try {
      const wsRoot = normaliseWorkspaceRoot(workspaceRoot);
      const wsHash = computeWorkspaceHash(wsRoot);
      const nowIso = opts.nowIso || new Date().toISOString();
      const invariantId = invariantObj.invariant_id || invariantObj.invariantId
        ? sanitiseAscii(invariantObj.invariant_id || invariantObj.invariantId).trim()
        : `INV-${wsHash.slice(0, 8)}-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`;

      prep(db, `
        INSERT INTO module_invariants (
          invariant_id, workspace_hash, workspace_root, collection_name,
          target_pattern, rule_text, severity, active, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(invariant_id) DO UPDATE SET
          collection_name = excluded.collection_name,
          target_pattern = excluded.target_pattern,
          rule_text = excluded.rule_text,
          severity = excluded.severity,
          active = excluded.active,
          updated_at = excluded.updated_at
      `).run(invariantId, wsHash, wsRoot, collectionName, targetPattern, ruleText, severity, active, nowIso, nowIso);

      return {
        ok: true,
        available: true,
        saved: true,
        invariantId,
        collectionName,
        targetPattern,
        ruleText,
        severity,
        active: Boolean(active)
      };
    } finally {
      if (localDb) closePlansDb(db);
    }
  }

  function listModuleInvariantsInSqlite(workspaceRoot, opts = {}) {
    const localDb = !opts.db;
    const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
    if (!db) return { ok: true, available: false, invariants: [] };
    try {
      if (!hasWave2Tables(db)) return { ok: true, available: true, invariants: [] };
      const wsHash = computeWorkspaceHash(workspaceRoot);
      const clauses = ['workspace_hash = ?'];
      const params = [wsHash];
      if (opts.includeInactive !== true) {
        clauses.push('active = 1');
      }
      if (opts.collection) {
        clauses.push('collection_name = ?');
        params.push(sanitiseAscii(String(opts.collection).trim()));
      }
      const rows = prep(db, `
        SELECT invariant_id, collection_name, target_pattern, rule_text, severity, active, created_at, updated_at
        FROM module_invariants
        WHERE ${clauses.join(' AND ')}
        ORDER BY CASE severity WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 ELSE 2 END ASC, updated_at DESC
      `).all(...params);
      return {
        ok: true,
        available: true,
        invariants: rows.map(r => ({
          invariant_id: r.invariant_id,
          collection_name: r.collection_name || null,
          target_pattern: r.target_pattern,
          rule_text: r.rule_text,
          severity: r.severity,
          active: Boolean(r.active),
          created_at: r.created_at,
          updated_at: r.updated_at
        }))
      };
    } finally {
      if (localDb) closePlansDb(db);
    }
  }

  function deleteModuleInvariantInSqlite(workspaceRoot, invariantId, opts = {}) {
    const cleanId = sanitiseAscii(invariantId || '').trim();
    if (!cleanId) return { ok: false, available: true, error: 'INVARIANT_ID_REQUIRED', detail: 'invariant_id is required.' };
    const localDb = !opts.db;
    const db = opts.db || openPlansDb(opts.dbPath);
    if (!db) return { ok: false, available: false, error: 'DB_UNAVAILABLE' };
    try {
      const wsHash = computeWorkspaceHash(workspaceRoot);
      const res = prep(db, 'DELETE FROM module_invariants WHERE workspace_hash = ? AND invariant_id = ?').run(wsHash, cleanId);
      const deletedCount = Number(res && res.changes) || 0;
      return {
        ok: deletedCount > 0,
        available: true,
        deleted: deletedCount > 0,
        deletedCount,
        invariantId: cleanId,
        error: deletedCount > 0 ? undefined : 'INVARIANT_NOT_FOUND'
      };
    } finally {
      if (localDb) closePlansDb(db);
    }
  }

  function matchesInvariantPattern(pattern, targetFiles, feature, rowCollection, queryCollection) {
    const pat = String(pattern || '').trim();
    if (!pat) return false;
    const qColl = queryCollection ? String(queryCollection).trim().toLowerCase() : '';
    const rColl = rowCollection ? String(rowCollection).trim().toLowerCase() : '';
    if (rColl && qColl && rColl !== qColl) return false;
    if (pat === '*') return !rColl || (Boolean(qColl) && rColl === qColl);

    const collapsed = pat.replace(/\*+/g, '*');
    const escaped = collapsed.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    const re = new RegExp(escaped, 'i');
    const normFiles = Array.isArray(targetFiles) ? targetFiles.map(f => String(f || '').replace(/\\/g, '/')) : [];
    if (normFiles.some(f => re.test(f))) return true;
    if (feature && re.test(String(feature))) return true;
    return false;
  }

  function queryMatchingInvariantsInSqlite(workspaceRoot, matchOpts = {}, opts = {}) {
    const localDb = !opts.db;
    const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
    if (!db) return { ok: true, available: false, invariants: [], anirBanner: '' };
    try {
      if (!hasWave2Tables(db)) return { ok: true, available: true, invariants: [], anirBanner: '' };
      const wsHash = computeWorkspaceHash(workspaceRoot);
      const rows = prep(db, `
        SELECT invariant_id, collection_name, target_pattern, rule_text, severity, updated_at
        FROM module_invariants
        WHERE workspace_hash = ? AND active = 1
        ORDER BY CASE severity WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 ELSE 2 END ASC, updated_at DESC
      `).all(wsHash);

      const targetFiles = Array.isArray(matchOpts.targetFiles) ? matchOpts.targetFiles : [];
      const feature = String(matchOpts.feature || '');
      const collection = matchOpts.collection || matchOpts.collectionName || null;

      const matched = rows.filter(r =>
        matchesInvariantPattern(r.target_pattern, targetFiles, feature, r.collection_name, collection)
      ).map(r => ({
        invariant_id: r.invariant_id,
        collection_name: r.collection_name || null,
        target_pattern: r.target_pattern,
        rule_text: r.rule_text,
        severity: r.severity,
        updated_at: r.updated_at
      }));

      const anirBanner = matched.length > 0
        ? `[MODULE_INVARIANTS: ${matched.length} active rule(s) | ${matched.slice(0, 6).map(m => `${m.invariant_id}(${m.severity},${m.target_pattern}): ${m.rule_text}`).join(' ; ')}]`
        : '';

      return { ok: true, available: true, invariants: matched, anirBanner };
    } finally {
      if (localDb) closePlansDb(db);
    }
  }

  function normaliseWhitespaceRatio(val) {
    const num = Number(val);
    if (!Number.isFinite(num) || num < 0) return null;
    return num > 1 ? num / 100 : num;
  }

  function recordUiBaselineInSqlite(workspaceRoot, baselineObj = {}, opts = {}) {
    const routeOrModal = sanitiseAscii(baselineObj.route_or_modal || baselineObj.routeOrModal || '').trim();
    const viewport = sanitiseAscii(baselineObj.viewport || '').trim();
    if (!routeOrModal || !viewport) {
      return { ok: false, available: true, error: 'BASELINE_FIELDS_REQUIRED', detail: 'Both route_or_modal and viewport are required.' };
    }
    let geometryObj = baselineObj.geometry;
    if (typeof geometryObj === 'string') {
      try { geometryObj = JSON.parse(geometryObj); } catch (err) {
        void err;
        return { ok: false, available: true, error: 'INVALID_GEOMETRY_JSON', detail: 'geometry must be a valid JSON object.' };
      }
    }
    if (!geometryObj || typeof geometryObj !== 'object' || Array.isArray(geometryObj)) {
      return { ok: false, available: true, error: 'INVALID_GEOMETRY', detail: 'geometry must be a non-null object.' };
    }
    const rawColl = baselineObj.collection_name != null ? baselineObj.collection_name : baselineObj.collection;
    const collectionName = rawColl ? sanitiseAscii(String(rawColl).trim()) : 'default';

    const localDb = !opts.db;
    const db = opts.db || openPlansDb(opts.dbPath);
    if (!db) return { ok: false, available: false, error: 'DB_UNAVAILABLE' };
    try {
      const wsRoot = normaliseWorkspaceRoot(workspaceRoot);
      const wsHash = computeWorkspaceHash(wsRoot);
      const nowIso = opts.nowIso || new Date().toISOString();
      const baselineId = `UIB-${wsHash.slice(0, 8)}-${crypto.createHash('sha256').update(`${collectionName}|${routeOrModal}|${viewport}`).digest('hex').slice(0, 10)}`;
      const geometryJson = JSON.stringify(geometryObj);

      prep(db, `
        INSERT INTO ui_baselines (
          baseline_id, workspace_hash, workspace_root, collection_name,
          route_or_modal, viewport, geometry_json, recorded_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_hash, collection_name, route_or_modal, viewport) DO UPDATE SET
          geometry_json = excluded.geometry_json,
          updated_at = excluded.updated_at
      `).run(baselineId, wsHash, wsRoot, collectionName, routeOrModal, viewport, geometryJson, nowIso, nowIso);

      return {
        ok: true,
        available: true,
        saved: true,
        baselineId,
        collectionName,
        routeOrModal,
        viewport,
        geometry: geometryObj,
        updatedAt: nowIso
      };
    } finally {
      if (localDb) closePlansDb(db);
    }
  }

  function listUiBaselinesInSqlite(workspaceRoot, opts = {}) {
    const localDb = !opts.db;
    const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
    if (!db) return { ok: true, available: false, baselines: [] };
    try {
      if (!hasWave2Tables(db)) return { ok: true, available: true, baselines: [] };
      const wsHash = computeWorkspaceHash(workspaceRoot);
      const clauses = ['workspace_hash = ?'];
      const params = [wsHash];
      if (opts.collection) {
        clauses.push('collection_name = ?');
        params.push(sanitiseAscii(String(opts.collection).trim()));
      }
      if (opts.routeOrModal) {
        clauses.push('route_or_modal = ?');
        params.push(sanitiseAscii(String(opts.routeOrModal).trim()));
      }
      if (opts.viewport) {
        clauses.push('viewport = ?');
        params.push(sanitiseAscii(String(opts.viewport).trim()));
      }
      const rows = prep(db, `
        SELECT baseline_id, collection_name, route_or_modal, viewport, geometry_json, recorded_at, updated_at
        FROM ui_baselines
        WHERE ${clauses.join(' AND ')}
        ORDER BY collection_name ASC, route_or_modal ASC, viewport ASC
      `).all(...params);
      return {
        ok: true,
        available: true,
        baselines: rows.map(r => {
          let geom = {};
          try { geom = JSON.parse(r.geometry_json || '{}'); } catch (err) { void err; }
          return {
            baseline_id: r.baseline_id,
            collection_name: r.collection_name,
            route_or_modal: r.route_or_modal,
            viewport: r.viewport,
            geometry: geom,
            recorded_at: r.recorded_at,
            updated_at: r.updated_at
          };
        })
      };
    } finally {
      if (localDb) closePlansDb(db);
    }
  }

  function diffUiBaselineInSqlite(workspaceRoot, currentObj = {}, opts = {}) {
    const routeOrModal = sanitiseAscii(currentObj.route_or_modal || currentObj.routeOrModal || '').trim();
    const viewport = sanitiseAscii(currentObj.viewport || '').trim();
    if (!routeOrModal || !viewport) {
      return { ok: false, available: true, error: 'BASELINE_FIELDS_REQUIRED', detail: 'Both route_or_modal and viewport are required for diff.' };
    }
    let currGeom = currentObj.geometry;
    if (typeof currGeom === 'string') {
      try { currGeom = JSON.parse(currGeom); } catch (err) {
        void err;
        return { ok: false, available: true, error: 'INVALID_GEOMETRY_JSON', detail: 'geometry must be a valid JSON object.' };
      }
    }
    if (!currGeom || typeof currGeom !== 'object' || Array.isArray(currGeom)) {
      return { ok: false, available: true, error: 'INVALID_GEOMETRY', detail: 'geometry must be a non-null object.' };
    }
    const rawColl = currentObj.collection_name != null ? currentObj.collection_name : currentObj.collection;
    const collectionName = rawColl ? sanitiseAscii(String(rawColl).trim()) : 'default';

    const localDb = !opts.db;
    const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
    if (!db) return { ok: false, available: false, error: 'DB_UNAVAILABLE' };
    try {
      if (!hasWave2Tables(db)) {
        return {
          ok: true,
          available: true,
          baselineFound: false,
          passed: true,
          regressions: [],
          collectionName,
          routeOrModal,
          viewport,
          currentGeometry: currGeom,
          summary: `No prior UI baseline recorded for ${collectionName} | ${routeOrModal} @ ${viewport}.`
        };
      }
      const wsHash = computeWorkspaceHash(workspaceRoot);
      const row = prep(db, `
        SELECT baseline_id, geometry_json, updated_at
        FROM ui_baselines
        WHERE workspace_hash = ? AND collection_name = ? AND route_or_modal = ? AND viewport = ?
      `).get(wsHash, collectionName, routeOrModal, viewport);

      if (!row) {
        return {
          ok: true,
          available: true,
          baselineFound: false,
          passed: true,
          regressions: [],
          collectionName,
          routeOrModal,
          viewport,
          currentGeometry: currGeom,
          summary: `No prior UI baseline recorded for ${collectionName} | ${routeOrModal} @ ${viewport}.`
        };
      }

      let baseGeom = {};
      try { baseGeom = JSON.parse(row.geometry_json || '{}'); } catch (err) { void err; }

      const regressions = [];
      const baseWs = normaliseWhitespaceRatio(baseGeom.whitespace_ratio != null ? baseGeom.whitespace_ratio : baseGeom.whitespace_pct);
      const currWs = normaliseWhitespaceRatio(currGeom.whitespace_ratio != null ? currGeom.whitespace_ratio : currGeom.whitespace_pct);
      if (baseWs !== null && currWs !== null && (currWs - baseWs) > 0.10) {
        regressions.push({
          code: 'WHITESPACE_JUMP',
          severity: 'P1',
          detail: `Whitespace ratio jumped by +${((currWs - baseWs) * 100).toFixed(1)}% (${(baseWs * 100).toFixed(1)}% -> ${(currWs * 100).toFixed(1)}%, threshold >10.0%).`
        });
      }

      const baseOverflow = Number(baseGeom.horizontal_overflow_px) || 0;
      const currOverflow = Number(currGeom.horizontal_overflow_px) || 0;
      if (currOverflow > 0 && currOverflow > baseOverflow) {
        regressions.push({
          code: 'HORIZONTAL_OVERFLOW',
          severity: 'P0',
          detail: `Horizontal overflow regressed from ${baseOverflow}px to ${currOverflow}px.`
        });
      }

      const baseClipped = Number(baseGeom.clipped_elements) || 0;
      const currClipped = Number(currGeom.clipped_elements) || 0;
      if (currClipped > baseClipped) {
        regressions.push({
          code: 'CLIPPING_REGRESSION',
          severity: 'P0',
          detail: `Clipped elements increased from ${baseClipped} to ${currClipped}.`
        });
      }
      if (currGeom.dialog_clipped === true && baseGeom.dialog_clipped !== true) {
        regressions.push({
          code: 'DIALOG_CLIPPED',
          severity: 'P0',
          detail: 'Dialog/modal bounding box now clips outside the viewport.'
        });
      }

      const baseMisaligned = Number(baseGeom.tabulator_misaligned_cols) || 0;
      const currMisaligned = Number(currGeom.tabulator_misaligned_cols) || 0;
      if (currMisaligned > baseMisaligned) {
        regressions.push({
          code: 'TABULATOR_COLUMN_MISALIGNMENT',
          severity: 'P1',
          detail: `Tabulator misaligned columns increased from ${baseMisaligned} to ${currMisaligned}.`
        });
      }

      const baseTabRows = Number(baseGeom.tabulator_rows) || 0;
      const currTabRows = currGeom.tabulator_rows != null ? Number(currGeom.tabulator_rows) : baseTabRows;
      if (baseTabRows > 0 && currTabRows === 0) {
        regressions.push({
          code: 'TABULATOR_EMPTY_ROWS',
          severity: 'P0',
          detail: `Tabulator visible rows collapsed from ${baseTabRows} to 0.`
        });
      }

      const baseTabHeaders = Number(baseGeom.tabulator_headers) || 0;
      const currTabHeaders = currGeom.tabulator_headers != null ? Number(currGeom.tabulator_headers) : baseTabHeaders;
      if (baseTabHeaders > 0 && currTabHeaders < baseTabHeaders) {
        regressions.push({
          code: 'TABULATOR_HEADER_LOSS',
          severity: 'P1',
          detail: `Tabulator header count dropped from ${baseTabHeaders} to ${currTabHeaders}.`
        });
      }

      if (currGeom.tabulator_broken === true && baseGeom.tabulator_broken !== true) {
        regressions.push({
          code: 'TABULATOR_LAYOUT_BROKEN',
          severity: 'P0',
          detail: 'Tabulator grid reported broken layout state.'
        });
      }

      const baseErrors = Number(baseGeom.console_errors) || 0;
      const currErrors = Number(currGeom.console_errors) || 0;
      if (currErrors > baseErrors) {
        regressions.push({
          code: 'CONSOLE_ERROR_REGRESSION',
          severity: 'P1',
          detail: `Console error count increased from ${baseErrors} to ${currErrors}.`
        });
      }

      const passed = regressions.length === 0;
      return {
        ok: true,
        available: true,
        baselineFound: true,
        baselineId: row.baseline_id,
        passed,
        regressions,
        collectionName,
        routeOrModal,
        viewport,
        baselineGeometry: baseGeom,
        currentGeometry: currGeom,
        summary: passed
          ? `UI baseline PASS for ${collectionName} | ${routeOrModal} @ ${viewport} (0 regressions).`
          : `UI baseline REGRESSION for ${collectionName} | ${routeOrModal} @ ${viewport}: ${regressions.length} issue(s) [${regressions.map(r => r.code).join(', ')}].`
      };
    } finally {
      if (localDb) closePlansDb(db);
    }
  }

  function buildPrecisionBrowserPlanInSqlite(workspaceRoot, opts = {}) {
    const localDb = !opts.db;
    const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
    if (!db) return { ok: false, available: false, error: 'DB_UNAVAILABLE' };
    try {
      if (!hasWave2Tables(db)) {
        return {
          ok: false,
          available: true,
          error: 'NO_ARCHIVES_FOR_SCOPE',
          detail: 'No archived plans available yet (Wave 2 tables not initialised).'
        };
      }
      const wsHash = computeLanePartitionKey(workspaceRoot, resolveLaneOpt(opts));
      const cleanId = opts.archiveId ? sanitiseAscii(opts.archiveId).trim() : '';
      const cleanColl = opts.collection ? sanitiseAscii(opts.collection).trim() : '';

      let rows = [];
      let scopeLabel = '';
      if (cleanId) {
        rows = prep(db, `
          SELECT archive_id, collection_name, feature, wave_num, total_waves, status,
                 retention_mode, coverage_json, archived_at
          FROM plan_archives
          WHERE workspace_hash = ? AND archive_id = ?
        `).all(wsHash, cleanId);
        scopeLabel = `Archive ${cleanId}`;
      } else if (cleanColl) {
        rows = prep(db, `
          SELECT archive_id, collection_name, feature, wave_num, total_waves, status,
                 retention_mode, coverage_json, archived_at
          FROM plan_archives
          WHERE workspace_hash = ? AND collection_name = ?
          ORDER BY wave_num DESC, archived_at DESC
        `).all(wsHash, cleanColl);
        scopeLabel = `Collection ${cleanColl}`;
      } else {
        rows = prep(db, `
          SELECT archive_id, collection_name, feature, wave_num, total_waves, status,
                 retention_mode, coverage_json, archived_at
          FROM plan_archives
          WHERE workspace_hash = ?
          ORDER BY archived_at DESC
          LIMIT 1
        `).all(wsHash);
        scopeLabel = rows.length > 0 ? `Latest Archive (${rows[0].archive_id})` : 'Active Workspace';
      }

      if (rows.length === 0) {
        return {
          ok: false,
          available: true,
          error: 'NO_ARCHIVES_FOR_SCOPE',
          detail: `No archived plans matched scope (${scopeLabel}). Archive or pin a plan first.`
        };
      }

      const latestWaveNum = rows.reduce((mx, r) => Math.max(mx, Number(r.wave_num) || 1), 1);
      const newestArchivedAt = rows.reduce((mx, r) => (r.archived_at > mx ? r.archived_at : mx), '');
      const allFiles = new Set();
      const matrix = [];

      for (let idx = 0; idx < rows.length; idx++) {
        const r = rows[idx];
        let cov = {};
        try { cov = JSON.parse(r.coverage_json || '{}'); } catch (err) { void err; }
        const files = Array.isArray(cov.files_touched) ? cov.files_touched : [];
        for (const f of files) allFiles.add(f);
        const isLatest = (idx === 0) || ((Number(r.wave_num) || 1) === latestWaveNum && r.archived_at === newestArchivedAt);
        const waveTag = isLatest ? 'LATEST_WAVE' : 'PRIOR_WAVE';
        matrix.push({
          archive_id: r.archive_id,
          collection_name: r.collection_name || null,
          feature: r.feature,
          wave_num: Number(r.wave_num) || 1,
          total_waves: Number(r.total_waves) || 1,
          wave_tag: waveTag,
          status: r.status,
          retention_mode: r.retention_mode,
          steps_total: Number(cov.steps_total) || 0,
          steps_completed: Number(cov.steps_completed) || 0,
          files_touched: files,
          step_titles: Array.isArray(cov.step_titles) ? cov.step_titles : [],
          archived_at: r.archived_at
        });
      }

      const effectiveColl = cleanColl || (rows[0] && rows[0].collection_name) || null;
      const invRes = queryMatchingInvariantsInSqlite(workspaceRoot, {
        collection: effectiveColl,
        targetFiles: Array.from(allFiles),
        feature: rows.map(r => r.feature).join(' ')
      }, { db });
      const baseRes = listUiBaselinesInSqlite(workspaceRoot, {
        db,
        collection: effectiveColl || undefined
      });

      const lines = [
        `# Precision Browser Verification Plan (${scopeLabel})`,
        '',
        '### Part 1: Complete Job / Collection Coverage Matrix',
        `- **Scope**: ${scopeLabel} (${matrix.length} archived wave/job record(s))`,
        `- **Target Viewports**: ${SHARED_ADVERSARIAL_DOM_AUDIT_VIEWPORTS.join(', ')}`,
        `- **Distinct Files Touched**: ${allFiles.size}`,
        `- **Active Module Invariants Matched**: ${invRes.invariants.length}`,
        `- **Recorded UI Baselines**: ${baseRes.baselines.length}`,
        '',
        '| Tag | Wave | Archive ID | Feature | Status | Steps | Files |',
        '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |'
      ];

      for (const m of matrix) {
        const filesCell = m.files_touched.length > 0
          ? m.files_touched.slice(0, 4).map(f => `\`${sanitiseAscii(f)}\``).join(', ') + (m.files_touched.length > 4 ? ` (+${m.files_touched.length - 4})` : '')
          : '(none)';
        lines.push(`| \`${m.wave_tag}\` | W${m.wave_num}/${m.total_waves} | \`${m.archive_id}\` | ${sanitiseAscii(m.feature)} | ${m.status} | ${m.steps_completed}/${m.steps_total} | ${filesCell} |`);
      }

      if (invRes.invariants.length > 0) {
        lines.push('');
        lines.push('#### Active Module Invariants to Enforce');
        for (const inv of invRes.invariants) {
          lines.push(`- **[${inv.severity}]** \`${inv.invariant_id}\` (\`${inv.target_pattern}\`): ${sanitiseAscii(inv.rule_text)}`);
        }
      }

      if (baseRes.baselines.length > 0) {
        lines.push('');
        lines.push('#### Recorded UI Baselines for Regression Diff');
        for (const b of baseRes.baselines) {
          lines.push(`- \`${b.collection_name}\` | \`${b.route_or_modal}\` @ \`${b.viewport}\` (updated ${b.updated_at})`);
        }
      }

      lines.push('');
      lines.push(SHARED_ADVERSARIAL_DOM_AUDIT_RUBRIC);
      lines.push('');
      lines.push('#### Shared Adversarial DOM Audit JS Probe');
      lines.push('```javascript');
      lines.push(SHARED_ADVERSARIAL_DOM_AUDIT_PROBE);
      lines.push('```');

      return {
        ok: true,
        available: true,
        scope: scopeLabel,
        collection: effectiveColl,
        archiveCount: matrix.length,
        latestWave: latestWaveNum,
        viewports: [...SHARED_ADVERSARIAL_DOM_AUDIT_VIEWPORTS],
        invariantsCount: invRes.invariants.length,
        baselinesCount: baseRes.baselines.length,
        matrix,
        invariants: invRes.invariants,
        baselines: baseRes.baselines,
        probeScript: SHARED_ADVERSARIAL_DOM_AUDIT_PROBE,
        markdown: sanitiseAscii(lines.join('\n'))
      };
    } finally {
      if (localDb) closePlansDb(db);
    }
  }

  return {
    listPlanArchivesInSqlite,
    getPlanArchiveInSqlite,
    pinPlanArchiveInSqlite,
    deletePlanArchiveInSqlite,
    getAllowedExportRoots,
    exportPlanArchiveMarkdown,
    saveModuleInvariantInSqlite,
    listModuleInvariantsInSqlite,
    deleteModuleInvariantInSqlite,
    queryMatchingInvariantsInSqlite,
    recordUiBaselineInSqlite,
    listUiBaselinesInSqlite,
    diffUiBaselineInSqlite,
    buildPrecisionBrowserPlanInSqlite
  };
}

module.exports = {
  createArchiveStore
};
