/**
 * planning-guard v7.0.1 - L0 Receipt Signature & Xplan Audit Verification (pg_state_receipts.js)
 * Architecture: Flat 185-File Acyclic DAG (L0: Node builtins + receipt_hmac + constants + bridges + manifests)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const receiptHmac = require('./receipt_hmac');
const { USER_HOME, PLANNING_GUARD_HOME_DIR, SERVER_VERSION, WAVE_MANIFESTS_DIR } = require('./pg_state_constants');
const {
  normalizeLaneId, computeWorkspaceHash, computeLanePartitionKey,
  getSqliteBridges, isSqliteOnlyMode, resolveLaneOptLocal, normalizeMutatedFilesList
} = require('./pg_state_bridges');
const { readSprintManifest } = require('./pg_state_manifests');

function resolveXplanReceiptPath(workspaceRoot, laneId = 'default') {
  const envPg = process.env.PLANNING_GUARD_HOME_DIR && String(process.env.PLANNING_GUARD_HOME_DIR).trim();
  const liveHome = process.env.USERPROFILE || process.env.HOME || USER_HOME;
  const pgHome = envPg
    ? path.resolve(envPg)
    : (PLANNING_GUARD_HOME_DIR || (liveHome ? path.join(liveHome, '.gemini', 'antigravity', 'planning-guard') : ''));
  if (!pgHome || !workspaceRoot) return '';
  const baseWsHash = computeWorkspaceHash(workspaceRoot);
  const normLane = normalizeLaneId(laneId);
  return path.join(pgHome, 'xplan_receipts', `${baseWsHash}--${normLane}.json`);
}

function validateXplanReceiptFields(workspaceRoot, laneId, recPath, receipt, opts) {
  const expectedProto = receiptHmac.RECEIPT_PROTOCOL_VERSION || 'AGY_RECEIPT_V2';
  if (receipt.protocol_version !== expectedProto) {
    return { ok: false, reason: 'INVALID_PROTOCOL_VERSION', path: recPath, receipt };
  }
  const baseWsHash = computeWorkspaceHash(workspaceRoot);
  if (String(receipt.workspace_hash || '') !== baseWsHash || normalizeLaneId(receipt.lane_id) !== laneId) {
    return { ok: false, reason: 'WORKSPACE_OR_LANE_MISMATCH', path: recPath, receipt };
  }
  const hasHunkDigest = receipt.diff_hunk_digest !== undefined;
  const expectedHunkOpt = (opts && opts.expectedDiffHunkDigest !== undefined && opts.expectedDiffHunkDigest !== null)
    ? String(opts.expectedDiffHunkDigest).trim()
    : '';
  const requireHunk = Boolean((opts && opts.requireDiffHunkDigest === true) || expectedHunkOpt !== '');
  if (hasHunkDigest) {
    if (!/^[0-9a-f]{16}$/i.test(String(receipt.diff_hunk_digest || ''))) {
      return { ok: false, reason: 'INVALID_DIFF_HUNK_DIGEST', path: recPath, receipt };
    }
  } else if (requireHunk) {
    return { ok: false, reason: 'MISSING_DIFF_HUNK_DIGEST', path: recPath, receipt };
  }
  const baseExpectedCmd = `xplan_audit|parity=${receipt.plan_parity}|all_waves=${receipt.all_waves ? 1 : 0}|waves=${Number(receipt.waves_audited || 0)}|debris=${Number(receipt.debris_count || 0)}`;
  const expectedCmd = hasHunkDigest ? `${baseExpectedCmd}|hunk=${receipt.diff_hunk_digest}` : baseExpectedCmd;
  const expectedExit = receipt.verdict === 'PASS' ? 0 : 1;
  const ovList = Array.isArray(receipt.overrides_used) ? receipt.overrides_used : [];
  const hasFilesOvFlag = ovList.includes('files_override');
  if (
    receipt.command !== expectedCmd ||
    receipt.status !== receipt.verdict ||
    Number(receipt.exit_code) !== expectedExit ||
    Number(receipt.passed_count) !== Number(receipt.files_audited) ||
    Number(receipt.failed_count) !== Number(receipt.debris_count) ||
    hasFilesOvFlag !== Boolean(receipt.files_override)
  ) {
    return { ok: false, reason: 'TAMPERED_RECEIPT_FIELDS', path: recPath, receipt };
  }
  const liveHome = (opts && opts.homeDir !== undefined)
    ? String(opts.homeDir || '')
    : (process.env.USERPROFILE || process.env.HOME || USER_HOME);
  const wsKey = `${baseWsHash}--${laneId}`;
  if (!receiptHmac.verifyReceiptSignature(wsKey, receipt, { homeDir: liveHome })) {
    return { ok: false, reason: 'INVALID_HMAC_SIGNATURE', path: recPath, receipt };
  }
  if (receipt.files_override === true || hasFilesOvFlag) {
    return { ok: false, reason: 'FILES_OVERRIDE_OR_SKIP_MANIFEST_PARITY', path: recPath, receipt };
  }
  const isCleanVerifiedManifestSkip = Boolean(
    receipt.verdict === 'SKIP_MANIFEST_PARITY' &&
    receipt.plan_parity === 'SKIP_MANIFEST_PARITY' &&
    receipt.files_override === false &&
    !hasFilesOvFlag
  );
  if (receipt.verdict !== 'PASS' && !isCleanVerifiedManifestSkip) {
    return { ok: false, reason: `XPLAN_VERDICT_${String(receipt.verdict || 'UNKNOWN').toUpperCase()}`, path: recPath, receipt };
  }
  return null;
}

function verifyXplanAuditReceipt(workspaceRoot, opts = {}) {
  const laneId = normalizeLaneId((opts && (opts.laneId || opts.lane_id || opts.lane)) || 'default');
  const recPath = (opts && opts.receiptPath) ? path.resolve(opts.receiptPath) : resolveXplanReceiptPath(workspaceRoot, laneId);
  if (!recPath || !fs.existsSync(recPath)) {
    return { ok: false, reason: 'MISSING_XPLAN_RECEIPT', path: recPath, receipt: null };
  }
  let receipt;
  try {
    receipt = JSON.parse(fs.readFileSync(recPath, 'utf8'));
  } catch (readErr) {
    void readErr;
    return { ok: false, reason: 'CORRUPT_XPLAN_RECEIPT', path: recPath, receipt: null };
  }
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return { ok: false, reason: 'CORRUPT_XPLAN_RECEIPT', path: recPath, receipt: null };
  }
  const fieldErr = validateXplanReceiptFields(workspaceRoot, laneId, recPath, receipt, opts);
  if (fieldErr) return fieldErr;

  if (Number(receipt.debris_count || 0) !== 0) {
    return { ok: false, reason: 'UNVERSIONED_DEBRIS_PRESENT', path: recPath, receipt };
  }
  let requireAllWaves = Boolean(opts && opts.requireAllWaves === true);
  if (!requireAllWaves && !(opts && opts.requireAllWaves === false)) {
    try {
      const archived = listWaveManifests(workspaceRoot, { laneId });
      if (Array.isArray(archived) && archived.length > 0) requireAllWaves = true;
    } catch (waveErr) {
      void waveErr;
    }
  }
  if (requireAllWaves && receipt.all_waves !== true) {
    return { ok: false, reason: 'ALL_WAVES_REQUIRED', path: recPath, receipt };
  }
  const tsMs = Date.parse(String(receipt.timestamp || '').trim());
  const nowMs = Number.isFinite(opts && opts.nowMs) ? Number(opts.nowMs) : Date.now();
  const maxAgeMs = Number.isFinite(opts && opts.maxAgeMs) ? Number(opts.maxAgeMs) : (24 * 60 * 60 * 1000);
  if (!Number.isFinite(tsMs) || (nowMs - tsMs) > maxAgeMs || (tsMs - nowMs) > (5 * 60 * 1000)) {
    return { ok: false, reason: 'STALE_OR_INVALID_TIMESTAMP', path: recPath, receipt };
  }
  if (!/^[0-9a-f]{16}$/i.test(String(receipt.working_tree_hash || ''))) {
    return { ok: false, reason: 'INVALID_TREE_HASH', path: recPath, receipt };
  }
  if (opts && opts.expectedTreeHash && String(receipt.working_tree_hash).toLowerCase() !== String(opts.expectedTreeHash).toLowerCase()) {
    return { ok: false, reason: 'TREE_HASH_MISMATCH', path: recPath, receipt };
  }
  const expectedHunkOpt = (opts && opts.expectedDiffHunkDigest !== undefined && opts.expectedDiffHunkDigest !== null)
    ? String(opts.expectedDiffHunkDigest).trim()
    : '';
  if (expectedHunkOpt !== '') {
    if (receipt.diff_hunk_digest === undefined || !receipt.diff_hunk_digest) {
      return { ok: false, reason: 'MISSING_DIFF_HUNK_DIGEST', path: recPath, receipt };
    }
    if (String(receipt.diff_hunk_digest).toLowerCase() !== expectedHunkOpt.toLowerCase()) {
      return { ok: false, reason: 'DIFF_HUNK_DIGEST_MISMATCH', path: recPath, receipt };
    }
  }
  return { ok: true, reason: null, path: recPath, receipt };
}

function computeReceiptSignature(wsKey, treeHash, status, exitCode, passed, failed, cmdKey, overridesUsed, timestamp = '', opts = {}) {
  const fallbackHome = process.env.USERPROFILE || process.env.HOME || USER_HOME || '';
  return receiptHmac.computeReceiptSignature(
    wsKey,
    treeHash,
    status,
    exitCode,
    passed,
    failed,
    cmdKey,
    overridesUsed,
    timestamp,
    { homeDir: fallbackHome, ...opts }
  );
}

function verifyReceiptSignature(wsKey, receipt, opts = {}) {
  const fallbackHome = process.env.USERPROFILE || process.env.HOME || USER_HOME || '';
  return receiptHmac.verifyReceiptSignature(wsKey, receipt, { homeDir: fallbackHome, ...opts });
}

function getWaveManifestDir(workspaceRoot, laneIdOrOpts) {
  if (!WAVE_MANIFESTS_DIR || !workspaceRoot) return '';
  return path.join(WAVE_MANIFESTS_DIR, computeLanePartitionKey(workspaceRoot, laneIdOrOpts));
}

function loadExistingWaveManifest(workspaceRoot, laneId, waveNum, filePath, bridge) {
  const fromSql = () => {
    if (!bridge || typeof bridge.listWaveManifests !== 'function') return null;
    try {
      const sqlList = bridge.listWaveManifests(workspaceRoot, { laneId });
      if (sqlList && sqlList.ok && Array.isArray(sqlList.manifests)) {
        return sqlList.manifests.find(w => w && Number(w.wave_num) === waveNum) || null;
      }
    } catch (sqlErr) { void sqlErr; }
    return null;
  };
  let existing = isSqliteOnlyMode() ? fromSql() : null;
  if (!existing && filePath && fs.existsSync(filePath)) {
    try { existing = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch (readErr) { void readErr; existing = null; }
  }
  return (!existing && !isSqliteOnlyMode()) ? fromSql() : existing;
}

function persistWaveManifestRecord(workspaceRoot, laneId, waveNum, merged, dir, filePath, bridge) {
  let sqliteOk = false;
  let sqlitePath = '';
  if (bridge && typeof bridge.saveWaveManifest === 'function') {
    try {
      const sqlSave = bridge.saveWaveManifest(workspaceRoot, merged, { laneId });
      if (sqlSave && sqlSave.ok) {
        sqliteOk = true;
        sqlitePath = String(sqlSave.path || `sqlite://wave_manifests/${computeLanePartitionKey(workspaceRoot, laneId)}/wave-${waveNum}`);
      }
    } catch (sqlErr) { void sqlErr; }
  }
  if (sqliteOk && isSqliteOnlyMode()) return sqlitePath;
  if (!filePath) return sqlitePath || '';
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
  return filePath;
}

function archiveWaveManifest(workspaceRoot, manifestOrMeta = {}) {
  const laneId = normalizeLaneId((manifestOrMeta && (manifestOrMeta.laneId || manifestOrMeta.lane_id || manifestOrMeta.lane)) || (manifestOrMeta && manifestOrMeta.manifest && manifestOrMeta.manifest.lane_id));
  const dir = getWaveManifestDir(workspaceRoot, laneId);
  const bridge = getSqliteBridges().manifestBridge;
  if (!dir && !(bridge && typeof bridge.saveWaveManifest === 'function')) return '';
  try {
    const srcManifest = (manifestOrMeta && manifestOrMeta.manifest && typeof manifestOrMeta.manifest === 'object')
      ? manifestOrMeta.manifest : (readSprintManifest(workspaceRoot, { laneId }) || {});
    const rawWave = (manifestOrMeta && (manifestOrMeta.wave_num !== undefined ? manifestOrMeta.wave_num : manifestOrMeta.waveNum)) ?? srcManifest.wave_num ?? 1;
    const waveNum = Math.max(1, parseInt(rawWave, 10) || 1);
    const filePath = dir ? path.join(dir, `wave-${waveNum}.json`) : '';
    const existing = loadExistingWaveManifest(workspaceRoot, laneId, waveNum, filePath, bridge);
    const reqNonce = (manifestOrMeta && manifestOrMeta.plan_nonce) || srcManifest.plan_nonce || null;
    const sameArchivePlan = existing && (!reqNonce || !existing.plan_nonce || existing.plan_nonce === reqNonce);
    const existingWsNorm = existing && existing.workspace_root ? path.resolve(existing.workspace_root).toLowerCase().replace(/\\/g, '/') : null;
    const targetWsNorm = path.resolve(workspaceRoot || '.').toLowerCase().replace(/\\/g, '/');
    const sameWaveArchive = Boolean(existing && (!existing.wave_num || Number(existing.wave_num) === waveNum) && (!existingWsNorm || existingWsNorm === targetWsNorm));
    const baseSrc = (srcManifest && (!srcManifest.wave_num || Number(srcManifest.wave_num) === waveNum)) ? srcManifest : {};
    const merged = { ...(sameArchivePlan ? existing : {}), ...baseSrc, ...(manifestOrMeta && typeof manifestOrMeta === 'object' ? manifestOrMeta : {}) };
    delete merged.manifest;
    merged.mutated_files = normalizeMutatedFilesList(sameWaveArchive ? existing.mutated_files : [], baseSrc.mutated_files, manifestOrMeta && manifestOrMeta.mutated_files);
    merged.version = SERVER_VERSION;
    merged.lane_id = laneId;
    merged.workspace_root = path.resolve(String(workspaceRoot || '.')).replace(/\\/g, '/').replace(/^[A-Za-z]:\//, (m) => m.toLowerCase());
    merged.wave_num = waveNum;
    merged.conversation_id = (manifestOrMeta && manifestOrMeta.conversation_id) || baseSrc.conversation_id || (sameArchivePlan && existing && existing.conversation_id) || null;
    merged.xplan_verdict = (manifestOrMeta && manifestOrMeta.xplan_verdict) || baseSrc.xplan_verdict || (sameArchivePlan && existing && existing.xplan_verdict) || null;
    merged.archived_at = new Date().toISOString();
    return persistWaveManifestRecord(workspaceRoot, laneId, waveNum, merged, dir, filePath, bridge);
  } catch (err) { void err; return ''; }
}

function listWaveManifests(workspaceRoot, opts = {}) {
  const laneId = resolveLaneOptLocal(opts);
  const dir = getWaveManifestDir(workspaceRoot, laneId);
  const bridge = getSqliteBridges().manifestBridge;
  const readSqlList = () => {
    if (!bridge || typeof bridge.listWaveManifests !== 'function') return null;
    try {
      const sqlList = bridge.listWaveManifests(workspaceRoot, { laneId });
      return (sqlList && sqlList.ok && Array.isArray(sqlList.manifests)) ? sqlList.manifests : null;
    } catch (sqlErr) { void sqlErr; return null; }
  };
  if (isSqliteOnlyMode()) {
    const sqlItems = readSqlList();
    if (sqlItems && (sqlItems.length > 0 || !dir || !fs.existsSync(dir))) return sqlItems;
  }
  if (!dir || !fs.existsSync(dir)) return readSqlList() || [];
  const out = [];
  try {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile() || !/^wave-\d+\.json$/i.test(ent.name)) continue;
      const full = path.join(dir, ent.name);
      try {
        const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
        if (parsed && typeof parsed === 'object') out.push({ ...parsed, path: full });
      } catch (parseErr) { void parseErr; }
    }
  } catch (rdErr) { void rdErr; }
  if (out.length === 0) {
    const sqlFallback = readSqlList();
    if (sqlFallback && sqlFallback.length > 0) return sqlFallback;
  }
  return out.sort((a, b) => (Number(a.wave_num) || 0) - (Number(b.wave_num) || 0));
}

module.exports = {
  resolveXplanReceiptPath,
  verifyXplanAuditReceipt,
  computeReceiptSignature,
  verifyReceiptSignature,
  getWaveManifestDir,
  archiveWaveManifest,
  listWaveManifests
};
