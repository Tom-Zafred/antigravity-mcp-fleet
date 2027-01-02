'use strict';

/**
 * planning-guard v7.0.1 - Receipt Lookup & Freshness Resolution (pg_step_receipt_lookup.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:fs, node:path, node:crypto, pg_state, pg_compiler, pg_db, pg_step_verify_cmd)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  RECEIPTS_FILE,
  auditTestDiffIntegrity,
  computeLanePartitionKey,
  extractModifiedTestFilesFromStatus,
  findVcsRootUpwards,
  isSqliteOnlyMode,
  isSyntheticTestWorkspace,
  verifyReceiptSignature
} = require('./pg_state');
const { normalizeVerifyCmdForShell } = require('./pg_compiler');
const pgDb = require('./pg_db');
const { splitSafeVerifyAndChain } = require('./pg_step_verify_cmd');

function isReusableValidReceipt(rec, acceptedReceiptHashes, isMockWs, planCreatedTsEarly) {
  if (!rec || rec.status !== 'VERIFIED_PASS') return false;
  if (!rec.working_tree_hash || !acceptedReceiptHashes.has(rec.working_tree_hash)) return false;
  if (Array.isArray(rec.overrides_used) && rec.overrides_used.some(o => o === 'allow_test_edits' || o === 'allow_empty_tests' || o === 'reset_baseline')) return false;
  if (typeof rec.overrides_used === 'string' && /allow_test_edits|allow_empty_tests|reset_baseline/.test(rec.overrides_used)) return false;
  const rTs = rec.timestamp ? Date.parse(rec.timestamp) : (rec.created_at ? Date.parse(rec.created_at) : 0);
  if (!isMockWs && planCreatedTsEarly > 0 && rTs > 0 && rTs + 2000 < planCreatedTsEarly) return false;
  return true;
}

function registerVerifiedReceiptSubs(rec, verifiedSubCmdReceipts) {
  const recCmd = String((rec && rec.command) || '').trim();
  if (!recCmd) return;
  for (const sub of splitSafeVerifyAndChain(recCmd)) {
    const sTrim = sub.trim();
    const sNorm = normalizeVerifyCmdForShell(sTrim) || sTrim;
    if (sNorm && !verifiedSubCmdReceipts.has(sNorm)) verifiedSubCmdReceipts.set(sNorm, rec);
    if (sTrim && !verifiedSubCmdReceipts.has(sTrim)) verifiedSubCmdReceipts.set(sTrim, rec);
  }
}

function verifySqlRecSig(rec, entry, candKeys, ctx) {
  if (!isReusableValidReceipt(rec, ctx.acceptedReceiptHashes, ctx.isMockWs, ctx.planCreatedTsEarly)) return null;
  const sqlRootKey = rec.workspace_root ? String(rec.workspace_root).toLowerCase().replace(/\\/g, '/') : null;
  const sqlKeys = [];
  for (const k of [sqlRootKey, ...candKeys]) {
    if (k && !sqlKeys.includes(k)) sqlKeys.push(k);
  }
  if (typeof pgDb.verifySqliteReceiptHmac === 'function' && pgDb.verifySqliteReceiptHmac(sqlKeys, rec, { workspaceRoot: entry.workspaceRoot })) {
    return sqlKeys[0];
  }
  for (const sqlKey of sqlKeys) {
    if (verifyReceiptSignature(sqlKey, rec)) return sqlKey;
  }
  return null;
}

function lookupReusableFileReceipt(candKeys, cmdToVerify, normVerifyCmd, ctx, laneId = 'default') {
  let reusedDuplicateReceipt = null;
  if (!cmdToVerify || !RECEIPTS_FILE || !fs.existsSync(RECEIPTS_FILE)) return null;
  const normLane = (pgDb && typeof pgDb.normalizeLaneId === 'function')
    ? pgDb.normalizeLaneId(laneId)
    : (laneId ? String(laneId).trim() : 'default');
  try {
    const rStore = JSON.parse(fs.readFileSync(RECEIPTS_FILE, 'utf8')) || {};
    for (const candKey of candKeys) {
      const storeKeys = (normLane && normLane !== 'default') ? [`${candKey}::${normLane}`, candKey] : [candKey];
      for (const storeKey of storeKeys) {
        const candRec = rStore[storeKey];
        if (!isReusableValidReceipt(candRec, ctx.acceptedReceiptHashes, ctx.isMockWs, ctx.planCreatedTsEarly)) continue;
        if (!verifyReceiptSignature(candKey, candRec)) continue;
        registerVerifiedReceiptSubs(candRec, ctx.verifiedSubCmdReceipts);
        const recRaw = String(candRec.command || '').trim();
        const recNorm = normalizeVerifyCmdForShell(recRaw) || recRaw;
        if (!reusedDuplicateReceipt && (recRaw === cmdToVerify.trim() || recNorm === normVerifyCmd)) {
          reusedDuplicateReceipt = { rec: candRec, key: candKey };
        }
      }
    }
  } catch (recErr) { void recErr; }
  return reusedDuplicateReceipt;
}

function lookupReusableSqliteRows(entry, vcsRoot, candKeys, cmdToVerify, normVerifyCmd, ctx) {
  let reused = null;
  const dbR = pgDb.openPlansDb({ readonly: true });
  if (!dbR) return null;
  try {
    const progIds = [];
    for (const rRoot of [entry.workspaceRoot, vcsRoot]) {
      if (!rRoot) continue;
      const lanePid = typeof pgDb.computeProgramId === 'function'
        ? pgDb.computeProgramId(rRoot, entry.laneId)
        : `PRG-${computeLanePartitionKey(rRoot, entry.laneId)}`;
      if (!progIds.includes(lanePid)) progIds.push(lanePid);
      const wsNormR = path.resolve(rRoot).replace(/\\/g, '/').toLowerCase();
      const pid = `PRG-${crypto.createHash('sha256').update(wsNormR).digest('hex').slice(0, 16)}`;
      if (!progIds.includes(pid)) progIds.push(pid);
    }
    const placeholders = progIds.map(() => '?').join(', ');
    const hashList = Array.from(ctx.acceptedReceiptHashes).filter(h => h && h !== 'untracked');
    const hashPlaceholders = hashList.map(() => '?').join(', ');
    if (placeholders && hashPlaceholders) {
      const rows = dbR.prepare(
        `SELECT r.*, p.workspace_root FROM receipts r JOIN programs p ON p.program_id = r.program_id WHERE r.program_id IN (${placeholders}) AND r.working_tree_hash IN (${hashPlaceholders}) AND r.status = 'VERIFIED_PASS' ORDER BY r.created_at DESC, r.rowid DESC LIMIT 25`
      ).all(...progIds, ...hashList);
      for (const rRow of rows) {
        const rowObj = {
          ...rRow,
          exit_code: 0,
          passed_count: Number(rRow.passed_count || 0),
          failed_count: Number(rRow.failed_count || 0),
          command: rRow.command || 'default',
          working_tree_hash: rRow.working_tree_hash || '',
          receipt_sig: rRow.receipt_sig || '',
          timestamp: rRow.created_at || '',
          created_at: rRow.created_at || ''
        };
        const rowKey = verifySqlRecSig(rowObj, entry, candKeys, ctx);
        if (rowKey) {
          registerVerifiedReceiptSubs(rowObj, ctx.verifiedSubCmdReceipts);
          const recRaw = String(rowObj.command || '').trim();
          const recNorm = normalizeVerifyCmdForShell(recRaw) || recRaw;
          if (!reused && (recRaw === cmdToVerify.trim() || recNorm === normVerifyCmd)) {
            reused = { rec: rowObj, key: rowKey };
          }
        }
      }
    }
  } catch (sqlQueryErr) { void sqlQueryErr; }
  finally { pgDb.closePlansDb(dbR); }
  return reused;
}

function lookupReusableSqliteReceipt(entry, vcsRoot, candKeys, cmdToVerify, normVerifyCmd, ctx) {
  if (!cmdToVerify || !pgDb || typeof pgDb.getLatestReceiptFromSqlite !== 'function') return null;
  let reused = null;
  try {
    const sqlRec = pgDb.getLatestReceiptFromSqlite(entry.workspaceRoot, {
      candidateRoots: [entry.workspaceRoot, vcsRoot],
      laneId: entry.laneId
    }) || (entry.laneId !== 'default'
      ? pgDb.getLatestReceiptFromSqlite(entry.workspaceRoot, { candidateRoots: [entry.workspaceRoot, vcsRoot], laneId: 'default' })
      : null);
    if (sqlRec) {
      const verifiedKey = verifySqlRecSig(sqlRec, entry, candKeys, ctx);
      if (verifiedKey) {
        registerVerifiedReceiptSubs(sqlRec, ctx.verifiedSubCmdReceipts);
        const recRaw = String(sqlRec.command || '').trim();
        const recNorm = normalizeVerifyCmdForShell(recRaw) || recRaw;
        if (recRaw === cmdToVerify.trim() || recNorm === normVerifyCmd) {
          reused = { rec: sqlRec, key: verifiedKey };
        }
      }
    }
    if (!reused && ctx.currHash && ctx.currHash !== 'untracked' && typeof pgDb.openPlansDb === 'function') {
      reused = lookupReusableSqliteRows(entry, vcsRoot, candKeys, cmdToVerify, normVerifyCmd, ctx);
    }
  } catch (sqlRecErr) { void sqlRecErr; }
  return reused;
}

function findReusableAutoVerifyReceipts(entry, vcsRoot, state, cmdToVerify, normVerifyCmd, opts) {
  const wsKey = vcsRoot.toLowerCase().replace(/\\/g, '/');
  const exactWsKey = entry.workspaceRoot.toLowerCase().replace(/\\/g, '/');
  const candKeys = exactWsKey === wsKey ? [wsKey] : [exactWsKey, wsKey];
  const ctx = {
    acceptedReceiptHashes: opts.acceptedReceiptHashes,
    isMockWs: opts.isMockWs,
    currHash: opts.currHash,
    planCreatedTsEarly: state.plan && state.plan.created_at ? Date.parse(state.plan.created_at) : 0,
    verifiedSubCmdReceipts: new Map()
  };
  let reusedDuplicateReceipt = lookupReusableFileReceipt(candKeys, cmdToVerify, normVerifyCmd, ctx, entry.laneId);
  const sqlReused = lookupReusableSqliteReceipt(entry, vcsRoot, candKeys, cmdToVerify, normVerifyCmd, ctx);
  if (!reusedDuplicateReceipt && sqlReused) reusedDuplicateReceipt = sqlReused;
  return { wsKey, candKeys, reusedDuplicateReceipt, verifiedSubCmdReceipts: ctx.verifiedSubCmdReceipts };
}

function parseReceiptTs(rec) {
  const raw = rec && (rec.timestamp || rec.created_at || '');
  const ms = raw ? Date.parse(raw) : 0;
  return Number.isFinite(ms) ? ms : 0;
}

function chooseFresherReceipt(fileCand, fileCandKey, sqlCand, sqlCandKey, acceptedReceiptHashes) {
  const isFreshPass = (rec) => Boolean(
    rec && rec.status === 'VERIFIED_PASS' && rec.working_tree_hash && acceptedReceiptHashes.has(rec.working_tree_hash)
  );
  const isFailSameTree = (rec, other) => Boolean(
    rec && (rec.status === 'VERIFIED_FAIL' || rec.status === 'PARTIAL') && other && rec.working_tree_hash && rec.working_tree_hash === other.working_tree_hash
  );
  const filePass = isFreshPass(fileCand);
  const sqlPass = isFreshPass(sqlCand);
  const fileTs = parseReceiptTs(fileCand);
  const sqlTs = parseReceiptTs(sqlCand);
  let chooseSql = false;
  if (sqlPass && !filePass) chooseSql = !(fileTs > sqlTs && isFailSameTree(fileCand, sqlCand));
  else if (filePass && !sqlPass) chooseSql = (sqlTs > fileTs && isFailSameTree(sqlCand, fileCand));
  else if (sqlTs !== fileTs) chooseSql = sqlTs > fileTs;
  else chooseSql = isSqliteOnlyMode();
  return chooseSql ? { activeReceipt: sqlCand, receiptKey: sqlCandKey } : { activeReceipt: fileCand, receiptKey: fileCandKey };
}

function resolveActiveStepReceipt(entry, isMockWs, acceptedReceiptHashes, autoVerifiedReceipt, autoVerifiedKey) {
  const exactKey = entry.workspaceRoot.toLowerCase().replace(/\\/g, '/');
  const vcsRoot = (isMockWs || isSyntheticTestWorkspace(entry.workspaceRoot))
    ? entry.workspaceRoot
    : (findVcsRootUpwards(entry.workspaceRoot) || entry.workspaceRoot);
  const vcsKey = vcsRoot.toLowerCase().replace(/\\/g, '/');
  if (autoVerifiedReceipt) {
    return { activeReceipt: autoVerifiedReceipt, receiptKey: autoVerifiedKey || exactKey };
  }
  const laneExactKey = entry.laneId === 'default' ? exactKey : `${exactKey}::${entry.laneId}`;
  const laneVcsKey = entry.laneId === 'default' ? vcsKey : `${vcsKey}::${entry.laneId}`;
  let fileCand = null;
  let fileCandKey = exactKey;
  if (!isSqliteOnlyMode() && RECEIPTS_FILE && fs.existsSync(RECEIPTS_FILE)) {
    try {
      const store = JSON.parse(fs.readFileSync(RECEIPTS_FILE, 'utf8')) || {};
      if (isMockWs || isSyntheticTestWorkspace(entry.workspaceRoot)) {
        fileCand = store[laneExactKey] || store[exactKey] || null;
      } else if (store[laneExactKey]) {
        fileCand = store[laneExactKey];
      } else if (store[laneVcsKey]) {
        fileCandKey = vcsKey;
        fileCand = store[laneVcsKey];
      } else {
        fileCandKey = store[exactKey] ? exactKey : vcsKey;
        fileCand = store[fileCandKey] || null;
      }
    } catch (activeReceiptErr) { void activeReceiptErr; }
  }
  let sqlCand = null;
  let sqlCandKey = exactKey;
  if (pgDb && typeof pgDb.getLatestReceiptFromSqlite === 'function') {
    try {
      const sqlRec = pgDb.getLatestReceiptFromSqlite(entry.workspaceRoot, {
        candidateRoots: [entry.workspaceRoot, vcsRoot],
        laneId: entry.laneId
      }) || (entry.laneId !== 'default'
        ? pgDb.getLatestReceiptFromSqlite(entry.workspaceRoot, { candidateRoots: [entry.workspaceRoot, vcsRoot], laneId: 'default' })
        : null);
      if (sqlRec) {
        sqlCand = sqlRec;
        sqlCandKey = sqlRec.workspace_root ? String(sqlRec.workspace_root).toLowerCase().replace(/\\/g, '/') : exactKey;
      }
    } catch (sqlLatestErr) { void sqlLatestErr; }
  }
  if (fileCand && sqlCand) return chooseFresherReceipt(fileCand, fileCandKey, sqlCand, sqlCandKey, acceptedReceiptHashes);
  if (sqlCand) return { activeReceipt: sqlCand, receiptKey: sqlCandKey };
  if (fileCand) return { activeReceipt: fileCand, receiptKey: fileCandKey };
  return { activeReceipt: null, receiptKey: exactKey };
}

function loadLocalForbiddenPublicPatterns(entryRoot, vcsRoot) {
  const syncLocal = path.join(entryRoot, 'tests', 'sync_public_repo.js');
  const syncVcs = path.join(vcsRoot, 'tests', 'sync_public_repo.js');
  const syncPath = fs.existsSync(syncLocal)
    ? syncLocal
    : (!isSyntheticTestWorkspace(entryRoot) && fs.existsSync(syncVcs) ? syncVcs : '');
  if (!syncPath) return [];
  try {
    try { delete require.cache[require.resolve(syncPath)]; } catch (cacheErr) { void cacheErr; }
    const syncMod = require(syncPath);
    if (syncMod && Array.isArray(syncMod.FORBIDDEN_PUBLIC_PATH_PATTERNS)) {
      return syncMod.FORBIDDEN_PUBLIC_PATH_PATTERNS.filter((rx) => rx instanceof RegExp);
    }
  } catch (syncErr) {
    void syncErr;
  }
  return [];
}

function runAutoVerifyFirewallAndDiffAudit(entry, stepNum, stepRelTargets, verifyCwd, ctx) {
  const vcsRoot = (ctx.isMockWs || isSyntheticTestWorkspace(entry.workspaceRoot))
    ? entry.workspaceRoot
    : (findVcsRootUpwards(entry.workspaceRoot) || entry.workspaceRoot);
  const fwLocal = path.join(entry.workspaceRoot, 'tests', 'lib', 'private_asset_firewall.js');
  const fwVcs = path.join(vcsRoot, 'tests', 'lib', 'private_asset_firewall.js');
  const fwPath = fs.existsSync(fwLocal) ? fwLocal : (!isSyntheticTestWorkspace(entry.workspaceRoot) && fs.existsSync(fwVcs) ? fwVcs : '');
  if (fwPath && stepRelTargets.length > 0) {
    const forbiddenPatterns = loadLocalForbiddenPublicPatterns(entry.workspaceRoot, vcsRoot);
    const pubPayload = {};
    for (const relTarget of stepRelTargets) {
      const n = String(relTarget || '').replace(/\\/g, '/').replace(/^\.\//, '');
      const isPubDoc = /^docs\/(?:GitHub_Profile_README\.md|Antigravity_Gists_Master_Catalog\.md)$/i.test(n);
      const isPrivateLocalScript = /^scripts\/verify_private\.js$/i.test(n) || (!isPubDoc && forbiddenPatterns.some((rx) => rx.test(n)));
      const isPub = isPubDoc || (!isPrivateLocalScript && /^(?:mcps|bundle|rfcs|scripts)\//i.test(n));
      if (!isPub) continue;
      const fullTarget = path.isAbsolute(relTarget) ? path.resolve(relTarget) : path.resolve(verifyCwd, relTarget);
      if (fs.existsSync(fullTarget) && fs.statSync(fullTarget).isFile()) {
        pubPayload[relTarget] = fs.readFileSync(fullTarget, 'utf8');
      }
    }
    if (Object.keys(pubPayload).length > 0) {
      try { delete require.cache[require.resolve(fwPath)]; } catch (cacheErr) { void cacheErr; }
      const fwMod = require(fwPath);
      if (fwMod && typeof fwMod.scanPayload === 'function') {
        const fwHits = fwMod.scanPayload(pubPayload);
        if (Array.isArray(fwHits) && fwHits.length > 0) {
          return {
            vcsRoot,
            block: {
              isError: true,
              content: [{
                type: 'text',
                text: `[BLOCKED] **BLOCKED_BY_PRIVATE_ASSET_FIREWALL**: Step ${stepNum} auto_verify blocked private-asset leak (${fwHits.map(h => `${h.file}: ${h.label} ('${h.match}')`).join('; ')}).`
              }]
            }
          };
        }
      }
    }
  }
  const rawModifiedTestFiles = ctx.sharedVcsStatus ? extractModifiedTestFilesFromStatus(ctx.sharedVcsStatus) : null;
  const modifiedTestFiles = Array.isArray(rawModifiedTestFiles)
    ? rawModifiedTestFiles.filter(tf => !ctx.isSiblingLeasedPath(tf))
    : null;
  const diffIntegrity = auditTestDiffIntegrity(vcsRoot, modifiedTestFiles);
  if (!diffIntegrity.ok) {
    return {
      vcsRoot,
      block: {
        isError: true,
        content: [{
          type: 'text',
          text: `[BLOCKED] **BLOCKED_BY_ANTI_FALSIFICATION_GATE**: Step ${stepNum} test diff integrity audit failed (${diffIntegrity.flags.join(', ')}): ${diffIntegrity.details.join('; ')}.\n\n*Remediation*: Remove silent empty catch blocks, skipped/tautological checks, or weakened test assertions before stamping VERIFIED_PASS.`
        }]
      }
    };
  }
  return { vcsRoot, block: null };
}

module.exports = {
  findReusableAutoVerifyReceipts,
  resolveActiveStepReceipt,
  runAutoVerifyFirewallAndDiffAudit
};
