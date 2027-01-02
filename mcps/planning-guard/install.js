#!/usr/bin/env node
/**
 * Hardened Turnkey Bootstrapper & Self-Installer for planning-guard
 * Can be executed via:
 *   curl -fsSL https://gist.githubusercontent.com/Tom-Zafred/8b9baeb32cb2451c2c4d115a4e49ae8e/raw/install.js | node
 * Or locally:
 *   node install.js [-y]
 *
 * Protocol: Pure Node.js (Zero external npm dependencies)
 * Standard: Lege Artis Interactive Confirmation Gate (British English en-GB)
 * Author: @Tom-Zafred
 */

const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const readline = require('node:readline');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const SERVER_NAME = 'planning-guard';
const FRIENDLY_NAME = 'Planning Guard';
const GIST_BASE = 'https://gist.githubusercontent.com/Tom-Zafred/8b9baeb32cb2451c2c4d115a4e49ae8e/raw';
const CORP_MAIL = 'https://biobanking.co.uk/contact';
let cachedInstallRuntime = null;
let remoteChecksumsPromise = null;

function loadInstallRuntime(mcpServerDir, forceReload = false) {
  if (forceReload) cachedInstallRuntime = null;
  if (cachedInstallRuntime) return cachedInstallRuntime;
  const deployedCand = mcpServerDir ? path.join(mcpServerDir, 'pg_install_runtime.js') : '';
  const localCand = path.join(__dirname, 'pg_install_runtime.js');
  const candidates = (forceReload ? [deployedCand, localCand] : [localCand, deployedCand]).filter(Boolean);
  for (const cand of candidates) {
    if (!fs.existsSync(cand)) continue;
    if (forceReload) {
      try { delete require.cache[require.resolve(cand)]; } catch (evictErr) { void evictErr; }
    }
    cachedInstallRuntime = require(cand);
    return cachedInstallRuntime;
  }
  throw new Error('pg_install_runtime.js not found locally or in deployed server directory.');
}

function isValidLoopbackAddress(lsAddress) { return loadInstallRuntime().isValidLoopbackAddress(lsAddress); }
function refreshMcpServers(options = {}) { return loadInstallRuntime().refreshMcpServers({ serverName: SERVER_NAME, ...options }); }
function terminateUnixPidGracefully(pidNum) { return loadInstallRuntime().terminateUnixPidGracefully(pidNum); }

const initArgs = process.argv.slice(2);
if (initArgs.includes('--uninstall') || initArgs.includes('-u')) {
  const uninstallerPath = path.join(__dirname, 'uninstall.js');
  if (fs.existsSync(uninstallerPath)) {
    require(uninstallerPath);
    process.exit(0);
  }
}

function askConfirmation(question, defaultYes = false) {
  return new Promise((resolve) => {
    let input = process.stdin;
    let cleanup = () => {};
    if (!process.stdin.isTTY) {
      if (process.env.AGY_FORCE_CONIN !== '1') return resolve(false);
      try {
        const ttyPath = process.platform === 'win32' ? '\\\\.\\CONIN$' : '/dev/tty';
        const fd = fs.openSync(ttyPath, 'r');
        input = new fs.ReadStream(null, { fd });
        cleanup = () => { try { fs.closeSync(fd); } catch (closeErr) { void closeErr; } };
      } catch (ttyErr) { void ttyErr; return resolve(false); }
    }
    const rl = readline.createInterface({ input, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close(); cleanup();
      const trimmed = (answer || '').trim().toLowerCase();
      resolve(!trimmed ? defaultYes : (trimmed === 'y' || trimmed === 'yes'));
    });
  });
}

