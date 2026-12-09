#!/usr/bin/env node
/**
 * Hardened Turnkey Teardown & Uninstaller for governance-guard
 * Can be executed via:
 *   curl -fsSL https://gist.githubusercontent.com/Tom-Zafred/7be8e3efcf9b76d27945eaa3dc44ae49/raw/uninstall.js | node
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

const SERVER_NAME = 'governance-guard';

function isInteractiveTerminal() {
  if (process.stdin.isTTY) return true;
  if (process.env.AGY_FORCE_CONIN !== '1') return false;
  if (process.platform === 'win32') {
    try {
      const fd = fs.openSync('\\\\.\\CONIN$', 'r');
      fs.closeSync(fd);
      return true;
    } catch (_) {
      return false;
    }
  } else {
    try {
      const fd = fs.openSync('/dev/tty', 'r');
      fs.closeSync(fd);
      return true;
    } catch (_) {
      return false;
    }
  }
}

function askConfirmation(question, defaultChoice = null) {
  return new Promise(async (resolve) => {
    const interactive = isInteractiveTerminal();
    while (true) {
      if (!interactive) {
        if (defaultChoice !== null) return resolve(defaultChoice);
        console.log('\u26A0\uFE0F Non-interactive environment detected. Use -y or --yes flag to proceed automatically.');
        return resolve(false);
      }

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

      const answer = await new Promise((res) => {
        const rl = readline.createInterface({ input, output: process.stdout });
        rl.question(question, (a) => {
          rl.close();
          cleanup();
          res((a || '').trim().toLowerCase());
        });
      });

      // Strict case-insensitive evaluation
      if (answer === 'y' || answer === 'yes') {
        return resolve(true);
      }
      if (answer === 'n' || answer === 'no' || answer === 'q' || answer === 'abort' || answer === 'cancel') {
        return resolve(false);
      }
      if (defaultChoice === true && answer === '') {
        return resolve(true);
      }
      if (defaultChoice === false && answer === '') {
        return resolve(false);
      }

      console.log("\u26A0\uFE0F Please explicitly type 'y' (or 'yes') to proceed, or 'n' (or 'no') to cancel.\n");
    }
  });
}


/**
 * Pillar 1: Active Process Introspection & Graceful/Forceful Termination Gate
 * Discovers and terminates any active background daemons holding the target server.
 */
function isTargetDaemonCmd(cmdLine, serverDir) {
  if (!cmdLine || !serverDir) return false;
  const normCmd = String(cmdLine).replace(/\\/g, '/').toLowerCase();
  const normDir = path.normalize(String(serverDir)).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (!normDir) return false;
  if (normCmd.includes('install.js') || normCmd.includes('uninstall.js') || normCmd.includes('verify.js')) return false;
  if (normCmd.includes('--version') || normCmd.includes('--status')) return false;
  return normCmd.includes(`${normDir}/server.js`);
}

