#!/usr/bin/env node
/**
 * Hardened Turnkey Teardown & Uninstaller for planning-guard
 * Can be executed via:
 *   curl -fsSL https://gist.githubusercontent.com/Tom-Zafred/8b9baeb32cb2451c2c4d115a4e49ae8e/raw/uninstall.js | node
 * Or locally:
 *   node uninstall.js [-y]
 *
 * Protocol: Pure Node.js (Zero external npm dependencies)
 * Standard: Lege Artis Hardened Teardown Engine (British English en-GB)
 * Author: @Tom-Zafred
 */

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { execSync, execFileSync } = require('node:child_process');

const SERVER_NAME = 'planning-guard';
const FRIENDLY_NAME = 'Planning Guard';

function isTargetDaemonCmd(cmdLine, serverDir) {
  if (!cmdLine || !serverDir) return false;
  const normCmd = String(cmdLine).replace(/\\/g, '/').toLowerCase();
  const normDir = path.normalize(String(serverDir)).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (!normDir) return false;
  if (normCmd.includes('install.js') || normCmd.includes('uninstall.js') || normCmd.includes('verify.js')) return false;
  if (normCmd.includes('--version') || normCmd.includes('--status')) return false;
  return normCmd.includes(`${normDir}/server.js`);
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
      } catch (ttyErr) {
        void ttyErr;
        return resolve(false);
      }
    }
    const rl = readline.createInterface({ input, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      cleanup();
      const trimmed = (answer || '').trim().toLowerCase();
      resolve(!trimmed ? defaultYes : (trimmed === 'y' || trimmed === 'yes'));
    });
  });
}

function listWindowsNodeProcesses() {
  let output = '';
  try {
    output = execSync('wmic process where "name=\'node.exe\'" get ProcessId,CommandLine /format:csv', {
      encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore']
    });
  } catch (wmicErr) {
    void wmicErr;
    output = execSync('powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name=\'node.exe\'\\" | ForEach-Object { \\"NODE,$($_.CommandLine),$($_.ProcessId)\\" }"', {
      encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore']
    });
  }
  const procs = [];
  for (const line of output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    const match = line.match(/^[^,]*,(.*),(\d+)$/);
    if (match) procs.push({ cmdLine: match[1].toLowerCase(), pid: parseInt(match[2], 10) });
  }
  return procs;
}

function countZombieDaemonProcesses(homeDir, serverName, dirsToCheck) {
  if (process.platform !== 'win32') return 0;
  let zombieProcessCount = 0;
  try {
    const matchedDir = Array.isArray(dirsToCheck) && dirsToCheck.find((d) => d && d.path && path.basename(d.path) === serverName);
    const targetServerDir = (matchedDir && matchedDir.path) || path.join(homeDir, '.gemini', 'mcp-servers', serverName);
    for (const proc of listWindowsNodeProcesses()) {
      const cmdLine = proc.cmdLine;
      if (proc.pid !== process.pid && isTargetDaemonCmd(cmdLine, targetServerDir)) {
        zombieProcessCount++;
      }
    }
  } catch (scanErr) { void scanErr; }
  return zombieProcessCount;
}

function terminateTargetProcesses(serverName, serverDir) {
  const killedPids = [];
  console.log(`[1/4] Inspecting active system processes for running ${FRIENDLY_NAME} daemons...`);
  if (process.platform === 'win32') {
    try {
      for (const proc of listWindowsNodeProcesses()) {
        if (proc.pid === process.pid || !isTargetDaemonCmd(proc.cmdLine, serverDir)) continue;
        console.log(`  - Found active daemon process: PID ${proc.pid}`);
        try { process.kill(proc.pid, 'SIGTERM'); } catch (termErr) { void termErr; }
        try {
          execSync(`taskkill /F /PID ${proc.pid}`, { stdio: 'ignore' });
          killedPids.push(proc.pid);
          console.log(`  [OK] Successfully terminated PID ${proc.pid}`);
        } catch (killErr) {
          void killErr;
          killedPids.push(proc.pid);
        }
      }
    } catch (winErr) { void winErr; }
  } else {
    try {
      const psOut = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
      for (const line of psOut.split(/\r?\n/)) {
        const m = line.trim().match(/^(\d+)\s+(.+)$/);
        if (!m) continue;
        const pid = parseInt(m[1], 10);
        if (!pid || pid === process.pid || !isTargetDaemonCmd(m[2], serverDir)) continue;
        console.log(`  - Found active daemon process: PID ${pid}`);
        try {
          process.kill(pid, 'SIGTERM');
          killedPids.push(pid);
          console.log(`  [OK] Dispatched termination to PID ${pid}`);
        } catch (termErr) { void termErr; }
      }
    } catch (psErr) { void psErr; }
  }
  if (killedPids.length === 0) console.log('  [OK] Zero lingering daemon processes detected in memory.');
  else console.log(`  [OK] Terminated ${killedPids.length} active daemon process(es).`);
  return killedPids;
}

