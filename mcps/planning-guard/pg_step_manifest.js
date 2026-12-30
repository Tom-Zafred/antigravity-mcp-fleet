'use strict';

/**
 * planning-guard v7.0.1 - Sprint Manifest, Wave Archive, Defects & XPLAN Gate (pg_step_manifest.js)
 * Architecture: Flat 185-File Acyclic DAG (imports node:path, pg_state, pg_telemetry, pg_defects, pg_db)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const path = require('node:path');
const {
  archiveWaveManifest,
  computeStepChangedLines,
  evaluateXplanGate,
  initSprintManifest,
  readSprintManifest,
  resolveCompanionBundleSiblings,
  resolvePackageCompanionFiles,
  syncWaveProgramState,
  writeSprintManifest
} = require('./pg_state');
const { resolveIncomingConversationId } = require('./pg_telemetry');
const pgDefects = require('./pg_defects');
const pgDb = require('./pg_db');

function normaliseMutatedPaths(items) {
  const seen = new Set();
  const out = [];
  for (const raw of (Array.isArray(items) ? items : [])) {
    for (const part of String(raw || '').split(',')) {
      const cleaned = part.trim().replace(/^['"`]+|['"`]+$/g, '').trim().replace(/\\/g, '/');
      if (!cleaned) continue;
      const key = cleaned.toLowerCase();
      if (!seen.has(key)) { seen.add(key); out.push(cleaned); }
    }
  }
  return out;
}

function collectCmdCompanionHints(manifestStepCmds, workspaceRoot, addCandidate) {
  let allowAnyPackageChecksums = false;
  for (const cmdItem of (Array.isArray(manifestStepCmds) ? manifestStepCmds : [])) {
    const cmdStr = typeof cmdItem === 'string' ? cmdItem : String((cmdItem && cmdItem.cmd) || '');
    if (!cmdStr) continue;
    const isAlignRefresh = /\balign_fleet_versions(?:\.js)?\b/i.test(cmdStr) && /--refresh-checksums\b/i.test(cmdStr);
    if (/refreshStandaloneChecksums|checksums\.json/i.test(cmdStr) || isAlignRefresh) {
      let matchedPkg = false;
      for (const m of cmdStr.matchAll(/mcps[\\\/]+([^\\\/\s"'`]+)[\\\/]+/gi)) {
        addCandidate(`mcps/${m[1]}/checksums.json`);
        matchedPkg = true;
      }
      for (const m of cmdStr.matchAll(/([^\s"'`]*checksums\.json)/gi)) {
        addCandidate(m[1].replace(/\\+/g, '/').replace(/^[(\[{,;]+/, ''));
        matchedPkg = true;
      }
      if (isAlignRefresh || (!matchedPkg && /refreshStandaloneChecksums/i.test(cmdStr))) {
        allowAnyPackageChecksums = true;
      }
    }
    if (/\b(?:terser|esbuild|uglifyjs|cleancss|csso|lightningcss|minify|minimiser)\b/i.test(cmdStr)) {
      for (const m of cmdStr.matchAll(/(?:^|\s)(?:-o|--output|--outfile)(?:\s+|=)(?:"([^"]+)"|'([^']+)'|([^\s"'`;&|]+))/gi)) {
        const outTarget = (m[1] || m[2] || m[3] || '').trim().replace(/\\+/g, '/');
        if (!outTarget) continue;
        const absOut = path.isAbsolute(outTarget) ? path.resolve(outTarget) : path.resolve(workspaceRoot, outTarget);
        const relOut = path.relative(workspaceRoot, absOut).replace(/\\/g, '/').replace(/^\.\//, '');
        if (relOut && !relOut.startsWith('..') && !path.isAbsolute(relOut)) addCandidate(relOut);
      }
    }
  }
  return allowAnyPackageChecksums;
}

function collectVcsDirtyAutoCompanions(workspaceRoot, defaultRelFiles, manifestStepCmds, sharedVcsStatus) {
  const vcsDirtyAutoCompanions = [];
  if (!sharedVcsStatus || typeof sharedVcsStatus.rawStatus !== 'string' || (defaultRelFiles.length === 0 && manifestStepCmds.length === 0)) {
    return vcsDirtyAutoCompanions;
  }
  const candidateAutoCompanions = new Map();
  const addCandidate = (rawComp) => {
    let cleanComp = String(rawComp || '').trim().replace(/\\+/g, '/').replace(/^\.\//, '');
    if (!cleanComp) return;
    if (path.isAbsolute(cleanComp) || /^[A-Za-z]:\//.test(cleanComp)) {
      const relFromWs = path.relative(workspaceRoot, path.resolve(cleanComp)).replace(/\\/g, '/').replace(/^\.\//, '');
      if (!relFromWs || relFromWs.startsWith('..') || path.isAbsolute(relFromWs)) return;
      cleanComp = relFromWs;
    }
    const key = cleanComp.toLowerCase();
    if (!candidateAutoCompanions.has(key)) candidateAutoCompanions.set(key, cleanComp);
  };
  for (const rel of defaultRelFiles) {
    for (const comp of [...resolvePackageCompanionFiles(rel), ...resolveCompanionBundleSiblings(rel)]) {
      addCandidate(comp);
    }
  }
  const allowAnyPackageChecksums = collectCmdCompanionHints(manifestStepCmds, workspaceRoot, addCandidate);
  if (candidateAutoCompanions.size === 0 && !allowAnyPackageChecksums) return vcsDirtyAutoCompanions;
  const vcsRootAbs = sharedVcsStatus.root ? path.resolve(sharedVcsStatus.root) : path.resolve(workspaceRoot);
  const wsRootAbs = path.resolve(workspaceRoot);
  for (const rawLine of sharedVcsStatus.rawStatus.split(/\r?\n/)) {
    if (!rawLine || !rawLine.trim()) continue;
    const rawRel = sharedVcsStatus.isSvn
      ? rawLine.slice(8).trim()
      : rawLine.slice(3).trim().replace(/^.*->\s*/, '').replace(/^"|"$/g, '');
    if (!rawRel) continue;
    let wsRel = rawRel.replace(/\\/g, '/').replace(/^\.\//, '');
    if (vcsRootAbs.toLowerCase() !== wsRootAbs.toLowerCase()) {
      const relFromWs = path.relative(wsRootAbs, path.resolve(vcsRootAbs, rawRel)).replace(/\\/g, '/').replace(/^\.\//, '');
      if (!relFromWs || relFromWs.startsWith('..') || path.isAbsolute(relFromWs)) continue;
      wsRel = relFromWs;
    }
    const matched = candidateAutoCompanions.get(wsRel.toLowerCase());
    if (matched) vcsDirtyAutoCompanions.push(matched);
    else if (allowAnyPackageChecksums && /^mcps\/[^\/]+\/checksums\.json$/i.test(wsRel)) vcsDirtyAutoCompanions.push(wsRel);
  }
  return vcsDirtyAutoCompanions;
}

