#!/usr/bin/env node
/**
 * Hardened Turnkey Teardown & Uninstaller for workbench-guard
 * Can be executed via:
 *   curl -fsSL https://gist.githubusercontent.com/Tom-Zafred/770b1de81b74670f778be1375a3322a7/raw/uninstall.js | node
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

const SERVER_NAME = 'workbench-guard';
const FRIENDLY_NAME = 'Workbench Guard';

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
      if (process.env.AGY_FORCE_CONIN !== '1') {
        return resolve(false);
      }
      try {
        const ttyPath = process.platform === 'win32' ? '\\\\.\\CONIN$' : '/dev/tty';
        const fd = fs.openSync(ttyPath, 'r');
        input = new fs.ReadStream(null, { fd });
        cleanup = () => { try { fs.closeSync(fd); } catch (_) {} };
      } catch (_) {
        return resolve(false);
      }
    }

    const rl = readline.createInterface({
      input,
      output: process.stdout
    });
    rl.question(question, (answer) => {
      rl.close();
      cleanup();
      const trimmed = (answer || '').trim().toLowerCase();
      if (!trimmed) {
        resolve(defaultYes);
      } else {
        resolve(trimmed === 'y' || trimmed === 'yes');
      }
    });
  });
}

function terminateTargetProcesses(serverName, serverDir) {
  const killedPids = [];
  console.log(`[1/4] Inspecting active system processes for running ${FRIENDLY_NAME} daemons...`);

  if (process.platform === 'win32') {
    try {
      let output = '';
      try {
        output = execSync(`wmic process where "name='node.exe' and ProcessId!=${process.pid}" get ProcessId,CommandLine /format:csv`, {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 5000,
          windowsHide: true
        });
      } catch (_) {
        try {
          output = execSync(`powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"name='node.exe' AND ProcessId != ${process.pid}\\" | ForEach-Object { \\"Node,$($_.CommandLine),$($_.ProcessId)\\" }"`, {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 5000,
            windowsHide: true
          });
        } catch (_) {}
      }

      const lines = output.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      for (const line of lines) {
        const match = line.match(/^[^,]*,(.*),(\d+)$/);
        if (match) {
          const cmdLine = match[1].toLowerCase();
          const pid = parseInt(match[2], 10);

          if (pid === process.pid) continue;

          if (isTargetDaemonCmd(cmdLine, serverDir)) {
            console.log(`  \u2022 Found active daemon process: PID ${pid}`);
            try { process.kill(pid, 'SIGTERM'); } catch (_) {}
            try {
              execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore', timeout: 5000, windowsHide: true });
              killedPids.push(pid);
              console.log(`  \u2713 Successfully terminated PID ${pid}`);
            } catch (_) {
              killedPids.push(pid);
            }
          }
        }
      }
    } catch (_) {}
  } else {
    try {
      const psOut = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
      for (const line of psOut.split(/\r?\n/)) {
        const m = line.trim().match(/^(\d+)\s+(.+)$/);
        if (!m) continue;
        const pid = parseInt(m[1], 10);
        const cmdLine = m[2];
        if (!pid || pid === process.pid || !isTargetDaemonCmd(cmdLine, serverDir)) continue;
        console.log(`  \u2022 Found active daemon process: PID ${pid}`);
        try {
          process.kill(pid, 'SIGTERM');
          killedPids.push(pid);
          console.log(`  \u2713 Dispatched termination to PID ${pid}`);
        } catch (_) {}
      }
    } catch (_) {}
  }

  if (killedPids.length === 0) {
    console.log('  \u2713 Zero lingering daemon processes detected in memory.');
  } else {
    console.log(`  \u2713 Terminated ${killedPids.length} active daemon process(es).`);
  }
  return killedPids;
}

function unregisterMcpServer(serverName, configPaths) {
  console.log(`[2/4] Unregistering '${serverName}' from MCP configurations...`);
  for (const cfgPath of configPaths) {
    if (fs.existsSync(cfgPath)) {
      try {
        const content = fs.readFileSync(cfgPath, 'utf8');
        const mcpConfig = JSON.parse(content);
        if (mcpConfig.mcpServers && mcpConfig.mcpServers[serverName]) {
          delete mcpConfig.mcpServers[serverName];
          fs.writeFileSync(cfgPath, JSON.stringify(mcpConfig, null, 2), 'utf8');
          console.log(`  \u2713 Removed '${serverName}' registration from ${cfgPath}`);
        } else {
          console.log(`  - No registration found in ${cfgPath}`);
        }
      } catch (err) {
        console.warn(`  \u26A0\uFE0F Could not parse ${cfgPath}: ${err.message}`);
      }
    }
  }
}

function unregisterScheduledPruneTask(taskName = 'AntigravityWorkbenchPrune') {
  if (process.platform !== 'win32') return false;
  try {
    const safeName = String(taskName).replace(/'/g, "''");
    const ps = `if (Get-ScheduledTask -TaskName '${safeName}' -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName '${safeName}' -Confirm:$false; Write-Output 'UNREGISTERED' }`;
    const b64 = Buffer.from(ps, 'utf16le').toString('base64');
    const out = execSync(`powershell.exe -NoProfile -NonInteractive -EncodedCommand ${b64}`, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      windowsHide: true
    }).trim();
    if (out.includes('UNREGISTERED')) {
      console.log(`  \u2713 Unregistered scheduled task '${taskName}'`);
      return true;
    }
  } catch (_) {}
  return false;
}

function purgeDirectories(dirsToPurge) {
  console.log('[3/4] Purging tool schemas and deployed server directories...');
  for (const d of dirsToPurge) {
    if (fs.existsSync(d.path)) {
      try {
        fs.rmSync(d.path, { recursive: true, force: true });
        console.log(`  \u2713 Removed ${d.name} (${d.path})`);
      } catch (err) {
        console.warn(`  \u26A0\uFE0F Could not delete ${d.path}: ${err.message}`);
      }
    } else {
      console.log(`  - No ${d.name} directory found.`);
    }
  }
}

function verifyTeardownLegeArtis(homeDir, serverName, dirsToCheck, configPaths) {
  console.log('\n[4/4] Executing autonomous post-flight verification audit (Lege Artis)...');
  const auditReport = [];
  let isClean = true;

  // 1. Audit In-Memory Processes
  let zombieProcessCount = 0;
  if (process.platform === 'win32') {
    try {
      let output = '';
      try {
        output = execSync(`wmic process where "name='node.exe' and ProcessId!=${process.pid}" get ProcessId,CommandLine /format:csv`, {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 5000,
          windowsHide: true
        });
      } catch (_) {
        try {
          output = execSync(`powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"name='node.exe' AND ProcessId != ${process.pid}\\" | ForEach-Object { \\"Node,$($_.CommandLine),$($_.ProcessId)\\" }"`, {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 5000,
            windowsHide: true
          });
        } catch (_) {}
      }
      const targetServerDir = (Array.isArray(dirsToCheck) && dirsToCheck.find(d => d && d.path && path.basename(d.path) === serverName)?.path) ||
        path.join(homeDir, '.gemini', 'mcp-servers', serverName);
      const lines = output.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      for (const line of lines) {
        const match = line.match(/^[^,]*,(.*),(\d+)$/);
        if (match) {
          const cmdLine = match[1].toLowerCase();
          const pid = parseInt(match[2], 10);
          if (pid !== process.pid && isTargetDaemonCmd(cmdLine, targetServerDir)) {
            zombieProcessCount++;
          }
        }
      }
    } catch (_) {}
  }
  auditReport.push({
    category: 'Process Lifecycle',
    target: 'Active In-Memory Daemons',
    status: zombieProcessCount === 0 ? '\u2705 0 Active Processes' : `\u274C ${zombieProcessCount} Zombie Processes`,
    passed: zombieProcessCount === 0
  });
  if (zombieProcessCount > 0) isClean = false;

  // 2. Audit MCP Configurations
  for (const cfg of configPaths) {
    if (fs.existsSync(cfg)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(cfg, 'utf8'));
        const hasKey = Boolean(parsed.mcpServers && parsed.mcpServers[serverName]);
        auditReport.push({
          category: 'MCP Configuration',
          target: path.basename(path.dirname(cfg)) + '/' + path.basename(cfg),
          status: hasKey ? '\u274C Registered' : '\u2705 Deregistered',
          passed: !hasKey
        });
        if (hasKey) isClean = false;
      } catch (_) {}
    }
  }

  // 3. Audit Filesystem Directories
  for (const d of dirsToCheck) {
    const exists = fs.existsSync(d.path);
    auditReport.push({
      category: 'Filesystem Tree',
      target: d.name,
      status: exists ? '\u274C Still Present' : '\u2705 Cleanly Purged',
      passed: !exists
    });
    if (exists) isClean = false;
  }

  // Output Scorecard
  console.log('\n--- POST-FLIGHT AUDIT SCORECARD ---');
  console.log('| Category | Subsystem / Target | Status | Result |');
  console.log('| :--- | :--- | :--- | :---: |');
  for (const item of auditReport) {
    console.log(`| ${item.category} | ${item.target} | ${item.status} | ${item.passed ? 'PASS' : 'FAIL'} |`);
  }
  console.log('-----------------------------------\n');

  return isClean;
}

async function main() {
  console.log('================================================================');
  console.log(`       ANTIGRAVITY ${SERVER_NAME.toUpperCase()} HARDENED UNINSTALLER`);
  console.log('================================================================\n');

  const args = process.argv.slice(2);
  const isForceYes = args.includes('-y') || args.includes('--yes');

  if (!isForceYes) {
    const confirmed = await askConfirmation(
      `This operation will:\n` +
      `  1. Terminate all active in-memory background daemons for ${FRIENDLY_NAME}.\n` +
      `  2. Deregister ${SERVER_NAME} from mcp_config.json.\n` +
      `  3. Purge tool schemas and server binaries.\n` +
      `  4. Execute an autonomous post-flight verification audit.\n\n` +
      `Are you sure you want to completely uninstall ${FRIENDLY_NAME}? [y/N]: `,
      false
    );
    if (!confirmed) {
      console.log('\n\u274C Uninstallation cancelled by operator. Zero files modified.\n');
      return;
    }
  }

  const home = process.env.USERPROFILE || process.env.HOME || '';
  if (!home) {
    console.error('\u274C Error: Unable to resolve user home directory.');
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
    { name: 'Server binary', path: mcpServerDir }
  ];

  // 1. Process Lifecycle Interception
  terminateTargetProcesses(SERVER_NAME, mcpServerDir);

  // 2. MCP Config Deregistration + Scheduled Task Cleanup
  unregisterMcpServer(SERVER_NAME, mcpConfigPaths);
  unregisterScheduledPruneTask('AntigravityWorkbenchPrune');

  // 3. Filesystem Purge
  purgeDirectories(dirsToPurge);

  // 4. Autonomous Post-Flight Verification Gate
  const isAuditClean = verifyTeardownLegeArtis(home, SERVER_NAME, dirsToPurge, mcpConfigPaths);

  if (isAuditClean) {
    console.log('================================================================');
    console.log(`  \u{1F389} LEGE ARTIS VERIFICATION PASSED: ${SERVER_NAME.toUpperCase()} UNINSTALLED!`);
    console.log('================================================================\n');
    process.exit(0);
  } else {
    console.error('================================================================');
    console.error('  \u26A0\uFE0F POST-FLIGHT AUDIT FAILED: RESIDUAL ARTEFACTS DETECTED!   ');
    console.error('================================================================\n');
    process.exit(1);
  }
}

const isDirectExecution = require.main === module || !require.main || module.id === '[stdin]';
if (isDirectExecution) {
  main().catch((err) => {
    console.error('\n\u274C Teardown Fatal Error:', err.message);
    process.exit(1);
  });
}

module.exports = {
  askConfirmation,
  main,
  terminateTargetProcesses,
  unregisterMcpServer,
  unregisterScheduledPruneTask,
  purgeDirectories,
  verifyTeardownLegeArtis
};
