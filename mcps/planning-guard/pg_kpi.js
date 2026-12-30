'use strict';

/**
 * planning-guard v7.0.1 - L1 Per-Wave SQLite KPI Telemetry Ledger Facade (pg_kpi.js)
 * Architecture: Flat 185-File Acyclic DAG (L1: imports ./pg_kpi_store + ./pg_kpi_cli only)
 * Author: Tom Zafred (Biomed Systems Limited)
 * Pure 7-bit ASCII, LF line endings, no BOM.
 */

const {
  WAVE_KPI_EXTRA_COLUMNS,
  hasKpiColumns,
  ensureKpiSchema,
  normaliseWaveKpiRow,
  recordWaveKpiInSqlite,
  queryWaveKpiLedgerInSqlite,
  formatWaveKpiAnirSummary
} = require('./pg_kpi_store');
const { runSelfTest, runWorkspaceReportCli } = require('./pg_kpi_cli');

if (require.main === module) {
  const argv = process.argv.slice(2);
  if (argv.includes('--self-test')) {
    runSelfTest();
  } else if (argv.some((a) => a === '--workspace' || a.startsWith('--workspace='))) {
    process.exitCode = runWorkspaceReportCli(argv);
  }
}

module.exports = {
  WAVE_KPI_EXTRA_COLUMNS,
  hasKpiColumns,
  ensureKpiSchema,
  normaliseWaveKpiRow,
  recordWaveKpiInSqlite,
  queryWaveKpiLedgerInSqlite,
  formatWaveKpiAnirSummary
};