function finaliseWaveArchiveAfterStep(entry, state, activeManifest, activeWaveNum, compConvId) {
  syncWaveProgramState(state, {
    waveNum: activeWaveNum,
    status: 'EXECUTED_UNAUDITED',
    planPath: (state.plan && state.plan.plan_path) || undefined,
    planNonce: state.plan_nonce || undefined,
    conversationId: compConvId || undefined,
    mutatedFiles: Array.isArray(activeManifest.mutated_files) ? activeManifest.mutated_files : undefined
  });
  try {
    if (typeof pgDb.markWaveStatusInSqlite === 'function') pgDb.markWaveStatusInSqlite(entry.workspaceRoot, activeWaveNum, 'EXECUTED_UNAUDITED', { laneId: entry.laneId });
  } catch (waveStatusErr) { void waveStatusErr; }
  const archivedWavePath = archiveWaveManifest(entry.workspaceRoot, {
    wave_num: activeWaveNum,
    lane_id: entry.laneId,
    conversation_id: compConvId,
    plan_nonce: state.plan_nonce || activeManifest.plan_nonce || null,
    feature: state.active_feature || activeManifest.feature || undefined,
    plan_path: (state.plan && state.plan.plan_path) || activeManifest.plan_path || null,
    manifest: activeManifest
  });
  return archivedWavePath ? `\n[WAVE_ARCHIVED: W${activeWaveNum} | STATUS=EXECUTED_UNAUDITED | ${archivedWavePath}]` : '';
}