function fetchRemote(url) {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return fetchRemote(res.headers.location).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode} fetching ${url}`));
      let body = '';
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve(body));
    }).on('error', reject);
  });
}

function sha256NormalizedText(text) {
  return crypto.createHash('sha256').update(String(text).replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

function writeFileIfChanged(destPath, content) {
  const nextBuf = Buffer.from(String(content), 'utf8');
  if (fs.existsSync(destPath)) {
    try {
      const curBuf = fs.readFileSync(destPath);
      if (curBuf.length === nextBuf.length) {
        const nextHash = crypto.createHash('sha256').update(nextBuf).digest('hex');
        const curHash = crypto.createHash('sha256').update(curBuf).digest('hex');
        if (curHash === nextHash) return false;
      }
    } catch (readErr) { void readErr; }
  }
  fs.writeFileSync(destPath, nextBuf);
  return true;
}

async function writeFileIfChangedAsync(destPath, content) {
  const nextBuf = Buffer.from(String(content), 'utf8');
  try {
    const curBuf = await fs.promises.readFile(destPath);
    if (curBuf.length === nextBuf.length) {
      const nextHash = crypto.createHash('sha256').update(nextBuf).digest('hex');
      const curHash = crypto.createHash('sha256').update(curBuf).digest('hex');
      if (curHash === nextHash) return false;
    }
  } catch (readErr) { void readErr; }
  await fs.promises.writeFile(destPath, nextBuf);
  return true;
}

async function getFileContentAsync(fileName, candidateLocalPaths) {
  for (const loc of candidateLocalPaths) {
    try {
      return await fs.promises.readFile(loc, 'utf8');
    } catch (readErr) {
      if (readErr && readErr.code !== 'ENOENT') throw readErr;
    }
  }
  return getFileContent(fileName, []);
}

function verifyRemoteChecksum(fileName, content, checksumsMap) {
  const files = (checksumsMap && typeof checksumsMap === 'object' && checksumsMap.files && typeof checksumsMap.files === 'object')
    ? checksumsMap.files : checksumsMap;
  if (!files || typeof files !== 'object' || typeof files[fileName] !== 'string' || !/^[0-9a-f]{64}$/i.test(files[fileName])) {
    throw new Error(`CHECKSUM_MISMATCH: missing or invalid SHA-256 entry for ${fileName}`);
  }
  const expected = files[fileName].toLowerCase();
  const actual = sha256NormalizedText(content);
  if (actual !== expected) {
    throw new Error(`CHECKSUM_MISMATCH: SHA-256 mismatch for ${fileName} (expected ${expected}, got ${actual})`);
  }
  return true;
}

async function loadRemoteChecksums() {
  if (!remoteChecksumsPromise) {
    remoteChecksumsPromise = fetchRemote(`${GIST_BASE}/checksums.json?t=${Date.now()}`)
      .then((raw) => {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') throw new Error('Invalid checksums.json payload');
        return parsed;
      })
      .catch((err) => {
        remoteChecksumsPromise = null;
        throw new Error(`CHECKSUM_MISMATCH: failed to load checksums.json (${err.message})`);
      });
  }
  return remoteChecksumsPromise;
}

async function getFileContent(fileName, candidateLocalPaths) {
  for (const loc of candidateLocalPaths) {
    if (fs.existsSync(loc)) return fs.readFileSync(loc, 'utf8');
  }
  console.log(`  Downloading ${fileName} from GitHub Gist...`);
  const content = await fetchRemote(`${GIST_BASE}/${fileName}?t=${Date.now()}`);
  if (process.env.AGY_ALLOW_UNVERIFIED_REMOTE !== '1') {
    verifyRemoteChecksum(fileName, content, await loadRemoteChecksums());
  }
  return content;
}

async function ensureInstallRuntime(mcpServerDir, localCandidates) {
  try {
    return loadInstallRuntime(mcpServerDir);
  } catch (loadErr) {
    void loadErr;
    const migText = await getFileContent('pg_install_v7_migrate.js', localCandidates.map((d) => path.join(d, 'pg_install_v7_migrate.js')));
    fs.writeFileSync(path.join(mcpServerDir, 'pg_install_v7_migrate.js'), migText, 'utf8');
    const rtText = await getFileContent('pg_install_runtime.js', localCandidates.map((d) => path.join(d, 'pg_install_runtime.js')));
    fs.writeFileSync(path.join(mcpServerDir, 'pg_install_runtime.js'), rtText, 'utf8');
    return loadInstallRuntime(mcpServerDir);
  }
}

async function promptLicenceConfirmation() {
  console.log([
    '================================================================',
    '           LEGAL NOTICE & WARRANTY DISCLAIMER',
    '================================================================',
    'Author: Tom Zafred | Research Sponsor: Biomed Systems Limited (UK)',
    'Licence: MIT Open-Source Licence (OSI-Standard)', '',
    'This software is provided "as is", without warranty of any kind,',
    'express or implied. In no event shall the author or Biomed Systems',
    'Limited be liable for any claim, damages, or operational liability',
    'arising from the use or distribution of this software.', '',
    'Commercial Engineering & Enterprise Advisory (Biomed Systems Limited):',
    `Packages (ENQ-AUDIT | ENQ-MCP | ENQ-FLEET) -> ${CORP_MAIL}`,
    'Portfolio: https://gist.github.com/Tom-Zafred', '',
    'By proceeding, you acknowledge and agree to these licence terms.',
    '================================================================\n'
  ].join('\n'));
  return askConfirmation(
    `This operation will:\n` +
    `  1. Provision ${FRIENDLY_NAME} directory in ~/.gemini/mcp-servers/${SERVER_NAME}.\n` +
    '  2. Deploy two-stage discussion/execution state machine and uninstaller.\n' +
    '  3. Purge legacy state.json (SQLite plans.db v8 is canonical) and deploy invariants.\n' +
    `  4. Introspect 9 full / 3 session tool schemas in ~/.gemini/antigravity/mcp/${SERVER_NAME}.\n` +
    `  5. Register ${SERVER_NAME} in ~/.gemini/antigravity/mcp_config.json.\n` +
    '  6. Execute autonomous post-install verification harness (verify.js).\n\n' +
    'Do you accept the licence terms and wish to proceed with installation? [y/N]: ',
    false
  );
}

async function deployRuntimePackage(mcpServerDir, localCandidates) {
  // Fail-fast required runtime modules written before server.js last for atomic 185-file hot-reload
  let written = 0;
  let skipped = 0;
  const recordWrite = (didWrite) => { if (didWrite) written++; else skipped++; };
  const requiredRuntimeModules = ['receipt_hmac.js', 'plans_db_contract.js', 'policy_predicates.js', 'context_telemetry.js', 'code_hygiene.js', 'pg_sg_scanner.js', 'pg_sg_config.js', 'pg_sg_host.js', 'pg_sg_reanchor.js', 'pg_sg_anir.js', 'pg_runtime_manifest.js', 'pg_install_v7_migrate.js', 'pg_install_runtime.js', 'pg_state_constants.js', 'pg_state_bridges.js', 'pg_state_workspace_paths.js', 'pg_state_workspace_store.js', 'pg_state_hash_cache.js', 'pg_state_backups.js', 'pg_state_vcs_audit.js', 'pg_state_companions.js', 'pg_state_scope_fence.js', 'pg_state_manifests.js', 'pg_state_receipts.js', 'pg_state_programs.js', 'pg_state_wave_sync.js', 'pg_state.js', 'pg_telemetry_model.js', 'pg_telemetry_lineage.js', 'pg_telemetry_routing.js', 'pg_telemetry_bloat.js', 'pg_telemetry_nonce.js', 'pg_telemetry_intent.js', 'pg_telemetry_guardrails.js', 'pg_anir_directives.js', 'pg_telemetry_footer.js', 'pg_telemetry.js', 'pg_defects.js', 'pg_verifier_tokens.js', 'pg_verifier_js_scan.js', 'pg_verifier_js_ast.js', 'pg_verifier_buffers.js', 'pg_verifier_directives.js', 'pg_verifier_postcheck.js', 'pg_verifier_plan_parse.js', 'pg_verifier_symbols.js', 'pg_verifier_hygiene_span.js', 'pg_verifier_probe_parse.js', 'pg_verifier_probes.js', 'pg_verifier_arity.js', 'pg_verifier_bp_directives.js', 'pg_verifier_bp_contracts.js', 'pg_verifier_blueprint.js', 'pg_verifier.js', 'pg_kpi_store.js', 'pg_kpi_cli.js', 'pg_kpi.js', 'pg_db_core.js', 'pg_db_predicates.js', 'pg_db_triggers.js', 'pg_db_schema.js', 'pg_db_migrations_v4.js', 'pg_db_migrations_v5.js', 'pg_db_migrations_v6.js', 'pg_db_migrations_v8.js', 'pg_db_conn.js', 'pg_db_session.js', 'pg_db_lanes.js', 'pg_db_lane_conflicts.js', 'pg_db_state_maint.js', 'pg_db_state.js', 'pg_db_snapshots.js', 'pg_db_dag.js', 'pg_db_rollback.js', 'pg_db_dag_schedule.js', 'pg_db_plan_parse.js', 'pg_db_plan_norm.js', 'pg_db_programs.js', 'pg_db_wave_sync.js', 'pg_db_defects_write.js', 'pg_db_defaults.js', 'pg_db_plan_sync_ops.js', 'pg_db_plan_sync.js', 'pg_db_plan_view.js', 'pg_db_step_payload.js', 'pg_db_ir_ingest.js', 'pg_db_draft_helpers.js', 'pg_db_drafts.js', 'pg_db_receipts.js', 'pg_db_archive_codec.js', 'pg_db_archive_plan.js', 'pg_db_metrics.js', 'pg_db_cleanup.js', 'pg_db_fts.js', 'pg_db_timings.js', 'pg_db_hash_cache.js', 'pg_db_defects_read.js', 'pg_db_manifests.js', 'pg_db_audit_chain.js', 'pg_db_archives_crud.js', 'pg_db_archives_mutate.js', 'pg_db_archives_export.js', 'pg_db_archives.js', 'pg_db.js', 'pg_sg_health_core.js', 'pg_sg_health.js', 'pg_sg_handoff.js', 'pg_sg_resume_helpers.js', 'pg_sg_resume.js', 'pg_sg_cockpit_plans.js', 'pg_sg_cockpit.js', 'pg_sg_resources.js', 'pg_structured_plan_norm.js', 'pg_structured_plan_dryrun.js', 'pg_structured_plan.js', 'pg_compiler_tokens.js', 'pg_compiler_anchors.js', 'pg_compiler_delegation.js', 'pg_compiler_preload.js', 'pg_compiler_patch_apply.js', 'pg_compiler_directives.js', 'pg_compiler_asserts.js', 'pg_compiler_checks.js', 'pg_compiler_fplan.js', 'pg_compiler_ir_helpers.js', 'pg_compiler_ir_emit.js', 'pg_compiler_ir_dryrun_ops.js', 'pg_compiler_ir_dryrun.js', 'pg_compiler_plan_steps.js', 'pg_compiler_plan_compile.js', 'pg_compiler_lint_helpers.js', 'pg_compiler_linter.js', 'pg_compiler_preflight.js', 'pg_compiler.js', 'pg_cplan_norm.js', 'pg_cplan_patch_validate.js', 'pg_cplan_guards.js', 'pg_cplan_locked_patch.js', 'pg_cplan_drafts.js', 'pg_cplan_compile.js', 'pg_cplan_preflight_checks.js', 'pg_cplan_preflight.js', 'pg_cplan_state_prep.js', 'pg_cplan_wave_state.js', 'pg_cplan_sqlite_sync.js', 'pg_cplan_response.js', 'pg_handler_cplan.js', 'pg_step_helpers.js', 'pg_step_output.js', 'pg_step_verify_cmd.js', 'pg_step_catch_py.js', 'pg_step_entry_gates.js', 'pg_step_telemetry_gates.js', 'pg_step_scope_gates.js', 'pg_step_shift_left.js', 'pg_step_bundles.js', 'pg_step_auto_verify_checks.js', 'pg_step_receipt_lookup.js', 'pg_step_auto_verify_exec.js', 'pg_step_receipt_gate.js', 'pg_step_progress.js', 'pg_step_manifest.js', 'pg_step_finalise.js', 'pg_handler_step.js', 'pg_handler_common.js', 'pg_handler_kpi.js', 'pg_handler_lanes.js', 'pg_handler_status_ops.js', 'pg_handler_status_blueprint.js', 'pg_handler_status_xplan_pass.js', 'pg_handler_status_xplan.js', 'pg_handler_status_render.js', 'pg_handler_stage1.js', 'pg_handler_approve_fastpath.js', 'pg_handler_approve_gates.js', 'pg_handler_approve_commit.js', 'pg_handler_step_fail.js', 'pg_handler_rollback.js', 'pg_handler_safe_write.js', 'pg_handler_amend_validate.js', 'pg_handler_amend_apply.js', 'pg_handler_archive.js', 'pg_handler_session.js', 'pg_handlers.js', 'pg_server_tools.js', 'pg_server_exports.js', 'pg_server_cli.js'];
  const BATCH_SIZE = 16;
  for (let i = 0; i < requiredRuntimeModules.length; i += BATCH_SIZE) {
    const batch = requiredRuntimeModules.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(batch.map(async (modFile) => {
      const modContent = await getFileContentAsync(modFile, localCandidates.map((d) => path.join(d, modFile)));
      return writeFileIfChangedAsync(path.join(mcpServerDir, modFile), modContent);
    }));
    for (const didWrite of results) recordWrite(didWrite);
  }
  const serverContent = await getFileContent('server.js', localCandidates.map((d) => path.join(d, 'server.js')));
  recordWrite(writeFileIfChanged(path.join(mcpServerDir, 'server.js'), serverContent));

  const companionFiles = ['verify.js', 'test_session_v8.js', 'test_session_w2.js', 'test_session_w2_cockpit.js', 'test_session_w3.js', 'test_wave2_quality_gates.js', 'cockpit.html', 'install.js', 'uninstall.js', 'planning_guard_stage1_hook.js', 'instructions.md', 'README.md', 'NOTICE', 'LICENSE'];
  for (const cf of companionFiles) {
    try {
      recordWrite(writeFileIfChanged(path.join(mcpServerDir, cf), await getFileContent(cf, localCandidates.map((d) => path.join(d, cf)))));
    } catch (err) {
      if (err && /CHECKSUM_MISMATCH/.test(String(err.message))) throw err;
    }
  }
  const localPkg = localCandidates.map((d) => path.join(d, 'package.json')).find((p) => fs.existsSync(p));
  const pkgContent = localPkg ? fs.readFileSync(localPkg, 'utf8') : JSON.stringify({
    name: SERVER_NAME, version: '7.0.1', main: 'server.js', license: 'MIT',
    description: 'Two-Stage Planning Gate, Unified RFC-002/003 Session Guard, SQLite Relational Plan Engine (plans.db v8, file_hash_cache, planning_archive, audit_chain), ANIR-ISA v5.0 Plan VM, Step DAG & FTS5 Defect Memory MCP'
  }, null, 2) + '\n';
  recordWrite(writeFileIfChanged(path.join(mcpServerDir, 'package.json'), pkgContent));
  for (const orphan of ['server.js.bak', 'test_lifecycle.py', 'test_server.py', 'state.json']) {
    const op = path.join(mcpServerDir, orphan);
    if (fs.existsSync(op)) {
      try { fs.unlinkSync(op); console.log(`  [OK] Purged legacy orphan: ${orphan}`); } catch (unlinkErr) { void unlinkErr; }
    }
  }
  console.log(`  [OK] Deployed runtime package (written=${written}, skipped=${skipped} unchanged)`);
  return { written, skipped };
}

function runPostInstallVerify(mcpServerDir, args) {
  const verifyScript = path.join(mcpServerDir, 'verify.js');
  if (!fs.existsSync(verifyScript) || args.includes('--skip-verify') || process.env.AGY_SKIP_INSTALL_VERIFY === '1') return;
  try {
    console.log('\n[6/6] Running Autonomous Post-Install Verification Harness (verify.js)...');
    const verifyTimeoutMs = Math.max(15000, Number(process.env.AGY_INSTALL_VERIFY_TIMEOUT_MS) || 150000);
    const verifyRes = spawnSync(process.execPath, [verifyScript], { stdio: 'inherit', timeout: verifyTimeoutMs, windowsHide: true });
    if (verifyRes.error) throw verifyRes.error;
    if (verifyRes.status !== 0) throw new Error(`verify.js exited with code ${verifyRes.status}${verifyRes.signal ? ` (signal ${verifyRes.signal})` : ''}`);
  } catch (e) {
    console.warn(`  [WARN] Post-install verification reported an issue: ${e.message}`);
  }
}

async function main() {
  console.log('================================================================');
  console.log(`       ANTIGRAVITY ${FRIENDLY_NAME.toUpperCase()} TURNKEY INSTALLER`);
  console.log('================================================================\n');
  const args = process.argv.slice(2);
  const isSessionProfile = args.includes('--profile=session') || (args.indexOf('--profile') >= 0 && String(args[args.indexOf('--profile') + 1] || '').toLowerCase() === 'session');
  const profileOpts = { profile: isSessionProfile ? 'session' : 'full' };
  if (!(args.includes('-y') || args.includes('--yes') || args.includes('--accept-licence'))) {
    if (!(await promptLicenceConfirmation())) {
      console.log('\n[CANCELLED] Installation cancelled by operator. Zero files modified.\n');
      return;
    }
  }
  const home = process.env.USERPROFILE || process.env.HOME || '';
  if (!home) { console.error('[ERROR] Unable to resolve user home directory.'); process.exit(1); }
  const mcpServerDir = path.join(home, '.gemini', 'mcp-servers', SERVER_NAME);
  const toolSchemaDir = path.join(home, '.gemini', 'antigravity', 'mcp', SERVER_NAME);
  const mcpConfigPaths = [path.join(home, '.gemini', 'antigravity', 'mcp_config.json'), path.join(home, '.gemini', 'config', 'mcp_config.json')];
  const localCandidates = [__dirname, process.cwd()];

  console.log(`[1/6] Initialising ${FRIENDLY_NAME} directories...`);
  fs.mkdirSync(mcpServerDir, { recursive: true });
  fs.mkdirSync(toolSchemaDir, { recursive: true });

  console.log('[2/6] Deploying full 185-file package (with 185-file runtime hot-reload)...');
  let rt = args.includes('--recycle-daemon') ? await ensureInstallRuntime(mcpServerDir, localCandidates) : null;
  if (rt) {
    const killedPre = rt.terminateTargetProcesses();
    if (killedPre > 0) console.log(`  [OK] Terminated ${killedPre} stale in-memory ${SERVER_NAME} daemon(s)`);
  }
  await deployRuntimePackage(mcpServerDir, localCandidates);
  rt = loadInstallRuntime(mcpServerDir, true);

  console.log('[3/6] Generating lazy tool schema manifests...');
  rt.generateToolSchemaManifests(mcpServerDir, toolSchemaDir, SERVER_NAME, profileOpts);
  try {
    const instructionsContent = await getFileContent('instructions.md', localCandidates.map((d) => path.join(d, 'instructions.md')));
    writeFileIfChanged(path.join(toolSchemaDir, 'instructions.md'), instructionsContent);
    console.log(`  [OK] Deployed instructions.md in ~/.gemini/antigravity/mcp/${SERVER_NAME}/`);
  } catch (err) {
    if (err && /CHECKSUM_MISMATCH/.test(String(err.message))) throw err;
    console.log(`  Notice: Could not deploy instructions.md: ${err.message}`);
  }

  console.log('[4/6] Registering in mcp_config.json...');
  const serverEntryPath = path.join(mcpServerDir, 'server.js');
  rt.registerMcpConfigs(mcpConfigPaths, SERVER_NAME, serverEntryPath, profileOpts);

  console.log('[5/6] Ingesting planning-guard protocol invariants into ~/.gemini/GEMINI.md...');
  const migRes = rt.migrateLegacySessionGuardToV7(home, { mcpConfigPaths, ...profileOpts });
  if (migRes && (migRes.removedConfigEntries.length > 0 || migRes.copiedFiles.length > 0)) {
    console.log(`  [OK] Migrated legacy session-guard to v7 (configs=${migRes.removedConfigEntries.length}, files=${migRes.copiedFiles.length})`);
  }
  rt.deployGeminiInvariants(home);
  rt.deploySkills(home);
  if (!isSessionProfile) {
    rt.installStage1HostHook(mcpServerDir, home);
  } else {
    console.log('  [INFO] Skipping Stage-1 PreToolUse hook (--profile=session)');
  }
  rt.removeLegacyFlatFiles(home);
  const refreshRes = await rt.refreshMcpServers({ home, serverName: SERVER_NAME });
  if (refreshRes && refreshRes.refreshed) console.log(`  [OK] Notified live Antigravity Language Server (RefreshMcpServers HTTP ${refreshRes.statusCode})`);
  else console.log(`  [INFO] RefreshMcpServers fallback: ${(refreshRes && refreshRes.reason) || 'OFFLINE_FALLBACK'}`);

  runPostInstallVerify(mcpServerDir, args);
  rt.printInstallSummary({ friendlyName: FRIENDLY_NAME, serverEntryPath, mcpServerDir, gistBase: GIST_BASE, corpMail: CORP_MAIL });
}

const isDirectExecution = require.main === module || (!require.main && (!module.filename || module.filename === '[stdin]')) || module.id === '[stdin]';
if (isDirectExecution) {
  main().catch((err) => { console.error(`\n[ERROR] Installation Error: ${err.message}`); process.exit(1); });
}

module.exports = {
  askConfirmation, isValidLoopbackAddress, refreshMcpServers,
  sha256NormalizedText, writeFileIfChanged, deployRuntimePackage,
  verifyRemoteChecksum, terminateUnixPidGracefully, main
};