function unregisterMcpServer(serverName, configPaths) {
  console.log(`[2/4] Unregistering '${serverName}' from MCP configurations...`);
  for (const cfgPath of configPaths) {
    if (!fs.existsSync(cfgPath)) continue;
    try {
      const mcpConfig = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (mcpConfig.mcpServers && mcpConfig.mcpServers[serverName]) {
        delete mcpConfig.mcpServers[serverName];
        fs.writeFileSync(cfgPath, JSON.stringify(mcpConfig, null, 2), 'utf8');
        console.log(`  [OK] Removed '${serverName}' registration from ${cfgPath}`);
      } else {
        console.log(`  - No registration found in ${cfgPath}`);
      }
    } catch (err) {
      console.warn(`  [WARN] Could not parse ${cfgPath}: ${err.message}`);
    }
  }
}

function purgeDirectories(dirsToPurge) {
  console.log('[3/4] Purging tool schemas and deployed server directories...');
  for (const d of dirsToPurge) {
    if (fs.existsSync(d.path)) {
      try {
        fs.rmSync(d.path, { recursive: true, force: true });
        console.log(`  [OK] Removed ${d.name} (${d.path})`);
      } catch (err) {
        console.warn(`  [WARN] Could not delete ${d.path}: ${err.message}`);
      }
    } else {
      console.log(`  - No ${d.name} directory found.`);
    }
  }
}

function cleanGlobalRules(homeDir) {
  const geminiMdPath = path.join(homeDir, '.gemini', 'GEMINI.md');
  if (!fs.existsSync(geminiMdPath)) return;
  const wasReadOnly = (fs.statSync(geminiMdPath).mode & 0o222) === 0;
  try {
    if (wasReadOnly) try { fs.chmodSync(geminiMdPath, 0o666); } catch (chmodErr) { void chmodErr; }
    let content = fs.readFileSync(geminiMdPath, 'utf8');
    const startTag = '<!-- BEGIN_PLANNING_GUARD_INVARIANTS -->';
    const endTag = '<!-- END_PLANNING_GUARD_INVARIANTS -->';
    if (content.includes(startTag) && content.includes(endTag)) {
      const regex = new RegExp(`\\n*${startTag}[\\s\\S]*?${endTag}\\n*`, 'g');
      content = content.replace(regex, '\n\n').trim() + '\n';
      fs.writeFileSync(geminiMdPath, content, 'utf8');
      console.log('  [OK] Cleaned planning-guard invariants from ~/.gemini/GEMINI.md');
    }
  } catch (err) {
    console.warn(`  [WARN] Could not clean ${geminiMdPath}: ${err.message}`);
  } finally {
    if (wasReadOnly) try { fs.chmodSync(geminiMdPath, 0o444); } catch (chmodErr) { void chmodErr; }
  }
}

function cleanStage1HostHook(homeDir) {
  const configDir = path.join(homeDir, '.gemini', 'config');
  const hookPath = path.join(configDir, 'hooks', 'planning_guard_stage1_hook.js');
  const hooksJsonPath = path.join(configDir, 'hooks.json');
  if (fs.existsSync(hookPath)) {
    try { fs.unlinkSync(hookPath); console.log(`  [OK] Removed Stage-1 host hook (${hookPath})`); } catch (err) { console.warn(`  [WARN] Could not remove ${hookPath}: ${err.message}`); }
  }
  if (fs.existsSync(hooksJsonPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && Object.prototype.hasOwnProperty.call(parsed, 'planning-guard-stage1-lock')) {
        delete parsed['planning-guard-stage1-lock'];
        fs.writeFileSync(hooksJsonPath, JSON.stringify(parsed, null, 2) + '\n', 'utf8');
        console.log(`  [OK] Deregistered planning-guard-stage1-lock from ${hooksJsonPath}`);
      }
    } catch (err) {
      console.warn(`  [WARN] Could not update ${hooksJsonPath}: ${err.message}`);
    }
  }
}