function persistSprintManifestAndWaveArchive(args, entry, state, batchSteps, stepNum, ctx) {
  let activeManifest = readSprintManifest(entry.workspaceRoot, { laneId: entry.laneId });
  const isFastPathMode = state.execution_mode === 'QUICK_FIX_FAST_PATH' || state.execution_mode === 'DB_HOTFIX_FAST_PATH';
  const activePlanNonce = isFastPathMode
    ? ((state.plan && state.plan.plan_nonce) || state.plan_nonce || '')
    : (state.plan_nonce || (state.plan && state.plan.plan_nonce) || '');
  const isStaleFastPath = Boolean(isFastPathMode && activeManifest && (activeManifest.plan_nonce !== activePlanNonce || (state.stage2_unlocked_at && (!activeManifest.created_at || activeManifest.created_at < state.stage2_unlocked_at))));
  if (!activeManifest || isStaleFastPath || (activePlanNonce && activeManifest.plan_nonce && activeManifest.plan_nonce !== activePlanNonce)) {
    activeManifest = initSprintManifest(entry.workspaceRoot, state, { laneId: entry.laneId }).manifest;
    if (isFastPathMode && activePlanNonce) activeManifest.plan_nonce = activePlanNonce;
  }
  const manifestStepCmds = batchSteps.flatMap(bs => (state.plan && state.plan.step_cmds && state.plan.step_cmds[bs]) || []);
  const normStepMutated = normaliseMutatedPaths([...ctx.defaultRelFiles, ...collectVcsDirtyAutoCompanions(entry.workspaceRoot, ctx.defaultRelFiles, manifestStepCmds, ctx.sharedVcsStatus)]);
  const stepChangedLines = computeStepChangedLines(entry.workspaceRoot, state.step_file_baselines, batchSteps, normStepMutated);
  const stepEntry = {
    step: stepNum, summary: ctx.summary, mutated_files: normStepMutated,
    ...(stepChangedLines >= 0 ? { changed_lines: stepChangedLines } : {}),
    modified_target_count: ctx.modifiedTargetCount, tree_hash: ctx.currHash, auto_verify: Boolean(ctx.autoVerifyExecuted),
    receipt_sig: (ctx.activeReceipt && ctx.activeReceipt.receipt_sig) || null,
    assertions_passed: Number(ctx.assertionsCount || 0), hygiene_checked: ctx.hygieneCheckedCount,
    sweep_checked: ctx.sweepCheckedCount, post_check_checked: ctx.postCheckPassedCount,
    shift_left_passed: ctx.shiftLeftCleanPass, verify_ms: ctx.stepVerifyElapsedMs, completed_at: new Date().toISOString()
  };
  const existingMIdx = (activeManifest.steps || []).findIndex(s => s && s.step === stepNum);
  if (existingMIdx !== -1) activeManifest.steps[existingMIdx] = stepEntry;
  else activeManifest.steps.push(stepEntry);
  activeManifest.mutated_files = normaliseMutatedPaths([...(Array.isArray(activeManifest.mutated_files) ? activeManifest.mutated_files : []), ...normStepMutated]);
  const allHaveLines = activeManifest.steps.length > 0 && activeManifest.steps.every(s => s && s.changed_lines !== undefined && s.changed_lines !== null && Number.isFinite(Number(s.changed_lines)) && Number(s.changed_lines) >= 0);
  if (allHaveLines) activeManifest.changed_lines = activeManifest.steps.reduce((acc, s) => acc + Math.trunc(Number(s.changed_lines)), 0);
  else delete activeManifest.changed_lines;
  if (ctx.activeReceipt && ctx.activeReceipt.receipt_sig) {
    if (!Array.isArray(activeManifest.receipts)) activeManifest.receipts = [];
    if (!activeManifest.receipts.some(r => r && r.receipt_sig === ctx.activeReceipt.receipt_sig && r.step === stepNum)) {
      activeManifest.receipts.push({ step: stepNum, status: ctx.activeReceipt.status, receipt_sig: ctx.activeReceipt.receipt_sig, tree: ctx.currHash });
    }
  }
  activeManifest.assertions_passed = activeManifest.steps.reduce((acc, s) => acc + (s.assertions_passed || 0), 0);
  activeManifest.hygiene_checks_passed = activeManifest.steps.reduce((acc, s) => acc + (s.hygiene_checked || 0), 0);
  activeManifest.sweep_checks_passed = activeManifest.steps.reduce((acc, s) => acc + (s.sweep_checked || 0), 0);
  activeManifest.post_checks_passed = activeManifest.steps.reduce((acc, s) => acc + (s.post_check_checked || 0), 0);
  const compConvId = (ctx.allPlannedStepsDone && !isFastPathMode)
    ? (resolveIncomingConversationId(args, state && state.plan && state.plan.plan_path, ctx.stepTPath) || state.owner_conversation_id || null) : null;
  const activeWaveNum = (state.plan && Number(state.plan.wave_num)) || (state.wave_program && Number(state.wave_program.active_wave)) || 1;
  if (ctx.allPlannedStepsDone && !isFastPathMode) {
    if (compConvId) activeManifest.conversation_id = compConvId;
    activeManifest.wave_num = activeWaveNum;
  }
  const savedManifestPath = writeSprintManifest(entry.workspaceRoot, activeManifest, { laneId: entry.laneId });
  const waveArchiveBanner = (ctx.allPlannedStepsDone && !isFastPathMode)
    ? finaliseWaveArchiveAfterStep(entry, state, activeManifest, activeWaveNum, compConvId) : '';
  return { activeManifest, normStepMutated, savedManifestPath, waveArchiveBanner, activeWaveNum };
}

