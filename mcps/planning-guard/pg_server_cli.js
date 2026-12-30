'use strict';

/**
 * planning-guard v7.0.1 - L1 Server CLI & Self-Test Harness (pg_server_cli.js)
 * Architecture: Flat Acyclic DAG (L1: Node builtins + ./pg_db)
 * Author: Tom Zafred (Biomed Systems Limited)
 * Pure 7-bit ASCII, LF line endings, no BOM, zero empty catches.
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pgDb = require('./pg_db');

function runServerSelfTest(ctx) {
  const {
    baseDir,
    moduleExports,
    PUBLIC_API_EXPORTS,
    TOOLS,
    SESSION_PROFILE_TOOLS,
    handleToolCall,
    RUNTIME_MODULE_FILES
  } = ctx;
  const exportKeys = Object.keys(moduleExports).sort();
  assert.deepStrictEqual(
    exportKeys,
    [...PUBLIC_API_EXPORTS].sort(),
    `Expected PUBLIC_API_EXPORTS [${PUBLIC_API_EXPORTS.join(', ')}], got [${exportKeys.join(', ')}]`
  );
  assert.strictEqual(TOOLS.length, 9, `Expected 9 TOOLS, got ${TOOLS.length}`);
  const eagerTools = TOOLS.filter((t) => t && t._meta && t._meta['antigravity/alwaysLoad'] === true);
  assert.strictEqual(eagerTools.length, 4, `Expected 4 eager TOOLS, got ${eagerTools.length}`);
  assert.strictEqual(TOOLS.length - eagerTools.length, 5, `Expected 5 lazy TOOLS, got ${TOOLS.length - eagerTools.length}`);
  if (Array.isArray(SESSION_PROFILE_TOOLS)) {
    assert.strictEqual(SESSION_PROFILE_TOOLS.length, 3, `Expected 3 SESSION_PROFILE_TOOLS, got ${SESSION_PROFILE_TOOLS.length}`);
    const sessEager = SESSION_PROFILE_TOOLS.filter((t) => t && t._meta && t._meta['antigravity/alwaysLoad'] === true);
    assert.strictEqual(sessEager.length, 1, `Expected 1 eager SESSION_PROFILE_TOOL, got ${sessEager.length}`);
    const sessEagerBytes = Buffer.byteLength(JSON.stringify(sessEager[0]), 'utf8');
    assert.ok(sessEagerBytes <= 650, `SESSION_HEALTH_TOOL exceeds 650B: ${sessEagerBytes}B`);
  }
  assert.strictEqual(typeof handleToolCall, 'function', 'handleToolCall must be a function');
  assert.ok(RUNTIME_MODULE_FILES.length >= 18, `Expected at least 18 runtime modules, got ${RUNTIME_MODULE_FILES.length}`);
  for (const relFile of RUNTIME_MODULE_FILES) {
    assert.ok(fs.existsSync(path.join(baseDir, relFile)), `Missing runtime module on disk: ${relFile}`);
  }
  const tmpSelfWs = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-srv-selftest-'));
  const prevPlansDbEnv = process.env.PLANNING_GUARD_PLANS_DB;
  const tmpSelfDb = path.join(tmpSelfWs, 'plans.db');
  process.env.PLANNING_GUARD_PLANS_DB = tmpSelfDb;
  try {
    const emptyMetricsRes = handleToolCall('planning_archive', { action: 'metrics', workspace_path: tmpSelfWs });
    assert.ok(emptyMetricsRes && !emptyMetricsRes.isError, `planning_archive(metrics) empty failed: ${emptyMetricsRes && emptyMetricsRes.content && emptyMetricsRes.content[0] && emptyMetricsRes.content[0].text}`);
    const emptyText = String(emptyMetricsRes.content[0].text || '');
    assert.ok(emptyText.includes('[ARCHIVE_METRICS:'), `Expected [ARCHIVE_METRICS:] in empty metrics output: ${emptyText}`);

    const seedRes = pgDb.recordJobMetricsInSqlite(tmpSelfWs, {
      feature: 'Server Self-Test KPI', wave_num: 1, steps_total: 2, first_pass_steps: 2,
      turn1_tokens: 12000, tokens_total: 24000, self_heal_count: 0,
      phase_transitions: 3, plan_bytes: 4096, verify_ms_total: 350, xplan_verdict: 'PASS'
    }, { dbPath: tmpSelfDb });
    assert.ok(seedRes && seedRes.ok && seedRes.saved, 'Self-test KPI seed must succeed');
    const metricsRes = handleToolCall('planning_archive', { action: 'metrics', workspace_path: tmpSelfWs });
    assert.ok(metricsRes && !metricsRes.isError, `planning_archive(metrics) failed: ${metricsRes && metricsRes.content && metricsRes.content[0] && metricsRes.content[0].text}`);
    const metricsText = String(metricsRes.content[0].text || '');
    assert.ok(
      metricsText.includes('[ARCHIVE_METRICS:') && metricsText.includes('[JOB_METRICS:') && metricsText.includes('[WAVE_KPI:'),
      `Unexpected metrics output: ${metricsText}`
    );
    console.log(`[PG_SERVER_SELF_TEST|PASS|EXPORTS:${exportKeys.length}|MODULES:${RUNTIME_MODULE_FILES.length}|METRICS:OK]`);
  } finally {
    try { if (pgDb && typeof pgDb.closeAllPlansDbs === 'function') pgDb.closeAllPlansDbs(); } catch (err) { void err; }
    if (prevPlansDbEnv === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
    else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDbEnv;
    try { fs.rmSync(tmpSelfWs, { recursive: true, force: true }); } catch (err) { void err; }
  }
}

function runServerCli(cliArgs, ctx) {
  const { SERVER_VERSION, handleToolCall } = ctx;
  if (cliArgs.includes('--version') || cliArgs.includes('-v')) {
    console.log(`planning-guard v${SERVER_VERSION}`);
    return 0;
  }
  if (cliArgs.includes('--help') || cliArgs.includes('-h')) {
    console.log(`planning-guard v${SERVER_VERSION} - Two-Stage Planning & Bounded Sprint Gate MCP Server`);
    console.log('Usage: node server.js [--profile=session] [--version] [--status [workspace]] [--reset [workspace]] [--self-test] [--help]');
    console.log('Execution Modes: "go" (1 step) | "go <N>" (Bounded N-step sprint) | "go all" / "sprint" (Batch Goal Mode)');
    return 0;
  }
  if (cliArgs.includes('--self-test')) {
    runServerSelfTest(ctx);
    return 0;
  }
  if (cliArgs.includes('--status')) {
    const wsIdx = cliArgs.indexOf('--status') + 1;
    const wsArg = (cliArgs[wsIdx] && !cliArgs[wsIdx].startsWith('-')) ? cliArgs[wsIdx] : process.cwd();
    const res = handleToolCall('planning_get_status', { workspace_path: wsArg, verbose: false });
    console.log(res.content[0].text);
    return 0;
  }
  if (cliArgs.includes('--reset')) {
    const wsIdx = cliArgs.indexOf('--reset') + 1;
    const wsArg = (cliArgs[wsIdx] && !cliArgs[wsIdx].startsWith('-')) ? cliArgs[wsIdx] : process.cwd();
    const res = handleToolCall('planning_reset_discussion', { workspace_path: wsArg });
    console.log(res.content[0].text);
    return 0;
  }
  return null;
}

module.exports = { runServerSelfTest, runServerCli };
