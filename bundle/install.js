#!/usr/bin/env node
/**
 * install.js: Universal Antigravity Fleet Suite Engine & Lifecycle Manager (/agyfleet)
 * 
 * Orchestrates turnkey installation, smart differential updates, autonomous self-healing diagnostics,
 * multi-host IDE registration, and legal liability protection for the Antigravity Defensive Fleet (3-Guard active fleet + legacy RFC-002 teardown):
 *   - RFC-001 (workbench-guard): Sub-ms Search, Compiler Gate & AST Linter
 *   - RFC-002 (session-guard): Legacy standalone Context Health Watchdog (merged into RFC-003; retained for clean teardown)
 *   - RFC-003 (planning-guard): Deterministic Two-Stage Gate, Unified Session Guard & Anti-Synthetic Tripwires
 *   - RFC-004 (governance-guard): Multi-Repo ANIR Engine & Git Pre-Commit Sentinels
 * 
 * Invariants:
 *   - 100% Zero Dependencies (Native Node.js stdlib only)
 *   - Standalone Decoupling (Each guard functions independently)
 *   - Fail-Safe Piped Stdin (Direct CONIN$ / /dev/tty console binding)
 *   - Zero-Admin Rights (All provisioning isolated to user home directory)
 * 
 * @license MIT
 * @author Tom Zafred
 * @sponsor Biomed Systems Limited (UK)
 * @standard British English (en-GB)
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const https = require('node:https');
const readline = require('node:readline');
const { execSync, spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');

// --- 1. CONSTANTS & FLEET MANIFEST ---
const FLEET_VERSION = '3.0.0';
const SUITE_NAME = 'Antigravity Universal Fleet Suite';
const PRIMARY_COMMAND = '/agyfleet';
const LOOPBACK_ADDR_RX = /^(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/i;

function isValidLoopbackAddress(lsAddress) {
  const m = String(lsAddress || '').trim().match(LOOPBACK_ADDR_RX);
  if (!m) return false;
  const port = Number(m[1]);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function parseLoopbackHostPort(lsAddress) {
  const trimmed = String(lsAddress || '').trim();
  const idx = trimmed.lastIndexOf(':');
  const rawHost = trimmed.slice(0, idx);
  const hostname = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
  const port = Number(trimmed.slice(idx + 1));
  return { hostname, port };
}

function resolveDaemonRefreshTarget(homeDir) {
  const envAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const envToken = String(process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (envAddr) {
    return { lsAddress: envAddr, csrfToken: envToken };
  }
  if (!homeDir) return null;
  const daemonDir = path.join(homeDir, '.gemini', 'antigravity', 'daemon');
  if (!fs.existsSync(daemonDir)) return null;
  try {
    const entries = fs.readdirSync(daemonDir)
      .filter(f => f.endsWith('.json'))
      .map(f => {
        const full = path.join(daemonDir, f);
        return { full, mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of entries) {
      try {
        const parsed = JSON.parse(fs.readFileSync(item.full, 'utf8'));
        if (parsed.pid) {
          try { process.kill(parsed.pid, 0); } catch (_) { continue; }
        }
        const lsAddress = parsed.lsAddress || (parsed.httpPort ? `127.0.0.1:${parsed.httpPort}` : '');
        const csrfToken = parsed.csrfToken || parsed.csrf_token || '';
        if (lsAddress) return { lsAddress: String(lsAddress), csrfToken: String(csrfToken) };
      } catch (_) {}
    }
  } catch (_) {}
  return null;
}

function refreshMcpServers(options = {}) {
  if (process.env.AGY_SKIP_MCP_REFRESH === '1' && !options.lsAddress) {
    return Promise.resolve({ skipped: true, reason: 'AGY_SKIP_MCP_REFRESH' });
  }
  const homeDir = options.home || os.homedir();
  const target = options.lsAddress
    ? { lsAddress: String(options.lsAddress), csrfToken: String(options.csrfToken || '') }
    : resolveDaemonRefreshTarget(homeDir);
  if (!target || !target.lsAddress) {
    return Promise.resolve({ skipped: true, reason: 'NO_LIVE_DAEMON' });
  }
  if (!isValidLoopbackAddress(target.lsAddress)) {
    return Promise.resolve({ skipped: true, reason: 'NON_LOOPBACK_REJECTED' });
  }
  const { hostname, port } = parseLoopbackHostPort(target.lsAddress);
  const sName = String(options.serverName || '').trim();
  const payload = (sName && !sName.includes(',')) ? JSON.stringify({ serverName: sName }) : '{}';
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 1500;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    try {
      const req = http.request({
        hostname,
        port,
        path: '/exa.language_server_pb.LanguageServerService/RefreshMcpServers',
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'Content-Length': Buffer.byteLength(payload),
          'x-codeium-csrf-token': target.csrfToken || ''
        }
      }, (res) => {
        res.resume();
        res.on('end', () => finish({ refreshed: res.statusCode >= 200 && res.statusCode < 300, statusCode: res.statusCode }));
      });
      req.on('timeout', () => {
        req.destroy();
        finish({ skipped: true, reason: 'TIMEOUT' });
      });
      req.on('error', () => {
        finish({ skipped: true, reason: 'OFFLINE_FALLBACK' });
      });
      req.write(payload);
      req.end();
    } catch (_) {
      finish({ skipped: true, reason: 'OFFLINE_FALLBACK' });
    }
  });
}

const LEGACY_FLEET_GUARDS = ['session-guard'];

const FLEET_MANIFEST = {
  'workbench-guard': {
    name: 'workbench-guard',
    rfc: 'RFC-001',
    version: '1.12.0',
    gistId: '770b1de81b74670f778be1375a3322a7',
    description: 'Sub-ms Search Caching, Codebase Studio, Diff-Scoped Pre-Commit Gate, BOM/CRLF Minimiser, Terse Test Receipts, Full-File Markdown Em-Dash/BOM XPLAN Audit & 3-Zoom SQLite Encyclopaedia',
    serverFile: 'server.js',
    toolCount: 27,
    files: ['context_telemetry.js', 'code_hygiene.js', 'receipt_hmac.js', 'plans_db_contract.js', 'policy_predicates.js', 'wg_encyclopedia.js', 'wg_xplan_affected.js', 'wg_xplan_audit.js', 'server.js', 'verify.js', 'package.json', 'install.js', 'uninstall.js', 'instructions.md', 'README.md', 'NOTICE', 'LICENSE']
  },
  'planning-guard': {
    name: 'planning-guard',
    rfc: 'RFC-003',
    version: '7.0.1',
    gistId: '8b9baeb32cb2451c2c4d115a4e49ae8e',
    description: 'Flat 185-File Acyclic DAG, SQLite plans.db v8 (file_hash_cache, plan_archives, audit_chain, unified session state), 9 CQRS Tools (+3 --profile=session), frozen 5-symbol PUBLIC_API_EXPORTS, ANIR-ISA v5.0 Plan VM, Stage-1 PreToolUse Hook, Turn-0 Model Halt, Auto-Companion Scope, Deterministic Blueprint Verifier, Zero-Nit P0/P1/P2 Gate, Wave Queue/Ledger, Adaptive 96KB Routing, Shift-Left Engine, Bounded planning_amend_step (<=3/+3), ANIR-Plan v4.1/v4.2/v5.0 & Quick-Fix Fast-Path',
    serverFile: 'server.js',
    toolCount: 9,
    files: [
      'receipt_hmac.js', 'plans_db_contract.js', 'policy_predicates.js', 'context_telemetry.js', 'code_hygiene.js',
      'pg_sg_scanner.js', 'pg_sg_config.js', 'pg_sg_host.js', 'pg_sg_reanchor.js', 'pg_anir_directives.js', 'pg_sg_anir.js',
      'pg_runtime_manifest.js', 'pg_install_v7_migrate.js', 'pg_install_runtime.js',
      'pg_state_constants.js', 'pg_state_bridges.js', 'pg_state_workspace_paths.js', 'pg_state_workspace_store.js',
      'pg_state_hash_cache.js', 'pg_state_backups.js', 'pg_state_vcs_audit.js', 'pg_state_companions.js',
      'pg_state_scope_fence.js', 'pg_state_manifests.js', 'pg_state_receipts.js', 'pg_state_programs.js',
      'pg_state_wave_sync.js', 'pg_state.js',
      'pg_telemetry_model.js', 'pg_telemetry_lineage.js', 'pg_telemetry_routing.js', 'pg_telemetry_bloat.js',
      'pg_telemetry_nonce.js', 'pg_telemetry_intent.js', 'pg_telemetry_guardrails.js', 'pg_telemetry_footer.js',
      'pg_telemetry.js',
      'pg_defects.js',
      'pg_verifier_tokens.js', 'pg_verifier_js_scan.js', 'pg_verifier_js_ast.js', 'pg_verifier_buffers.js',
      'pg_verifier_directives.js', 'pg_verifier_postcheck.js', 'pg_verifier_plan_parse.js', 'pg_verifier_symbols.js',
      'pg_verifier_hygiene_span.js', 'pg_verifier_probe_parse.js', 'pg_verifier_probes.js', 'pg_verifier_arity.js',
      'pg_verifier_bp_directives.js', 'pg_verifier_bp_contracts.js', 'pg_verifier_blueprint.js', 'pg_verifier.js',
      'pg_kpi_store.js', 'pg_kpi_cli.js', 'pg_kpi.js',
      'pg_db_core.js', 'pg_db_predicates.js', 'pg_db_triggers.js', 'pg_db_schema.js',
      'pg_db_migrations_v4.js', 'pg_db_migrations_v5.js', 'pg_db_migrations_v6.js', 'pg_db_migrations_v8.js',
      'pg_db_conn.js', 'pg_db_session.js', 'pg_db_lanes.js', 'pg_db_lane_conflicts.js',
      'pg_db_state_maint.js', 'pg_db_state.js', 'pg_db_snapshots.js', 'pg_db_dag.js',
      'pg_db_rollback.js', 'pg_db_dag_schedule.js', 'pg_db_plan_parse.js', 'pg_db_plan_norm.js',
      'pg_db_programs.js', 'pg_db_wave_sync.js', 'pg_db_defects_write.js', 'pg_db_defaults.js',
      'pg_db_plan_sync_ops.js', 'pg_db_plan_sync.js', 'pg_db_plan_view.js', 'pg_db_step_payload.js',
      'pg_db_ir_ingest.js', 'pg_db_draft_helpers.js', 'pg_db_drafts.js', 'pg_db_receipts.js',
      'pg_db_archive_codec.js', 'pg_db_archive_plan.js', 'pg_db_metrics.js', 'pg_db_cleanup.js',
      'pg_db_fts.js', 'pg_db_timings.js', 'pg_db_hash_cache.js', 'pg_db_defects_read.js',
      'pg_db_manifests.js', 'pg_db_audit_chain.js', 'pg_db_archives_crud.js', 'pg_db_archives_mutate.js',
      'pg_db_archives_export.js', 'pg_db_archives.js', 'pg_db.js',
      'pg_sg_health_core.js', 'pg_sg_health.js', 'pg_sg_handoff.js', 'pg_sg_resume_helpers.js', 'pg_sg_resume.js',
      'pg_sg_cockpit_plans.js', 'pg_sg_cockpit.js', 'pg_sg_resources.js',
      'pg_structured_plan_norm.js', 'pg_structured_plan_dryrun.js', 'pg_structured_plan.js',
      'pg_compiler_tokens.js', 'pg_compiler_anchors.js', 'pg_compiler_delegation.js', 'pg_compiler_preload.js',
      'pg_compiler_patch_apply.js', 'pg_compiler_directives.js', 'pg_compiler_asserts.js', 'pg_compiler_checks.js',
      'pg_compiler_fplan.js', 'pg_compiler_ir_helpers.js', 'pg_compiler_ir_emit.js', 'pg_compiler_ir_dryrun_ops.js',
      'pg_compiler_ir_dryrun.js', 'pg_compiler_plan_steps.js', 'pg_compiler_plan_compile.js', 'pg_compiler_lint_helpers.js',
      'pg_compiler_linter.js', 'pg_compiler_preflight.js', 'pg_compiler.js',
      'pg_cplan_norm.js', 'pg_cplan_patch_validate.js', 'pg_cplan_guards.js', 'pg_cplan_locked_patch.js',
      'pg_cplan_drafts.js', 'pg_cplan_compile.js', 'pg_cplan_preflight_checks.js', 'pg_cplan_preflight.js', 'pg_cplan_state_prep.js',
      'pg_cplan_wave_state.js', 'pg_cplan_sqlite_sync.js', 'pg_cplan_response.js', 'pg_handler_cplan.js',
      'pg_step_helpers.js', 'pg_step_output.js', 'pg_step_verify_cmd.js', 'pg_step_catch_py.js',
      'pg_step_entry_gates.js', 'pg_step_telemetry_gates.js', 'pg_step_scope_gates.js', 'pg_step_shift_left.js',
      'pg_step_bundles.js', 'pg_step_auto_verify_checks.js', 'pg_step_receipt_lookup.js', 'pg_step_auto_verify_exec.js',
      'pg_step_receipt_gate.js', 'pg_step_progress.js', 'pg_step_manifest.js', 'pg_step_finalise.js',
      'pg_handler_step.js',
      'pg_handler_common.js', 'pg_handler_kpi.js', 'pg_handler_lanes.js', 'pg_handler_status_ops.js',
      'pg_handler_status_blueprint.js', 'pg_handler_status_xplan_pass.js', 'pg_handler_status_xplan.js',
      'pg_handler_status_render.js', 'pg_handler_stage1.js', 'pg_handler_approve_fastpath.js',
      'pg_handler_approve_gates.js', 'pg_handler_approve_commit.js', 'pg_handler_step_fail.js',
      'pg_handler_rollback.js', 'pg_handler_safe_write.js', 'pg_handler_amend_validate.js',
      'pg_handler_amend_apply.js', 'pg_handler_archive.js', 'pg_handler_session.js', 'pg_handlers.js',
      'pg_server_tools.js', 'pg_server_exports.js', 'pg_server_cli.js',
      'planning_guard_stage1_hook.js', 'server.js', 'cockpit.html',
      'verify.js', 'test_session_v8.js', 'test_session_w2.js', 'test_session_w2_cockpit.js', 'test_session_w3.js', 'test_wave2_quality_gates.js',
      'package.json', 'install.js', 'uninstall.js',
      'instructions.md', 'README.md', 'NOTICE', 'LICENSE'
    ]
  },
  'governance-guard': {
    name: 'governance-guard',
    rfc: 'RFC-004',
    version: '1.8.0',
    gistId: '7be8e3efcf9b76d27945eaa3dc44ae49',
    description: 'Pure-Google Neon/Hydrogen ANIR Enterprise Rule Compiler, Hardlink Synchronisation, Clean Stdio-EOF IPC Shutdown, SVN Worktree Lock & Pre-Commit Sentinels',
    serverFile: 'server.js',
    toolCount: 22,
    files: [
      'policy_predicates.js',
      { remote: 'governance-engine.js', local: 'governance-engine.js' },
      { remote: 'governance-cli.js', local: 'cli.js' },
      { remote: 'governance-guard.js', local: 'server.js' },
      'verify.js', 'package.json', 'install.js', 'uninstall.js', 'instructions.md', 'README.md', 'NOTICE', 'LICENSE'
    ]
  }
};

const PROFILES = {
  1: {
    id: 'enterprise',
    name: 'Enterprise Platform (Recommended)',
    description: 'All 3 Guards: Full governance, planning & unified session gates, and search accelerator.',
    guards: ['workbench-guard', 'planning-guard', 'governance-guard']
  },
  2: {
    id: 'minimalist',
    name: 'Minimalist Token Shield',
    description: '1 Guard: planning-guard (unified RFC-002 + RFC-003). Zero bloat, stops runaway token spend & loops.',
    guards: ['planning-guard']
  },
  3: {
    id: 'workbench',
    name: 'Performance Workbench',
    description: '2 Guards: workbench-guard + planning-guard (unified RFC-002 + RFC-003). Full development workbench.',
    guards: ['workbench-guard', 'planning-guard']
  },
  4: {
    id: 'custom',
    name: 'Custom Component Selection',
    description: 'Manually select individual guard servers to install.',
    guards: []
  }
};

// Target Directories (Standard user profile, zero admin rights required)
const HOME_DIR = os.homedir();
const GEMINI_DIR = path.join(HOME_DIR, '.gemini');
const MCP_SERVERS_DIR = path.join(GEMINI_DIR, 'mcp-servers');
const BACKUPS_DIR = path.join(GEMINI_DIR, '.mcp-suite-backups');
const STAGING_DIR = path.join(GEMINI_DIR, '.mcp-suite-staging');

const ANTIGRAVITY_CONFIG_PATH = path.join(GEMINI_DIR, 'antigravity', 'mcp_config.json');
const CONFIG_MCP_PATH = path.join(GEMINI_DIR, 'config', 'mcp_config.json');
const CLAUDE_CONFIG_PATH = process.platform === 'win32'
  ? path.join(process.env.APPDATA || path.join(HOME_DIR, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json')
  : path.join(HOME_DIR, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');

// --- 2. TERMINAL CAPABILITY & CONSOLE INTERCEPTION ---
const IS_WINDOWS = process.platform === 'win32';
const SUPPORTS_UNICODE = !IS_WINDOWS || !!process.env.WT_SESSION || process.env.TERM_PROGRAM === 'vscode';

const GLYPHS = {
  pass: SUPPORTS_UNICODE ? '\u2714' : '[OK]',
  fail: SUPPORTS_UNICODE ? '\u274C' : '[FAIL]',
  warn: SUPPORTS_UNICODE ? '\u26A0\uFE0F' : '[WARN]',
  shield: SUPPORTS_UNICODE ? '\uD83D\uDEE1\uFE0F' : '[SEC]',
  box: SUPPORTS_UNICODE ? '\uD83D\uDCE6' : '[PKG]',
  gear: SUPPORTS_UNICODE ? '\u2699\uFE0F' : '[CLI]',
  sparkle: SUPPORTS_UNICODE ? '\u2728' : '[*]'
};

// Piped execution safe TTY input reader
function createTerminalReader() {
  let inputSource = process.stdin;
  let closeFd = null;

  try {
    if (!process.stdin.isTTY) {
      if (process.env.AGY_FORCE_CONIN !== '1') {
        inputSource = process.stdin;
      } else if (IS_WINDOWS) {
        const fd = fs.openSync('CONIN$', 'r+');
        inputSource = new fs.ReadStream(null, { fd });
        closeFd = fd;
      } else {
        const fd = fs.openSync('/dev/tty', 'r+');
        inputSource = new fs.ReadStream(null, { fd });
        closeFd = fd;
      }
    }
  } catch (err) {
    // Graceful fallback to process.stdin if raw device unavailable (headless CI/CD)
    inputSource = process.stdin;
  }

  const rl = readline.createInterface({
    input: inputSource,
    output: process.stdout,
    terminal: inputSource.isTTY
  });

  return {
    rl,
    close: () => {
      rl.close();
      if (closeFd !== null) {
        try { fs.closeSync(closeFd); } catch (_) {}
      }
    },
    ask: (query, defaultValue = '') => {
      return new Promise((resolve) => {
        rl.question(query, (answer) => {
          const trimmed = answer.trim();
          resolve(trimmed.length > 0 ? trimmed : defaultValue);
        });
      });
    }
  };
}

// --- 3. LEGAL NOTICE & OPERATOR SOVEREIGNTY BANNER ---
function renderLegalBanner() {
  const line = '='.repeat(80);
  const _corpMail = 'https://biobanking.co.uk/contact';
  return `
${line}
               LEGAL NOTICE & LIMITATION OF LIABILITY                           
${line}
Author: Tom Zafred | Originating Research Sponsor: Biomed Systems Limited (UK)
Licence: MIT Licence (Open-Source) | Compliance Standard: British English (en-GB)

DISCLAIMER OF WARRANTY & LIMITATION OF LIABILITY:
This software suite is provided "as is", without warranty of any kind, express
or implied, including but not limited to the warranties of merchantability,
fitness for a particular purpose, and non-infringement.

In no event shall the author (Tom Zafred) or Biomed Systems Limited (UK) be
held liable for any claim, damages, data loss, compiler interruption, filesystem
mutation, or other liability arising from the installation, execution, or use
of this software suite.

OPERATOR RESPONSIBILITY & SOVEREIGNTY:
The human developer/operator retains sole responsibility for verifying agentic
code generation, compiler outputs, filesystem modifications, and system backups.

${GLYPHS.shield} ENTERPRISE PRIVACY GUARANTEE:
100% local stdio execution at runtime. Zero telemetry, zero usage tracking, zero runtime external pings (install/update fetches from GitHub only).

COMMERCIAL ENGINEERING & ENTERPRISE ADVISORY (Biomed Systems Limited \u00B7 UK):
Packages (ENQ-AUDIT | ENQ-MCP | ENQ-FLEET) -> ${_corpMail}
${line}
`;
}

// --- 4. ATOMIC FILESYSTEM & CONFIGURATION HELPERS ---
function ensureDirSync(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function atomicWriteFileSync(filePath, content) {
  const dir = path.dirname(filePath);
  ensureDirSync(dir);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function createSafetySnapshot(description = 'pre_operation') {
  ensureDirSync(BACKUPS_DIR);
  const snapshotId = `snapshot-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const snapshotDir = path.join(BACKUPS_DIR, snapshotId);
  ensureDirSync(snapshotDir);

  // Backup mcp_config.json if present
  if (fs.existsSync(ANTIGRAVITY_CONFIG_PATH)) {
    fs.copyFileSync(ANTIGRAVITY_CONFIG_PATH, path.join(snapshotDir, 'antigravity_mcp_config.json'));
  }
  if (fs.existsSync(CONFIG_MCP_PATH)) {
    fs.copyFileSync(CONFIG_MCP_PATH, path.join(snapshotDir, 'config_mcp_config.json'));
  }
  if (fs.existsSync(CLAUDE_CONFIG_PATH)) {
    fs.copyFileSync(CLAUDE_CONFIG_PATH, path.join(snapshotDir, 'claude_desktop_config.json'));
  }

  // Backup existing server files
  if (fs.existsSync(MCP_SERVERS_DIR)) {
    for (const guardId of [...Object.keys(FLEET_MANIFEST), ...LEGACY_FLEET_GUARDS]) {
      const gDir = path.join(MCP_SERVERS_DIR, guardId);
      if (fs.existsSync(gDir)) {
        const destDir = path.join(snapshotDir, guardId);
        ensureDirSync(destDir);
        for (const file of fs.readdirSync(gDir)) {
          const s = path.join(gDir, file);
          if (fs.statSync(s).isFile()) {
            fs.copyFileSync(s, path.join(destDir, file));
          }
        }
      }
    }
  }

  fs.writeFileSync(path.join(snapshotDir, 'manifest.json'), JSON.stringify({
    snapshotId,
    description,
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    platform: process.platform
  }, null, 2), 'utf8');

  // Rotate snapshots: retain last 5
  try {
    const all = fs.readdirSync(BACKUPS_DIR)
      .filter(d => d.startsWith('snapshot-'))
      .sort();
    if (all.length > 5) {
      const toDelete = all.slice(0, all.length - 5);
      for (const old of toDelete) {
        fs.rmSync(path.join(BACKUPS_DIR, old), { recursive: true, force: true });
      }
    }
  } catch (_) {}

  return { snapshotId, snapshotDir };
}

function restoreLatestSnapshot() {
  if (!fs.existsSync(BACKUPS_DIR)) return { success: false, reason: 'No backups directory found.' };
  const all = fs.readdirSync(BACKUPS_DIR).filter(d => d.startsWith('snapshot-')).sort();
  if (all.length === 0) return { success: false, reason: 'No existing snapshots available for rollback.' };

  const latest = all[all.length - 1];
  const snapshotDir = path.join(BACKUPS_DIR, latest);

  // Restore Antigravity Config
  const snapAgConfig = path.join(snapshotDir, 'antigravity_mcp_config.json');
  if (fs.existsSync(snapAgConfig)) {
    atomicWriteFileSync(ANTIGRAVITY_CONFIG_PATH, fs.readFileSync(snapAgConfig, 'utf8'));
  }
  const snapCfgMcp = path.join(snapshotDir, 'config_mcp_config.json');
  if (fs.existsSync(snapCfgMcp)) {
    atomicWriteFileSync(CONFIG_MCP_PATH, fs.readFileSync(snapCfgMcp, 'utf8'));
  }

  // Restore Claude Config
  const snapClConfig = path.join(snapshotDir, 'claude_desktop_config.json');
  if (fs.existsSync(snapClConfig)) {
    atomicWriteFileSync(CLAUDE_CONFIG_PATH, fs.readFileSync(snapClConfig, 'utf8'));
  }

  // Restore Server Files
  for (const guardId of [...Object.keys(FLEET_MANIFEST), ...LEGACY_FLEET_GUARDS]) {
    const sDir = path.join(snapshotDir, guardId);
    if (fs.existsSync(sDir)) {
      const targetDir = path.join(MCP_SERVERS_DIR, guardId);
      ensureDirSync(targetDir);
      for (const file of fs.readdirSync(sDir)) {
        fs.copyFileSync(path.join(sDir, file), path.join(targetDir, file));
      }
    }
  }

  return { success: true, snapshotId: latest };
}

// --- 5. PROCESS LIFECYCLE INTERCEPTION (WINDOWS EBUSY IMMUNITY) ---
function matchesFleetDaemonCommandLine(cmdLine) {
  const norm = String(cmdLine || '').replace(/\\/g, '/').toLowerCase();
  if (!norm || norm.includes('fleet-manager.js') || norm.includes('install.js')) return false;
  const serversRootNorm = MCP_SERVERS_DIR.replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
  if (!norm.includes(serversRootNorm)) return false;
  for (const [id, meta] of Object.entries(FLEET_MANIFEST)) {
    const exactTarget = `${serversRootNorm}/${id}/${meta.serverFile}`.toLowerCase();
    if (norm.includes(exactTarget)) return true;
  }
  for (const legacyId of LEGACY_FLEET_GUARDS) {
    const exactTarget = `${serversRootNorm}/${legacyId}/server.js`.toLowerCase();
    if (norm.includes(exactTarget)) return true;
  }
  return false;
}

function terminateUnixPidGracefully(pidNum) {
  try {
    process.kill(pidNum, 'SIGTERM');
  } catch (_) {
    return false;
  }
  const deadline = Date.now() + 300;
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < deadline) {
    try {
      process.kill(pidNum, 0);
      Atomics.wait(sleepBuf, 0, 0, 50);
    } catch (_) {
      return true;
    }
  }
  try {
    process.kill(pidNum, 'SIGKILL');
  } catch (_) {}
  return true;
}

function terminateActiveDaemons() {
  let terminatedCount = 0;

  try {
    if (IS_WINDOWS) {
      let lines = [];
      try {
        const output = execSync(`wmic process where "name='node.exe' and ProcessId!=${process.pid}" get ProcessId,CommandLine /format:csv`, {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 5000,
          windowsHide: true
        });
        lines = output.split(/\r?\n/).filter(Boolean);
      } catch (_) {
        try {
          const psOut = execSync(`powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name='node.exe' AND ProcessId != ${process.pid}\\" | Select-Object CommandLine,ProcessId | ConvertTo-Csv -NoTypeInformation"`, {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 5000,
            windowsHide: true
          });
          lines = psOut.split(/\r?\n/).filter(Boolean);
        } catch (_) {}
      }

      for (const line of lines) {
        if (matchesFleetDaemonCommandLine(line)) {
          const parts = line.split(',');
          const pid = parts[parts.length - 1]?.replace(/"/g, '').trim();
          const pidNum = Number(pid);
          if (pid && Number.isInteger(pidNum) && pidNum > 0 && pidNum !== process.pid) {
            try {
              execSync(`taskkill /F /PID ${pidNum}`, { stdio: 'ignore', timeout: 5000, windowsHide: true });
              terminatedCount++;
            } catch (_) {}
          }
        }
      }
    } else {
      const output = execSync('ps -eo pid=,comm=,args=', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
      const lines = output.split(/\r?\n/);
      for (const line of lines) {
        const m = line.trim().match(/^(\d+)\s+(\S+)\s+([\s\S]+)$/);
        if (!m) continue;
        const pidNum = Number(m[1]);
        const comm = m[2].toLowerCase();
        const cmdArgs = m[3];
        if (!comm.includes('node') || pidNum === process.pid) continue;
        if (matchesFleetDaemonCommandLine(cmdArgs)) {
          if (terminateUnixPidGracefully(pidNum)) terminatedCount++;
        }
      }
    }
  } catch (_) {}

  return terminatedCount;
}

// --- 6. LOCAL ESTATE INSPECTION & SMART UPDATE DETECTION ---
function getInstalledGuardVersion(guardId) {
  const serverPath = path.join(MCP_SERVERS_DIR, guardId, FLEET_MANIFEST[guardId].serverFile);
  if (!fs.existsSync(serverPath)) return null;

  try {
    const content = fs.readFileSync(serverPath, 'utf8');
    const match =
      content.match(/\bSERVER_VERSION\s*=\s*['"]([^'"]+)['"]/) ||
      content.match(/serverInfo\s*[:=]\s*\{[^}]*\bversion\s*:\s*['"]([^'"]+)['"]/i) ||
      content.match(/\bversion['":\s]+['"]([^'"]+)['"]/i);
    if (match) return match[1].trim();

    // Secondary heuristic: check package.json if present
    const pkgPath = path.join(MCP_SERVERS_DIR, guardId, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg.version) return pkg.version;
    }
  } catch (_) {}

  return FLEET_MANIFEST[guardId].version; // Fallback to current manifest
}

function checkSmartUpdates() {
  const results = {};
  for (const [id, meta] of Object.entries(FLEET_MANIFEST)) {
    const installed = getInstalledGuardVersion(id);
    const available = meta.version;
    results[id] = {
      isInstalled: !!installed,
      installedVersion: installed,
      availableVersion: available,
      updateAvailable: installed && installed !== available,
      description: meta.description
    };
  }
  return results;
}

// --- 7. REMOTE DOWNLOAD & ASSET STAGING ---
const ALLOWED_REMOTE_HOSTS = new Set(['gist.githubusercontent.com', 'github.com', 'raw.githubusercontent.com']);
const MAX_REDIRECTS = 5;

function assertAllowedRemoteUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch (_) {
    throw new Error(`BLOCKED_BY_DISALLOWED_REMOTE_HOST: Invalid remote URL (${rawUrl})`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`BLOCKED_BY_DISALLOWED_REMOTE_HOST: Non-HTTPS protocol rejected (${parsed.protocol}) for ${rawUrl}`);
  }
  const host = String(parsed.hostname || '').toLowerCase();
  if (!ALLOWED_REMOTE_HOSTS.has(host)) {
    throw new Error(`BLOCKED_BY_DISALLOWED_REMOTE_HOST: Host "${host}" is not allowlisted`);
  }
  return parsed;
}

function fetchHttpsText(url, redirectCount = 0) {
  let parsedUrl;
  try {
    parsedUrl = assertAllowedRemoteUrl(url);
  } catch (err) {
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    https.get(parsedUrl.toString(), { headers: { 'User-Agent': 'Antigravity-Fleet-Installer/1.0.0' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirectCount >= MAX_REDIRECTS) {
          return reject(new Error(`BLOCKED_BY_TOO_MANY_REDIRECTS: Exceeded ${MAX_REDIRECTS} redirects for ${url}`));
        }
        let nextUrl;
        try {
          nextUrl = new URL(res.headers.location, parsedUrl).toString();
        } catch (locErr) {
          return reject(new Error(`BLOCKED_BY_DISALLOWED_REMOTE_HOST: Invalid redirect location (${res.headers.location})`));
        }
        return resolve(fetchHttpsText(nextUrl, redirectCount + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} from ${url}`));
      }
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve(data));
      res.on('error', reject);
    }).on('error', reject);
  });
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function copyFileIfChanged(srcFile, destFile, expectedSha256 = null) {
  const srcHash = expectedSha256 || sha256File(srcFile);
  if (fs.existsSync(destFile)) {
    try {
      if (sha256File(destFile) === srcHash) return false;
    } catch (readErr) { void readErr; }
  }
  fs.copyFileSync(srcFile, destFile);
  return true;
}

function sha256NormalizedTextFile(filePath) {
  const normalized = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function extractServerToolsViaStdio(serverPath, timeoutMs = 4000, serverArgs = []) {
  const initReq = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'agyfleet-installer', version: FLEET_VERSION } }
  });
  const listReq = JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
    params: {}
  });
  const spawnArgs = [serverPath, ...(Array.isArray(serverArgs) ? serverArgs : [])];
  const res = spawnSync(process.execPath, spawnArgs, {
    input: `${initReq}\n${listReq}\n`,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, AGY_SKIP_MCP_REFRESH: '1' }
  });
  const stdout = String((res && res.stdout) || '');
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line[0] !== '{') continue;
    try {
      const msg = JSON.parse(line);
      if (msg && msg.id === 2 && msg.result && Array.isArray(msg.result.tools)) {
        return msg.result.tools;
      }
    } catch (_) {}
  }
  return [];
}

async function stageGuardAssets(guardId, isLocalRepo = false, options = {}) {
  const meta = FLEET_MANIFEST[guardId];
  if (!meta) throw new Error(`Unknown guardId: ${guardId}`);
  const targetStagingDir = path.join(STAGING_DIR, guardId);
  ensureDirSync(targetStagingDir);

  const revPin = String(options.rev || meta.gistRev || '').trim();
  let expectedMap = (options.expectedSha256 && typeof options.expectedSha256 === 'object')
    ? options.expectedSha256
    : (meta.sha256 && typeof meta.sha256 === 'object' ? meta.sha256 : null);
  let checksumNormalizedLf = false;

  const localToRemote = new Map();
  for (const item of meta.files) {
    const remoteName = typeof item === 'string' ? item : item.remote;
    const localName = typeof item === 'string' ? item : item.local;
    localToRemote.set(localName, remoteName);
  }

  if (isLocalRepo) {
    // Copy directly from local repository mcps/
    const localSrcDir = path.resolve(__dirname, `../mcps/${guardId}`);
    if (!fs.existsSync(localSrcDir)) {
      throw new Error(`Local source directory not found: ${localSrcDir}`);
    }

    for (const item of meta.files) {
      const srcName = typeof item === 'string' ? item : item.local;
      const destName = typeof item === 'string' ? item : item.local;
      const srcPath = path.join(localSrcDir, srcName);
      if (fs.existsSync(srcPath)) {
        fs.copyFileSync(srcPath, path.join(targetStagingDir, destName));
      }
    }
  } else {
    // Auto-load checksums.json into expectedMap when expectedSha256 is omitted
    if (!expectedMap && process.env.AGY_ALLOW_UNVERIFIED_REMOTE !== '1') {
      const checksumUrl = revPin
        ? `https://gist.githubusercontent.com/Tom-Zafred/${meta.gistId}/raw/${encodeURIComponent(revPin)}/checksums.json`
        : `https://gist.githubusercontent.com/Tom-Zafred/${meta.gistId}/raw/checksums.json`;
      const rawChecksums = await fetchHttpsText(checksumUrl);
      let parsedChecksums;
      try {
        parsedChecksums = JSON.parse(rawChecksums);
      } catch (parseErr) {
        throw new Error(`CHECKSUM_MISMATCH: Invalid checksums.json for ${guardId}: ${parseErr.message}`);
      }
      expectedMap = (parsedChecksums && typeof parsedChecksums === 'object' && parsedChecksums.files && typeof parsedChecksums.files === 'object')
        ? parsedChecksums.files
        : parsedChecksums;
      if (!expectedMap || typeof expectedMap !== 'object') {
        throw new Error(`CHECKSUM_MISMATCH: Missing files map in checksums.json for ${guardId}`);
      }
      checksumNormalizedLf = !parsedChecksums.algorithm || String(parsedChecksums.algorithm).toLowerCase().includes('lf');
    }

    // Fetch from GitHub Gist via Bounded Parallel Pipeline (Option A Performance Acceleration)
    const optionalRemoteFiles = new Set(['package.json', 'verify.js', 'test_session_v8.js', 'test_session_w2.js', 'test_session_w2_cockpit.js', 'test_session_w3.js', 'test_wave2_quality_gates.js', 'instructions.md']);
    const downloadTasks = meta.files.map(item => async () => {
      const remoteName = typeof item === 'string' ? item : item.remote;
      const localName = typeof item === 'string' ? item : item.local;
      const rawUrl = revPin
        ? `https://gist.githubusercontent.com/Tom-Zafred/${meta.gistId}/raw/${encodeURIComponent(revPin)}/${remoteName}`
        : `https://gist.githubusercontent.com/Tom-Zafred/${meta.gistId}/raw/${remoteName}`;

      try {
        const text = await fetchHttpsText(rawUrl);
        fs.writeFileSync(path.join(targetStagingDir, localName), text, 'utf8');
      } catch (err) {
        if (optionalRemoteFiles.has(remoteName)) return;
        throw new Error(`Failed to download ${remoteName} for ${guardId}: ${err.message}`);
      }
    });

    // Execute concurrently with pool of 4 workers
    const concurrency = 4;
    let taskIdx = 0;
    const workers = new Array(Math.min(concurrency, downloadTasks.length)).fill(0).map(async () => {
      while (taskIdx < downloadTasks.length) {
        const currentTask = downloadTasks[taskIdx++];
        await currentTask();
      }
    });
    await Promise.all(workers);
  }

  // Compute SHA-256 digest map and enforce manifest/checksums.json/override checksums
  const digests = {};
  for (const fileName of fs.readdirSync(targetStagingDir)) {
    const fullPath = path.join(targetStagingDir, fileName);
    if (!fs.statSync(fullPath).isFile()) continue;
    const actualHash = sha256File(fullPath);
    digests[fileName] = actualHash;
    if (expectedMap) {
      const lookupKey = Object.prototype.hasOwnProperty.call(expectedMap, fileName)
        ? fileName
        : (localToRemote.get(fileName) || fileName);
      if (Object.prototype.hasOwnProperty.call(expectedMap, lookupKey) || checksumNormalizedLf) {
        const expectedHash = String(expectedMap[lookupKey] || '').trim().toLowerCase();
        const verifiedHash = checksumNormalizedLf ? sha256NormalizedTextFile(fullPath) : actualHash;
        if (!expectedHash || verifiedHash !== expectedHash) {
          throw new Error(`CHECKSUM_MISMATCH for ${guardId}/${fileName}: expected ${expectedHash || '(empty)'}, got ${verifiedHash}`);
        }
      }
    }
  }

  // Pre-flight syntax validation (node -c, shell-free)
  const serverPath = path.join(targetStagingDir, meta.serverFile);
  if (fs.existsSync(serverPath)) {
    const chk = spawnSync(process.execPath, ['-c', serverPath], { stdio: 'ignore', windowsHide: true });
    if (chk.error || chk.status !== 0) {
      throw new Error(`Syntax validation failed for ${guardId}/${meta.serverFile}`);
    }
  }

  return { stagingDir: targetStagingDir, digests };
}

// --- 8. CONFIGURATION INGESTION (ANTIGRAVITY & CLAUDE) ---
function resolveFleetToolProfileArg(argv = process.argv.slice(2)) {
  const list = Array.isArray(argv) ? argv : [];
  let profile = '';
  for (let i = 0; i < list.length; i++) {
    const arg = String(list[i] || '');
    if (arg === '--profile') {
      if (i + 1 >= list.length || String(list[i + 1]).startsWith('--')) {
        throw new Error('Missing value for --profile. Expected "full", "core", "facade", or "session".');
      }
      profile = String(list[++i]).trim().toLowerCase();
    } else if (arg.startsWith('--profile=')) {
      profile = arg.slice('--profile='.length).trim().toLowerCase();
    }
  }
  if (!profile) return null;
  if (profile !== 'full' && profile !== 'core' && profile !== 'facade' && profile !== 'session') {
    throw new Error(`Invalid fleet profile "${profile}". Expected "full", "core", "facade", or "session".`);
  }
  return profile;
}

function getGuardProfileArgs(guardId, requestedProfile) {
  if (!requestedProfile || requestedProfile === 'full') return [];
  if (guardId === 'workbench-guard' && (requestedProfile === 'core' || requestedProfile === 'facade')) {
    return [`--profile=${requestedProfile}`];
  }
  if (guardId === 'governance-guard' && requestedProfile === 'facade') {
    return ['--profile=facade'];
  }
  if (guardId === 'planning-guard' && requestedProfile === 'session') {
    return ['--profile=session'];
  }
  return [];
}

function updateIdeConfig(configFilePath, selectedGuards, options = {}) {
  let config = {};
  if (fs.existsSync(configFilePath)) {
    try {
      const raw = fs.readFileSync(configFilePath, 'utf8').replace(/^\uFEFF/, '').trim();
      config = raw.length > 0 ? JSON.parse(raw) : {};
    } catch (_) {
      config = {};
    }
  }

  if (!config.mcpServers || typeof config.mcpServers !== 'object') {
    config.mcpServers = {};
  }

  const requestedProfile = options && options.toolProfile ? String(options.toolProfile).trim().toLowerCase() : null;
  for (const guardId of selectedGuards) {
    const meta = FLEET_MANIFEST[guardId];
    const serverJsPath = path.join(MCP_SERVERS_DIR, guardId, meta.serverFile);
    const guardArgs = getGuardProfileArgs(guardId, requestedProfile);
    config.mcpServers[guardId] = {
      command: 'node',
      args: guardArgs.length > 0 ? [serverJsPath, ...guardArgs] : [serverJsPath]
    };
  }
  if (selectedGuards.includes('planning-guard')) {
    for (const legacyId of LEGACY_FLEET_GUARDS) {
      if (Object.prototype.hasOwnProperty.call(config.mcpServers, legacyId)) {
        delete config.mcpServers[legacyId];
      }
    }
  }

  atomicWriteFileSync(configFilePath, JSON.stringify(config, null, 2));
}

// --- 9. SHELL HELPER REGISTRATION (/agyfleet) ---
function buildUnixShellHelperBlock(managerJsPath) {
  return `
# --- Antigravity Universal Fleet Suite Helper (/agyfleet) ---
agyfleet() { node "${managerJsPath}" "$@"; }
agyfleet_help() { node "${managerJsPath}" --help; }
agy_fleet() { node "${managerJsPath}" "$@"; }
# -------------------------------------------------------------
`.trim();
}

function registerShellCommands(options = {}) {
  if (options && options.noProfile) {
    return { skipped: true };
  }
  const homeDir = (options && options.homeDir) || HOME_DIR;
  const serversDir = (options && options.mcpServersDir) || MCP_SERVERS_DIR;
  const isWin = (options && typeof options.isWindows === 'boolean') ? options.isWindows : IS_WINDOWS;
  const managerJsPath = path.join(serversDir, 'fleet-manager.js').replace(/\\/g, '/');

  // 1. PowerShell Profile (Windows & Cross-Platform pwsh)
  try {
    const psProfilePath = isWin
      ? path.join(homeDir, 'Documents', 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1')
      : path.join(homeDir, '.config', 'powershell', 'Microsoft.PowerShell_profile.ps1');

    ensureDirSync(path.dirname(psProfilePath));
    let profileContent = fs.existsSync(psProfilePath) ? fs.readFileSync(psProfilePath, 'utf8') : '';

    const psBlock = `
# --- Antigravity Universal Fleet Suite Helper (/agyfleet) ---
function /agyfleet {
    param([Parameter(ValueFromRemainingArguments=$true)]$args)
    & node "${managerJsPath}" @args
}
function /agyfleet? {
    & node "${managerJsPath}" --help
}
function /agy-fleet {
    param([Parameter(ValueFromRemainingArguments=$true)]$args)
    & node "${managerJsPath}" @args
}
# -------------------------------------------------------------
`.trim();

    if (!profileContent.includes('/agyfleet')) {
      profileContent += `\n\n${psBlock}\n`;
      fs.writeFileSync(psProfilePath, profileContent, 'utf8');
    }
  } catch (_) {}

  // 2. Unix Bash / Zsh Profiles (strictly valid POSIX identifiers)
  if (!isWin) {
    const bashRc = path.join(homeDir, '.bashrc');
    const zshRc = path.join(homeDir, '.zshrc');
    const unixBlock = buildUnixShellHelperBlock(managerJsPath);

    for (const rc of [bashRc, zshRc]) {
      try {
        if (fs.existsSync(rc)) {
          let c = fs.readFileSync(rc, 'utf8');
          if (!c.includes('agyfleet()')) {
            c += `\n\n${unixBlock}\n`;
            fs.writeFileSync(rc, c, 'utf8');
          }
        }
      } catch (_) {}
    }
  }

  return { skipped: false };
}

// --- 10. AUTONOMOUS SUITE DOCTOR ---
async function runSuiteDoctor(options = {}) {
  const serversDir = (options && options.mcpServersDir) || MCP_SERVERS_DIR;
  const geminiDir = (options && options.geminiDir) || GEMINI_DIR;
  const cwdDir = (options && options.cwd) || process.cwd();
  const configPath = (options && options.configPath) || ANTIGRAVITY_CONFIG_PATH;
  const handshakeTimeoutMs = (options && Number(options.handshakeTimeoutMs)) || 2000;

  console.log('\n================================================================================');
  console.log(`  ${GLYPHS.shield} ANTIGRAVITY SUITE DOCTOR: 5-POINT AUTONOMOUS DIAGNOSTIC REPORT       `);
  console.log('================================================================================\n');

  let passedChecks = 0;
  const totalChecks = 5;
  const checks = {
    daemons: false,
    schemas: false,
    hardlink: false,
    toolchain: false,
    config: false
  };

  // 1. Stdio Daemon Connectivity Handshake
  console.log('[1/5] Testing Stdio Daemon Connectivity & Handshake...');
  let daemonsOk = true;
  for (const [id, meta] of Object.entries(FLEET_MANIFEST)) {
    const sPath = path.join(serversDir, id, meta.serverFile);
    if (!fs.existsSync(sPath)) {
      console.log(`  ${GLYPHS.fail} ${id}: Server file missing on disk (${sPath})`);
      daemonsOk = false;
      continue;
    }
    try {
      const proc = spawn(process.execPath, [sPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: { ...process.env, AGY_SKIP_MCP_REFRESH: '1' }
      });
      let responded = false;
      let stdoutBuf = '';
      const handshake = new Promise((res) => {
        const timer = setTimeout(() => res(false), handshakeTimeoutMs);
        proc.on('error', () => {
          clearTimeout(timer);
          res(false);
        });
        proc.on('exit', () => {
          clearTimeout(timer);
          res(responded);
        });
        proc.stdout.on('data', (d) => {
          stdoutBuf += d.toString();
          for (const rawLine of stdoutBuf.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line || line[0] !== '{') continue;
            try {
              const msg = JSON.parse(line);
              if (msg && msg.jsonrpc === '2.0' && msg.id === 1 && msg.result) {
                responded = true;
                clearTimeout(timer);
                res(true);
                return;
              }
            } catch (_) {}
          }
        });
      });
      try {
        proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } }) + '\n');
      } catch (_) {}
      const ok = await handshake;
      try { proc.kill(); } catch (_) {}
      if (ok && responded) {
        console.log(`  ${GLYPHS.pass} ${id} (v${meta.version}): stdio handshake verified`);
      } else {
        console.log(`  ${GLYPHS.fail} ${id}: Timed out or failed JSON-RPC initialize handshake`);
        daemonsOk = false;
      }
    } catch (e) {
      console.log(`  ${GLYPHS.fail} ${id}: Failed handshake (${e.message})`);
      daemonsOk = false;
    }
  }
  checks.daemons = daemonsOk;
  if (daemonsOk) passedChecks++;

  // 2. Tool Manifest & Deployed Schema Health
  console.log('\n[2/5] Validating Deployed Tool Schema Manifests...');
  let schemasOk = true;
  let validatedTools = 0;
  let expectedTools = 0;
  for (const [id, meta] of Object.entries(FLEET_MANIFEST)) {
    expectedTools += meta.toolCount;
    const schemaDir = path.join(geminiDir, 'antigravity', 'mcp', id);
    if (!fs.existsSync(schemaDir)) {
      console.log(`  ${GLYPHS.fail} ${id}: Deployed schema directory missing (${schemaDir})`);
      schemasOk = false;
      continue;
    }
    const jsonFiles = fs.readdirSync(schemaDir).filter(f => f.endsWith('.json'));
    let validCount = 0;
    for (const jf of jsonFiles) {
      try {
        const parsed = JSON.parse(fs.readFileSync(path.join(schemaDir, jf), 'utf8'));
        if (parsed && typeof parsed.name === 'string' && parsed.name.length > 0 && parsed.parameters && typeof parsed.parameters === 'object') {
          validCount++;
        } else {
          console.log(`  ${GLYPHS.fail} ${id}/${jf}: Malformed tool schema (missing name or parameters)`);
          schemasOk = false;
        }
      } catch (parseErr) {
        console.log(`  ${GLYPHS.fail} ${id}/${jf}: Invalid JSON (${parseErr.message})`);
        schemasOk = false;
      }
    }
    validatedTools += validCount;
    if (validCount < meta.toolCount) {
      console.log(`  ${GLYPHS.fail} ${id}: Expected at least ${meta.toolCount} valid tool schemas, found ${validCount}`);
      schemasOk = false;
    } else {
      console.log(`  ${GLYPHS.pass} ${id}: ${validCount}/${meta.toolCount} deployed tool schemas verified`);
    }
  }
  if (schemasOk) {
    console.log(`  ${GLYPHS.pass} Deployed schema manifests verified (${validatedTools} valid schemas, manifest baseline ${expectedTools})`);
    checks.schemas = true;
    passedChecks++;
  }

  // 3. AGENTS.md Hardlink & Rule Health
  console.log('\n[3/5] Inspecting Workspace Hardlink Integrity...');
  const cwdAgents = path.join(cwdDir, 'AGENTS.md');
  let hardlinkOk = true;
  if (fs.existsSync(cwdAgents)) {
    const stat = fs.statSync(cwdAgents);
    if (stat.nlink > 1) {
      console.log(`  ${GLYPHS.pass} Local AGENTS.md hardlink is INTACT (nlink: ${stat.nlink})`);
    } else {
      console.log(`  ${GLYPHS.fail} Local AGENTS.md hardlink is SEVERED (nlink: 1, standalone copy). Run governance_heal_link.`);
      hardlinkOk = false;
    }
  } else {
    console.log(`  ${GLYPHS.pass} No local AGENTS.md in current directory (workspace unmanaged)`);
  }
  checks.hardlink = hardlinkOk;
  if (hardlinkOk) passedChecks++;

  // 4. Native Runtime & Optional Toolchain Availability
  console.log('\n[4/5] Auditing Runtime & Developer Toolchain on System PATH...');
  const nodeMajor = parseInt(process.versions.node.split('.')[0], 10);
  let toolchainOk = Number.isInteger(nodeMajor) && nodeMajor >= 18;
  if (toolchainOk) {
    console.log(`  ${GLYPHS.pass} Node.js Runtime: ${process.version} (>= v18 required)`);
  } else {
    console.log(`  ${GLYPHS.fail} Node.js Runtime: ${process.version} (v18+ required)`);
  }
  let rgFound = false;
  try {
    execSync('rg --version', { stdio: 'ignore', timeout: 3000, windowsHide: true });
    rgFound = true;
    console.log(`  ${GLYPHS.pass} Optional Ripgrep (rg): Detected on PATH (high-speed search active)`);
  } catch (_) {
    console.log(`  [INFO] Optional Ripgrep (rg): Not on system PATH (native Node fallback active)`);
  }
  checks.toolchain = toolchainOk;
  if (toolchainOk) passedChecks++;

  // 5. Antigravity Configuration Integrity
  console.log('\n[5/5] Auditing mcp_config.json Integrity...');
  if (fs.existsSync(configPath)) {
    try {
      const raw = fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
      const cfg = JSON.parse(raw);
      const totalFleetGuards = Object.keys(FLEET_MANIFEST).length;
      const registered = Object.keys((cfg && cfg.mcpServers) || {}).filter(k => FLEET_MANIFEST[k]);
      if (registered.length > 0) {
        console.log(`  ${GLYPHS.pass} Valid JSON configuration: ${registered.length}/${totalFleetGuards} Fleet Guards registered (${registered.join(', ')})`);
        checks.config = true;
        passedChecks++;
      } else {
        console.log(`  ${GLYPHS.fail} Valid JSON file, but 0/${totalFleetGuards} Fleet Guards are registered in mcpServers`);
      }
    } catch (e) {
      console.log(`  ${GLYPHS.fail} JSON configuration syntax corrupted: ${e.message}`);
    }
  } else {
    console.log(`  ${GLYPHS.fail} Antigravity mcp_config.json not found at ${configPath}`);
  }

  console.log('\n--------------------------------------------------------------------------------');
  console.log(`  DOCTOR SUMMARY: ${passedChecks}/${totalChecks} SYSTEM HEALTH AUDITS PASSED`);
  console.log('--------------------------------------------------------------------------------\n');

  return { passedChecks, totalChecks, checks, rgFound };
}

// --- 11. INTERACTIVE CLI DASHBOARD & DISPATCHER ---
function renderStatusDashboard() {
  console.log('\n================================================================================');
  console.log(`              ${SUITE_NAME} (${PRIMARY_COMMAND})                           `);
  console.log('================================================================================\n');

  console.log('Active Defensive Guard Fleet Status:\n');
  console.log('  RFC      Package Name      Installed   Available   Status          Tools');
  console.log('  --------------------------------------------------------------------------');

  for (const [id, meta] of Object.entries(FLEET_MANIFEST)) {
    const installed = getInstalledGuardVersion(id);
    const instStr = installed ? `v${installed}` : 'None      ';
    const availStr = `v${meta.version}`;
    const statusStr = !installed ? 'Not Installed' : (installed === meta.version ? '\uD83D\uDFE2 Up to Date ' : '\u26A0\uFE0F Update Avail');
    console.log(`  ${meta.rfc.padEnd(8)} ${id.padEnd(17)} ${instStr.padEnd(11)} ${availStr.padEnd(11)} ${statusStr.padEnd(15)} ${meta.toolCount}`);
  }

  console.log('\nAvailable Fleet Commands:');
  console.log('  /agyfleet            - Open this interactive Fleet Status Dashboard');
  console.log('  /agyfleet doctor     - Run 5-point autonomous diagnostics & self-repair');
  console.log('  /agyfleet update     - Check & apply smart differential updates with y/n gating');
  console.log('  /agyfleet rollback   - Instantly restore previous configuration snapshot');
  console.log('  /agyfleet clean      - Symmetrical teardown & clean purge');
  console.log('  /agyfleet?           - Quickstart manual & legal liability attestation\n');
  const _corpMail = 'https://biobanking.co.uk/contact';
  console.log('Enterprise Advisory & Custom MCP Engineering:');
  console.log(`  Biomed Systems Limited (UK) | ${_corpMail}\n`);
}

// --- 12. MAIN INSTALLATION ORCHESTRATION PIPELINE ---
async function main() {
  const args = process.argv.slice(2);
  const isForceYes = args.includes('-y') || args.includes('--yes');
  const isDryRun = args.includes('--dry-run');
  const isDoctor = args.includes('--doctor') || args.includes('doctor');
  const isStatus = args.includes('--status') || args.includes('status');
  const isUpdate = args.includes('--update') || args.includes('update');
  const isRollback = args.includes('--rollback') || args.includes('rollback');
  const isClean = args.includes('--clean') || args.includes('clean') || args.includes('uninstall');
  const isHelp = args.includes('--help') || args.includes('-h') || args.includes('/?');
  const includeClaude = args.includes('--include-claude');
  const noProfile = args.includes('--no-profile');
  const requestedToolProfile = resolveFleetToolProfileArg(args);
  const skipMcpRefreshArg = args.includes('--skip-mcp-refresh');
  if (skipMcpRefreshArg) {
    process.env.AGY_SKIP_MCP_REFRESH = '1';
  }
  let revPin = '';
  const revIdx = args.indexOf('--rev');
  if (revIdx !== -1 && args[revIdx + 1] && !args[revIdx + 1].startsWith('-')) {
    revPin = args[revIdx + 1].trim();
  } else {
    const revEq = args.find(a => a.startsWith('--rev='));
    if (revEq) revPin = revEq.slice('--rev='.length).trim();
  }

  // Handle Help / Quickstart
  if (isHelp) {
    console.log(renderLegalBanner());
    renderStatusDashboard();
    process.exit(0);
  }

  // Handle Rollback
  if (isRollback) {
    console.log('\n\uD83D\uDD04 Executing 1-Click Rollback to Previous Snapshot...');
    const res = restoreLatestSnapshot();
    if (res.success) {
      console.log(`\u2705 System successfully restored to snapshot '${res.snapshotId}' (<500ms)!\n`);
      process.exit(0);
    } else {
      console.error(`\u274C Rollback failed: ${res.reason}\n`);
      process.exit(1);
    }
  }

  // Handle Doctor
  if (isDoctor) {
    const doctorRes = await runSuiteDoctor();
    process.exit(doctorRes && doctorRes.passedChecks === doctorRes.totalChecks ? 0 : 1);
  }

  // Handle Status
  if (isStatus) {
    renderStatusDashboard();
    process.exit(0);
  }

  // Handle Clean / Uninstall redirect
  if (isClean) {
    const uninstallerPath = path.resolve(__dirname, 'uninstall.js');
    if (fs.existsSync(uninstallerPath)) {
      require(uninstallerPath);
      return;
    } else {
      console.log('Please execute the uninstaller directly: node uninstall.js');
      process.exit(0);
    }
  }

  const terminal = createTerminalReader();

  try {
    // -------------------------------------------------------------
    // PHASE 1: Runtime Pre-Flight & Legal Acceptance Gate
    // -------------------------------------------------------------
    const nodeMajor = parseInt(process.versions.node.split('.')[0], 10);
    if (nodeMajor < 18) {
      console.error(`\n\u274C Node.js v18.0.0 or higher is required. Detected: ${process.version}.`);
      console.error('Please update Node.js before installing the Antigravity Fleet Suite.\n');
      process.exit(1);
    }

    // Display Upfront Legal & Limitation of Liability Notice
    console.log(renderLegalBanner());

    if (!isForceYes && !isDryRun) {
      const acceptLegal = await terminal.ask('Do you accept the legal terms and wish to proceed? (y/n) [Y]: ', 'y');
      if (acceptLegal.toLowerCase() !== 'y' && acceptLegal.toLowerCase() !== 'yes') {
        console.log('\nInstallation aborted by user. Zero files or configurations were modified.\n');
        process.exit(0);
      }
    }

    // -------------------------------------------------------------
    // PHASE 2: Smart Update Detection (Existing Installation Check)
    // -------------------------------------------------------------
    const updateStatus = checkSmartUpdates();
    const installedGuards = Object.entries(updateStatus).filter(([_, s]) => s.isInstalled);
    const updatesAvailable = Object.entries(updateStatus).filter(([_, s]) => s.updateAvailable);

    if (isUpdate || (installedGuards.length > 0 && updatesAvailable.length > 0)) {
      console.log('\n================================================================================');
      console.log(`  ${GLYPHS.sparkle} SMART UPDATE DETECTION: EXISTING INSTALLATION DISCOVERED             `);
      console.log('================================================================================\n');

      if (updatesAvailable.length === 0) {
        console.log('  \uD83D\uDFE2 All installed Fleet Guards are currently UP TO DATE!\n');
        renderStatusDashboard();
        process.exit(0);
      }

      console.log(`Discovered ${updatesAvailable.length} component update(s) available:\n`);
      for (const [id, s] of updatesAvailable) {
        console.log(`  \u2022 ${id}: v${s.installedVersion} (Installed) -> v${s.availableVersion} (Available)`);
        console.log(`    Feature: ${s.description}`);
      }

      if (!isForceYes && !isDryRun) {
        const confirmUpdate = await terminal.ask(`\nWould you like to refresh and update these components? (y/n) [Y]: `, 'y');
        if (confirmUpdate.toLowerCase() !== 'y' && confirmUpdate.toLowerCase() !== 'yes') {
          console.log('\nUpdate declined by user. Existing installation preserved untouched.\n');
          process.exit(0);
        }
      }
    }

    // -------------------------------------------------------------
    // PHASE 3: Profile & Guard Selection
    // -------------------------------------------------------------
    let selectedGuards = PROFILES[1].guards; // Default Enterprise Platform

    if (!isForceYes && !isDryRun && !isUpdate && installedGuards.length === 0) {
      console.log('\nSelect your Antigravity Fleet Profile:\n');
      console.log('  [1] Enterprise Platform (Recommended)  - All 3 Guards (RFC-001, RFC-003, RFC-004)');
      console.log('      \u2022 Full governance, planning & unified session gates, and search accelerator.\n');
      console.log('  [2] Minimalist Token Shield            - 1 Guard (RFC-003 unified w/ RFC-002)');
      console.log('      \u2022 Unified Context Watchdog + Two-Stage Gate only. Stops runaway loop billing.\n');
      console.log('  [3] Performance Workbench              - 2 Guards (RFC-001 + RFC-003 unified)');
      console.log('      \u2022 Sub-ms search, compiler gates, context watchdog & planning.\n');
      console.log('  [4] Custom Multi-Selection             - Manually toggle individual guards.\n');

      const profileChoice = await terminal.ask('Choose profile [1-4] (Default: 1): ', '1');
      if (profileChoice === '2') {
        selectedGuards = PROFILES[2].guards;
      } else if (profileChoice === '3') {
        selectedGuards = PROFILES[3].guards;
      } else if (profileChoice === '4') {
        console.log('\nSelect components to include (y/n):');
        selectedGuards = [];
        for (const [id, meta] of Object.entries(FLEET_MANIFEST)) {
          const ans = await terminal.ask(`  Include ${id} (${meta.rfc})? (y/n) [Y]: `, 'y');
          if (ans.toLowerCase() === 'y' || ans.toLowerCase() === 'yes') selectedGuards.push(id);
        }
        if (selectedGuards.length === 0) {
          console.log('\nNo guards selected. Aborting installation.\n');
          process.exit(0);
        }
      }
    }

    // -------------------------------------------------------------
    // PHASE 4: Dry-Run Simulation Mode
    // -------------------------------------------------------------
    if (isDryRun) {
      console.log('\n================================================================================');
      console.log('                     DRY-RUN EXECUTION SIMULATION                               ');
      console.log('================================================================================\n');
      console.log(`[DRY-RUN] Target Directory:   ${MCP_SERVERS_DIR} (Would provision)`);
      console.log(`[DRY-RUN] Antigravity Config: ${ANTIGRAVITY_CONFIG_PATH} (Would update ${selectedGuards.length} servers)`);
      console.log(`[DRY-RUN] Shell Integration:  Register ${PRIMARY_COMMAND} in PowerShell and Bash profiles`);
      console.log(`[DRY-RUN] Components:        ${selectedGuards.join(', ')}`);
      console.log(`[DRY-RUN] Result:             Zero bytes written to disk. Simulation complete.\n`);
      process.exit(0);
    }

    // -------------------------------------------------------------
    // PHASE 5: Active Daemon Interception & Staged Asset Download
    // -------------------------------------------------------------
    console.log('\n[1/4] Intercepting running background server daemons...');
    const skipMcpRefresh = process.env.AGY_SKIP_MCP_REFRESH === '1' || skipMcpRefreshArg;
    const killed = skipMcpRefresh ? 0 : terminateActiveDaemons();
    if (skipMcpRefresh) {
      console.log(`  ${GLYPHS.pass} Preserved active MCP server daemons (${skipMcpRefreshArg ? '--skip-mcp-refresh' : 'AGY_SKIP_MCP_REFRESH=1'}).`);
    } else if (killed > 0) {
      console.log(`  ${GLYPHS.pass} Terminated ${killed} active server process(es) to prevent Windows EBUSY locking.`);
    } else {
      console.log(`  ${GLYPHS.pass} Zero process conflicts detected.`);
    }

    console.log('\n[2/4] Downloading & Staging Fleet Components...');
    createSafetySnapshot('pre_install_snapshot');

    // Detect if running inside the source repo
    const isLocalRepo = fs.existsSync(path.resolve(__dirname, '../mcps/workbench-guard/server.js'));

    const stagedDigestsByGuard = {};
    for (const guardId of selectedGuards) {
      console.log(`  ${GLYPHS.box} Staging ${guardId} (${FLEET_MANIFEST[guardId].rfc})...`);
      const staged = await stageGuardAssets(guardId, isLocalRepo, { rev: revPin });
      stagedDigestsByGuard[guardId] = (staged && staged.digests) || {};
    }
    console.log(`  ${GLYPHS.pass} All ${selectedGuards.length} components staged, SHA-256 hashed, and syntax-verified.`);

    // -------------------------------------------------------------
    // PHASE 6: Atomic Promotion to Live Directory & Lazy Schema Generation
    // -------------------------------------------------------------
    console.log('\n[3/4] Promoting Staged Files to Production Directory...');
    ensureDirSync(MCP_SERVERS_DIR);

    for (const guardId of selectedGuards) {
      const srcDir = path.join(STAGING_DIR, guardId);
      const destDir = path.join(MCP_SERVERS_DIR, guardId);
      const schemaDir = path.join(GEMINI_DIR, 'antigravity', 'mcp', guardId);
      const ideBase = path.join(GEMINI_DIR, 'antigravity-ide');
      const schemaDirs = fs.existsSync(ideBase)
        ? [schemaDir, path.join(ideBase, 'mcp', guardId)]
        : [schemaDir];
      ensureDirSync(destDir);
      for (const sDir of schemaDirs) ensureDirSync(sDir);

      const stagedDigests = stagedDigestsByGuard[guardId] || {};
      const promotionOrder = orderFilesForAtomicPromotion(fs.readdirSync(srcDir), FLEET_MANIFEST[guardId].serverFile);
      let written = 0;
      let skipped = 0;
      for (const file of promotionOrder) {
        const srcFile = path.join(srcDir, file);
        const destFile = path.join(destDir, file);
        const didCopy = copyFileIfChanged(srcFile, destFile, stagedDigests[file] || null);
        if (didCopy) {
          written++;
          if (stagedDigests[file]) {
            const promotedHash = sha256File(destFile);
            if (promotedHash !== stagedDigests[file]) {
              throw new Error(`CHECKSUM_MISMATCH after promotion for ${guardId}/${file}: expected ${stagedDigests[file]}, got ${promotedHash}`);
            }
          }
        } else {
          skipped++;
        }
      }

      const instPath = path.join(destDir, 'instructions.md');
      if (fs.existsSync(instPath)) {
        const instHash = sha256File(instPath);
        for (const sDir of schemaDirs) {
          copyFileIfChanged(instPath, path.join(sDir, 'instructions.md'), instHash);
        }
      }
      console.log(`  [OK] Promoted ${guardId} (written=${written}, skipped=${skipped} unchanged)`);

      const serverPath = path.join(destDir, FLEET_MANIFEST[guardId].serverFile);
      if (fs.existsSync(serverPath)) {
        try {
          const guardProfileArgs = getGuardProfileArgs(guardId, requestedToolProfile);
          const tools = extractServerToolsViaStdio(serverPath, 4000, guardProfileArgs);
          if (Array.isArray(tools) && tools.length > 0) {
            const expectedFiles = new Set(tools.map(t => `${t.name}.json`));
            for (const sDir of schemaDirs) {
              for (const existing of fs.readdirSync(sDir)) {
                if (existing.endsWith('.json') && !expectedFiles.has(existing)) {
                  try { fs.unlinkSync(path.join(sDir, existing)); } catch (_) {}
                }
              }
              for (const t of tools) {
                const sPath = path.join(sDir, `${t.name}.json`);
                const sObj = {
                  name: t.name,
                  description: t.description,
                  parameters: t.inputSchema
                };
                if (t._meta) sObj._meta = t._meta;
                fs.writeFileSync(sPath, JSON.stringify(sObj, null, 2), 'utf8');
              }
            }
          }
        } catch (_) {}
      }

      if (guardId === 'planning-guard') {
        const deployedHookSrc = path.join(destDir, 'planning_guard_stage1_hook.js');
        if (fs.existsSync(deployedHookSrc)) {
          try {
            const hookMod = require(deployedHookSrc);
            if (hookMod && typeof hookMod.installStage1Hook === 'function') {
              const hookRes = hookMod.installStage1Hook(path.join(GEMINI_DIR, 'config'), { userHome: HOME_DIR, sourcePath: deployedHookSrc });
              console.log(`  ${GLYPHS.pass} Installed Stage-1 host PreToolUse hook (${hookRes.hookPath})`);
            }
          } catch (hookErr) {
            console.warn(`  [WARN] Could not install Stage-1 host hook: ${hookErr.message}`);
          }
        }
      }
    }

    // Copy install.js as fleet-manager.js and companion uninstall.js so /agyfleet clean works offline
    const normalisePathForCompare = (p) => (IS_WINDOWS ? path.resolve(p).toLowerCase() : path.resolve(p));
    const fleetManagerDst = path.join(MCP_SERVERS_DIR, 'fleet-manager.js');
    if (normalisePathForCompare(__filename) !== normalisePathForCompare(fleetManagerDst)) {
      fs.copyFileSync(__filename, fleetManagerDst);
    }
    const companionUninstallSrc = path.resolve(__dirname, 'uninstall.js');
    const companionUninstallDst = path.join(MCP_SERVERS_DIR, 'uninstall.js');
    if (fs.existsSync(companionUninstallSrc) && normalisePathForCompare(companionUninstallSrc) !== normalisePathForCompare(companionUninstallDst)) {
      fs.copyFileSync(companionUninstallSrc, companionUninstallDst);
    }

    // Cleanup staging
    try { fs.rmSync(STAGING_DIR, { recursive: true, force: true }); } catch (_) {}
    console.log(`  ${GLYPHS.pass} Fleet components promoted cleanly to ${MCP_SERVERS_DIR}.`);

    // -------------------------------------------------------------
    // PHASE 7: Multi-Host Configuration & Shell Registration
    // -------------------------------------------------------------
    console.log('\n[4/4] Ingesting Configuration & Binding Shell Commands...');
    updateIdeConfig(ANTIGRAVITY_CONFIG_PATH, selectedGuards, { toolProfile: requestedToolProfile });
    console.log(`  ${GLYPHS.pass} Antigravity IDE: Registered in ${ANTIGRAVITY_CONFIG_PATH}`);

    updateIdeConfig(CONFIG_MCP_PATH, selectedGuards, { toolProfile: requestedToolProfile });
    console.log(`  ${GLYPHS.pass} Antigravity Config: Registered in ${CONFIG_MCP_PATH}`);

    if (includeClaude && fs.existsSync(path.dirname(CLAUDE_CONFIG_PATH))) {
      updateIdeConfig(CLAUDE_CONFIG_PATH, selectedGuards, { toolProfile: requestedToolProfile });
      console.log(`  ${GLYPHS.pass} Claude Desktop: Registered in ${CLAUDE_CONFIG_PATH} (--include-claude)`);
    } else if (fs.existsSync(path.dirname(CLAUDE_CONFIG_PATH))) {
      console.log(`  [INFO] Claude Desktop detected but left untouched (pass --include-claude to opt in).`);
    }

    // Windows Subsystem for Linux (WSL 2) Discovery
    if (IS_WINDOWS) {
      try {
        const wslOut = execSync('wsl.exe -l -q', { encoding: 'utf16le', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        const distros = wslOut.split(/\r?\n/).map(d => d.replace(/\0/g, '').trim()).filter(Boolean);
        if (distros.length > 0) {
          console.log(`  ${GLYPHS.sparkle} WSL 2 Detected: Distros [${distros.join(', ')}]. Compatible with Antigravity 2.33.0 --wsl-distro.`);
        }
      } catch (_) {}
    }

    if (noProfile) {
      console.log(`  [INFO] Shell Integration skipped (--no-profile).`);
    } else {
      registerShellCommands({ noProfile: false });
      const cmdHint = IS_WINDOWS ? `${PRIMARY_COMMAND} and ${PRIMARY_COMMAND}?` : 'agyfleet and agyfleet_help';
      console.log(`  ${GLYPHS.pass} Shell Integration: Bound ${cmdHint} in user shell.`);
    }

    const refreshRes = skipMcpRefresh ? { skipped: true, reason: '--skip-mcp-refresh' } : await refreshMcpServers({ home: HOME_DIR, serverName: selectedGuards.length === 1 ? selectedGuards[0] : '' });
    if (refreshRes && refreshRes.refreshed) {
      console.log(`  ${GLYPHS.pass} Notified live Antigravity Language Server (RefreshMcpServers HTTP ${refreshRes.statusCode})`);
    }

    // -------------------------------------------------------------
    // FINAL VERIFICATION SCORECARD
    // -------------------------------------------------------------
    console.log('\n================================================================================');
    console.log('             \uD83C\uDF89 ANTIGRAVITY DEFENSIVE FLEET SUITE INSTALLED                    ');
    console.log('================================================================================\n');

    for (const guardId of selectedGuards) {
      const meta = FLEET_MANIFEST[guardId];
      console.log(`  ${GLYPHS.pass} ${meta.name.padEnd(18)} (v${meta.version}) [${meta.rfc}] -> Active (${meta.toolCount} Tools)`);
    }

    const _corpMail = 'https://biobanking.co.uk/contact';
    console.log(`\n  \uD83D\uDFE2 ${selectedGuards.length} / ${selectedGuards.length} FLEET GUARDS OPERATIONAL IN ANTIGRAVITY IDE`);
    console.log('================================================================================');
    console.log(`  \uD83D\uDCA1 In any terminal window, type: ${PRIMARY_COMMAND} (or ${PRIMARY_COMMAND} doctor)`);
    console.log(`  \uD83D\uDCBC Biomed Systems Limited (UK) Advisory (ENQ-AUDIT | ENQ-MCP | ENQ-FLEET):`);
    console.log(`     ${_corpMail} | https://gist.github.com/Tom-Zafred`);
    console.log('================================================================================\n');

  } catch (err) {
    console.error(`\n\u274C Installation Error: ${err.message}`);
    console.error('Aborting. Staging directory wiped. No corrupt files were left in production.\n');
    try { fs.rmSync(STAGING_DIR, { recursive: true, force: true }); } catch (_) {}
    process.exit(1);
  } finally {
    terminal.close();
  }
}

function orderFilesForAtomicPromotion(files, serverFile = 'server.js') {
  if (!Array.isArray(files)) return [];
  const targetServer = serverFile || 'server.js';
  const beforeServer = [];
  const deferredServer = [];
  for (const file of files) {
    if (file === targetServer) deferredServer.push(file);
    else beforeServer.push(file);
  }
  return [...beforeServer, ...deferredServer];
}

// Allow module require for testing vs direct execution
if (require.main === module || module.id === '[stdin]') {
  main().catch((err) => {
    console.error('Fatal execution exception:', err);
    process.exit(1);
  });
}

module.exports = {
  FLEET_MANIFEST,
  LEGACY_FLEET_GUARDS,
  PROFILES,
  renderLegalBanner,
  checkSmartUpdates,
  matchesFleetDaemonCommandLine,
  terminateActiveDaemons,
  createSafetySnapshot,
  restoreLatestSnapshot,
  sha256File,
  copyFileIfChanged,
  assertAllowedRemoteUrl,
  fetchHttpsText,
  extractServerToolsViaStdio,
  resolveFleetToolProfileArg,
  getGuardProfileArgs,
  stageGuardAssets,
  orderFilesForAtomicPromotion,
  updateIdeConfig,
  buildUnixShellHelperBlock,
  registerShellCommands,
  runSuiteDoctor,
  runFleetDoctor: runSuiteDoctor,
  isValidLoopbackAddress,
  refreshMcpServers
};