function recordStepRiskEvents(entry, state, batchSteps, stepNum, normStepMutated, stepRecordedDefects, extractTargetFilesForStep) {
  try {
    const batchTouchTargets = [];
    const seenTouch = new Set();
    const addTouch = (tf) => {
      const clean = String(tf || '').trim();
      if (!clean) return;
      const key = clean.toLowerCase();
      if (!seenTouch.has(key)) { seenTouch.add(key); batchTouchTargets.push(clean); }
    };
    for (const mf of normStepMutated) addTouch(mf);
    if (normStepMutated.length === 0 || (Array.isArray(batchSteps) && batchSteps.length > 1)) {
      const targetSteps = (Array.isArray(batchSteps) && batchSteps.length > 0) ? batchSteps : [stepNum];
      for (const sNum of targetSteps) {
        for (const tf of extractTargetFilesForStep(state, sNum)) addTouch(tf);
      }
    }
    if (batchTouchTargets.length > 0 && typeof pgDb.recordFileRiskEventInSqlite === 'function') {
      pgDb.recordFileRiskEventInSqlite(entry.workspaceRoot, { eventType: 'touch', targetFiles: batchTouchTargets });
    }
    if (stepRecordedDefects.length > 0 && typeof pgDb.recordFileRiskEventInSqlite === 'function') {
      for (const defEnt of stepRecordedDefects) {
        const defTargets = (defEnt && (defEnt.target_file || defEnt.file)) ? [defEnt.target_file || defEnt.file] : batchTouchTargets;
        if (defTargets.length > 0) {
          pgDb.recordFileRiskEventInSqlite(entry.workspaceRoot, { eventType: 'defect', severity: defEnt && defEnt.severity, targetFiles: defTargets });
        }
      }
    }
  } catch (riskErr) { void riskErr; }
}