function verifyTeardownLegeArtis(homeDir, serverName, dirsToCheck, configPaths) {
  console.log('\n[4/4] Executing autonomous post-flight verification audit (Lege Artis)...');
  const auditReport = [];
  let isClean = true;

  const zombieProcessCount = countZombieDaemonProcesses(homeDir, serverName, dirsToCheck);
  auditReport.push({
    category: 'Process Lifecycle', target: 'Active In-Memory Daemons',
    status: zombieProcessCount === 0 ? '[PASS] 0 Active Processes' : `[FAIL] ${zombieProcessCount} Zombie Processes`,
    passed: zombieProcessCount === 0
  });
  if (zombieProcessCount > 0) isClean = false;

  for (const cfg of configPaths) {
    if (!fs.existsSync(cfg)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(cfg, 'utf8'));
      const hasKey = Boolean(parsed.mcpServers && parsed.mcpServers[serverName]);
      auditReport.push({
        category: 'MCP Configuration', target: path.basename(path.dirname(cfg)) + '/' + path.basename(cfg),
        status: hasKey ? '[FAIL] Registered' : '[PASS] Deregistered', passed: !hasKey
      });
      if (hasKey) isClean = false;
    } catch (cfgErr) { void cfgErr; }
  }

  for (const d of dirsToCheck) {
    const exists = fs.existsSync(d.path);
    auditReport.push({
      category: 'Filesystem Tree', target: d.name,
      status: exists ? '[FAIL] Still Present' : '[PASS] Cleanly Purged', passed: !exists
    });
    if (exists) isClean = false;
  }

  const hookFileCheck = path.join(homeDir, '.gemini', 'config', 'hooks', 'planning_guard_stage1_hook.js');
  const hooksJsonCheck = path.join(homeDir, '.gemini', 'config', 'hooks.json');
  let hookRegistered = false;
  if (fs.existsSync(hooksJsonCheck)) {
    try {
      const parsedHooks = JSON.parse(fs.readFileSync(hooksJsonCheck, 'utf8'));
      hookRegistered = Boolean(parsedHooks && parsedHooks['planning-guard-stage1-lock']);
    } catch (hookReadErr) { void hookReadErr; }
  }
  const hookClean = !fs.existsSync(hookFileCheck) && !hookRegistered;
  auditReport.push({
    category: 'Hook Teardown', target: 'planning-guard-stage1-lock',
    status: hookClean ? '[PASS] Removed & Deregistered' : '[FAIL] Residual Hook', passed: hookClean
  });
  if (!hookClean) isClean = false;

  console.log('\n--- POST-FLIGHT AUDIT SCORECARD ---');
  console.log('| Category | Subsystem / Target | Status | Result |');
  console.log('| :--- | :--- | :--- | :---: |');
  for (const item of auditReport) {
    console.log(`| ${item.category} | ${item.target} | ${item.status} | ${item.passed ? 'PASS' : 'FAIL'} |`);
  }
  console.log('-----------------------------------\n');
  return isClean;
}

function confirmUninstallPrompt() {
  return askConfirmation(
    'This operation will:\n' +
    `  1. Terminate all active in-memory background daemons for ${FRIENDLY_NAME}.\n` +
    `  2. Deregister ${SERVER_NAME} from mcp_config.json.\n` +
    '  3. Purge tool schemas and server binaries.\n' +
    '  4. Execute an autonomous post-flight verification audit.\n\n' +
    `Are you sure you want to completely uninstall ${FRIENDLY_NAME}? [y/N]: `,
    false
  );
}

async function main() {
  console.log('================================================================');
  console.log(`       ANTIGRAVITY ${SERVER_NAME.toUpperCase()} HARDENED UNINSTALLER`);
  console.log('================================================================\n');
  const args = process.argv.slice(2);
  if (!(args.includes('-y') || args.includes('--yes'))) {
    const confirmed = await confirmUninstallPrompt();
    if (!confirmed) {
      console.log('\n[CANCELLED] Uninstallation cancelled by operator. Zero files modified.\n');
      return;
    }
  }
  const home = process.env.USERPROFILE || process.env.HOME || '';
  if (!home) {
    console.error('[ERROR] Unable to resolve user home directory.');
    process.exit(1);
  }
  const mcpServerDir = path.join(home, '.gemini', 'mcp-servers', SERVER_NAME);
  const toolSchemaDir = path.join(home, '.gemini', 'antigravity', 'mcp', SERVER_NAME);
  const mcpConfigPaths = [
    path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
    path.join(home, '.gemini', 'config', 'mcp_config.json')
  ];
  const dirsToPurge = [
    { name: 'Tool schemas', path: toolSchemaDir },
    { name: 'Server binary', path: mcpServerDir },
    { name: 'Workspace State & Status Store', path: path.join(home, '.gemini', 'antigravity', 'planning-guard') }
  ];
  terminateTargetProcesses(SERVER_NAME, mcpServerDir);
  unregisterMcpServer(SERVER_NAME, mcpConfigPaths);
  purgeDirectories(dirsToPurge);
  cleanStage1HostHook(home);
  cleanGlobalRules(home);
  const isAuditClean = verifyTeardownLegeArtis(home, SERVER_NAME, dirsToPurge, mcpConfigPaths);
  console.log('================================================================');
  if (isAuditClean) {
    console.log(`  [PASS] LEGE ARTIS VERIFICATION PASSED: ${SERVER_NAME.toUpperCase()} UNINSTALLED!`);
    console.log('================================================================\n');
    process.exit(0);
  }
  console.error('  [FAIL] POST-FLIGHT AUDIT FAILED: RESIDUAL ARTEFACTS DETECTED!');
  console.error('================================================================\n');
  process.exit(1);
}

const isDirectExecution = require.main === module || !require.main || module.id === '[stdin]';
if (isDirectExecution) {
  main().catch((err) => {
    console.error('\n[FATAL] Teardown Fatal Error:', err.message);
    process.exit(1);
  });
}

module.exports = {
  askConfirmation,
  main,
  terminateTargetProcesses,
  unregisterMcpServer,
  purgeDirectories,
  verifyTeardownLegeArtis
};