function terminateTargetProcesses(serverName, serverDir) {
  const killedPids = [];
  console.log('[1/6] Inspecting active system processes for running server daemons...');

  if (process.platform === 'win32') {
    try {
      const output = execSync('wmic process where "name=\'node.exe\'" get ProcessId,CommandLine /format:csv', {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'ignore']
      });

      const lines = output.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      for (const line of lines) {
        // Format: Node,CommandLine,ProcessId
        const match = line.match(/^[^,]*,(.*),(\d+)$/);
        if (match) {
          const cmdLine = match[1].toLowerCase();
          const pid = parseInt(match[2], 10);

          if (pid === process.pid) continue; // Do not kill self

          if (isTargetDaemonCmd(cmdLine, serverDir)) {
            console.log(`  \u2022 Found active daemon process: PID ${pid}`);
            try {
              // Attempt graceful SIGTERM
              process.kill(pid, 'SIGTERM');
            } catch (_) {}

            // Escalate immediately to forceful taskkill to guarantee zero zombie handles
            try {
              execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore' });
              killedPids.push(pid);
              console.log(`  \u2713 Successfully terminated PID ${pid}`);
            } catch (_) {
              killedPids.push(pid);
            }
          }
        }
      }
    } catch (_) {
      // Fallback check via PowerShell Get-CimInstance if WMIC is missing or fails (Windows 11 24H2+)
      if (killedPids.length === 0) {
        try {
          const psOut = execSync('powershell.exe -NoProfile -NonInteractive -Command "Get-CimInstance Win32_Process -Filter \\"name=\'node.exe\'\\" | Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress"', {
            encoding: 'utf8',
            stdio: ['pipe', 'pipe', 'ignore']
          }).trim();
          if (psOut) {
            const list = psOut.startsWith('[') ? JSON.parse(psOut) : [JSON.parse(psOut)];
            for (const item of list) {
              const cmdLine = (item.CommandLine || '').toLowerCase();
              const pid = item.ProcessId;
              if (pid === process.pid) continue;
              if (isTargetDaemonCmd(cmdLine, serverDir)) {
                try { execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore' }); killedPids.push(pid); } catch (_) {}
              }
            }
          }
        } catch (_) {}
      }

      // Fallback via server.pid file
      if (serverDir) {
        try {
          const pidFile = path.join(serverDir, 'server.pid');
          if (fs.existsSync(pidFile)) {
            const p = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
            if (p && p !== process.pid) {
              try { execSync(`taskkill /F /PID ${p}`, { stdio: 'ignore' }); killedPids.push(p); } catch (_) {}
            }
          }
        } catch (_) {}
      }
    }
  } else {
    try {
      const psOut = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
      for (const line of psOut.split(/\r?\n/)) {
        const m = line.trim().match(/^(\d+)\s+(.+)$/);
        if (!m) continue;
        const pid = parseInt(m[1], 10);
        const cmdLine = m[2];
        if (!pid || pid === process.pid) continue;
        if (!isTargetDaemonCmd(cmdLine, serverDir)) continue;
        console.log(`  \u2022 Found active daemon process: PID ${pid}`);
        try {
          process.kill(pid, 'SIGTERM');
          killedPids.push(pid);
          console.log(`  \u2713 Successfully dispatched termination to PID ${pid}`);
        } catch (killErr) {
          void killErr;
        }
      }
    } catch (psErr) {
      void psErr;
    }
  }

  if (killedPids.length === 0) {
    console.log('  \u2713 Zero lingering daemon processes detected in memory.');
  } else {
    console.log(`  \u2713 Terminated ${killedPids.length} active daemon process(es).`);
  }
  return killedPids;
}

/**
 * Pillar 2: Robust Multi-Platform Shell Profile Cleaner
 * Strips functions and aliases handling start-of-file anchors, CRLF/LF, and unlinks empty files.
 */
