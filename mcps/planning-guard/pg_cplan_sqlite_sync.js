'use strict';

/**
 * planning-guard v7.0.1 - CPLAN SQLite Sync & Enrichment Banners (pg_cplan_sqlite_sync.js)
 * Architecture: Flat 185-File Acyclic DAG (imports strictly node:path, ./pg_db)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const path = require('node:path');
const pgDb = require('./pg_db');

function applyPlanTextEscalationRewrites(planDiskText, state, entry, ctx, saveWorkspaceState) {
  const { isSmallRemediationFastLane, riskEscalatedSteps, effortUnifiedBanner } = ctx;
  let planTextForSqlite = planDiskText;
  if (isSmallRemediationFastLane && planTextForSqlite) {
    planTextForSqlite = planTextForSqlite
      .replace(/(\[ANIR_PLAN\b[^\]]*\bPROFILE:\s*)(?:HELIUM|HYDROGEN)\b/i, '$1NEON_HIGH')
      .replace(/(\[STEP_\d+\b[^\]]*\bMODEL:\s*)(?:HELIUM_HIGH|HYDROGEN_HIGH)\b/gi, '$1NEON_HIGH');
    if (state.plan && state.plan.compiled_anir_md) {
      state.plan.compiled_anir_md = planTextForSqlite;
      saveWorkspaceState(entry);
    }
  }
  if (riskEscalatedSteps.length > 0 && planTextForSqlite) {
    for (const esc of riskEscalatedSteps) {
      const escRx = new RegExp(`(\\[STEP_${esc.step}\\b[^\\]]*\\bMODEL:\\s*)(?:HELIUM_HIGH|HYDROGEN_HIGH)\\b`, 'i');
      if (escRx.test(planTextForSqlite)) planTextForSqlite = planTextForSqlite.replace(escRx, '$1HELIUM_XHIGH');
    }
    if (state.plan && state.plan.compiled_anir_md) {
      state.plan.compiled_anir_md = planTextForSqlite;
      saveWorkspaceState(entry);
    }
  }
  if (effortUnifiedBanner && planTextForSqlite) {
    planTextForSqlite = planTextForSqlite
      .replace(/(\[ANIR_PLAN\b[^\]]*\bPROFILE:\s*)(?:HELIUM_HIGH|HELIUM|HYDROGEN_HIGH|HYDROGEN)\b/i, '$1HELIUM_XHIGH')
      .replace(/(\[STEP_\d+\b[^\]]*\bMODEL:\s*)(?:HELIUM_HIGH|HELIUM|HYDROGEN_HIGH|HYDROGEN)\b/gi, '$1HELIUM_XHIGH');
    if (state.plan && state.plan.compiled_anir_md) {
      state.plan.compiled_anir_md = planTextForSqlite;
      saveWorkspaceState(entry);
    }
  }
  return planTextForSqlite;
}

function executeCplanSqliteSync(ctx, planTextForSqlite) {
  const {
    hasSqliteNativeBlueprint, callerProvidedPlanContent, normalisedIrOpsInput,
    hasAnyStructuredStep, structuredStepsInput, steps, entry, state, featureTitle,
    planNonce, planPath, activeWaveNumForPlan, profile, effectiveArgs, preflight,
    effectiveWsDefaults, openDefectsForCplan, shouldResetWaves
  } = ctx;
  const useDirectIrIngest = Boolean(
    hasSqliteNativeBlueprint && !callerProvidedPlanContent && typeof pgDb.ingestIrOpsToSqlite === 'function'
  );
  if (useDirectIrIngest) {
    return pgDb.ingestIrOpsToSqlite(entry.workspaceRoot, {
      feature: featureTitle, planNonce, workflowPhase: state.workflow_phase, planPath,
      waveNum: activeWaveNumForPlan, waveProgram: state.wave_program,
      workingTreeHash: state.working_tree_hash, compiledPatches: state.plan.compiled_patches,
      createdAt: state.plan.created_at, executorProfile: profile,
      steps: hasAnyStructuredStep ? structuredStepsInput : steps,
      irOps: normalisedIrOpsInput,
      stepDeps: effectiveArgs.step_deps || (preflight.anir && preflight.anir.stepDeps),
      workspaceDefaults: effectiveWsDefaults,
      verifyByStep: state.plan.verify_cmd_by_step, fastVerifyByStep: state.plan.step_fast_verify,
      contractByStep: state.plan.step_contracts, assertByStep: state.plan.step_asserts,
      probeByStep: state.plan.step_probes, hygieneByStep: state.plan.step_hygiene,
      sweepByStep: state.plan.step_sweeps, postCheckByStep: state.plan.step_post_checks,
      noCollisionByStep: state.plan.step_no_collisions, cmdByStep: state.plan.step_cmds,
      completeByStep: state.plan.step_complete_flags
    }, {
      laneId: entry.laneId, planText: planTextForSqlite, openDefects: openDefectsForCplan,
      workspaceDefaults: effectiveWsDefaults, resetWaves: shouldResetWaves
    });
  }
  return pgDb.syncPlanToSqlite(entry.workspaceRoot, state, {
    laneId: entry.laneId, planText: planTextForSqlite, openDefects: openDefectsForCplan,
    irOps: Array.isArray(effectiveArgs.ir_ops) ? effectiveArgs.ir_ops : undefined,
    stepDeps: effectiveArgs.step_deps || (preflight.anir && preflight.anir.stepDeps),
    resetWaves: shouldResetWaves
  });
}

function collectSqlitePostSyncBanners(entry, sqlSync, ctx) {
  const { featureTitle, steps, preflight, harvestedFiles, planNonce, effectivePlanVer, args, resolvedCollection } = ctx;
  let banners = '';
  try {
    const auditRes = pgDb.auditPlanCollisionsInSqlite(entry.workspaceRoot, { laneId: entry.laneId });
    if (auditRes && auditRes.available && !auditRes.ok) {
      const ovCount = Array.isArray(auditRes.overlaps) ? auditRes.overlaps.length : 0;
      const capCount = Array.isArray(auditRes.fileCapBreaches) ? auditRes.fileCapBreaches.length : 0;
      banners += `\n[SQLITE_COLLISION_AUDIT: OVERLAPS=${ovCount} | FILE_CAP_BREACHES=${capCount}]`;
    }
  } catch (err) { void err; }
  try {
    const cycleRes = (sqlSync && sqlSync.cycleCheck && typeof sqlSync.cycleCheck === 'object')
      ? sqlSync.cycleCheck
      : pgDb.detectStepCyclesInSqlite(entry.workspaceRoot, { waveNum: sqlSync.waveNum, laneId: entry.laneId });
    if (cycleRes && cycleRes.hasCycle && Array.isArray(cycleRes.cycles) && cycleRes.cycles.length > 0) {
      banners += `\n[STEP_DAG_CYCLE: ${cycleRes.cycles.map(c => c.chain).join(' ; ')}]`;
    }
  } catch (err) { void err; }
  const opTargetFiles = (preflight.anir && Array.isArray(preflight.anir.opMetaList) && preflight.anir.opMetaList.length > 0)
    ? Array.from(new Set(preflight.anir.opMetaList.map(o => o && o.relFile).filter(Boolean)))
    : harvestedFiles;
  try {
    const histRes = pgDb.queryHistoricalDefectMemory(entry.workspaceRoot, {
      query: `${featureTitle} ${steps.join(' ')}`, targetFiles: opTargetFiles, limit: 3
    });
    if (histRes && histRes.anirBanner) banners += `\n${histRes.anirBanner}`;
  } catch (err) { void err; }
  try {
    const hotspotRes = pgDb.queryFileHotspotsInSqlite(entry.workspaceRoot, opTargetFiles, { limit: 4 });
    if (hotspotRes && hotspotRes.anirBanner) banners += `\n${hotspotRes.anirBanner}`;
  } catch (err) { void err; }
  try {
    const encAttachRes = pgDb.queryCrossMcpEncyclopediaAttach(entry.workspaceRoot, {
      query: `${featureTitle} ${steps.join(' ')}`, targetFiles: opTargetFiles, limit: 2
    });
    if (encAttachRes && encAttachRes.anirBanner) banners += `\n${encAttachRes.anirBanner}`;
  } catch (err) { void err; }
  try {
    const readyRes = pgDb.getReadyStepsInSqlite(entry.workspaceRoot, { waveNum: sqlSync.waveNum, planNonce, laneId: entry.laneId });
    if (readyRes && readyRes.ok && readyRes.anirBanner && (readyRes.hasDeps || effectivePlanVer === '5.0' || (Array.isArray(args.ir_ops) && args.ir_ops.length > 0))) {
      banners += `\n${readyRes.anirBanner}`;
    }
  } catch (err) { void err; }
  if (resolvedCollection) {
    try {
      const collArc = pgDb.listPlanArchivesInSqlite(entry.workspaceRoot, { collection: resolvedCollection, readonly: true, limit: 50 });
      const priorCount = (collArc && collArc.totals) ? collArc.totals.count : 0;
      banners += `\n[COLLECTION_CONTEXT: ${resolvedCollection} | PRIOR_ARCHIVES=${priorCount} | RETENTION=permanent]`;
    } catch (err) { void err; }
  }
  return banners;
}

function syncCplanToSqliteAndEnrich(ctx) {
  const {
    entry, state, planDiskText, effectiveArgs, committedFromDraft, committedDraftMeta,
    riskEscalatedSteps, activeWaveNumForPlan, featureTitle, planNonce, profile, steps, deps
  } = ctx;
  const planTextForSqlite = applyPlanTextEscalationRewrites(planDiskText, state, entry, ctx, deps.saveWorkspaceState);
  let sqlitePlanBanner = '';
  try {
    const sqlSync = executeCplanSqliteSync(ctx, planTextForSqlite);
    if (sqlSync && sqlSync.ok) {
      if (state.plan && state.plan.sqlite_sync_error) {
        delete state.plan.sqlite_sync_error;
        deps.saveWorkspaceState(entry);
      }
      if (committedFromDraft && typeof pgDb.deletePlanDraftFromSqlite === 'function') {
        try { pgDb.deletePlanDraftFromSqlite(entry.workspaceRoot, { laneId: entry.laneId }); } catch (err) { void err; }
      }
      let viewName = 'none';
      if (effectiveArgs.render_view === true) {
        const viewRes = pgDb.renderPlanViewMarkdown(entry.workspaceRoot, { laneId: entry.laneId, viewPath: sqlSync.viewPath });
        if (viewRes && viewRes.viewPath) {
          viewName = path.basename(viewRes.viewPath);
          state.plan.plan_view_path = viewRes.viewPath;
          deps.saveWorkspaceState(entry);
        }
      } else if (state.plan && state.plan.plan_view_path) {
        state.plan.plan_view_path = null;
        deps.saveWorkspaceState(entry);
      }
      const draftTag = committedFromDraft && committedDraftMeta ? ` | DRAFT_CHUNKS=${committedDraftMeta.chunkCount}` : '';
      sqlitePlanBanner = `\n[SQLITE_PLAN: SYNCED | DB=${path.basename(sqlSync.dbPath || 'plans.db')} | VIEW=${viewName} | STEPS=${sqlSync.stepCount} | OPS=${sqlSync.opCount}${sqlSync.depCount ? ` | DEPS=${sqlSync.depCount}` : ''}${draftTag}]`;
      if (riskEscalatedSteps.length > 0) {
        sqlitePlanBanner += `\n[RISK_AUTO_ESCALATION: ${riskEscalatedSteps.map(e => `S${e.step}->HELIUM_XHIGH(${e.files.join(',')})`).join(' ; ')}]`;
      }
      if (sqlSync.cycleBlocked && sqlSync.cycleBlocked.blocked) {
        const blockedEdges = Array.isArray(sqlSync.cycleBlocked.edges)
          ? sqlSync.cycleBlocked.edges.map(e => `S${e.stepNum}->S${e.dependsOnStepNum}`).join(',') : '';
        sqlitePlanBanner += `\n[STEP_DAG_CYCLE_BLOCKED: COUNT=${sqlSync.cycleBlocked.count || 1} | EDGES=${blockedEdges}]`;
      }
      deps.safeRecordAuditEvent(entry.workspaceRoot, {
        eventType: 'CPLAN', actor: 'planning_cplan', waveNum: activeWaveNumForPlan,
        payload: {
          feature: featureTitle, plan_nonce: planNonce, profile, steps: steps.length,
          workflow_phase: state.workflow_phase, escalated_steps: riskEscalatedSteps.map(e => e.step),
          cycle_blocked: Boolean(sqlSync.cycleBlocked && sqlSync.cycleBlocked.blocked)
        }
      }, entry.laneId);
      sqlitePlanBanner += collectSqlitePostSyncBanners(entry, sqlSync, ctx);
    } else if (sqlSync && sqlSync.available !== false) {
      const syncReason = String((sqlSync && (sqlSync.reason || sqlSync.error)) || 'UNKNOWN_SQLITE_SYNC_FAILURE').replace(/[\r\n]+/g, ' ').slice(0, 200);
      if (state.plan) { state.plan.sqlite_sync_error = syncReason; deps.saveWorkspaceState(entry); }
      sqlitePlanBanner = `\n[SQLITE_PLAN: SYNC_FAILED | REASON=${syncReason}]`;
    }
  } catch (sqlErr) {
    const errMsg = String((sqlErr && sqlErr.message) || sqlErr || 'UNKNOWN_ERROR').replace(/[\r\n]+/g, ' ').slice(0, 240);
    if (state.plan) { state.plan.sqlite_sync_error = errMsg; deps.saveWorkspaceState(entry); }
    sqlitePlanBanner = `\n[SQLITE_PLAN: SYNC_ERROR | ERR=${errMsg}]`;
    deps.safeRecordAuditEvent(entry.workspaceRoot, {
      eventType: 'CPLAN_SYNC_ERROR', actor: 'planning_cplan', waveNum: activeWaveNumForPlan,
      payload: { feature: featureTitle, plan_nonce: planNonce, error: errMsg }
    }, entry.laneId);
  }
  return sqlitePlanBanner;
}

module.exports = {
  applyPlanTextEscalationRewrites,
  syncCplanToSqliteAndEnrich
};
