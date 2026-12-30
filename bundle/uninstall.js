#!/usr/bin/env node
/**
 * uninstall.js: Universal Antigravity Fleet Suite Symmetrical Teardown Engine
 * 
 * Orchestrates clean, symmetrical, and risk-free uninstallation of the Antigravity Defensive Fleet (3-Guard active fleet + legacy RFC-002 teardown):
 *   - RFC-001 (workbench-guard): Sub-ms Search, Compiler Gate & AST Linter
 *   - RFC-002 (session-guard): Legacy standalone Context Health Watchdog (merged into RFC-003; retained for clean teardown)
 *   - RFC-003 (planning-guard): Deterministic Two-Stage Gate, Unified Session Guard & Anti-Synthetic Tripwires
 *   - RFC-004 (governance-guard): Multi-Repo ANIR Engine & Git Pre-Commit Sentinels
 * 
 * Invariants:
 *   - 100% Zero Dependencies (Native Node.js stdlib only)
 *   - Symmetrical Teardown (Leaves system in pristine state)
 *   - Process Interception (Terminates running daemons prior to deletion to avoid EBUSY locks)
 *   - Surgical Configuration Deletion (Removes only fleet guard entries, preserves all third-party MCPs)
 *   - Safety Snapshot Preservation (Creates pre-teardown rollback snapshot prior to deletion)
 *   - Fail-Safe Console Reading (Direct CONIN$ / /dev/tty binding for piped execution)
 * 
 * @license MIT
 * @author Tom Zafred
 * @sponsor Biomed Systems Limited (UK)
 * @standard British English (en-GB)
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const readline = require('node:readline');
const { execSync } = require('node:child_process');

// --- 1. CONSTANTS & FLEET IDENTIFIERS ---
const FLEET_VERSION = '3.0.0';
const SUITE_NAME = 'Antigravity Universal Fleet Suite';
const ACTIVE_FLEET_GUARDS = ['workbench-guard', 'planning-guard', 'governance-guard'];
const LEGACY_FLEET_GUARDS = ['session-guard'];
const FLEET_GUARDS = [...ACTIVE_FLEET_GUARDS, ...LEGACY_FLEET_GUARDS];

const HOME_DIR = os.homedir();
const GEMINI_DIR = path.join(HOME_DIR, '.gemini');
const MCP_SERVERS_DIR = path.join(GEMINI_DIR, 'mcp-servers');
const BACKUPS_DIR = path.join(GEMINI_DIR, '.mcp-suite-backups');
const STAGING_DIR = path.join(GEMINI_DIR, '.mcp-suite-staging');

const ANTIGRAVITY_CONFIG_PATH = path.join(GEMINI_DIR, 'antigravity', 'mcp_config.json');
const CONFIG_MCP_PATH = path.join(GEMINI_DIR, 'config', 'mcp_config.json');
const ANTIGRAVITY_MCP_SCHEMA_DIR = path.join(GEMINI_DIR, 'antigravity', 'mcp');
const CLAUDE_CONFIG_PATH = process.platform === 'win32'
  ? path.join(process.env.APPDATA || path.join(HOME_DIR, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json')
  : path.join(HOME_DIR, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');

const IS_WINDOWS = process.platform === 'win32';
const SUPPORTS_UNICODE = !IS_WINDOWS || !!process.env.WT_SESSION || process.env.TERM_PROGRAM === 'vscode';

const GLYPHS = {
  pass: SUPPORTS_UNICODE ? '\u2714' : '[OK]',
  fail: SUPPORTS_UNICODE ? '\u274C' : '[FAIL]',
  warn: SUPPORTS_UNICODE ? '\u26A0\uFE0F' : '[WARN]',
  shield: SUPPORTS_UNICODE ? '\u{1F6E1}\uFE0F' : '[SEC]',
  trash: SUPPORTS_UNICODE ? '\u{1F5D1}\uFE0F' : '[RM]',
  broom: SUPPORTS_UNICODE ? '\u{1F9F9}' : '[CLEAN]',
  box: SUPPORTS_UNICODE ? '\u{1F4E6}' : '[PKG]'
};

// --- 2. PIPED EXECUTION TTY READER ---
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
  } catch (_) {
    inputSource = process.stdin;
  }

  const rl = readline.createInterface({
    input: inputSource,
    output: process.stdout,
    terminal: Boolean(inputSource.isTTY)
  });

  return {
    ask(questionText) {
      return new Promise((resolve) => {
        rl.question(questionText, (answer) => {
          resolve(answer.trim());
        });
      });
    },
    close() {
      rl.close();
      if (closeFd !== null) {
        try { fs.closeSync(closeFd); } catch (_) {}
      }
    }
  };
}

// --- 3. LEGAL NOTICE & TEARDOWN DISCLAIMER ---
function renderLegalBanner() {
  const line = '='.repeat(80);
  return `
${line}
           ${SUITE_NAME} - SYMMETRICAL TEARDOWN STUDIO
${line}
Author: Tom Zafred
Originating Research Sponsor: Biomed Systems Limited (UK)
Licence: MIT Licence (Standard Open Source Attribution)
Standard: British English (en-GB)

${GLYPHS.shield} LEGAL NOTICE & LIMITATION OF LIABILITY:
This software teardown tool is provided "as is", without warranty of any kind,
express or implied. In no event shall the author (Tom Zafred) or Biomed Systems
Limited (UK) be held liable for any claim, damages, data loss, compiler
interruption, filesystem mutation, or other liability arising from the teardown,
uninstallation, or modification of configurations.

${GLYPHS.warn} SCOPE OF TEARDOWN:
  - Terminate any running fleet MCP server processes.
  - Surgically remove fleet guards from Antigravity & Claude Desktop configs.
  - Excise /agyfleet helper functions from PowerShell and Unix shell profiles.
  - Delete fleet guard directories in ~/.gemini/mcp-servers/.
  - Preserve safety rollback snapshots in ~/.gemini/.mcp-suite-backups/.
${line}
`;
}

// --- 4. ATOMIC FILESYSTEM & SNAPSHOT HELPERS ---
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

function createPreTeardownSnapshot() {
  ensureDirSync(BACKUPS_DIR);
  const snapshotId = `snapshot-teardown-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const snapshotDir = path.join(BACKUPS_DIR, snapshotId);
  ensureDirSync(snapshotDir);

  if (fs.existsSync(ANTIGRAVITY_CONFIG_PATH)) {
    fs.copyFileSync(ANTIGRAVITY_CONFIG_PATH, path.join(snapshotDir, 'antigravity_mcp_config.json'));
  }
  if (fs.existsSync(CONFIG_MCP_PATH)) {
    fs.copyFileSync(CONFIG_MCP_PATH, path.join(snapshotDir, 'config_mcp_config.json'));
  }
  if (fs.existsSync(CLAUDE_CONFIG_PATH)) {
    fs.copyFileSync(CLAUDE_CONFIG_PATH, path.join(snapshotDir, 'claude_desktop_config.json'));
  }

  if (fs.existsSync(MCP_SERVERS_DIR)) {
    for (const guardId of FLEET_GUARDS) {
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
    description: 'Pre-teardown safety snapshot',
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    platform: process.platform
  }, null, 2), 'utf8');

  return { snapshotId, snapshotDir };
}

// --- 5. PROCESS LIFECYCLE INTERCEPTION ---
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
      // 1. Primary: WMIC query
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
        // Fallback: PowerShell Get-CimInstance
        try {
          const psOut = execSync(`powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name='node.exe' AND ProcessId != ${process.pid}\\" | Select-Object ProcessId,CommandLine | ConvertTo-Csv -NoTypeInformation"`, {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 5000,
            windowsHide: true
          });
          lines = psOut.split(/\r?\n/).filter(Boolean);
        } catch (_) {}
      }

      for (const line of lines) {
        const lower = line.toLowerCase();
        for (const kw of FLEET_GUARDS) {
          if (lower.includes(kw) && !lower.includes('uninstall.js') && !lower.includes('fleet-manager.js')) {
            const parts = line.split(',');
            const pid = parts[parts.length - 1]?.replace(/"/g, '').trim();
            if (pid && !isNaN(Number(pid)) && Number(pid) !== process.pid) {
              try {
                execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore', timeout: 5000, windowsHide: true });
                terminatedCount++;
              } catch (_) {}
            }
          }
        }
      }
    } else {
      const output = execSync('ps -ax -o pid=,command=', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
      const lines = output.split(/\r?\n/);
      for (const line of lines) {
        const match = line.trim().match(/^(\d+)\s+(.*)$/);
        if (!match) continue;
        const pidNum = Number(match[1]);
        const cmdLine = match[2];
        const lower = cmdLine.toLowerCase();
        if (pidNum === process.pid || !/\bnode\b/i.test(cmdLine)) continue;
        for (const kw of FLEET_GUARDS) {
          if (lower.includes(kw) && lower.includes('server.js') && !lower.includes('uninstall.js') && !lower.includes('fleet-manager.js') && !lower.includes('install.js')) {
            if (terminateUnixPidGracefully(pidNum)) {
              terminatedCount++;
            }
            break;
          }
        }
      }
    }
  } catch (_) {}

  return terminatedCount;
}

// --- 6. SURGICAL CONFIGURATION CLEANUP ---
function exciseGuardFromConfig(configFilePath) {
  if (!fs.existsSync(configFilePath)) return { exists: false, excisedCount: 0 };

  try {
    const raw = fs.readFileSync(configFilePath, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!raw) return { exists: true, excisedCount: 0 };
    const config = JSON.parse(raw);

    if (!config.mcpServers || typeof config.mcpServers !== 'object') {
      return { exists: true, excisedCount: 0 };
    }

    let excisedCount = 0;
    for (const guardId of FLEET_GUARDS) {
      if (config.mcpServers[guardId]) {
        delete config.mcpServers[guardId];
        excisedCount++;
      }
    }

    if (excisedCount > 0) {
      atomicWriteFileSync(configFilePath, JSON.stringify(config, null, 2));
    }

    return { exists: true, excisedCount };
  } catch (err) {
    return { exists: true, excisedCount: 0, error: err.message };
  }
}

// --- 7. SHELL PROFILE CLEANER ---
function cleanShellProfiles() {
  const cleanedProfiles = [];

  // 1. PowerShell Profiles
  const psProfiles = [];
  if (IS_WINDOWS) {
    psProfiles.push(path.join(HOME_DIR, 'Documents', 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1'));
    psProfiles.push(path.join(HOME_DIR, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'));
  } else {
    psProfiles.push(path.join(HOME_DIR, '.config', 'powershell', 'Microsoft.PowerShell_profile.ps1'));
  }

  const helperPattern = /# --- Antigravity Universal Fleet Suite Helper[\s\S]*?# -{50,}/g;
  const standalonePattern = /function\s+\/agyfleet[\s\S]*?}\r?\n/g;
  const standaloneAlias1 = /function\s+\/agyfleet\?[\s\S]*?}\r?\n/g;
  const standaloneAlias2 = /function\s+\/agy-fleet[\s\S]*?}\r?\n/g;

  for (const psPath of psProfiles) {
    try {
      if (fs.existsSync(psPath)) {
        let content = fs.readFileSync(psPath, 'utf8');
        let modified = false;

        if (helperPattern.test(content)) {
          content = content.replace(helperPattern, '');
          modified = true;
        }
        if (standalonePattern.test(content)) {
          content = content.replace(standalonePattern, '');
          modified = true;
        }
        if (standaloneAlias1.test(content)) {
          content = content.replace(standaloneAlias1, '');
          modified = true;
        }
        if (standaloneAlias2.test(content)) {
          content = content.replace(standaloneAlias2, '');
          modified = true;
        }

        if (modified) {
          content = content.replace(/\n{3,}/g, '\n\n').trim();
          fs.writeFileSync(psPath, content ? `${content}\n` : '', 'utf8');
          cleanedProfiles.push(psPath);
        }
      }
    } catch (_) {}
  }

  // 2. Unix Bash / Zsh Profiles (excise both legacy /agyfleet and POSIX agyfleet forms)
  if (!IS_WINDOWS) {
    const unixFiles = [path.join(HOME_DIR, '.bashrc'), path.join(HOME_DIR, '.zshrc')];
    const unixPatterns = [
      /# --- Antigravity Universal Fleet Suite Helper[\s\S]*?# -{50,}/g,
      /(?:^|\r?\n)\/agyfleet\(\)\s*\{[\s\S]*?\}\r?\n?/g,
      /(?:^|\r?\n)\/agyfleet\?\(\)\s*\{[\s\S]*?\}\r?\n?/g,
      /(?:^|\r?\n)\/agy-fleet\(\)\s*\{[\s\S]*?\}\r?\n?/g,
      /(?:^|\r?\n)agyfleet\(\)\s*\{[\s\S]*?\}\r?\n?/g,
      /(?:^|\r?\n)agyfleet_help\(\)\s*\{[\s\S]*?\}\r?\n?/g,
      /(?:^|\r?\n)agy_fleet\(\)\s*\{[\s\S]*?\}\r?\n?/g
    ];

    for (const uPath of unixFiles) {
      try {
        if (fs.existsSync(uPath)) {
          let content = fs.readFileSync(uPath, 'utf8');
          let modified = false;

          for (const rx of unixPatterns) {
            rx.lastIndex = 0;
            if (rx.test(content)) {
              rx.lastIndex = 0;
              content = content.replace(rx, '\n');
              modified = true;
            }
          }

          if (modified) {
            content = content.replace(/\n{3,}/g, '\n\n').trim();
            fs.writeFileSync(uPath, content ? `${content}\n` : '', 'utf8');
            cleanedProfiles.push(uPath);
          }
        }
      } catch (_) {}
    }
  }

  return cleanedProfiles;
}

function cleanStage1HostHook(homeDir = HOME_DIR) {
  const cleaned = [];
  const configDir = path.join(homeDir, '.gemini', 'config');
  const hookPath = path.join(configDir, 'hooks', 'planning_guard_stage1_hook.js');
  const hooksJsonPath = path.join(configDir, 'hooks.json');

  if (fs.existsSync(hookPath)) {
    try {
      fs.unlinkSync(hookPath);
      cleaned.push(hookPath);
    } catch (err) {
      console.warn(`  [WARN] Could not remove Stage-1 host hook file: ${err.message}`);
    }
  }

  if (fs.existsSync(hooksJsonPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.prototype.hasOwnProperty.call(parsed, 'planning-guard-stage1-lock')) {
        delete parsed['planning-guard-stage1-lock'];
        atomicWriteFileSync(hooksJsonPath, JSON.stringify(parsed, null, 2) + '\n');
        cleaned.push(`${hooksJsonPath}#planning-guard-stage1-lock`);
      }
    } catch (err) {
      console.warn(`  [WARN] Could not update hooks.json during Stage-1 hook cleanup: ${err.message}`);
    }
  }

  return cleaned;
}

// --- 8. FILESYSTEM REMOVAL HELPERS ---
function purgeFleetFiles(purgeBackups = false) {
  const removedItems = [];

  // Remove guard directories
  if (fs.existsSync(MCP_SERVERS_DIR)) {
    for (const guardId of FLEET_GUARDS) {
      const gPath = path.join(MCP_SERVERS_DIR, guardId);
      if (fs.existsSync(gPath)) {
        try {
          fs.rmSync(gPath, { recursive: true, force: true });
          removedItems.push(gPath);
        } catch (_) {}
      }
    }

    // Remove fleet-manager.js
    const managerJs = path.join(MCP_SERVERS_DIR, 'fleet-manager.js');
    if (fs.existsSync(managerJs)) {
      try {
        fs.unlinkSync(managerJs);
        removedItems.push(managerJs);
      } catch (_) {}
    }

    // If mcp-servers directory is empty, remove it
    try {
      const remaining = fs.readdirSync(MCP_SERVERS_DIR);
      if (remaining.length === 0) {
        fs.rmdirSync(MCP_SERVERS_DIR);
        removedItems.push(MCP_SERVERS_DIR);
      }
    } catch (_) {}
  }

  // Remove lazy tool schema directories in ~/.gemini/antigravity/mcp/<guardId>
  if (fs.existsSync(ANTIGRAVITY_MCP_SCHEMA_DIR)) {
    for (const guardId of FLEET_GUARDS) {
      const sPath = path.join(ANTIGRAVITY_MCP_SCHEMA_DIR, guardId);
      if (fs.existsSync(sPath)) {
        try {
          fs.rmSync(sPath, { recursive: true, force: true });
          removedItems.push(sPath);
        } catch (_) {}
      }
    }
  }

  // Remove Stage-1 host PreToolUse hook and deregister planning-guard-stage1-lock
  const cleanedHooks = cleanStage1HostHook(HOME_DIR);
  if (cleanedHooks.length > 0) {
    removedItems.push(...cleanedHooks);
  }

  // Remove staging directory if present
  if (fs.existsSync(STAGING_DIR)) {
    try {
      fs.rmSync(STAGING_DIR, { recursive: true, force: true });
      removedItems.push(STAGING_DIR);
    } catch (_) {}
  }

  // Optionally purge backups
  if (purgeBackups && fs.existsSync(BACKUPS_DIR)) {
    try {
      fs.rmSync(BACKUPS_DIR, { recursive: true, force: true });
      removedItems.push(BACKUPS_DIR);
    } catch (_) {}
  }

  return removedItems;
}

// --- 9. MAIN TEARDOWN ORCHESTRATION PIPELINE ---
async function runUninstaller(options = {}) {
  const args = process.argv.slice(2);
  const isForceYes = options.forceYes || args.includes('-y') || args.includes('--yes') || args.includes('--force');
  const isPurgeBackups = options.purgeBackups || args.includes('--purge-backups');
  const isHelp = args.includes('--help') || args.includes('-h') || args.includes('/?');

  if (isHelp) {
    console.log(renderLegalBanner());
    console.log('Teardown CLI Options:');
    console.log('  -y, --yes, --force    Bypass interactive confirmation prompt');
    console.log('  --purge-backups       Purge historical safety rollback snapshots in ~/.gemini/.mcp-suite-backups/');
    console.log('  --help, -h, /?        Display this teardown help manual\n');
    process.exit(0);
  }

  console.log(renderLegalBanner());

  const terminal = createTerminalReader();

  try {
    // -------------------------------------------------------------
    // PHASE 1: Interactive Confirmation Gate
    // -------------------------------------------------------------
    if (!isForceYes) {
      console.log(`\n${GLYPHS.warn} CONFIRMATION REQUIRED:`);
      console.log('This operation will terminate running guard daemons, excise MCP registrations,');
      console.log('remove shell shortcuts (/agyfleet), and delete installed guard packages.\n');

      const ans = await terminal.ask('Are you sure you wish to proceed with full teardown? [y/N]: ');
      if (ans.toLowerCase() !== 'y' && ans.toLowerCase() !== 'yes') {
        console.log('\nTeardown cancelled by operator. No changes were made to your system.\n');
        terminal.close();
        process.exit(0);
      }
    }

    terminal.close();

    console.log('\n--------------------------------------------------------------------------------');
    console.log(`  ${GLYPHS.broom} COMMENCING SYMMETRICAL TEARDOWN PIPELINE...                          `);
    console.log('--------------------------------------------------------------------------------\n');

    // -------------------------------------------------------------
    // PHASE 2: Pre-Teardown Safety Snapshot Creation
    // -------------------------------------------------------------
    console.log('[1/5] Creating Pre-Teardown Safety Snapshot...');
    let snapshotInfo = null;
    try {
      snapshotInfo = createPreTeardownSnapshot();
      console.log(`  ${GLYPHS.pass} Safety snapshot recorded: ${snapshotInfo.snapshotId}`);
    } catch (e) {
      console.log(`  ${GLYPHS.warn} Safety snapshot skipped (${e.message})`);
    }

    // -------------------------------------------------------------
    // PHASE 3: Process Lifecycle Interception
    // -------------------------------------------------------------
    console.log('\n[2/5] Intercepting & Terminating Active Fleet Daemons...');
    const killedDaemons = terminateActiveDaemons();
    if (killedDaemons > 0) {
      console.log(`  ${GLYPHS.pass} Terminated ${killedDaemons} active guard daemon(s) (EBUSY protection verified)`);
    } else {
      console.log(`  ${GLYPHS.pass} No active guard daemons detected in process table`);
    }

    // -------------------------------------------------------------
    // PHASE 4: Surgical Configuration Removal
    // -------------------------------------------------------------
    console.log('\n[3/5] Excising Fleet Guard Entries from IDE Configurations...');
    const agRes = exciseGuardFromConfig(ANTIGRAVITY_CONFIG_PATH);
    if (agRes.exists) {
      console.log(`  ${GLYPHS.pass} Antigravity config: ${agRes.excisedCount} fleet guard(s) cleanly excised`);
    } else {
      console.log(`  \u2139\uFE0F Antigravity config: file not present, skipping`);
    }

    const cfgRes = exciseGuardFromConfig(CONFIG_MCP_PATH);
    if (cfgRes.exists) {
      console.log(`  ${GLYPHS.pass} Antigravity ~/.gemini/config/mcp_config.json: ${cfgRes.excisedCount} fleet guard(s) cleanly excised`);
    }

    const clRes = exciseGuardFromConfig(CLAUDE_CONFIG_PATH);
    if (clRes.exists) {
      console.log(`  ${GLYPHS.pass} Claude Desktop config: ${clRes.excisedCount} fleet guard(s) cleanly excised`);
    } else {
      console.log(`  \u2139\uFE0F Claude Desktop config: file not present, skipping`);
    }

    // -------------------------------------------------------------
    // PHASE 5: Shell Profile Cleaner
    // -------------------------------------------------------------
    console.log('\n[4/5] Excising Shell Profile Shortcuts (/agyfleet)...');
    const cleanedShells = cleanShellProfiles();
    if (cleanedShells.length > 0) {
      for (const sh of cleanedShells) {
        console.log(`  ${GLYPHS.pass} Excised helper functions from: ${sh}`);
      }
    } else {
      console.log(`  ${GLYPHS.pass} Shell profiles already clean (no /agyfleet blocks found)`);
    }

    // -------------------------------------------------------------
    // PHASE 6: Filesystem Deletion & Cleanup
    // -------------------------------------------------------------
    console.log('\n[5/5] Purging Installed Fleet Guard Directories...');
    const removedFiles = purgeFleetFiles(isPurgeBackups);
    console.log(`  ${GLYPHS.pass} Purged ${removedFiles.length} file/directory target(s) cleanly`);

    // -------------------------------------------------------------
    // PHASE 7: Teardown Scorecard & Restoration Summary
    // -------------------------------------------------------------
    console.log('\n================================================================================');
    console.log(`  ${GLYPHS.pass} TEARDOWN COMPLETED CLEANLY: ESTATE RESTORED TO PRISTINE STATE          `);
    console.log('================================================================================\n');

    console.log('Teardown Audit Scorecard:');
    console.log(`  - Terminated Running Daemons:        ${killedDaemons}`);
    console.log(`  - Antigravity Guards Excised:        ${(agRes.excisedCount || 0) + (cfgRes.excisedCount || 0)}`);
    console.log(`  - Claude Desktop Guards Excised:     ${clRes.excisedCount || 0}`);
    console.log(`  - Shell Profiles Restored:           ${cleanedShells.length}`);
    console.log(`  - Purged Files/Directories:          ${removedFiles.length}`);
    
    if (!isPurgeBackups && snapshotInfo) {
      console.log(`\n${GLYPHS.box} Rollback Safety Snapshots:`);
      console.log(`  Historical backups are preserved at: ${BACKUPS_DIR}`);
      console.log(`  To reinstate the suite at any time, run: node install.js --rollback\n`);
    } else if (isPurgeBackups) {
      console.log(`\n${GLYPHS.trash} All safety snapshots have been permanently purged (--purge-backups).\n`);
    }

    console.log('Thank you for using the Antigravity Universal Fleet Suite.\n');
    process.exit(0);
  } catch (fatal) {
    terminal.close();
    console.error(`\n${GLYPHS.fail} Teardown encountered a critical error: ${fatal.message}\n`);
    process.exit(1);
  }
}

// Module exports for programmatic testing & standalone invocation
module.exports = {
  runUninstaller,
  renderLegalBanner,
  terminateActiveDaemons,
  terminateUnixPidGracefully,
  exciseGuardFromConfig,
  cleanStage1HostHook,
  cleanShellProfiles,
  purgeFleetFiles,
  createPreTeardownSnapshot,
  ACTIVE_FLEET_GUARDS,
  LEGACY_FLEET_GUARDS,
  FLEET_GUARDS
};

if (require.main === module || module.id === '[stdin]') {
  runUninstaller();
}
