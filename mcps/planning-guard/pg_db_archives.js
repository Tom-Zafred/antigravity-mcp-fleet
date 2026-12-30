'use strict';

/**
 * planning-guard v7.0.1 - L1 SQLite Plan Archive Facade (pg_db_archives.js)
 * Architecture: Flat 185-File Acyclic DAG (delegates to crud, mutate, and export modules)
 * Author: Tom Zafred (Biomed Systems Limited)
 */

const {
  buildArchiveStoreContext,
  listPlanArchivesInSqlite,
  getPlanArchiveInSqlite
} = require('./pg_db_archives_crud');
const {
  pinPlanArchiveInSqlite,
  deletePlanArchiveInSqlite
} = require('./pg_db_archives_mutate');
const {
  getAllowedExportRoots,
  exportPlanArchiveMarkdown,
  buildPrecisionBrowserPlanInSqlite
} = require('./pg_db_archives_export');

function createArchiveStore(deps = {}) {
  const ctx = buildArchiveStoreContext(deps);
  return {
    listPlanArchivesInSqlite: (workspaceRoot, opts = {}) => listPlanArchivesInSqlite(ctx, workspaceRoot, opts),
    getPlanArchiveInSqlite: (workspaceRoot, archiveId, opts = {}) => getPlanArchiveInSqlite(ctx, workspaceRoot, archiveId, opts),
    pinPlanArchiveInSqlite: (workspaceRoot, archiveId, collectionName, opts = {}) => pinPlanArchiveInSqlite(ctx, workspaceRoot, archiveId, collectionName, opts),
    deletePlanArchiveInSqlite: (workspaceRoot, opts = {}) => deletePlanArchiveInSqlite(ctx, workspaceRoot, opts),
    getAllowedExportRoots: (workspaceRoot, extraRoots = []) => getAllowedExportRoots(workspaceRoot, extraRoots),
    exportPlanArchiveMarkdown: (workspaceRoot, opts = {}) => exportPlanArchiveMarkdown(ctx, workspaceRoot, opts),
    buildPrecisionBrowserPlanInSqlite: (workspaceRoot, opts = {}) => buildPrecisionBrowserPlanInSqlite(ctx, workspaceRoot, opts)
  };
}

module.exports = {
  createArchiveStore
};
