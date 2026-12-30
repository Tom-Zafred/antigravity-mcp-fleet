/**
 * planning-guard v7.0.1 - Archive Codec, Brotli Upgrade and DOM Audit Constants (pg_db_archive_codec.js)
 * Architecture: Flat 185-File Acyclic DAG (imports ./pg_db_core, ./pg_db_conn + Node builtins)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const crypto = require('node:crypto');
const zlib = require('node:zlib');
const pgDbCore = require('./pg_db_core');
const pgDbConn = require('./pg_db_conn');

const {
  prep,
  closePlansDb,
  resolveLaneOpt,
  computeLanePartitionKey,
  sanitiseAscii
} = pgDbCore;

const { openPlansDb } = pgDbConn;

const ARCHIVE_ZLIB_THRESHOLD_BYTES = 2048;
const ARCHIVE_BROTLI_MIN_JOBS = 5;
const ARCHIVE_BROTLI_MIN_RAW_BYTES = 256 * 1024;
const DEFAULT_ROLLING_TTL_DAYS = 30;

const SHARED_ADVERSARIAL_DOM_AUDIT_VIEWPORTS = Object.freeze(['1920x1080', '1366x768']);

const SHARED_ADVERSARIAL_DOM_AUDIT_RUBRIC = [
  '### Part 2: Adversarial Dialog, Tabulator & Whitespace DOM Audit Rubric',
  '- **Mandatory Viewports**: Execute the DOM audit probe at both `1920x1080` (desktop) and `1366x768` (laptop) before sign-off.',
  '- **Dialog / Modal Geometry**: Every open dialog must fit strictly within `window.innerWidth` and `window.innerHeight`, with primary/cancel footer actions fully visible and clickable without vertical clipping.',
  '- **Tabulator / Data Grid Integrity**: Verify `.tabulator` header cells align with body columns (`misaligned_cols === 0`), headers are not dropped, horizontal scrollbar is absent unless intentional, and populated grids do not collapse to zero visible rows.',
  '- **Runtime Hygiene**: Zero uncaught exceptions or console errors across route transitions and modal open/close cycles.'
].join('\n');

const SHARED_ADVERSARIAL_DOM_AUDIT_PROBE = [
  '(() => {',
  '  const vw = window.innerWidth || 1;',
  '  const vh = window.innerHeight || 1;',
  '  const docEl = document.documentElement;',
  '  const horizontalOverflowPx = Math.max(0, (docEl ? docEl.scrollWidth : 0) - vw);',
  '  let clippedElements = 0;',
  '  let occupiedArea = 0;',
  '  const nodes = document.querySelectorAll("main, section, article, table, form, .tabulator, [role=dialog], .modal, button, input, select, textarea");',
  '  for (const el of nodes) {',
  '    const st = window.getComputedStyle(el);',
  '    if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity || "1") === 0) continue;',
  '    const r = el.getBoundingClientRect();',
  '    if (r.width <= 0 || r.height <= 0) continue;',
  '    const ix = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));',
  '    const iy = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));',
  '    occupiedArea += (ix * iy);',
  '    if ((st.overflowX === "hidden" || st.overflow === "hidden") && el.scrollWidth > el.clientWidth + 2) clippedElements++;',
  '    if ((st.overflowY === "hidden" || st.overflow === "hidden") && el.scrollHeight > el.clientHeight + 2) clippedElements++;',
  '  }',
  '  const coverageRatio = Math.min(1, occupiedArea / Math.max(1, vw * vh));',
  '  const whitespaceRatio = Number(Math.max(0, 1 - coverageRatio).toFixed(4));',
  '  let dialogClipped = false;',
  '  const dialogs = document.querySelectorAll("[role=dialog], dialog[open], .modal.show, .modal-dialog");',
  '  for (const dlg of dialogs) {',
  '    const r = dlg.getBoundingClientRect();',
  '    if (r.width > 0 && r.height > 0 && (r.left < -1 || r.top < -1 || r.right > vw + 1 || r.bottom > vh + 1)) {',
  '      dialogClipped = true;',
  '    }',
  '  }',
  '  const tabHeaders = document.querySelectorAll(".tabulator .tabulator-col").length;',
  '  const tabRows = document.querySelectorAll(".tabulator .tabulator-row").length;',
  '  let tabMisalignedCols = 0;',
  '  const firstRowCells = document.querySelectorAll(".tabulator .tabulator-row:first-child .tabulator-cell");',
  '  const headerCols = document.querySelectorAll(".tabulator .tabulator-col");',
  '  const pairCount = Math.min(firstRowCells.length, headerCols.length);',
  '  for (let i = 0; i < pairCount; i++) {',
  '    const hr = headerCols[i].getBoundingClientRect();',
  '    const cr = firstRowCells[i].getBoundingClientRect();',
  '    if (Math.abs(hr.left - cr.left) > 3 || Math.abs(hr.width - cr.width) > 3) tabMisalignedCols++;',
  '  }',
  '  return {',
  '    viewport: vw + "x" + vh,',
  '    whitespace_ratio: whitespaceRatio,',
  '    horizontal_overflow_px: horizontalOverflowPx,',
  '    clipped_elements: clippedElements,',
  '    dialog_clipped: dialogClipped,',
  '    tabulator_headers: tabHeaders,',
  '    tabulator_rows: tabRows,',
  '    tabulator_misaligned_cols: tabMisalignedCols',
  '  };',
  '})()'
].join('\n');

function compressArchivePayload(rawTextOrBuf, opts = {}) {
  const rawBuf = Buffer.isBuffer(rawTextOrBuf)
    ? rawTextOrBuf
    : Buffer.from(String(rawTextOrBuf == null ? '' : rawTextOrBuf), 'utf8');
  const rawBytes = rawBuf.length;
  const payloadSha256 = crypto.createHash('sha256').update(rawBuf).digest('hex');
  const requested = opts && opts.codec ? String(opts.codec).toLowerCase() : '';
  let codec = 'raw';
  let payloadBlob = rawBuf;

  if (requested === 'brotli' || (opts && opts.preferBrotli === true)) {
    codec = 'brotli';
    payloadBlob = zlib.brotliCompressSync(rawBuf, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 }
    });
  } else if (requested === 'zlib' || (requested !== 'raw' && rawBytes >= ARCHIVE_ZLIB_THRESHOLD_BYTES)) {
    codec = 'zlib';
    payloadBlob = zlib.deflateSync(rawBuf, { level: 6 });
  }

  return {
    codec,
    rawBytes,
    storedBytes: payloadBlob.length,
    payloadSha256,
    payloadBlob
  };
}

function decompressArchivePayload(payloadBlob, codec, expectedSha256) {
  if (!payloadBlob) {
    return { ok: false, error: 'EMPTY_PAYLOAD', detail: 'Archive payload_blob is missing or empty.' };
  }
  const inBuf = Buffer.isBuffer(payloadBlob) ? payloadBlob : Buffer.from(payloadBlob);
  const normCodec = String(codec || 'raw').toLowerCase();
  let rawBuf = null;
  try {
    if (normCodec === 'raw') {
      rawBuf = inBuf;
    } else if (normCodec === 'zlib') {
      rawBuf = zlib.inflateSync(inBuf);
    } else if (normCodec === 'brotli') {
      rawBuf = zlib.brotliDecompressSync(inBuf);
    } else {
      return { ok: false, error: 'UNSUPPORTED_CODEC', detail: `Unsupported compression codec: ${normCodec}` };
    }
  } catch (err) {
    return {
      ok: false,
      error: 'CHECKSUM_MISMATCH',
      detail: `Archive decompression failed for codec '${normCodec}': ${sanitiseAscii(err && err.message || String(err))}`
    };
  }
  const actualSha256 = crypto.createHash('sha256').update(rawBuf).digest('hex');
  const exp = expectedSha256 ? String(expectedSha256).trim().toLowerCase() : '';
  if (exp && actualSha256 !== exp) {
    return {
      ok: false,
      error: 'CHECKSUM_MISMATCH',
      expectedSha256: exp,
      actualSha256,
      detail: `SHA-256 verification failed: expected ${exp}, got ${actualSha256}`
    };
  }
  return {
    ok: true,
    rawText: rawBuf.toString('utf8'),
    rawBytes: rawBuf.length,
    actualSha256
  };
}

function upgradeCollectionToBrotliInSqlite(workspaceRoot, collectionName, opts = {}) {
  const cleanColl = sanitiseAscii(collectionName || '').trim();
  if (!cleanColl) {
    return { ok: true, available: true, upgraded: 0, skipped: true, thresholdMet: false, totalJobs: 0, totalRawBytes: 0, bytesSaved: 0 };
  }
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, upgraded: 0, thresholdMet: false };
  try {
    const wsHash = computeLanePartitionKey(workspaceRoot, resolveLaneOpt(opts));
    const rows = prep(db, `
      SELECT archive_id, compression_codec, raw_bytes, stored_bytes, payload_sha256, payload_blob
      FROM plan_archives
      WHERE workspace_hash = ? AND collection_name = ? AND retention_mode = 'permanent'
    `).all(wsHash, cleanColl);
    const totalJobs = rows.length;
    const totalRawBytes = rows.reduce((acc, r) => acc + (Number(r.raw_bytes) || 0), 0);
    const thresholdMet = Boolean(opts.force === true || totalJobs >= ARCHIVE_BROTLI_MIN_JOBS || totalRawBytes >= ARCHIVE_BROTLI_MIN_RAW_BYTES);
    if (!thresholdMet) {
      return { ok: true, available: true, upgraded: 0, skipped: false, thresholdMet: false, totalJobs, totalRawBytes, bytesSaved: 0 };
    }
    const nowIso = opts.nowIso || new Date().toISOString();
    let upgraded = 0;
    let bytesSaved = 0;
    const errors = [];
    for (const row of rows) {
      if (String(row.compression_codec || '').toLowerCase() === 'brotli') continue;
      const dec = decompressArchivePayload(row.payload_blob, row.compression_codec, row.payload_sha256);
      if (!dec.ok) {
        errors.push({ archive_id: row.archive_id, error: dec.error, detail: dec.detail });
        continue;
      }
      const comp = compressArchivePayload(dec.rawText, { codec: 'brotli' });
      prep(db, `
        UPDATE plan_archives
        SET compression_codec = 'brotli',
            stored_bytes = ?,
            payload_blob = ?,
            updated_at = ?
        WHERE archive_id = ?
      `).run(comp.storedBytes, comp.payloadBlob, nowIso, row.archive_id);
      upgraded++;
      bytesSaved += Math.max(0, (Number(row.stored_bytes) || 0) - comp.storedBytes);
    }
    return { ok: true, available: true, upgraded, thresholdMet: true, totalJobs, totalRawBytes, bytesSaved, errors };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function purgeExpiredRollingArchives(workspaceRoot, opts = {}) {
  const localDb = !opts.db;
  const db = opts.db || openPlansDb(opts.dbPath);
  if (!db) return { ok: false, available: false, purged: 0 };
  try {
    const nowIso = opts.nowIso || new Date().toISOString();
    let res;
    if (opts.allWorkspaces === true || !workspaceRoot) {
      res = prep(db, `
        DELETE FROM plan_archives
        WHERE retention_mode = 'rolling'
          AND expires_at IS NOT NULL
          AND expires_at <= ?
      `).run(nowIso);
    } else {
      const wsHash = computeLanePartitionKey(workspaceRoot, resolveLaneOpt(opts));
      res = prep(db, `
        DELETE FROM plan_archives
        WHERE workspace_hash = ?
          AND retention_mode = 'rolling'
          AND expires_at IS NOT NULL
          AND expires_at <= ?
      `).run(wsHash, nowIso);
    }
    return { ok: true, available: true, purged: Number(res && res.changes) || 0 };
  } finally {
    if (localDb) closePlansDb(db);
  }
}

function extractCompletedStepSet(completedSteps) {
  const out = new Set();
  if (!Array.isArray(completedSteps)) return out;
  for (const item of completedSteps) {
    if (typeof item === 'number' && Number.isFinite(item)) {
      out.add(Math.trunc(item));
    } else if (typeof item === 'string' && /^\d+$/.test(item.trim())) {
      out.add(parseInt(item.trim(), 10));
    } else if (item && typeof item === 'object') {
      const statusStr = item.status ? String(item.status).toUpperCase() : '';
      if (statusStr === 'FAILED') continue;
      const stepVal = item.step != null ? item.step : item.step_num;
      if (stepVal != null && Number.isFinite(Number(stepVal))) {
        out.add(Math.trunc(Number(stepVal)));
      }
    }
  }
  return out;
}

function formatBytesCompact(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

module.exports = {
  ARCHIVE_ZLIB_THRESHOLD_BYTES,
  ARCHIVE_BROTLI_MIN_JOBS,
  ARCHIVE_BROTLI_MIN_RAW_BYTES,
  DEFAULT_ROLLING_TTL_DAYS,
  SHARED_ADVERSARIAL_DOM_AUDIT_VIEWPORTS,
  SHARED_ADVERSARIAL_DOM_AUDIT_RUBRIC,
  SHARED_ADVERSARIAL_DOM_AUDIT_PROBE,
  compressArchivePayload,
  decompressArchivePayload,
  upgradeCollectionToBrotliInSqlite,
  purgeExpiredRollingArchives,
  extractCompletedStepSet,
  formatBytesCompact
};