function syncStepDefectsSqliteAndXplanGate(args, entry, state, batchSteps, stepNum, ctx, deps) {
  let stepRecordedDefects = [];
  if (args.defects_observed) {
    const stepDefRes = pgDefects.recordDefects(args.defects_observed, {
      workspaceRoot: entry.workspaceRoot,
      laneId: entry.laneId,
      step: stepNum,
      source: 'planning_step_complete'
    });
    if (stepDefRes && Array.isArray(stepDefRes.entries)) stepRecordedDefects = stepDefRes.entries;
  }
  recordStepRiskEvents(entry, state, batchSteps, stepNum, ctx.normStepMutated, stepRecordedDefects, deps.extractTargetFilesForStep);
  try {
    if (ctx.activeReceipt && !ctx.receiptPersistedToSqlite) {
      for (const sNum of batchSteps) {
        pgDb.recordReceiptInSqlite(entry.workspaceRoot, { ...ctx.activeReceipt, step_num: sNum }, { waveNum: ctx.activeWaveNum, laneId: entry.laneId });
      }
    }
    for (const sNum of batchSteps) {
      pgDb.markStepStatusInSqlite(entry.workspaceRoot, sNum, 'COMPLETED', {
        summary: ctx.summary,
        tree_hash_after: ctx.currHash || state.working_tree_hash || null,
        completed_at: new Date().toISOString()
      }, { waveNum: ctx.activeWaveNum, laneId: entry.laneId });
    }
    if (args.defects_observed) {
      pgDb.syncDefectsToSqlite(entry.workspaceRoot, pgDefects.listOpenDefects({ workspaceRoot: entry.workspaceRoot, laneId: entry.laneId }), { laneId: entry.laneId });
    }
  } catch (sqlSyncErr) { void sqlSyncErr; }
  deps.safeRecordAuditEvent(entry.workspaceRoot, {
    eventType: 'STEP_COMPLETE',
    actor: 'planning_step_complete',
    waveNum: ctx.activeWaveNum,
    stepNum,
    payload: { steps: batchSteps, summary: ctx.summary.slice(0, 200), tree_hash: ctx.currHash, receipt_sig: (ctx.activeReceipt && ctx.activeReceipt.receipt_sig) || null }
  }, entry.laneId);
  const openDefectsFinal = pgDefects.listOpenDefects({ workspaceRoot: entry.workspaceRoot, laneId: entry.laneId });
  const openDefectsCount = openDefectsFinal.length;
  const defectFinalLine = openDefectsCount > 0 ? `\n${pgDefects.formatDefectLedgerAnir(openDefectsFinal)}` : '';
  const xplanVerdict = (ctx.allPlannedStepsDone || state.execution_mode === 'QUICK_FIX_FAST_PATH')
    ? evaluateXplanGate(ctx.activeManifest, state, { openDefectsCount })
    : null;
  const codeFilesWithoutShiftLeft = (ctx.activeManifest.steps || []).some(s =>
    s && Array.isArray(s.mutated_files) && s.mutated_files.some(f => /\.(?:js|mjs|cjs|ts|cs|sql|py|json)$/i.test(f)) && s.shift_left_passed !== true
  );
  if (xplanVerdict && (openDefectsCount > 0 || codeFilesWithoutShiftLeft) && xplanVerdict.decision !== 'RUN_XPLAN') {
    xplanVerdict.decision = 'RUN_XPLAN';
    if (openDefectsCount > 0 && !xplanVerdict.reasons.some(r => r.startsWith('OPEN_DEFECTS='))) xplanVerdict.reasons.push(`OPEN_DEFECTS=${openDefectsCount}`);
    if (codeFilesWithoutShiftLeft && !xplanVerdict.reasons.includes('SHIFT_LEFT_UNVERIFIED')) xplanVerdict.reasons.push('SHIFT_LEFT_UNVERIFIED');
  }
  const xplanGateBanner = xplanVerdict
    ? `\n[XPLAN_GATE: ${xplanVerdict.decision} | REASONS: ${xplanVerdict.reasons.join(',')} | MANIFEST: ${ctx.savedManifestPath || 'none'}]`
    : '';
  return { defectFinalLine, xplanVerdict, xplanGateBanner };
}

module.exports = {
  persistSprintManifestAndWaveArchive,
  syncStepDefectsSqliteAndXplanGate
};
