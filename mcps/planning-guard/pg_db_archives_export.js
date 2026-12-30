'use strict';

/**
 * planning-guard v7.0.1 - L1 SQLite Plan Archive Export & Precision Browser Plans (pg_db_archives_export.js)
 * Architecture: Flat 185-File Acyclic DAG (L1: Node builtins, ./pg_state, ./pg_db_archives_crud)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const pgState = require('./pg_state');
const { getPlanArchiveInSqlite } = require('./pg_db_archives_crud');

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

function renderArchiveExportSection(ctx, arc) {
  const cov = arc.coverage || {};
  const files = Array.isArray(cov.files_touched) ? cov.files_touched : [];
  const steps = Array.isArray(cov.step_titles) ? cov.step_titles : [];
  const lines = [
    `## ${ctx.sanitiseAscii(arc.feature)} (${arc.archive_id})`,
    '',
    `- **Collection**: ${arc.collection_name || 'rolling (unassigned)'}`,
    `- **Wave**: ${arc.wave_num}/${arc.total_waves} | **Status**: ${arc.status} | **Retention**: ${arc.retention_mode}`,
    `- **Compression**: ${arc.compression_codec} (${arc.stored_bytes} B stored vs ${arc.raw_bytes} B raw, ${arc.savings_pct}% saved)`,
    `- **Verified SHA-256**: \`${arc.verified_sha256}\``,
    `- **Steps**: ${arc.steps_completed}/${arc.steps_total} | **Defects**: ${arc.defects_resolved}/${arc.defects_caught} resolved`,
    `- **Archived At**: ${arc.archived_at}`
  ];
  if (files.length > 0) {
    const fileList = files.map(f => '`' + ctx.sanitiseAscii(f) + '`').join(', ');
    lines.push(`- **Files Touched (${files.length})**: ${fileList}`);
  }
  if (steps.length > 0) {
    lines.push('', '### Steps');
    for (const s of steps) {
      lines.push(`- [W${s.wave_num || arc.wave_num} S${s.step_num}] (${s.status}) ${ctx.sanitiseAscii(s.title)}`);
    }
  }
  const mdBody = arc.payload && typeof arc.payload.plan_markdown === 'string' ? arc.payload.plan_markdown.trim() : '';
  if (mdBody) {
    lines.push('', '### Original Blueprint', '```markdown', ctx.sanitiseAscii(mdBody), '```');
  }
  lines.push('');
  return lines;
}

function exportPlanArchiveMarkdown(ctx, workspaceRoot, opts = {}) {
  const rawOutPath = opts.outPath || opts.out_path || '';
  if (!rawOutPath || typeof rawOutPath !== 'string' || rawOutPath.includes('\0')) {
    return { ok: false, available: true, error: 'INVALID_OUT_PATH', detail: 'A valid out_path inside the workspace or brain directory is required.' };
  }
  const resolvedOut = path.isAbsolute(rawOutPath)
    ? path.resolve(rawOutPath)
    : path.resolve(String(workspaceRoot || '.'), rawOutPath);
  const allowedRoots = getAllowedExportRoots(workspaceRoot, opts.allowedRoots);
  if (!allowedRoots.some(root => isPathInsideRoot(resolvedOut, root))) {
    return {
      ok: false,
      available: true,
      error: 'PATH_TRAVERSAL_BLOCKED',
      outPath: resolvedOut,
      detail: 'out_path must reside strictly inside the active workspace or Antigravity brain directory.'
    };
  }
  const cleanId = opts.archiveId ? ctx.sanitiseAscii(opts.archiveId).trim() : '';
  const cleanColl = opts.collection ? ctx.sanitiseAscii(opts.collection).trim() : '';
  if (!cleanId && !cleanColl) {
    return { ok: false, available: true, error: 'TARGET_REQUIRED', detail: 'Provide archive_id or collection to export.' };
  }
  const localDb = !opts.db;
  const db = opts.db || ctx.openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: false, available: false, error: 'DB_UNAVAILABLE' };
  try {
    const wsHash = ctx.computeWorkspaceHash(workspaceRoot);
    const idRows = cleanId
      ? ctx.prep(db, 'SELECT archive_id FROM plan_archives WHERE workspace_hash = ? AND archive_id = ?').all(wsHash, cleanId)
      : ctx.prep(db, 'SELECT archive_id FROM plan_archives WHERE workspace_hash = ? AND collection_name = ? ORDER BY archived_at ASC, archive_id ASC').all(wsHash, cleanColl);
    if (idRows.length === 0) return { ok: false, available: true, error: 'ARCHIVE_NOT_FOUND' };
    const loaded = [];
    for (const r of idRows) {
      const res = getPlanArchiveInSqlite(ctx, workspaceRoot, r.archive_id, { db });
      if (!res.ok) return res;
      loaded.push(res.archive);
    }
    const lines = [
      `# Plan Archive Export${cleanColl ? `: ${cleanColl}` : ''}`,
      '',
      `- **Workspace**: \`${ctx.normaliseWorkspaceRoot(workspaceRoot)}\``,
      `- **Exported At**: ${new Date().toISOString()}`,
      `- **Archives Included**: ${loaded.length}`,
      ''
    ];
    for (const arc of loaded) lines.push(...renderArchiveExportSection(ctx, arc));
    const outContent = ctx.sanitiseAscii(lines.join('\n').replace(/\r\n/g, '\n')) + '\n';
    const parentDir = path.dirname(resolvedOut);
    if (!fs.existsSync(parentDir)) fs.mkdirSync(parentDir, { recursive: true });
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
    if (localDb) ctx.closePlansDb(db);
  }
}

function queryPrecisionBrowserArchiveRows(ctx, db, wsHash, cleanId, cleanColl) {
  if (cleanId) {
    const rows = ctx.prep(db, `
      SELECT archive_id, collection_name, feature, wave_num, total_waves, status,
             retention_mode, coverage_json, archived_at
      FROM plan_archives
      WHERE workspace_hash = ? AND archive_id = ?
    `).all(wsHash, cleanId);
    return { rows, scopeLabel: `Archive ${cleanId}` };
  }
  if (cleanColl) {
    const rows = ctx.prep(db, `
      SELECT archive_id, collection_name, feature, wave_num, total_waves, status,
             retention_mode, coverage_json, archived_at
      FROM plan_archives
      WHERE workspace_hash = ? AND collection_name = ?
      ORDER BY wave_num DESC, archived_at DESC
    `).all(wsHash, cleanColl);
    return { rows, scopeLabel: `Collection ${cleanColl}` };
  }
  const rows = ctx.prep(db, `
    SELECT archive_id, collection_name, feature, wave_num, total_waves, status,
           retention_mode, coverage_json, archived_at
    FROM plan_archives
    WHERE workspace_hash = ?
    ORDER BY archived_at DESC
    LIMIT 1
  `).all(wsHash);
  return { rows, scopeLabel: rows.length > 0 ? `Latest Archive (${rows[0].archive_id})` : 'Active Workspace' };
}

function buildPrecisionBrowserMatrix(rows) {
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
    matrix.push({
      archive_id: r.archive_id,
      collection_name: r.collection_name || null,
      feature: r.feature,
      wave_num: Number(r.wave_num) || 1,
      total_waves: Number(r.total_waves) || 1,
      wave_tag: isLatest ? 'LATEST_WAVE' : 'PRIOR_WAVE',
      status: r.status,
      retention_mode: r.retention_mode,
      steps_total: Number(cov.steps_total) || 0,
      steps_completed: Number(cov.steps_completed) || 0,
      files_touched: files,
      step_titles: Array.isArray(cov.step_titles) ? cov.step_titles : [],
      archived_at: r.archived_at
    });
  }
  return { matrix, latestWaveNum, distinctFileCount: allFiles.size };
}

function renderPrecisionBrowserMarkdown(ctx, scopeLabel, matrix, distinctFileCount) {
  const lines = [
    `# Precision Browser Verification Plan (${scopeLabel})`,
    '',
    '### Part 1: Complete Job / Collection Coverage Matrix',
    `- **Scope**: ${scopeLabel} (${matrix.length} archived wave/job record(s))`,
    `- **Target Viewports**: ${ctx.SHARED_ADVERSARIAL_DOM_AUDIT_VIEWPORTS.join(', ')}`,
    `- **Distinct Files Touched**: ${distinctFileCount}`,
    '',
    '| Tag | Wave | Archive ID | Feature | Status | Steps | Files |',
    '| :--- | :--- | :--- | :--- | :--- | :--- | :--- |'
  ];
  for (const m of matrix) {
    const filesCell = m.files_touched.length > 0
      ? m.files_touched.slice(0, 4).map(f => `\`${ctx.sanitiseAscii(f)}\``).join(', ') + (m.files_touched.length > 4 ? ` (+${m.files_touched.length - 4})` : '')
      : '(none)';
    lines.push(`| \`${m.wave_tag}\` | W${m.wave_num}/${m.total_waves} | \`${m.archive_id}\` | ${ctx.sanitiseAscii(m.feature)} | ${m.status} | ${m.steps_completed}/${m.steps_total} | ${filesCell} |`);
  }
  lines.push(
    '',
    ctx.SHARED_ADVERSARIAL_DOM_AUDIT_RUBRIC,
    '',
    '#### Shared Adversarial DOM Audit JS Probe',
    '```javascript',
    ctx.SHARED_ADVERSARIAL_DOM_AUDIT_PROBE,
    '```'
  );
  return ctx.sanitiseAscii(lines.join('\n'));
}

function buildPrecisionBrowserPlanInSqlite(ctx, workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || ctx.openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return { ok: false, available: false, error: 'DB_UNAVAILABLE' };
  try {
    if (!ctx.hasWave2Tables(db)) {
      return {
        ok: false,
        available: true,
        error: 'NO_ARCHIVES_FOR_SCOPE',
        detail: 'No archived plans available yet (Wave 2 tables not initialised).'
      };
    }
    const wsHash = ctx.computeLanePartitionKey(workspaceRoot, ctx.resolveLaneOpt(opts));
    const cleanId = opts.archiveId ? ctx.sanitiseAscii(opts.archiveId).trim() : '';
    const cleanColl = opts.collection ? ctx.sanitiseAscii(opts.collection).trim() : '';
    const { rows, scopeLabel } = queryPrecisionBrowserArchiveRows(ctx, db, wsHash, cleanId, cleanColl);
    if (rows.length === 0) {
      return {
        ok: false,
        available: true,
        error: 'NO_ARCHIVES_FOR_SCOPE',
        detail: `No archived plans matched scope (${scopeLabel}). Archive or pin a plan first.`
      };
    }
    const { matrix, latestWaveNum, distinctFileCount } = buildPrecisionBrowserMatrix(rows);
    const effectiveColl = cleanColl || (rows[0] && rows[0].collection_name) || null;
    return {
      ok: true,
      available: true,
      scope: scopeLabel,
      collection: effectiveColl,
      archiveCount: matrix.length,
      latestWave: latestWaveNum,
      viewports: [...ctx.SHARED_ADVERSARIAL_DOM_AUDIT_VIEWPORTS],
      matrix,
      probeScript: ctx.SHARED_ADVERSARIAL_DOM_AUDIT_PROBE,
      markdown: renderPrecisionBrowserMarkdown(ctx, scopeLabel, matrix, distinctFileCount)
    };
  } finally {
    if (localDb) ctx.closePlansDb(db);
  }
}

module.exports = {
  getAllowedExportRoots,
  exportPlanArchiveMarkdown,
  buildPrecisionBrowserPlanInSqlite
};
