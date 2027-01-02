/**
 * planning-guard v7.0.1 - L1 SQLite Relational Plan Engine Facade (pg_db.js)
 * Architecture: Flat 185-File Acyclic DAG (re-exports 37 active domain modules with zero local functions)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const pgState = require('./pg_state');
const pgDbCore = require('./pg_db_core');
const pgDbPredicates = require('./pg_db_predicates');
const pgDbConn = require('./pg_db_conn');
const pgDbLanes = require('./pg_db_lanes');
const pgDbStateMaint = require('./pg_db_state_maint');
const pgDbState = require('./pg_db_state');
const pgDbHashCache = require('./pg_db_hash_cache');

let _pgKpi = null;
let _pgDbArchives = null;
let _pgDbSchema = null;
let _pgDbMigrationsV4 = null;
let _pgDbMigrationsV6 = null;
let _pgDbLaneConflicts = null;
let _pgDbSnapshots = null;
let _pgDbDag = null;
let _pgDbRollback = null;
let _pgDbDagSchedule = null;
let _pgDbPrograms = null;
let _pgDbWaveSync = null;
let _pgDbDefectsWrite = null;
let _pgDbDefaults = null;
let _pgDbPlanSync = null;
let _pgDbPlanView = null;
let _pgDbStepPayload = null;
let _pgDbIrIngest = null;
let _pgDbDrafts = null;
let _pgDbReceipts = null;
let _pgDbArchiveCodec = null;
let _pgDbArchivePlan = null;
let _pgDbMetrics = null;
let _pgDbCleanup = null;
let _pgDbFts = null;
let _pgDbTimings = null;
let _pgDbDefectsRead = null;
let _pgDbManifests = null;
let _pgDbAuditChain = null;
let _pgDbMigrationsV8 = null;
let _pgDbSession = null;
let _archiveStore = null;

function getPgKpi() { if (!_pgKpi) _pgKpi = require('./pg_kpi'); return _pgKpi; }
function getPgDbArchives() { if (!_pgDbArchives) _pgDbArchives = require('./pg_db_archives'); return _pgDbArchives; }
function getPgDbSchema() { if (!_pgDbSchema) _pgDbSchema = require('./pg_db_schema'); return _pgDbSchema; }
function getPgDbMigrationsV4() { if (!_pgDbMigrationsV4) _pgDbMigrationsV4 = require('./pg_db_migrations_v4'); return _pgDbMigrationsV4; }
function getPgDbMigrationsV6() { if (!_pgDbMigrationsV6) _pgDbMigrationsV6 = require('./pg_db_migrations_v6'); return _pgDbMigrationsV6; }
function getPgDbLaneConflicts() { if (!_pgDbLaneConflicts) _pgDbLaneConflicts = require('./pg_db_lane_conflicts'); return _pgDbLaneConflicts; }
function getPgDbSnapshots() { if (!_pgDbSnapshots) _pgDbSnapshots = require('./pg_db_snapshots'); return _pgDbSnapshots; }
function getPgDbDag() { if (!_pgDbDag) _pgDbDag = require('./pg_db_dag'); return _pgDbDag; }
function getPgDbRollback() { if (!_pgDbRollback) _pgDbRollback = require('./pg_db_rollback'); return _pgDbRollback; }
function getPgDbDagSchedule() { if (!_pgDbDagSchedule) _pgDbDagSchedule = require('./pg_db_dag_schedule'); return _pgDbDagSchedule; }
function getPgDbPrograms() { if (!_pgDbPrograms) _pgDbPrograms = require('./pg_db_programs'); return _pgDbPrograms; }
function getPgDbWaveSync() { if (!_pgDbWaveSync) _pgDbWaveSync = require('./pg_db_wave_sync'); return _pgDbWaveSync; }
function getPgDbDefectsWrite() { if (!_pgDbDefectsWrite) _pgDbDefectsWrite = require('./pg_db_defects_write'); return _pgDbDefectsWrite; }
function getPgDbDefaults() { if (!_pgDbDefaults) _pgDbDefaults = require('./pg_db_defaults'); return _pgDbDefaults; }
function getPgDbPlanSync() { if (!_pgDbPlanSync) _pgDbPlanSync = require('./pg_db_plan_sync'); return _pgDbPlanSync; }
function getPgDbPlanView() { if (!_pgDbPlanView) _pgDbPlanView = require('./pg_db_plan_view'); return _pgDbPlanView; }
function getPgDbStepPayload() { if (!_pgDbStepPayload) _pgDbStepPayload = require('./pg_db_step_payload'); return _pgDbStepPayload; }
function getPgDbIrIngest() { if (!_pgDbIrIngest) _pgDbIrIngest = require('./pg_db_ir_ingest'); return _pgDbIrIngest; }
function getPgDbDrafts() { if (!_pgDbDrafts) _pgDbDrafts = require('./pg_db_drafts'); return _pgDbDrafts; }
function getPgDbReceipts() { if (!_pgDbReceipts) _pgDbReceipts = require('./pg_db_receipts'); return _pgDbReceipts; }
function getPgDbArchiveCodec() { if (!_pgDbArchiveCodec) _pgDbArchiveCodec = require('./pg_db_archive_codec'); return _pgDbArchiveCodec; }
function getPgDbArchivePlan() { if (!_pgDbArchivePlan) _pgDbArchivePlan = require('./pg_db_archive_plan'); return _pgDbArchivePlan; }
function getPgDbMetrics() { if (!_pgDbMetrics) _pgDbMetrics = require('./pg_db_metrics'); return _pgDbMetrics; }
function getPgDbCleanup() { if (!_pgDbCleanup) _pgDbCleanup = require('./pg_db_cleanup'); return _pgDbCleanup; }
function getPgDbFts() { if (!_pgDbFts) _pgDbFts = require('./pg_db_fts'); return _pgDbFts; }
function getPgDbTimings() { if (!_pgDbTimings) _pgDbTimings = require('./pg_db_timings'); return _pgDbTimings; }
function getPgDbDefectsRead() { if (!_pgDbDefectsRead) _pgDbDefectsRead = require('./pg_db_defects_read'); return _pgDbDefectsRead; }
function getPgDbManifests() { if (!_pgDbManifests) _pgDbManifests = require('./pg_db_manifests'); return _pgDbManifests; }
function getPgDbAuditChain() { if (!_pgDbAuditChain) _pgDbAuditChain = require('./pg_db_audit_chain'); return _pgDbAuditChain; }
function getPgDbMigrationsV8() { if (!_pgDbMigrationsV8) _pgDbMigrationsV8 = require('./pg_db_migrations_v8'); return _pgDbMigrationsV8; }
function getPgDbSession() { if (!_pgDbSession) _pgDbSession = require('./pg_db_session'); return _pgDbSession; }

pgDbCore.registerPart2Hooks({
  syncWaveProgramToSqlite: (...args) => getPgDbWaveSync().syncWaveProgramToSqlite(...args),
  loadWaveProgramFromSqlite: (...args) => getPgDbWaveSync().loadWaveProgramFromSqlite(...args),
  gcOrphanIrBlobsInSqlite: (...args) => getPgDbArchivePlan().gcOrphanIrBlobsInSqlite(...args),
  upsertProgramStub: (...args) => getPgDbPrograms().upsertProgramStub(...args),
  markStepStatusInSqlite: (...args) => getPgDbPrograms().markStepStatusInSqlite(...args)
});

function getArchiveStore() {
  if (!_archiveStore) {
    const codec = getPgDbArchiveCodec();
    _archiveStore = getPgDbArchives().createArchiveStore({
      openPlansDb: pgDbConn.openPlansDb,
      closePlansDb: pgDbCore.closePlansDb,
      prep: pgDbCore.prep,
      hasWave2Tables: pgDbPredicates.hasWave2Tables,
      computeWorkspaceHash: pgDbCore.computeWorkspaceHash,
      normaliseWorkspaceRoot: pgDbCore.normaliseWorkspaceRoot,
      computeLanePartitionKey: pgDbCore.computeLanePartitionKey,
      resolveLaneOpt: pgDbCore.resolveLaneOpt,
      sanitiseAscii: pgDbCore.sanitiseAscii,
      formatBytesCompact: codec.formatBytesCompact,
      decompressArchivePayload: codec.decompressArchivePayload,
      purgeExpiredRollingArchives: codec.purgeExpiredRollingArchives,
      upgradeCollectionToBrotliInSqlite: codec.upgradeCollectionToBrotliInSqlite,
      SHARED_ADVERSARIAL_DOM_AUDIT_VIEWPORTS: codec.SHARED_ADVERSARIAL_DOM_AUDIT_VIEWPORTS,
      SHARED_ADVERSARIAL_DOM_AUDIT_RUBRIC: codec.SHARED_ADVERSARIAL_DOM_AUDIT_RUBRIC,
      SHARED_ADVERSARIAL_DOM_AUDIT_PROBE: codec.SHARED_ADVERSARIAL_DOM_AUDIT_PROBE
    });
  }
  return _archiveStore;
}

if (pgState && typeof pgState.registerSqliteStateLoader === 'function') {
  pgState.registerSqliteStateLoader(pgDbStateMaint.loadWorkspaceStateFromSqlite);
}
if (pgState && typeof pgState.registerSqliteLatestWorkspaceResolver === 'function') {
  pgState.registerSqliteLatestWorkspaceResolver(pgDbState.getLatestWorkspaceRootFromSqlite);
}
if (pgState && typeof pgState.registerSqliteLaneResolver === 'function') {
  pgState.registerSqliteLaneResolver((convId, wsRoot) => pgDbLanes.resolveConversationLaneInSqlite(convId, wsRoot));
}
if (pgState && typeof pgState.registerSqliteLaneUpserter === 'function') {
  pgState.registerSqliteLaneUpserter((wsRoot, laneInfo, opts) => pgDbLanes.upsertWorkspaceLaneInSqlite(wsRoot, laneInfo, opts));
}
if (pgState && typeof pgState.registerFileHashCacheBackend === 'function') {
  pgState.registerFileHashCacheBackend({
    loadForWorkspace: pgDbHashCache.loadFileHashCacheForWorkspaceInSqlite,
    upsertBatch: pgDbHashCache.upsertCachedFileHashesInSqlite,
    invalidateWorkspace: pgDbHashCache.invalidateFileHashCacheInSqlite
  });
}

const dbExports = {
  PLANS_DB_SCHEMA_VERSION: pgDbCore.PLANS_DB_SCHEMA_VERSION,
  MAX_ACTIVE_LANES_PER_WORKSPACE: pgDbCore.MAX_ACTIVE_LANES_PER_WORKSPACE,
  STALE_LANE_IDLE_MS: pgDbCore.STALE_LANE_IDLE_MS,
  normalizeLaneId: pgDbCore.normalizeLaneId,
  deriveReadableLaneId: pgDbCore.deriveReadableLaneId,
  computeLanePartitionKey: pgDbCore.computeLanePartitionKey,
  computeWorkspaceHash: pgDbCore.computeWorkspaceHash,
  computeProgramId: pgDbCore.computeProgramId,
  upsertWorkspaceLaneInSqlite: pgDbLanes.upsertWorkspaceLaneInSqlite,
  listWorkspaceLanesInSqlite: pgDbLanes.listWorkspaceLanesInSqlite,
  resolveConversationLaneInSqlite: pgDbLanes.resolveConversationLaneInSqlite,
  bindConversationToLaneInSqlite: pgDbLanes.bindConversationToLaneInSqlite,
  releaseWorkspaceLaneInSqlite: pgDbLanes.releaseWorkspaceLaneInSqlite,
  getDatabaseSync: pgDbCore.getDatabaseSync,
  getPlansDbPath: pgDbCore.getPlansDbPath,
  openPlansDb: pgDbConn.openPlansDb,
  closePlansDb: pgDbCore.closePlansDb,
  closeAllPlansDbs: pgDbCore.closeAllPlansDbs,
  ensurePlansDbMigrated: pgDbConn.ensurePlansDbMigrated,
  purgeSyntheticTestWorkspacesInSqlite: pgDbStateMaint.purgeSyntheticTestWorkspacesInSqlite,
  saveWorkspaceStateToSqlite: pgDbState.saveWorkspaceStateToSqlite,
  loadWorkspaceStateFromSqlite: pgDbStateMaint.loadWorkspaceStateFromSqlite,
  bumpWorkspaceStateCacheEpoch: pgDbStateMaint.bumpWorkspaceStateCacheEpoch,
  getLatestWorkspaceRootFromSqlite: pgDbState.getLatestWorkspaceRootFromSqlite,
  loadWorkspaceHudFromSqlite: pgDbState.loadWorkspaceHudFromSqlite,
  isExcludedRiskTargetFile: pgDbCore.isExcludedRiskTargetFile,
  purgeExcludedFileRiskStats: pgDbCore.purgeExcludedFileRiskStats,
  loadFileHashCacheForWorkspaceInSqlite: pgDbHashCache.loadFileHashCacheForWorkspaceInSqlite,
  upsertCachedFileHashesInSqlite: pgDbHashCache.upsertCachedFileHashesInSqlite,
  invalidateFileHashCacheInSqlite: pgDbHashCache.invalidateFileHashCacheInSqlite,
  verifyKernelTriggersIntact: pgDbConn.verifyKernelTriggersIntact,
  saveStepBaselinesToSqlite: pgDbCore.saveStepBaselinesToSqlite,
  loadStepBaselinesFromSqlite: pgDbCore.loadStepBaselinesFromSqlite
};

const dbLazyGetters = {
  findTargetFileConflictsInSqlite: () => getPgDbLaneConflicts().findTargetFileConflictsInSqlite,
  listSiblingLeasedFilesInSqlite: () => getPgDbLaneConflicts().listSiblingLeasedFilesInSqlite,
  buildFleetLockMap: () => getPgDbLaneConflicts().buildFleetLockMap,
  SHARED_ADVERSARIAL_DOM_AUDIT_VIEWPORTS: () => getPgDbArchiveCodec().SHARED_ADVERSARIAL_DOM_AUDIT_VIEWPORTS,
  SHARED_ADVERSARIAL_DOM_AUDIT_RUBRIC: () => getPgDbArchiveCodec().SHARED_ADVERSARIAL_DOM_AUDIT_RUBRIC,
  SHARED_ADVERSARIAL_DOM_AUDIT_PROBE: () => getPgDbArchiveCodec().SHARED_ADVERSARIAL_DOM_AUDIT_PROBE,
  ensureHeliumExecutorProfileMigration: () => getPgDbMigrationsV6().ensureHeliumExecutorProfileMigration,
  ensureTwoTierProgramColumns: () => getPgDbMigrationsV4().ensureTwoTierProgramColumns,
  readProgramOverviewFromSqlite: () => getPgDbPrograms().readProgramOverviewFromSqlite,
  syncPlanToSqlite: () => getPgDbPlanSync().syncPlanToSqlite,
  renderPlanViewMarkdown: () => getPgDbPlanView().renderPlanViewMarkdown,
  getStepMicroPayload: () => getPgDbStepPayload().getStepMicroPayload,
  syncDefectsToSqlite: () => getPgDbDefectsWrite().syncDefectsToSqlite,
  upsertDefectHistoryEntry: () => getPgDbDefectsWrite().upsertDefectHistoryEntry,
  linkDefectToOp: () => getPgDbDefectsWrite().linkDefectToOp,
  countOpenDefectsInSqlite: () => getPgDbDefectsWrite().countOpenDefectsInSqlite,
  markStepStatusInSqlite: () => getPgDbPrograms().markStepStatusInSqlite,
  markWaveStatusInSqlite: () => getPgDbPrograms().markWaveStatusInSqlite,
  syncWaveProgramToSqlite: () => getPgDbWaveSync().syncWaveProgramToSqlite,
  captureStepSnapshotsToSqlite: () => getPgDbSnapshots().captureStepSnapshotsToSqlite,
  restoreStepSnapshotsFromSqlite: () => getPgDbSnapshots().restoreStepSnapshotsFromSqlite,
  rollbackToStepInSqlite: () => getPgDbRollback().rollbackToStepInSqlite,
  auditPlanCollisionsInSqlite: () => getPgDbRollback().auditPlanCollisionsInSqlite,
  hasSliceInCache: () => getPgDbPrograms().hasSliceInCache,
  recordSliceInCache: () => getPgDbPrograms().recordSliceInCache,
  clearSliceCacheInSqlite: () => getPgDbPrograms().clearSliceCacheInSqlite,
  recordReceiptInSqlite: () => getPgDbReceipts().recordReceiptInSqlite,
  gcOrphanIrBlobsInSqlite: () => getPgDbArchivePlan().gcOrphanIrBlobsInSqlite,
  cleanupCompletedJob: () => getPgDbCleanup().cleanupCompletedJob,
  loadWaveProgramFromSqlite: () => getPgDbWaveSync().loadWaveProgramFromSqlite,
  detectStepCyclesInSqlite: () => getPgDbDag().detectStepCyclesInSqlite,
  invalidateDownstreamStepsInSqlite: () => getPgDbDag().invalidateDownstreamStepsInSqlite,
  getReadyStepsInSqlite: () => getPgDbDagSchedule().getReadyStepsInSqlite,
  getDagScheduleInSqlite: () => getPgDbDagSchedule().getDagScheduleInSqlite,
  queryHistoricalDefectMemory: () => getPgDbFts().queryHistoricalDefectMemory,
  queryCrossMcpEncyclopediaAttach: () => getPgDbFts().queryCrossMcpEncyclopediaAttach,
  ensureV5SqliteNativePlanningTables: () => getPgDbSchema().ensureV5SqliteNativePlanningTables,
  upsertWorkspaceDefaultsInSqlite: () => getPgDbDefaults().upsertWorkspaceDefaultsInSqlite,
  getWorkspaceDefaultsInSqlite: () => getPgDbDefaults().getWorkspaceDefaultsInSqlite,
  recordVerifyTimingInSqlite: () => getPgDbTimings().recordVerifyTimingInSqlite,
  getAdaptiveVerifyTimeoutMs: () => getPgDbTimings().getAdaptiveVerifyTimeoutMs,
  savePlanDraftInSqlite: () => getPgDbDrafts().savePlanDraftInSqlite,
  loadPlanDraftFromSqlite: () => getPgDbDrafts().loadPlanDraftFromSqlite,
  deletePlanDraftFromSqlite: () => getPgDbDrafts().deletePlanDraftFromSqlite,
  ingestIrOpsToSqlite: () => getPgDbIrIngest().ingestIrOpsToSqlite,
  recordJobMetricsInSqlite: () => getPgDbMetrics().recordJobMetricsInSqlite,
  queryJobMetricsInSqlite: () => getPgDbMetrics().queryJobMetricsInSqlite,
  ensureKpiSchema: () => getPgKpi().ensureKpiSchema,
  recordWaveKpiInSqlite: () => getPgKpi().recordWaveKpiInSqlite,
  queryWaveKpiLedgerInSqlite: () => getPgKpi().queryWaveKpiLedgerInSqlite,
  formatWaveKpiAnirSummary: () => getPgKpi().formatWaveKpiAnirSummary,
  recordFileRiskEventInSqlite: () => getPgDbMetrics().recordFileRiskEventInSqlite,
  queryFileHotspotsInSqlite: () => getPgDbMetrics().queryFileHotspotsInSqlite,
  compressArchivePayload: () => getPgDbArchiveCodec().compressArchivePayload,
  decompressArchivePayload: () => getPgDbArchiveCodec().decompressArchivePayload,
  upgradeCollectionToBrotliInSqlite: () => getPgDbArchiveCodec().upgradeCollectionToBrotliInSqlite,
  purgeExpiredRollingArchives: () => getPgDbArchiveCodec().purgeExpiredRollingArchives,
  archiveActivePlanInSqlite: () => getPgDbArchivePlan().archiveActivePlanInSqlite,
  listPlanArchivesInSqlite: () => getArchiveStore().listPlanArchivesInSqlite,
  getPlanArchiveInSqlite: () => getArchiveStore().getPlanArchiveInSqlite,
  pinPlanArchiveInSqlite: () => getArchiveStore().pinPlanArchiveInSqlite,
  deletePlanArchiveInSqlite: () => getArchiveStore().deletePlanArchiveInSqlite,
  exportPlanArchiveMarkdown: () => getArchiveStore().exportPlanArchiveMarkdown,
  buildPrecisionBrowserPlanInSqlite: () => getArchiveStore().buildPrecisionBrowserPlanInSqlite,
  appendAuditChainEventInSqlite: () => getPgDbAuditChain().appendAuditChainEventInSqlite,
  verifyAuditChainInSqlite: () => getPgDbAuditChain().verifyAuditChainInSqlite,
  verifySqliteReceiptHmac: () => getPgDbReceipts().verifySqliteReceiptHmac,
  getLatestReceiptFromSqlite: () => getPgDbReceipts().getLatestReceiptFromSqlite,
  listOpenDefectsFromSqlite: () => getPgDbDefectsRead().listOpenDefectsFromSqlite,
  countBlockingOpenDefectsInSqlite: () => getPgDbDefectsRead().countBlockingOpenDefectsInSqlite,
  listHistoricalDefectsForFiles: () => getPgDbDefectsRead().listHistoricalDefectsForFiles,
  resolveDefectInSqlite: () => getPgDbDefectsWrite().resolveDefectInSqlite,
  saveSprintManifestToSqlite: () => getPgDbManifests().saveSprintManifestToSqlite,
  readSprintManifestFromSqlite: () => getPgDbManifests().readSprintManifestFromSqlite,
  saveWaveManifestToSqlite: () => getPgDbManifests().saveWaveManifestToSqlite,
  listWaveManifestsFromSqlite: () => getPgDbManifests().listWaveManifestsFromSqlite,
  importLegacySessionFilesOnce: () => getPgDbMigrationsV8().importLegacySessionFilesOnce,
  saveSessionHandoffInSqlite: () => getPgDbSession().saveSessionHandoffInSqlite,
  loadPendingSessionHandoffFromSqlite: () => getPgDbSession().loadPendingSessionHandoffFromSqlite,
  listPendingSessionHandoffsInSqlite: () => getPgDbSession().listPendingSessionHandoffsInSqlite,
  appendSessionLineageInSqlite: () => getPgDbSession().appendSessionLineageInSqlite,
  querySessionLineageFromSqlite: () => getPgDbSession().querySessionLineageFromSqlite,
  upsertSessionHealthCacheInSqlite: () => getPgDbSession().upsertSessionHealthCacheInSqlite,
  readSessionHealthCacheFromSqlite: () => getPgDbSession().readSessionHealthCacheFromSqlite
};

const dbLazyDescriptors = {};
for (const [key, getterFn] of Object.entries(dbLazyGetters)) {
  let overrideVal;
  let hasOverride = false;
  dbLazyDescriptors[key] = {
    get: () => (hasOverride ? overrideVal : getterFn()),
    set: (val) => { overrideVal = val; hasOverride = true; },
    enumerable: true,
    configurable: true
  };
}
Object.defineProperties(dbExports, dbLazyDescriptors);

module.exports = dbExports;
