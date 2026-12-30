/**
 * planning-guard v7.0.1 - Defect Read Queries and File History Matching (pg_db_defects_read.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_db_core, ./pg_db_conn + Node builtins)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const path = require('node:path');
const pgDbCore = require('./pg_db_core');
const pgDbConn = require('./pg_db_conn');

const {
  prep,
  closePlansDb,
  resolveLaneOpt,
  computeLanePartitionKey
} = pgDbCore;

const { openPlansDb } = pgDbConn;

function buildEmptyBlockingResult(ok, available) {
  return {
    ok,
    available,
    totalOpen: 0,
    p0p1Count: 0,
    p2Count: 0,
    blockingCount: 0,
    deferrableP2Count: 0,
    deferrableP2Ids: [],
    p2Defects: []
  };
}

function buildBlockingDefectCounts(rows, remediationPassCount) {
  let p0p1Count = 0;
  const p2Defects = [];
  for (const r of rows) {
    const sev = String(r.severity || 'P1').toUpperCase();
    if (sev === 'P0' || sev === 'P1') {
      p0p1Count++;
    } else {
      p2Defects.push(r);
    }
  }
  void remediationPassCount;
  return {
    ok: true,
    available: true,
    totalOpen: rows.length,
    p0p1Count,
    p2Count: p2Defects.length,
    blockingCount: p0p1Count + p2Defects.length,
    deferrableP2Count: 0,
    deferrableP2Ids: [],
    p2Defects: []
  };
}

function countBlockingOpenDefectsInSqlite(workspaceRoot, waveNum, remediationPassCount = 0, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return buildEmptyBlockingResult(false, false);
  try {
    const defTbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'defects'").get();
    if (!defTbl) return buildEmptyBlockingResult(true, true);
    const laneId = resolveLaneOpt(opts);
    const wsHash = opts.workspaceHash || computeLanePartitionKey(workspaceRoot, laneId);
    const hasWave = waveNum !== undefined && waveNum !== null && String(waveNum).trim() !== '' && Number.isFinite(Number(waveNum));
    const targetWave = hasWave ? parseInt(waveNum, 10) : null;
    const rows = hasWave
      ? prep(db, `
          SELECT defect_id, severity, wave_num, step_num, target_file, summary, source, created_at
          FROM defects
          WHERE status = 'OPEN' AND workspace_hash = ? AND (wave_num IS NULL OR wave_num = ?)
          ORDER BY created_at ASC, rowid ASC
        `).all(wsHash, targetWave)
      : prep(db, `
          SELECT defect_id, severity, wave_num, step_num, target_file, summary, source, created_at
          FROM defects
          WHERE status = 'OPEN' AND workspace_hash = ?
          ORDER BY created_at ASC, rowid ASC
        `).all(wsHash);
    return buildBlockingDefectCounts(rows, remediationPassCount);
  } catch (cntErr) {
    void cntErr;
    return buildEmptyBlockingResult(true, false);
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function listOpenDefectsFromSqlite(wsOrOpts = {}, maybeOpts = {}) {
  const isStr = typeof wsOrOpts === 'string';
  const opts = isStr ? { ...(maybeOpts || {}), workspaceRoot: wsOrOpts } : (wsOrOpts && typeof wsOrOpts === 'object' ? wsOrOpts : {});
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return [];
  try {
    const defTbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'defects'").get();
    if (!defTbl) return [];
    const laneId = resolveLaneOpt(opts);
    const filterWsHash = opts.workspaceHash || (opts.workspaceRoot ? computeLanePartitionKey(opts.workspaceRoot, laneId) : null);
    const rows = filterWsHash
      ? prep(db, `
          SELECT d.*, p.workspace_root FROM defects d
          LEFT JOIN programs p ON p.program_id = d.program_id
          WHERE d.status = 'OPEN' AND d.workspace_hash = ?
          ORDER BY d.created_at ASC, d.rowid ASC
        `).all(filterWsHash)
      : prep(db, `
          SELECT d.*, p.workspace_root FROM defects d
          LEFT JOIN programs p ON p.program_id = d.program_id
          WHERE d.status = 'OPEN'
          ORDER BY d.created_at ASC, d.rowid ASC
        `).all();
    return rows.map(r => ({
      id: r.defect_id,
      defect_id: r.defect_id,
      status: r.status,
      severity: r.severity,
      step: r.step_num != null ? Number(r.step_num) : null,
      step_num: r.step_num != null ? Number(r.step_num) : null,
      file: r.target_file || null,
      target_file: r.target_file || null,
      wave_num: r.wave_num != null ? Number(r.wave_num) : null,
      summary: r.summary,
      source: r.source || 'planning-guard',
      remediation_op_id: r.remediation_op_id || null,
      resolution: r.resolution || null,
      workspace_hash: r.workspace_hash,
      workspace_root: r.workspace_root || null,
      created_at: r.created_at
    }));
  } catch (err) {
    void err;
    return [];
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function normaliseHistoricalTargetPaths(rawTargets) {
  const normTargets = [];
  const seen = new Set();
  for (const tf of rawTargets) {
    const norm = String(tf || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    const base = path.posix.basename(norm);
    const escBase = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const baseRx = base.length >= 3
      ? new RegExp(`(?:^|[^a-z0-9_./-])${escBase}(?:$|[^a-z0-9_.-])`, 'i')
      : null;
    normTargets.push({ norm, base, baseRx });
  }
  return normTargets;
}

function queryHistoricalFileDefectRows(db, opts) {
  const laneId = resolveLaneOpt(opts);
  const filterWsHash = opts.workspaceHash || (opts.workspaceRoot ? computeLanePartitionKey(opts.workspaceRoot, laneId) : null);
  return filterWsHash
    ? prep(db, `
        SELECT defect_id, status, severity, target_file, summary, created_at
        FROM defects
        WHERE status IN ('OPEN', 'RESOLVED') AND workspace_hash = ?
        ORDER BY created_at DESC, rowid DESC
      `).all(filterWsHash)
    : prep(db, `
        SELECT defect_id, status, severity, target_file, summary, created_at
        FROM defects
        WHERE status IN ('OPEN', 'RESOLVED')
        ORDER BY created_at DESC, rowid DESC
      `).all();
}

function matchHistoricalDefectTargets(row, normTargets) {
  const df = String(row.target_file || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  const dfBase = df ? path.posix.basename(df) : '';
  const sum = String(row.summary || '').replace(/\\/g, '/').toLowerCase();
  const matched = [];
  for (const t of normTargets) {
    let hit = false;
    if (df && (df === t.norm || df.endsWith('/' + t.norm) || t.norm.endsWith('/' + df) || (t.base.length >= 3 && dfBase === t.base))) {
      hit = true;
    }
    if (!hit && sum && (sum.includes(t.norm) || (t.baseRx && t.baseRx.test(sum)))) {
      hit = true;
    }
    if (hit) matched.push(t.norm);
  }
  return { df, sum, matched };
}

function listHistoricalDefectsForFiles(wsOrOpts = {}, targetFiles = [], maybeOpts = {}) {
  const isStr = typeof wsOrOpts === 'string';
  const baseOpts = isStr ? { workspaceRoot: wsOrOpts } : (wsOrOpts && typeof wsOrOpts === 'object' ? { ...wsOrOpts } : {});
  const opts = { ...baseOpts, ...(maybeOpts && typeof maybeOpts === 'object' ? maybeOpts : {}) };
  const rawTargets = Array.isArray(targetFiles)
    ? targetFiles
    : (Array.isArray(opts.targetFiles) ? opts.targetFiles : []);
  const normTargets = normaliseHistoricalTargetPaths(rawTargets);
  if (normTargets.length === 0) return [];
  const localDb = !opts.db;
  const db = opts.db || openPlansDb({ dbPath: opts.dbPath, readonly: true });
  if (!db) return [];
  try {
    const defTbl = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'defects'").get();
    if (!defTbl) return [];
    const rows = queryHistoricalFileDefectRows(db, opts);
    const perFileCap = Math.max(1, Number(opts.limit) || 5);
    const maxTotal = Math.min(15, Math.max(1, Number(opts.maxTotal) || 15));
    const perFileCount = new Map();
    const seenRowIds = new Set();
    const out = [];
    for (const r of rows) {
      const { df, sum, matched } = matchHistoricalDefectTargets(r, normTargets);
      if (matched.length === 0 || !matched.some(tk => (perFileCount.get(tk) || 0) < perFileCap)) continue;
      const rowKey = String(r.defect_id || `${r.created_at || ''}:${df}:${sum.slice(0, 40)}`);
      if (seenRowIds.has(rowKey)) continue;
      seenRowIds.add(rowKey);
      for (const tk of matched) perFileCount.set(tk, (perFileCount.get(tk) || 0) + 1);
      out.push({ id: r.defect_id, status: r.status, severity: r.severity, file: r.target_file || null, summary: r.summary, created_at: r.created_at });
      if (out.length >= maxTotal) break;
    }
    return out;
  } catch (err) {
    void err;
    return [];
  } finally {
    if (localDb) closePlansDb(db);
  }
}

module.exports = {
  countBlockingOpenDefectsInSqlite,
  listOpenDefectsFromSqlite,
  listHistoricalDefectsForFiles
};