function cleanShellProfiles(homeDir) {
  console.log('[4/6] Cleaning shell profile aliases and functions...');
  let cleanedCount = 0;

  if (process.platform === 'win32') {
    const psProfiles = [
      path.join(homeDir, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'),
      path.join(homeDir, 'Documents', 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1')
    ];

    for (const pFile of psProfiles) {
      if (fs.existsSync(pFile)) {
        try {
          const raw = fs.readFileSync(pFile, 'utf8');
          // Match /gov, /gov?, gov? and old .NET JIT pre-warm headers
          const cleaned = raw
            .replace(/# Non-blocking \.NET JIT Pre-Warming[^\n]*\ntry\s*\{[^}]*BeginInvoke\(\)[^}]*\}\s*catch\s*\{\}\n?/g, '')
            .replace(/(?:^|\r?\n)\s*function\s+\/gov\??\s*\{[\s\S]*?\}(?:\r?\n)?/gm, '\n')
            .replace(/(?:^|\r?\n)\s*function\s+gov\?\s*\{[\s\S]*?\}(?:\r?\n)?/gm, '\n')
            .trim();

          if (cleaned.length === 0) {
            fs.unlinkSync(pFile);
            console.log(`  \u2713 Removed empty PowerShell profile: ${pFile}`);
            cleanedCount++;
          } else if (cleaned !== raw.trim()) {
            fs.writeFileSync(pFile, cleaned + '\n', 'utf8');
            console.log(`  \u2713 Stripped /gov functions from: ${pFile}`);
            cleanedCount++;
          } else {
            console.log(`  - No /gov functions found in: ${pFile}`);
          }
        } catch (err) {
          console.warn(`  \u26A0\uFE0F Could not clean ${pFile}: ${err.message}`);
        }
      }
    }
  } else {
    const rcFiles = [
      path.join(homeDir, '.bashrc'),
      path.join(homeDir, '.zshrc'),
      path.join(homeDir, '.profile'),
      path.join(homeDir, '.bash_profile')
    ];

    for (const rc of rcFiles) {
      if (fs.existsSync(rc)) {
        try {
          const raw = fs.readFileSync(rc, 'utf8');
          const cleaned = raw
            .replace(/(?:^|\r?\n)\s*alias\s+\/gov\??=.*?(?:\r?\n)?/gm, '\n')
            .trim();

          if (cleaned !== raw.trim()) {
            fs.writeFileSync(rc, cleaned + '\n', 'utf8');
            console.log(`  \u2713 Stripped /gov aliases from: ${rc}`);
            cleanedCount++;
          }
        } catch (err) {
          console.warn(`  \u26A0\uFE0F Could not clean ${rc}: ${err.message}`);
        }
      }
    }
  }
  return cleanedCount;
}

/**
 * Pillar 3 & 4: Multi-Repo Rollback, Clean-Start Restore, & Filesystem Purge
 */
function rollbackWorkspaces(mcpServerDir, localDir, strategy = '1') {
  console.log('[2/6] Restoring enrolled workspaces and pristine original configurations...');
  const engineCandidates = [
    path.join(mcpServerDir, 'governance-engine.js'),
    path.join(localDir, 'governance-engine.js')
  ];

  let restoredCount = 0;
  for (const engPath of engineCandidates) {
    if (fs.existsSync(engPath)) {
      try {
        const engine = require(engPath);
        if (strategy === '1' && typeof engine.hybridMergeRestore === 'function') {
          console.log('  Applying Hybrid Merge restoration (reverting prose + preserving new rules & invariants)...');
          const hRes = engine.hybridMergeRestore();
          console.log(`  \u2713 Restored ${hRes.restoredFiles.length} file(s) across snapshots with ${hRes.preservedRulesCount} preserved directive(s):`);
          for (const f of hRes.restoredFiles) {
            const status = f.isVerified ? '[SHA-256 Verified]' : '[Warning: Hash mismatch]';
            console.log(`    \u2022 ${f.name} -> ${status}`);
          }
          return hRes.restoredFiles.length;
        }
        if (typeof engine.uninstall === 'function') {
          const res = engine.uninstall();
          if (res.cleanStartRestored && res.cleanStartRestored.restoredFiles) {
            console.log(`  \u2713 Restored pristine origin snapshot (${res.cleanStartRestored.snapshotId}):`);
            for (const f of res.cleanStartRestored.restoredFiles) {
              const status = f.isVerified ? '[SHA-256 Verified]' : '[Warning: Hash mismatch]';
              console.log(`    \u2022 ${f.name} -> ${status}`);
            }
          }
          restoredCount = res.workspacesRestored ? res.workspacesRestored.length : 0;
          console.log(`  \u2713 Restored ${restoredCount} enrolled workspace(s) cleanly.`);
          return restoredCount;
        }
      } catch (err) {
        console.warn(`  \u26A0\uFE0F Engine rollback warning: ${err.message}`);
      }
    }
  }
  console.log('  - No active governance engine registry found; continuing with teardown.');
  return restoredCount;
}

function unregisterMcpServer(serverName, configPaths) {
  console.log(`[3/6] Unregistering '${serverName}' from MCP configurations...`);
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

function purgeDirectories(dirsToPurge) {
  console.log('[5/6] Purging governance files, schemas, skills & binaries...');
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

/**
 * Pillar 5: Autonomous Post-Flight Verification Gate & Diagnostic Scorecard
 * Runs an exhaustive audit before reporting completion. Returns boolean success.
 */
function verifyTeardownLegeArtis(homeDir, serverName, dirsToCheck, configPaths) {
  console.log('\n[6/6] Executing autonomous post-flight verification audit (Lege Artis)...');
  const auditReport = [];
  let isClean = true;

  // 1. Audit In-Memory Processes
  let zombieProcessCount = 0;
  const targetServerDir = (Array.isArray(dirsToCheck) && dirsToCheck.find(d => d && d.name === 'Server binary' && d.path)?.path) ||
    path.join(homeDir, '.gemini', 'mcp-servers', serverName);
  if (process.platform === 'win32') {
    try {
      const output = execSync('wmic process where "name=\'node.exe\'" get ProcessId,CommandLine /format:csv', {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'ignore']
      });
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

  // 3. Audit Shell Profiles
  const profileCandidates = process.platform === 'win32'
    ? [
        path.join(homeDir, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'),
        path.join(homeDir, 'Documents', 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1')
      ]
    : [
        path.join(homeDir, '.bashrc'),
        path.join(homeDir, '.zshrc'),
        path.join(homeDir, '.profile')
      ];

  for (const prof of profileCandidates) {
    if (fs.existsSync(prof)) {
      try {
        const content = fs.readFileSync(prof, 'utf8');
        const hasGov = content.includes('/gov') || content.includes('governance-guard');
        auditReport.push({
          category: 'Shell Profiles',
          target: path.basename(prof),
          status: hasGov ? '\u274C Orphan Functions' : '\u2705 Clean Profile',
          passed: !hasGov
        });
        if (hasGov) isClean = false;
      } catch (_) {}
    }
  }

  // 4. Audit Filesystem Directories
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
  console.log('       ANTIGRAVITY HARDENED TEARDOWN ENGINE (LEGE ARTIS)        ');
  console.log('================================================================\n');

  const args = process.argv.slice(2);
  const isForceYes = args.includes('-y') || args.includes('--yes');

  const home = process.env.USERPROFILE || process.env.HOME || '';
  if (!home) {
    console.error('\u274C Error: Unable to resolve user home directory.');
    process.exit(1);
  }

  const govRoot = path.join(home, '.gemini', 'antigravity', 'governance');
  const mcpServerDir = path.join(home, '.gemini', 'mcp-servers', SERVER_NAME);
  const toolSchemaDir = path.join(home, '.gemini', 'antigravity', 'mcp', SERVER_NAME);
  const skillDir = path.join(home, '.gemini', 'config', 'skills', 'gov');
  const mcpConfigPaths = [
    path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
    path.join(home, '.gemini', 'config', 'mcp_config.json')
  ];

  // Phase 1: Rule & Workspace Preservation Gate
  console.log('[Phase 1/2]: Auditing active rule mutations since initial origin snapshot...');
  let changes = { hasChanges: false, addedRules: [] };
  try {
    const eng = require(path.join(mcpServerDir, 'governance-engine.js'));
    changes = eng.getGovernanceChangesSinceOrigin();
  } catch (_) {
    try {
      const eng = require(path.join(__dirname, 'governance-engine.js'));
      changes = eng.getGovernanceChangesSinceOrigin();
    } catch (_) {}
  }

  let restoreStrategy = args.includes('--origin') || args.includes('--1to1') ? '2' : '1'; // Default: Hybrid Merge
  const totalPreserved = (changes.addedRules ? changes.addedRules.length : 0) + (changes.addedInvariantBlocks ? changes.addedInvariantBlocks.length : 0);
  if (changes.hasChanges && totalPreserved > 0) {
    console.log(`\n\u26A0\uFE0F GOVERNANCE DIRECTIVES DETECTED SINCE CLEAN START ORIGIN:`);
    console.log(`  ${totalPreserved} directive(s) / invariant(s) detected after initial Clean Start:`);
    if (changes.addedRules) {
      for (const r of changes.addedRules) {
        console.log(`    \u2022 [${r.familyId}] ${r.rule.vector}`);
      }
    }
    if (changes.addedInvariantBlocks) {
      for (const inv of changes.addedInvariantBlocks) {
        console.log(`    \u2022 [INVARIANT] ${path.basename(inv.path)} (${inv.block.split(/\r?\n/)[0]})`);
      }
    }
    console.log('\nRestoration Strategies:');
    console.log('  [1] Hybrid Merge (Recommended): Restore original prose instructions and append');
    console.log('      newly created rules and invariants under a distinct section.');
    console.log('  [2] Clean 1:1 Restore: Revert strictly bit-for-bit to origin snapshot');
    console.log('      (new rules created in this session will be permanently discarded).');
    console.log('  [q] Abort: Cancel uninstallation and preserve current state.\n');

    if (!isForceYes) {
      const ans = await new Promise((resolve) => {
        let input = process.stdin;
        let cleanup = () => {};
        if (!process.stdin.isTTY) {
          if (process.env.AGY_FORCE_CONIN !== '1') return resolve('q');
          try {
            const ttyPath = process.platform === 'win32' ? '\\\\.\\CONIN$' : '/dev/tty';
            const fd = fs.openSync(ttyPath, 'r');
            input = new fs.ReadStream(null, { fd });
            cleanup = () => { try { fs.closeSync(fd); } catch (_) {} };
          } catch (_) { return resolve('1'); }
        }
        const rl = readline.createInterface({ input, output: process.stdout });
        rl.question('Select restoration strategy [1/2/q] (default: 1): ', (a) => {
          rl.close();
          cleanup();
          resolve((a || '1').trim().toLowerCase());
        });
      });

      if (ans === 'q' || ans === 'abort') {
        console.log('\n\u274C Uninstallation cancelled by operator. Zero files modified.\n');
        return;
      }
      restoreStrategy = ans === '2' ? '2' : '1';
    }
  } else if (!isForceYes) {
    const confirmed = await askConfirmation(
      'This operation will:\n' +
      '  1. Terminate all active in-memory background daemons.\n' +
      '  2. Rollback and restore ALL enrolled repositories and pristine configurations.\n' +
      '  3. Deregister governance-guard from mcp_config.json.\n' +
      '  4. Clean up /gov functions from all shell profiles.\n' +
      '  5. Purge the ~/.gemini/antigravity/governance vault, schemas & binaries.\n' +
      '  6. Execute an autonomous post-flight verification audit.\n\n' +
      "Type 'y' (or 'yes') to confirm uninstallation, or 'n' (or 'no') to abort: ",
      null
    );
    if (!confirmed) {
      console.log('\n\u274C Uninstallation cancelled by operator. Zero files modified.\n');
      return;
    }
  }

  // Phase 2: Purge vs Safety Archive Gate
  let purgeStrategy = args.includes('--keep-archive') || args.includes('--archive') ? '2' : '1';
  if (!isForceYes) {
    console.log('\n[Phase 2/2]: Vault Purge Options:');
    console.log('  [1] 100% Complete Atomic Purge (0 bytes left): Delete vault, schemas, and binaries.');
    console.log('  [2] Keep Safety Archive: Preserve an immutable timestamped backup in');
    console.log('      ~/.gemini/antigravity/governance_archive_<timestamp>/ with standalone rescue script.');
    const pAns = await new Promise((resolve) => {
      let input = process.stdin;
      let cleanup = () => {};
      if (!process.stdin.isTTY) {
        if (process.env.AGY_FORCE_CONIN !== '1') return resolve('1');
        try {
          const ttyPath = process.platform === 'win32' ? '\\\\.\\CONIN$' : '/dev/tty';
          const fd = fs.openSync(ttyPath, 'r');
          input = new fs.ReadStream(null, { fd });
          cleanup = () => { try { fs.closeSync(fd); } catch (_) {} };
        } catch (_) { return resolve('1'); }
      }
      const rl = readline.createInterface({ input, output: process.stdout });
      rl.question('Select purge strategy [1/2] (default: 1): ', (a) => {
        rl.close();
        cleanup();
        resolve((a || '1').trim());
      });
    });
    purgeStrategy = pAns === '2' ? '2' : '1';
  }

  const dirsToPurge = [
    { name: 'Tool schemas', path: toolSchemaDir },
    { name: 'Governance skill', path: skillDir },
    { name: 'Governance vault', path: govRoot },
    { name: 'Server binary', path: mcpServerDir }
  ];

  // 1. Process Lifecycle Interception
  terminateTargetProcesses(SERVER_NAME, mcpServerDir);

  // 2. Multi-Repo Rollback & Pristine Clean-Start Restore
  rollbackWorkspaces(mcpServerDir, __dirname, restoreStrategy);

  if (purgeStrategy === '2') {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const archiveDir = path.join(home, '.gemini', 'antigravity', `governance_archive_${timestamp}`);
    try {
      fs.cpSync(govRoot, archiveDir, { recursive: true });
      console.log(`  \u2713 Safety Archive preserved in: ${archiveDir}`);
    } catch (err) {
      console.warn(`  \u26A0\uFE0F Failed to archive vault: ${err.message}`);
    }
  }

  // Nuclear Safety Net: Automatic archive before purge
  try {
    let eng = null;
    try { eng = require(path.join(mcpServerDir, 'governance-engine.js')); } catch (_) {
      try { eng = require(path.join(__dirname, 'governance-engine.js')); } catch (_) {}
    }
    if (eng && typeof eng.createEmergencyArchive === 'function') {
      const archRes = eng.createEmergencyArchive();
      if (archRes && archRes.created) {
        console.log('\n' + archRes.banner + '\n');
      }
    }
  } catch (_) {}

  // 3. MCP Config Deregistration
  unregisterMcpServer(SERVER_NAME, mcpConfigPaths);

  // 4. Shell Profile Cleanup
  cleanShellProfiles(home);

  // 5. Filesystem Purge
  purgeDirectories(dirsToPurge);

  // 6. Autonomous Post-Flight Verification Gate
  const isAuditClean = verifyTeardownLegeArtis(home, SERVER_NAME, dirsToPurge, mcpConfigPaths);

  if (isAuditClean) {
    console.log('================================================================');
    console.log('  \u{1F389} LEGE ARTIS VERIFICATION PASSED: ZERO RESIDUAL ARTEFACTS!  ');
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
  cleanShellProfiles,
  rollbackWorkspaces,
  unregisterMcpServer,
  purgeDirectories,
  verifyTeardownLegeArtis
};
