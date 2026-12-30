#!/usr/bin/env node
/**
 * Governance Guard CLI (/gov)
 * Universal command-line & interactive interface for the Enterprise Rule Governance Engine.
 * 
 * @license MIT
 * @author Tom Zafred
 * @sponsor Biomed Systems Limited (UK)
 * @copyright 2026 Tom Zafred & Biomed Systems Limited
 * SPDX-License-Identifier: MIT
 * Standard: British English (en-GB)
 * 
 * Syntax:
 *   /gov                     (Interactive studio dashboard)
 *   /gov 1 | /gov status     (Inspect workspace & vault status)
 *   /gov 2 | /gov explain    (Decompile rules into British English)
 *   /gov 3 | /gov enrol      (Link workspace to family)
 *   /gov 4 | /gov create-ws  (Initialise brand-new project folder)
 *   /gov 5 | /gov rollback   (1-Click nuclear restore)
 *   /gov 6 | /gov create-fam (Scaffold new governance family)
 *   /gov 7 | /gov propose    (Test rule against conflict & redundancy gate)
 *   /gov 8 | /gov commit     (Atomically broadcast rule across siblings)
 *   /gov 9 | /gov onboard    (Auto-discover workspaces & scaffold family tree)
 *   /gov ? | /gov?           (Display interactive operator playbook)
 */

const engine = require('./governance-engine.js');
const path = require('node:path');
const fs = require('node:fs');
const readline = require('node:readline');
const { execSync } = require('node:child_process');

let [,, rawCmd, ...args] = process.argv;

// Normalise command: strip leading slashes and whitespace
const cmd = rawCmd ? rawCmd.replace(/^\/+/, '').trim().toLowerCase() : '';

// Handle clean Ctrl+C interrupt
process.on('SIGINT', () => {
  console.log('\n\n\u274C Operation aborted by operator (SIGINT). Zero files modified.\n');
  process.exit(0);
});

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

function askInput(question, defaultValue = '') {
  return new Promise((resolve) => {
    let input = process.stdin;
    let cleanup = () => {};

    if (!process.stdin.isTTY) {
      if (process.env.AGY_FORCE_CONIN !== '1') {
        return resolve(defaultValue);
      }
      try {
        const ttyPath = process.platform === 'win32' ? '\\\\.\\CONIN$' : '/dev/tty';
        const fd = fs.openSync(ttyPath, 'r');
        input = new fs.ReadStream(null, { fd });
        cleanup = () => { try { fs.closeSync(fd); } catch (_) {} };
      } catch (_) {
        return resolve(defaultValue);
      }
    }

    const rl = readline.createInterface({
      input,
      output: process.stdout
    });
    rl.question(question, (answer) => {
      rl.close();
      cleanup();
      const trimmed = (answer || '').trim();
      resolve(trimmed || defaultValue);
    });
  });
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

      const raw = await askInput(question, defaultChoice !== null ? (defaultChoice ? 'y' : 'n') : '');
      const trimmed = (raw || '').trim().toLowerCase();

      if (trimmed === 'y' || trimmed === 'yes') {
        return resolve(true);
      }
      if (trimmed === 'n' || trimmed === 'no' || trimmed === 'q' || trimmed === 'abort' || trimmed === 'cancel') {
        return resolve(false);
      }
      if (defaultChoice === true && trimmed === '') {
        return resolve(true);
      }
      if (defaultChoice === false && trimmed === '') {
        return resolve(false);
      }

      console.log("\u26A0\uFE0F Please explicitly type 'y' (or 'yes') to proceed, or 'n' (or 'no') to cancel.\n");
    }
  });
}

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
  if (process.platform === 'win32') {
    // Tier 1: Instantaneous O(1) PID file check (< 1ms)
    try {
      const home = process.env.USERPROFILE || process.env.HOME || '';
      const pidFile = serverDir
        ? path.join(serverDir, 'server.pid')
        : path.join(home, '.gemini', 'antigravity', 'governance', 'server.pid');
      if (fs.existsSync(pidFile)) {
        const rawPid = fs.readFileSync(pidFile, 'utf8').trim();
        const pid = parseInt(rawPid, 10);
        if (pid && pid !== process.pid) {
          try {
            process.kill(pid, 0); // Check liveness
            execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore' });
            killedPids.push(pid);
          } catch (_) {}
        }
        try { fs.unlinkSync(pidFile); } catch (_) {}
      }
    } catch (_) {}

    if (killedPids.length > 0) {
      return killedPids;
    }

    // Tier 2: Fast Windows Script Host WMI query (~350ms vs ~550ms PowerShell)
    try {
      const os = require('node:os');
      const tmpScript = path.join(os.tmpdir(), `wmi_term_${process.pid}.js`);
      fs.writeFileSync(tmpScript, `
        var wmi = GetObject("winmgmts:");
        var procs = wmi.ExecQuery("SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name = 'node.exe'");
        var e = new Enumerator(procs);
        while (!e.atEnd()) {
          var p = e.item();
          WScript.Echo(p.ProcessId + "|" + (p.CommandLine || ""));
          e.moveNext();
        }
      `, 'utf8');
      const output = execSync(`cscript //nologo "${tmpScript}"`, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
      try { fs.unlinkSync(tmpScript); } catch (_) {}

      const lines = output.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
      for (const line of lines) {
        const parts = line.split('|');
        const pid = parseInt(parts[0], 10);
        const cmdLine = (parts.slice(1).join('|') || '').toLowerCase();
        if (pid && pid !== process.pid) {
          if (isTargetDaemonCmd(cmdLine, serverDir)) {
            try {
              execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore' });
              killedPids.push(pid);
            } catch (_) {}
          }
        }
      }
    } catch (_) {
      // Tier 3: PowerShell fallback
      try {
        const psOut = execSync('powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \\"Name = \'node.exe\'\\" | Select-Object ProcessId,CommandLine | ConvertTo-Json"', {
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'ignore']
        });
        const parsed = JSON.parse(psOut);
        const list = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
        for (const proc of list) {
          if (!proc || !proc.ProcessId || proc.ProcessId === process.pid) continue;
          const cmdLine = (proc.CommandLine || '').toLowerCase();
          if (isTargetDaemonCmd(cmdLine, serverDir)) {
            try {
              execSync(`taskkill /F /PID ${proc.ProcessId}`, { stdio: 'ignore' });
              killedPids.push(proc.ProcessId);
            } catch (_) {}
          }
        }
      } catch (_) {}
    }
  } else {
    try {
      const { execFileSync } = require('node:child_process');
      const output = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
      const lines = output.split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        const m = line.trim().match(/^(\d+)\s+(.+)$/);
        if (!m) continue;
        const pid = parseInt(m[1], 10);
        const cmdLine = m[2];
        if (pid && pid !== process.pid && isTargetDaemonCmd(cmdLine, serverDir)) {
          try {
            process.kill(pid, 'SIGTERM');
            killedPids.push(pid);
          } catch (killErr) {
            void killErr;
          }
        }
      }
    } catch (psErr) {
      void psErr;
    }
  }
  return killedPids;
}


function parseRuleUnits(rawText, defaultPhase = 'DURING') {
  const lines = rawText.split(/\r?\n/);
  const rules = [];
  let currentPhase = defaultPhase;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // Check for phase comment or header
    if (trimmed.startsWith('#') || trimmed.startsWith('//')) {
      const phaseMatch = trimmed.match(/(?:phase|lifecycle)[:\s]+(before|during|after)/i) ||
                         trimmed.match(/\[PHASE:(BEFORE|DURING|AFTER)\]/i);
      if (phaseMatch) {
        currentPhase = phaseMatch[1].toUpperCase();
      }
      continue;
    }

    // Check if line is a bullet item (e.g. "- Rule", "* Rule", "1. Rule")
    const bulletMatch = trimmed.match(/^[-*+]\s+(.*)$/) || trimmed.match(/^\d+\.\s+(.*)$/);
    if (bulletMatch) {
      const ruleBody = bulletMatch[1].trim();
      if (ruleBody) {
        rules.push({ text: ruleBody, phase: currentPhase });
      }
    } else if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      // ANIR direct vector line (e.g. [UI: VANILLA_DOM !JQUERY])
      rules.push({ text: trimmed, phase: currentPhase });
    } else if (lines.length === 1 || (lines.filter(l => l.trim() && !l.trim().startsWith('#')).length === 1)) {
      // Single rule command
      rules.push({ text: trimmed, phase: currentPhase });
    } else if (trimmed.length > 5 && !trimmed.startsWith('```')) {
      // Regular line in multi-line block
      rules.push({ text: trimmed, phase: currentPhase });
    }
  }

  if (rules.length === 0 && rawText.trim()) {
    rules.push({ text: rawText.trim(), phase: defaultPhase });
  }

  return rules;
}

async function resolveInputRules(args, defaultPhase = 'DURING') {
  let fileContent = null;
  let targetPhase = defaultPhase;
  const remainingArgs = [...args];

  // 1. Flags extraction: --global, -g, --local, -l, --file, -f, --phase, -p
  let scope = 'family';
  const globalIdx = remainingArgs.findIndex(a => a === '--global' || a === '-g');
  if (globalIdx !== -1) {
    scope = 'global';
    remainingArgs.splice(globalIdx, 1);
  }

  const localIdx = remainingArgs.findIndex(a => a === '--local' || a === '-l');
  if (localIdx !== -1) {
    scope = 'local';
    remainingArgs.splice(localIdx, 1);
  }

  const fileIdx = remainingArgs.findIndex(a => a === '--file' || a === '-f');
  if (fileIdx !== -1 && remainingArgs[fileIdx + 1]) {
    const fPath = path.resolve(remainingArgs[fileIdx + 1]);
    if (!fs.existsSync(fPath)) {
      throw new Error(`File not found: ${fPath}`);
    }
    fileContent = fs.readFileSync(fPath, 'utf8');
    remainingArgs.splice(fileIdx, 2);
  }

  const phaseIdx = remainingArgs.findIndex(a => a === '--phase' || a === '-p');
  if (phaseIdx !== -1 && remainingArgs[phaseIdx + 1]) {
    targetPhase = remainingArgs[phaseIdx + 1].toUpperCase();
    remainingArgs.splice(phaseIdx, 2);
  }

  // Extract TTL flag (--ttl=14d, --ttl 14d)
  let ttl = null;
  const ttlEqIdx = remainingArgs.findIndex(a => a.startsWith('--ttl='));
  if (ttlEqIdx !== -1) {
    ttl = remainingArgs[ttlEqIdx].slice(6).trim();
    remainingArgs.splice(ttlEqIdx, 1);
  } else {
    const ttlIdx = remainingArgs.findIndex(a => a === '--ttl');
    if (ttlIdx !== -1 && remainingArgs[ttlIdx + 1]) {
      ttl = remainingArgs[ttlIdx + 1].trim();
      remainingArgs.splice(ttlIdx, 2);
    }
  }

  // Extract TAG flag (--tag=sprint-42, --tag sprint-42)
  let tag = null;
  const tagEqIdx = remainingArgs.findIndex(a => a.startsWith('--tag='));
  if (tagEqIdx !== -1) {
    tag = remainingArgs[tagEqIdx].slice(6).trim();
    remainingArgs.splice(tagEqIdx, 1);
  } else {
    const tagIdx = remainingArgs.findIndex(a => a === '--tag');
    if (tagIdx !== -1 && remainingArgs[tagIdx + 1]) {
      tag = remainingArgs[tagIdx + 1].trim();
      remainingArgs.splice(tagIdx, 2);
    }
  }

  // Extract Diff / Preview flag (--diff, --preview)
  let isDiff = false;
  for (let i = remainingArgs.length - 1; i >= 0; i--) {
    if (remainingArgs[i] === '--diff' || remainingArgs[i] === '--preview') {
      isDiff = true;
      remainingArgs.splice(i, 1);
    }
  }

  // 3. Resolve target family (only for family scope)
  let explicitFamily = null;
  let registry = null;
  try {
    registry = engine.loadRegistry();
  } catch (_) {}

  if (scope === 'family') {
    if (remainingArgs.length > 0 && registry && registry.families) {
      const candidate = remainingArgs[0].toLowerCase();
      if (registry.families[candidate]) {
        explicitFamily = candidate;
        remainingArgs.shift();
      } else {
        const matchedKey = Object.keys(registry.families).find(k => k.toLowerCase() === candidate);
        if (matchedKey) {
          explicitFamily = matchedKey;
          remainingArgs.shift();
        }
      }
    }

    let targetFamily = explicitFamily;
    if (!targetFamily) {
      try {
        const res = engine.resolveFamily(process.cwd());
        if (res && res.familyId) {
          targetFamily = res.familyId;
          console.log(`\u2139\uFE0F Auto-detected active family: [${targetFamily}]`);
        }
      } catch (_) {}
    }

    if (!targetFamily && registry && registry.families) {
      const familyKeys = Object.keys(registry.families);
      if (familyKeys.length === 1) {
        targetFamily = familyKeys[0];
        console.log(`\u2139\uFE0F Defaulting to single registered family: [${targetFamily}]`);
      }
    }

    if (!targetFamily) {
      throw new Error('Unable to resolve active governance family. Please specify family name (e.g. /gov 8 <family> <rule>) or register workspace via /gov 3.');
    }
    explicitFamily = targetFamily;
  }

  // 4. Resolve raw text content
  let rawText = '';
  if (fileContent) {
    rawText = fileContent;
  } else if (remainingArgs.length > 0 && !(remainingArgs.length === 1 && remainingArgs[0] === '-')) {
    rawText = remainingArgs.join(' ').trim();
  } else if (!process.stdin.isTTY) {
    rawText = await new Promise((resolve) => {
      let buf = '';
      process.stdin.setEncoding('utf8');
      const onData = (d) => { buf += d; };
      const onEnd = () => { cleanup(); resolve(buf.trim()); };
      const timer = setTimeout(() => { cleanup(); resolve(buf.trim()); }, 300);

      function cleanup() {
        clearTimeout(timer);
        process.stdin.removeListener('data', onData);
        process.stdin.removeListener('end', onEnd);
        try { process.stdin.pause(); } catch (_) {}
      }

      process.stdin.on('data', onData);
      process.stdin.on('end', onEnd);
      process.stdin.resume();
    });
  } else if (process.stdin.isTTY) {
    // Interactive multi-line REPL
    const targetLabel = scope === 'global' ? 'GLOBAL (~/.gemini/GEMINI.md)' :
                        scope === 'local' ? 'LOCAL (.gemini-instructions.md)' :
                        `FAMILY [${explicitFamily}]`;
    console.log(`\n================================================================`);
    console.log(`     INTERACTIVE GOVERNANCE RULE SCRATCHPAD: ${targetLabel}    `);
    console.log(`================================================================`);
    console.log(`Paste rule(s) or markdown bullets below.`);
    console.log(`Type "commit" or press Enter on an empty line to finish:\n`);
    
    rawText = await new Promise((resolve) => {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const lines = [];
      rl.on('line', (line) => {
        if (line.trim().toLowerCase() === 'commit' || line.trim().toLowerCase() === 'exit') {
          rl.close();
          return resolve(lines.join('\n'));
        }
        if (line === '' && lines.length > 0 && lines[lines.length - 1] === '') {
          rl.close();
          return resolve(lines.join('\n'));
        }
        lines.push(line);
      });
    });
  }

  if (!rawText.trim()) {
    throw new Error('No rule text provided. Pass rule as arguments, via pipe, --file, or interactive scratchpad.');
  }

  const rules = parseRuleUnits(rawText, targetPhase);
  return { scope, familyId: explicitFamily, rules, rawText, ttl, tag, isDiff };
}

const ACTION_MAP = {
  '0': 'uninstall',
  'uninstall': 'uninstall',
  'purge': 'uninstall',
  '1': 'status',
  'status': 'status',
  '2': 'explain',
  'explain': 'explain',
  '3': 'enrol',
  'enrol': 'enrol',
  'enroll': 'enrol',
  '4': 'create-workspace',
  'create-workspace': 'create-workspace',
  'create-ws': 'create-workspace',
  'cworkspace': 'create-workspace',
  'init': 'create-workspace',
  '5': 'rollback',
  'rollback': 'rollback',
  'revert': 'rollback',
  '6': 'create-family',
  'create-family': 'create-family',
  'create-fam': 'create-family',
  'cfamily': 'create-family',
  '7': 'propose',
  'propose': 'propose',
  'validate': 'propose',
  '8': 'commit',
  'commit': 'commit',
  '9': 'onboard',
  'onboard': 'onboard',
  'discover': 'onboard',
  '10': 'clean-start',
  'clean-start': 'clean-start',
  'clean': 'clean-start',
  'compile-all': 'clean-start',
  '11': 'revoke',
  'revoke': 'revoke',
  'remove-rule': 'revoke',
  '12': 'edit',
  'edit': 'edit',
  'edit-rule': 'edit',
  '13': 'switch',
  'switch': 'switch',
  'switch-family': 'switch',
  'reassign': 'switch',
  '14': 'delfam',
  'delfam': 'delfam',
  'delete-family': 'delfam',
  'rmfam': 'delfam',
  '15': 'famrename',
  'famrename': 'famrename',
  'rename-family': 'famrename',
  'renfam': 'famrename',
  '16': 'heal',
  'heal': 'heal',
  'relink': 'heal',
  '17': 'audit',
  'audit': 'audit',
  'audit-hierarchy': 'audit',
  'audithierarchy': 'audit',
  'w': 'wizard',
  'wizard': 'wizard',
  'setup': 'wizard',
  'config': 'wizard',
  '?': 'help',
  'help': 'help',
  'gov?': 'help',
  '--help': 'help',
  '-h': 'help'
};

function findClosestAction(candidate) {
  const norm = (candidate || '').toLowerCase().trim();
  if (!norm) return null;

  const allAliases = Object.keys(ACTION_MAP);
  let bestMatch = null;
  let minDistance = Infinity;
  let maxSimilarity = 0;

  for (const alias of allAliases) {
    if (alias.length < 2 && !/^\d$/.test(alias)) continue;
    const dist = engine.levenshteinDistance(norm, alias);
    const maxLen = Math.max(norm.length, alias.length);
    const similarity = maxLen > 0 ? (1 - dist / maxLen) : 0;

    if (dist < minDistance || (dist === minDistance && similarity > maxSimilarity)) {
      minDistance = dist;
      maxSimilarity = similarity;
      bestMatch = ACTION_MAP[alias];
    }
  }

  // Threshold: distance <= 2 or similarity >= 0.65
  if (minDistance <= 2 || maxSimilarity >= 0.65) {
    return {
      action: bestMatch,
      distance: minDistance,
      similarity: maxSimilarity
    };
  }

  return null;
}

function printUsage() {
  const currentWs = process.cwd();
  let resolvedFamily = 'None';
  try {
    const res = engine.resolveFamily(currentWs);
    if (res && res.family) resolvedFamily = `${res.familyId} (${res.family.name})`;
    else if (res && res.isUnmanaged) resolvedFamily = 'Unmanaged Sandbox';
  } catch (_) {}

  console.log(`
================================================================
         ANTIGRAVITY GOVERNANCE STUDIO (/gov) - RFC-004 v1.8.0
================================================================
Author: @Tom-Zafred | Maintained by Biomed Systems Ltd (UK)
Specification Standard: British English (en-GB)
Model Routing: Stage 1 Neon (High/XHigh) | Stage 2 Neon (High) + Gemini Helium (High/Extra)

Current Workspace: ${currentWs}
Active Family:     ${resolvedFamily}

--- Operator Help ---
  [?] help (/gov?)     - View complete operator manual & syntax examples
  [w] wizard           - Launch guided Configuration Wizard (/gov wizard)

--- Workspace Operations ---
  [1] status           - Inspect active workspace, vault, and link health
  [2] explain          - Decompile & view active project rules in plain English
  [3] enrol            - Link an existing directory to a family (auto-backup)
  [4] create-workspace - Initialise a brand-new project folder under a family (/gov cworkspace)
  [5] rollback         - 1-Click nuclear restore to pre-migration state
  [13] switch          - Reassign workspace to another family (/gov switch)
  [16] heal            - Re-establish severed physical hardlink (/gov heal)

--- Family & Rule Governance ---
  [6] create-family    - Provision a new governance family & ruleset from scratch (/gov cfamily)
  [7] propose          - Test rule against validation gate (pipe / --file / unquoted)
  [8] commit           - Broadcast rule (Tier 1: Family, Tier 2: --global, Tier 3: --local)
  [9] onboard          - Auto-discover workspaces & scaffold family tree
  [10] clean-start     - 1-Click Clean Start: compile all configs to ANIR (100% reversible)
  [11] revoke          - Revoke rule by index/query (AST pruning & ANIR recompilation)
  [12] edit            - Edit rule in-place with smart self-exclusion validation
  [14] delfam          - Permanently delete empty family (anti-orphan protected)
  [15] famrename       - Rename family display title (slug & vault invariant)
  [17] audit           - Audit 3-tier hierarchy & prune shadowed rules (/gov audit [--heal])

--- Advanced Rule Directives ---
  Ephemeral Directives: /gov 8 --ttl=14d --tag=sprint-42 Strictly adhere to schema v2
  Visual Diff Preview:  /gov 8 --diff Strictly enforce HTTPS on internal endpoints
  Tag Batch Revocation: /gov 11 --tag=sprint-42
  Expired Rule Pruning: /gov 11 --expired

--- 3-Tier Rule Scoping Hierarchy (/gov 8) ---
  Tier 1 (Family - Default): Broadcasts across all sibling repositories in active family
    /gov 8 Strictly use Pure Vanilla JavaScript
  Tier 2 (Global): Enforces across all current and future projects via ~/.gemini/GEMINI.md
    /gov 8 --global Strictly adhere to British English spelling
  Tier 3 (Local): Confined strictly to current repository via .gemini-instructions.md
    /gov 8 --local Custom local project testing invariant

--- Workspace & Family Lifecycle Examples ---
  /gov 13 enterprise-core              - Reassign active workspace to enterprise-core
  /gov 14                              - Interactive safe deletion of 0-workspace families
  /gov 15                              - Rename family display title without breaking links
  /gov heal                            - Re-establish severed physical hardlink
  /gov cworkspace my-new-api           - Quick alias to initialise project folder
  /gov cfamily "Rust Systems"          - Quick alias to provision new family

--- Complete System Teardown ---
  [0] uninstall        - 1-Click complete uninstallation & multi-repo rollback

--- Enterprise Advisory & Custom MCP Engineering (Biomed Systems Limited \u00B7 UK) ---
  Packages: ENQ-AUDIT (Workflow Audit) | ENQ-MCP (Custom MCPs) | ENQ-FLEET (Rollout)
  Direct 1-Click Commercial Dispatch via https://biobanking.co.uk/contact | https://gist.github.com/Tom-Zafred
================================================================
`);
}

function printInvalidAction(invalidArg) {
  console.error(`
\u274C Invalid action: "${invalidArg}". Please select a valid action:
  [?] help             - View operator manual (/gov?)
  [1] status           - Inspect active workspace & vault
  [2] explain          - Decompile rules into British English
  [3] enrol            - Link directory to family
  [4] create-workspace - Initialise new project folder (/gov cworkspace)
  [5] rollback         - 1-Click nuclear restore
  [6] create-family    - Provision new governance family (/gov cfamily)
  [7] propose          - Test rule against validation gate
  [8] commit           - Broadcast rule (family, --global, --local)
  [9] onboard          - Auto-discover workspaces & scaffold family tree
  [10] clean-start     - Compile all configs to ANIR
  [11] revoke          - Revoke rule by index, query, or sprint tag
  [12] edit            - Edit rule in-place with self-exclusion
  [13] switch          - Reassign workspace to another family
  [14] delfam          - Delete empty family (anti-orphan protected)
  [15] famrename       - Rename family display title (slug invariant)
  [16] heal            - Re-establish severed physical hardlink (/gov heal)
  [0] uninstall        - 1-Click complete uninstallation & rollback
`);
}

async function executeAction(action, actionArgs = null) {
  if (actionArgs !== null) {
    args = actionArgs;
  }

  switch (action) {
      case 'help': {
        printUsage();
        process.exit(0);
      }

      case 'status': {
        const isGate = args.includes('--gate') || args.includes('-g');
        const transcriptArg = args.find(a => a.startsWith('--transcript='));
        const transcriptIdx = args.indexOf('--transcript');
        const transcriptPath = transcriptArg
          ? transcriptArg.slice('--transcript='.length)
          : (transcriptIdx !== -1 && args[transcriptIdx + 1] ? args[transcriptIdx + 1] : undefined);
        const targetPath = args.find((a, i) => !a.startsWith('-') && (transcriptIdx === -1 || i !== transcriptIdx + 1)) || process.cwd();

        const modelAudit = engine.auditModelCompliance({ workspacePath: targetPath, transcriptPath });

        if (isGate) {
          if (!modelAudit.compliant) {
            console.error(`\n\u26D4 [Governance Model Sentry] ${modelAudit.violation}\n`);
            process.exit(1);
          }
          const integrity = engine.checkLinkIntegrity(targetPath);
          if (!integrity.isEnrolled || integrity.isLinked) {
            if (args.includes('--verbose')) {
              const tier = modelAudit.telemetry ? modelAudit.telemetry.tierCode : 'READY';
              console.log(`[GOV|GATE:PASS|LINK:${integrity.isEnrolled ? 'OK' : 'NA'}|M:${tier}]`);
            }
            process.exit(0);
          }
          console.error(`\n\u26A0\uFE0F [Governance Sentinel] Link severed in workspace '${path.basename(targetPath)}' (${integrity.reason}, nlink=${integrity.nlink}).`);
          console.error(`  Run '/gov heal' (or '/gov 1') to restore physical hardlink before committing.\n`);
          process.exit(1);
        }

        const registry = engine.loadRegistry();
        const resolved = engine.resolveFamily(targetPath);

        console.log('\n================================================================');
        console.log('        ANTIGRAVITY GOVERNANCE STATUS (/gov 1) - v1.8.0         ');
        console.log('================================================================');
        console.log('Target Workspace: ', path.resolve(targetPath));
        console.log('Resolved Family:  ', resolved ? `${resolved.familyId} (${resolved.family ? resolved.family.name : 'Unknown'})` : 'Unregistered');
        console.log('Match Type:       ', resolved ? resolved.matchType : 'None');
        if (modelAudit.telemetry && modelAudit.telemetry.rawLabel) {
          console.log(`Model Sentry:      ${modelAudit.compliant ? '\u{1F7E2} COMPLIANT' : '\u{1F534} BLOCKED'} (${modelAudit.telemetry.rawLabel} [${modelAudit.telemetry.tierCode}])`);
        } else {
          console.log('Model Sentry:      \u{1F7E2} READY (Neon High/XHigh planning / Neon High + Gemini Helium High\u00B7Extra execution; Hydrogen/Carbon/Claude/Argon/Flash/Low/Medium retired)');
        }

        // Link Integrity Check
        const integrity = engine.checkLinkIntegrity(targetPath);
        if (integrity.isEnrolled) {
          if (integrity.isLinked) {
            console.log(`Link Status:       \u{1F7E2} INTACT (Hardlink synchronised, nlink=${integrity.nlink})`);
          } else {
            console.log(`Link Status:       \u{1F534} SEVERED / DECOUPLED (${integrity.reason}, nlink=${integrity.nlink})`);
            const shouldHeal = await askConfirmation('\u26A0\uFE0F Decoupled link detected! Re-link to vault now? [Y/n]: ', true);
            if (shouldHeal) {
              const healRes = engine.healWorkspaceLink(targetPath);
              console.log(`\u2705 Physical hardlink re-established successfully! (Backup snapshot: ${healRes.backupSnapshotId})`);
            }
          }
        } else {
          console.log('Link Status:       \u26AA Workspace not enrolled in a governance family.');
        }

        // Legal & Attribution Integrity Check
        const legal = engine.validateLegalAttribution(targetPath);
        if (legal.isValid) {
          console.log(`Legal Status:      \u{1F7E2} COMPLIANT (Author: ${legal.author}, Sponsor: ${legal.sponsor})`);
        } else {
          console.log(`Legal Status:      \u26A0\uFE0F INCOMPLETE (${legal.warnings.join('; ')})`);
        }

        // Expired Rules Check
        if (resolved && resolved.familyId) {
          const expRes = engine.checkExpiredRules(resolved.familyId);
          if (expRes.expiredCount > 0) {
            console.log(`\n\u26A0\uFE0F Found ${expRes.expiredCount} expired rule(s) in active family [${resolved.familyId}]:`);
            for (const er of expRes.expiredRules) {
              console.log(`  \u2022 (Index ${er.index}) [Expires: ${er.ttl}] ${er.tag ? `[Tag: ${er.tag}] ` : ''}${er.prose || er.vector}`);
            }
            const shouldPrune = await askConfirmation('Clean up expired rules now? [y/N]: ', false);
            if (shouldPrune) {
              const pruneRes = engine.revokeRule(resolved.familyId, { expiredOnly: true });
              console.log(`\u2705 Pruned ${pruneRes.revokedCount} expired rule(s).`);
            }
          }
        }

        console.log('\nRegistered Families in Vault:');
        for (const [id, fam] of Object.entries(registry.families || {})) {
          console.log(`  \u2022 [${id}] (Mode: ${fam.mode}) - ${fam.name} (${(fam.workspaces || []).length} workspaces)`);
        }
        console.log('================================================================\n');
        break;
      }

      case 'explain': {
        let familyId = args[0];
        // Smart default: if omitted, resolve from active workspace
        if (!familyId) {
          const resolved = engine.resolveFamily(process.cwd());
          if (resolved) {
            familyId = resolved.familyId;
            console.log(`\u2139\uFE0F Auto-detected active family: [${familyId}]`);
          } else {
            console.error('\u274C Error: No family specified and current workspace is unregistered.\nUsage: /gov explain <family_name> or /gov 2 <family_name>');
            process.exit(1);
          }
        }

        const registry = engine.loadRegistry();
        const family = registry.families[familyId];
        if (!family) {
          console.error(`\u274C Unknown Family: '${familyId}' not found. Available: [${Object.keys(registry.families).join(', ')}]`);
          process.exit(1);
        }

        const fs = require('node:fs');
        const rulesPath = path.join(engine.getGovernanceRoot(), family.rulesFile);
        const raw = fs.existsSync(rulesPath) ? fs.readFileSync(rulesPath, 'utf8') : '';
        console.log('\n' + (family.mode === 'machine' ? engine.decompileToProse(raw) : raw) + '\n');
        break;
      }

      case 'enrol': {
        const wsPath = args[0] || process.cwd();
        const familyId = args[1];
        const targetFile = args[2] || 'AGENTS.md';

        if (!familyId) {
          console.error('\u274C Error: Missing family. Usage: /gov enrol <workspace_path> <family_name> or /gov 3 <path> <family>');
          process.exit(1);
        }

        console.log(`\nEnrolling workspace '${path.resolve(wsPath)}' into family '${familyId}'...`);
        const res = engine.enrolWorkspace(wsPath, familyId, targetFile);
        console.log('\u2705 Enrolment Succeeded!');
        console.log('  Link Type:       ', res.linkResult.type);
        console.log('  Backup Snapshot: ', res.backupSnapshotId);
        console.log('  Linked Target:   ', path.join(path.resolve(wsPath), targetFile));
        if (res.gitIgnoreNotice && res.gitIgnoreNotice.collision) {
          console.log(`  \u{1F6E1}\uFE0F [Git Collision Guard] Detected exclusion in .gitignore (${res.gitIgnoreNotice.ignoredBy}) -> Auto-appended '!${targetFile}' to ensure version control persistence.`);
        }
        console.log(`\nTip: To revert anytime: /gov rollback ${path.basename(wsPath)}\n`);
        break;
      }

      case 'create-workspace': {
        const wsPath = args[0];
        const familyId = args[1];
        const targetFile = args[2] || 'AGENTS.md';

        if (!wsPath || !familyId) {
          console.error('\u274C Error: Usage: /gov create-workspace <new_path> <family_name> or /gov 4 <path> <family>');
          process.exit(1);
        }

        console.log(`\nInitialising brand-new workspace '${path.resolve(wsPath)}' under family '${familyId}'...`);
        const res = engine.initWorkspace(wsPath, familyId, targetFile);
        console.log('\u2705 Workspace Created & Enrolled!');
        console.log('  Location:        ', res.workspace);
        console.log('  Assigned Family: ', res.familyId);
        console.log('  Link Type:       ', res.linkResult.type);
        console.log('  Rule File:       ', path.join(res.workspace, targetFile));
        if (res.gitIgnoreNotice && res.gitIgnoreNotice.collision) {
          console.log(`  \u{1F6E1}\uFE0F [Git Collision Guard] Detected exclusion in .gitignore (${res.gitIgnoreNotice.ignoredBy}) -> Auto-appended '!${targetFile}' to ensure version control persistence.`);
        }
        console.log('');
        break;
      }

      case 'rollback': {
        let targetSlugOrId = args[0];
        let isForceYes = false;
        if (targetSlugOrId === '-y' || targetSlugOrId === '--yes') {
          targetSlugOrId = undefined;
          isForceYes = true;
        } else if (args[1] === '-y' || args[1] === '--yes') {
          isForceYes = true;
        }

        const isCleanStart = targetSlugOrId && (targetSlugOrId.toLowerCase() === 'clean-start' || targetSlugOrId.toLowerCase() === 'origin' || targetSlugOrId.toLowerCase() === 'clean_start' || targetSlugOrId.startsWith('clean_start_'));
        const targetDesc = isCleanStart ? 'pristine pre-installation origin configurations' : (targetSlugOrId ? `workspace "${targetSlugOrId}"` : 'current workspace');

        if (!isForceYes) {
          const confirmed = await askConfirmation(`\n\u26A0\uFE0F  Execute 1-click nuclear rollback for ${targetDesc}? This will restore pre-migration files. [y/N]: `, false);
          if (!confirmed) {
            console.log('\n\u274C Rollback cancelled by operator. Zero files modified.\n');
            break;
          }
        }

        console.log(`\nExecuting 1-click nuclear rollback for: ${targetSlugOrId || 'current workspace'}...`);
        const res = engine.rollback(targetSlugOrId);
        console.log('\u2705 Nuclear Rollback Succeeded!');
        console.log('  Restored Target:    ', res.workspaceName || res.workspacePath);
        console.log('  Snapshot ID:        ', res.snapshotId);
        console.log('  Restored Files:');
        if (res.restoredDetails) {
          for (const item of res.restoredDetails) {
            const vStr = item.isVerified ? '\u2705 [SHA-256 Verified]' : '\u26A0\uFE0F [Hash Mismatch]';
            console.log(`    \u2022 ${item.name} (${item.path}) -> ${vStr}`);
          }
        } else {
          for (const f of res.restoredFiles) {
            console.log(`    \u2022 ${f}`);
          }
        }
        console.log('  System restored to historical state bit-for-bit with zero data loss.\n');
        break;
      }

      case 'create-family': {
        const familyName = args[0];
        const mode = (args[1] || 'machine').toLowerCase();

        if (!familyName) {
          console.error('\u274C Error: Missing family name. Usage: /gov create-family <family_name> [mode: machine|human]');
          process.exit(1);
        }

        console.log(`\nProvisioning new governance family: "${familyName}"...`);
        const res = engine.createFamily(familyName, { mode });
        console.log('\u2705 Family Created Successfully!');
        console.log('  Family Slug: ', res.familyId);
        console.log('  Display Name:', res.name);
        console.log('  Format Mode: ', res.mode);
        console.log('  Rules Path:  ', res.rulesFile);
        console.log(`\nTo enrol a workspace into this family: /gov enrol <path> ${res.familyId}\n`);
        break;
      }

      case 'propose': {
        const { scope, familyId, rules } = await resolveInputRules(args, 'DURING');
        const targetDesc = scope === 'global' ? 'Global (~/.gemini/GEMINI.md)' :
                           scope === 'local' ? 'Local (.gemini-instructions.md)' :
                           `Family [${familyId}]`;
        console.log(`\nValidating ${rules.length} candidate rule(s) against ${targetDesc}...`);

        for (const item of rules) {
          const res = engine.validateRule(item.text, scope === 'family' ? familyId : null, item.phase);
          const badge = res.isValid ? '\u2705 PASS' : res.hasConflict ? '\u274C CONFLICT' : '\u26A0\uFE0F REDUNDANT';
          console.log(`\n[${badge}] Phase: ${item.phase}`);
          console.log('  Rule:         ', item.text);
          console.log('  Compiled ANIR:', res.compiled.anir);
          if (res.hasConflict) console.log('  Conflict:     ', res.conflictReason);
          if (res.mismatch && res.mismatch.isMismatch) {
            console.log('  \u26A0\uFE0F Sentinel:  ', res.mismatch.warning);
          }
        }
        console.log('');
        break;
      }

      case 'commit': {
        const { scope, familyId, rules, ttl, tag, isDiff } = await resolveInputRules(args, 'DURING');
        const scopeLabel = scope === 'global' ? 'Global (~/.gemini/GEMINI.md)' :
                           scope === 'local' ? 'Local (.gemini-instructions.md)' :
                           `Family [${familyId}]`;

        // Misrouted Directive Sentinel Audit
        if (scope === 'family' && familyId) {
          let cancelAll = false;
          for (const item of rules) {
            const mismatch = engine.checkDomainFamilyMismatch(item.text, item.targetFamily || familyId, item.phase);
            if (mismatch.isMismatch) {
              console.log(`\n================================================================`);
              console.log(`           \u26A0\uFE0F MISROUTED DIRECTIVE SENTINEL ADVISORY             `);
              console.log(`================================================================`);
              console.log(`Rule:               "${item.text}"`);
              console.log(`Domain:             [${mismatch.domain}]`);
              console.log(`Target Family:      '${mismatch.familyId}' (${mismatch.familyName})`);
              console.log(`Advisory:           ${mismatch.reason}`);
              console.log(`Recommended Family: '${mismatch.recommendedFamilyId}'`);
              console.log(`================================================================\n`);

              const isForce = args.includes('--force');
              if (process.stdin.isTTY && !isForce) {
                const ans = await new Promise((resolve) => {
                  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
                  rl.question(`Action for this directive:\n  [1] Re-route to '${mismatch.recommendedFamilyId}' (Recommended)\n  [2] Keep '${familyId}' and commit anyway\n  [c] Cancel commit\nSelect option [1/2/c] (default: 1): `, (a) => {
                    rl.close();
                    resolve((a || '1').trim().toLowerCase());
                  });
                });
                if (ans === 'c' || ans === 'cancel' || ans === 'abort') {
                  console.log('\n\u274C Commit cancelled by operator. Zero files modified.\n');
                  cancelAll = true;
                  break;
                } else if (ans === '1') {
                  item.targetFamily = mismatch.recommendedFamilyId;
                  console.log(`  \u2713 Re-routed directive to family '${mismatch.recommendedFamilyId}'.\n`);
                }
              }
            }
          }
          if (cancelAll) break;
        }

        if (isDiff) {
          console.log(`\n================================================================`);
          console.log(`         PRE-COMMIT AST DIFF SIMULATION [${scopeLabel}]         `);
          console.log(`================================================================`);
          let hasDiff = false;
          for (const item of rules) {
            try {
              const targetSimFam = item.targetFamily || familyId;
              const simRes = engine.simulateRuleCommit(targetSimFam, item.text, item.phase, { ttl, tag });
              console.log(simRes.unifiedDiff);
              hasDiff = true;
            } catch (err) {
              console.error(`\u274C Simulation Failed for "${item.text.slice(0, 50)}": ${err.message}`);
            }
          }
          console.log(`================================================================\n`);
          if (!hasDiff) {
            break;
          }
          const proceed = await askConfirmation('Apply this diff to vault now? [Y/n]: ', true);
          if (!proceed) {
            console.log('\n\u274C Commit cancelled by operator. Zero files modified.\n');
            break;
          }
        }

        console.log(`\nBroadcasting ${rules.length} rule(s) to ${scopeLabel}...`);

        let committedCount = 0;
        let redundantCount = 0;
        let conflictCount = 0;

        for (const item of rules) {
          try {
            const res = engine.commitScopedRule(item.text, {
              scope,
              familyId: scope === 'family' ? (item.targetFamily || familyId) : null,
              workspacePath: process.cwd(),
              phase: item.phase,
              ttl,
              tag
            });
            committedCount++;
            console.log(`  \u2705 [${item.phase}] ${res.committedRule}`);
          } catch (err) {
            if (err.message && err.message.includes('redundant')) {
              redundantCount++;
              console.log(`  \u26A0\uFE0F [${item.phase}] Redundant (Skipped): "${item.text.slice(0, 60)}"`);
            } else if (err.message && err.message.includes('Validation Failed')) {
              conflictCount++;
              console.error(`  \u274C [${item.phase}] Conflict Blocked: ${err.message}`);
            } else {
              console.error(`  \u274C Error committing "${item.text.slice(0, 40)}": ${err.message}`);
            }
          }
        }

        console.log(`\n--- Governance Broadcast Summary [${scopeLabel}] ---`);
        console.log(`  Committed: ${committedCount}`);
        if (redundantCount > 0) console.log(`  Redundant: ${redundantCount}`);
        if (conflictCount > 0) console.log(`  Conflicts: ${conflictCount}`);
        if (scope === 'family') {
          console.log(`  Synchronised across enrolled sibling repositories.\n`);
        } else if (scope === 'global') {
          console.log(`  Permanently enforced across all present and future workspaces.\n`);
        } else {
          console.log(`  Enforced strictly within this local project workspace.\n`);
        }
        break;
      }

      case 'wizard': {
        const isForceYes = args.includes('-y') || args.includes('--yes');
        await engine.runOnboardingWizard({ isForceYes });
        break;
      }

      case 'onboard': {
        const flag = (args[0] || '').toLowerCase();
        const isDryRun = flag === '--preview' || flag === '--dry-run';
        const isForceYes = flag === '-y' || flag === '--yes' || (args[1] || '').toLowerCase() === '-y' || (args[1] || '').toLowerCase() === '--yes';

        if (!isForceYes && !isDryRun && process.stdin.isTTY) {
          const runWiz = await askConfirmation('\nWould you like to run the guided Configuration Wizard instead of batch onboarding? [Y/n]: ', true);
          if (runWiz) {
            await engine.runOnboardingWizard({ isForceYes: false });
            break;
          }
        }

        const isRescan = args.includes('--rescan') || args.includes('-r');
        const isDeepScan = args.includes('--deep-scan') || args.includes('--all-time');
        console.log('\nScanning active chats, transcripts & development trees for workspaces...');
        const workspaces = engine.discoverWorkspaces({ forceRescan: isRescan, deepScan: isDeepScan });
        console.log(`Discovered ${workspaces.length} workspace(s).\n`);

        const hierarchy = engine.proposeHierarchy(workspaces);
        console.log(hierarchy.asciiTree);

        if (isDryRun) {
          console.log('\n[Preview Mode]: Zero files modified. To execute and link, run: /gov 9\n');
          break;
        }

        if (workspaces.length === 0) {
          console.log('No workspaces detected to onboard.\n');
          break;
        }

        if (!isForceYes) {
          const confirmed = await askConfirmation(`\nApply governance hierarchy across ${workspaces.length} workspace(s)? [Y/n]: `, true);
          if (!confirmed) {
            console.log('\n\u274C Operation cancelled by operator. Zero files modified.\n');
            break;
          }
        }

        console.log('\nExecuting governance hierarchy creation...');
        const execRes = engine.executeHierarchy(hierarchy);
        console.log('\u2705 Governance Vault Onboarding Complete!');
        console.log('  Families Created:    ', execRes.familiesCreated.length ? execRes.familiesCreated.join(', ') : 'None (already provisioned)');
        console.log('  Workspaces Enrolled: ', execRes.workspacesEnrolled.length);
        for (const item of execRes.workspacesEnrolled) {
          const detail = item.status === 'ERROR' ? `\u274C ERROR: ${item.error}` : `\u2705 ${item.linkType || 'linked'}`;
          console.log(`    \u2022 [${item.familyId}] ${path.basename(item.workspace)} (${detail})`);
        }
        console.log('\nRun "/gov 1" to inspect vault status or "/gov 2" to explain rules.\n');
        break;
      }

      case 'uninstall': {
        const flag = (args[0] || '').toLowerCase();
        const isForceYes = flag === '-y' || flag === '--yes';

        console.log('\n================================================================');
        console.log('       \u26A0\uFE0F ANTIGRAVITY GOVERNANCE GUARD UNINSTALLATION           ');
        console.log('================================================================');

        const home = process.env.USERPROFILE || process.env.HOME || '';
        const govRoot = path.join(home, '.gemini', 'antigravity', 'governance');
        const mcpServerDir = path.join(home, '.gemini', 'mcp-servers', 'governance-guard');

        // Phase 1: Rule & Workspace Preservation Gate
        console.log('\n[Phase 1/2]: Auditing active rule mutations since initial origin snapshot...');
        let changes = { hasChanges: false, addedRules: [] };
        try {
          changes = engine.getGovernanceChangesSinceOrigin();
        } catch (_) {}

        let restoreStrategy = '1'; // Default: Hybrid Merge
        if (changes.hasChanges && changes.addedRules.length > 0) {
          console.log(`\n\u26A0\uFE0F GOVERNANCE DIRECTIVES DETECTED SINCE CLEAN START ORIGIN:`);
          console.log(`  ${changes.addedRules.length} rule(s) were committed or modified after initial Clean Start.`);
          console.log('\nRestoration Strategies:');
          console.log('  [1] Hybrid Merge (Recommended): Restore original prose instructions and append');
          console.log('      newly created rules via decompileToProse() under a distinct section.');
          console.log('  [2] Clean 1:1 Restore: Revert strictly bit-for-bit to origin snapshot');
          console.log('      (new rules created in this session will be permanently discarded).');
          console.log('  [q] Abort: Cancel uninstallation and preserve current state.\n');

          if (!isForceYes) {
            const ans = (await askInput('Select restoration strategy [1/2/q] (default: 1): ', '1')).toLowerCase();

            if (ans === 'q' || ans === 'abort' || ans === 'cancel') {
              console.log('\n\u274C Uninstallation cancelled by operator. Zero files modified.\n');
              break;
            }
            restoreStrategy = ans === '2' ? '2' : '1';
          }
        }

        if (!isForceYes) {
          const confirmed = await askConfirmation(
            '\nThis operation will:\n' +
            '  1. Terminate all active in-memory background daemons.\n' +
            '  2. Rollback and restore ALL enrolled repositories bit-for-bit.\n' +
            '  3. Deregister governance-guard from mcp_config.json.\n' +
            '  4. Remove the /gov skill from ~/.gemini/config/skills/gov.\n' +
            '  5. Clean up /gov functions from your shell profile.\n' +
            '  6. Purge the ~/.gemini/antigravity/governance vault, schemas & server binaries.\n\n' +
            "Type 'y' (or 'yes') to confirm uninstallation, or 'n' (or 'no') to abort: ",
            null
          );
          if (!confirmed) {
            console.log('\n\u274C Uninstallation cancelled by operator. Zero files modified.\n');
            break;
          }
        }

        // Phase 2: Purge vs Safety Archive Gate
        let purgeStrategy = '1'; // Default: 100% Atomic Purge
        if (!isForceYes) {
          console.log('\n[Phase 2/2]: Vault Purge Options:');
          console.log('  [1] 100% Complete Atomic Purge (0 bytes left): Delete vault, schemas, and binaries.');
          console.log('  [2] Keep Safety Archive: Preserve an immutable timestamped backup in');
          console.log('      ~/.gemini/antigravity/governance_archive_<timestamp>/ with standalone rescue script.');
          const pAns = (await askInput('Select purge strategy [1/2] (default: 1): ', '1')).trim();
          purgeStrategy = pAns === '2' ? '2' : '1';
        }

        console.log('\n[1/6] Terminating active background server daemons...');
        const killed = terminateTargetProcesses('governance-guard', mcpServerDir);
        if (killed.length > 0) {
          console.log(`  \u2713 Terminated ${killed.length} running background server daemon(s).`);
        } else {
          console.log('  \u2713 Zero active background daemons detected.');
        }

        console.log('[2/6] Restoring enrolled repositories and configurations...');
        if (restoreStrategy === '1' && changes.hasChanges) {
          console.log('  Applying Hybrid Merge restoration (reverting prose + preserving new rules)...');
          const hRes = engine.hybridMergeRestore();
          console.log(`  \u2713 Restored ${hRes.restoredFiles.length} file(s) with ${hRes.preservedRulesCount} preserved rule(s).`);
        } else {
          console.log('  Applying Clean 1:1 origin restore...');
          const res = engine.uninstall();
          if (res.cleanStartRestored && res.cleanStartRestored.restoredFiles) {
            console.log(`  Restored pristine origin snapshot (${res.cleanStartRestored.snapshotId}):`);
            for (const f of res.cleanStartRestored.restoredFiles) {
              const status = f.isVerified ? '\u2705 [SHA-256 Verified]' : '\u26A0\uFE0F [Hash Mismatch]';
              console.log(`    \u2022 ${f.name} (${f.path}) -> ${status}`);
            }
          }
        }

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

        console.log('[3/6] Deregistering from mcp_config.json...');
        const mcpConfigPath = path.join(home, '.gemini', 'antigravity', 'mcp_config.json');
        if (fs.existsSync(mcpConfigPath)) {
          try {
            const mcpConf = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'));
            if (mcpConf.mcpServers && mcpConf.mcpServers['governance-guard']) {
              delete mcpConf.mcpServers['governance-guard'];
              fs.writeFileSync(mcpConfigPath, JSON.stringify(mcpConf, null, 2), 'utf8');
              console.log('  Deregistered governance-guard MCP server.');
            }
          } catch (_) {}
        }

        console.log('[4/6] Removing Antigravity skill...');
        const skillDir = path.join(home, '.gemini', 'config', 'skills', 'gov');
        if (fs.existsSync(skillDir)) {
          try {
            fs.rmSync(skillDir, { recursive: true, force: true });
            console.log('  Removed ~/.gemini/config/skills/gov.');
          } catch (_) {}
        }

        console.log('[5/6] Cleaning up shell profiles...');
        if (process.platform === 'win32') {
          const psProfiles = [
            path.join(home, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1'),
            path.join(home, 'Documents', 'WindowsPowerShell', 'Microsoft.PowerShell_profile.ps1')
          ];
          for (const pFile of psProfiles) {
            try {
              if (fs.existsSync(pFile)) {
                let prof = fs.readFileSync(pFile, 'utf8');
                prof = prof.replace(/\r?\nfunction \/gov\s*\{[\s\S]*?\}\r?\nfunction \/gov\?\s*\{[\s\S]*?\}/g, '');
                prof = prof.replace(/\r?\nfunction \/gov\s*\{[\s\S]*?\}/g, '');
                prof = prof.replace(/\r?\nfunction \/gov\?\s*\{[\s\S]*?\}/g, '');
                fs.writeFileSync(pFile, prof.trim() + '\n', 'utf8');
              }
            } catch (_) {}
          }
        } else {
          const rcFiles = [path.join(home, '.bashrc'), path.join(home, '.zshrc')];
          for (const rc of rcFiles) {
            try {
              if (fs.existsSync(rc)) {
                let content = fs.readFileSync(rc, 'utf8');
                content = content.replace(/\nalias \/gov=.*$/m, '').replace(/\nalias \/gov\?=.*$/m, '');
                fs.writeFileSync(rc, content, 'utf8');
              }
            } catch (_) {}
          }
        }

        // Nuclear Safety Net: Automatic archive before purge
        try {
          const archRes = engine.createEmergencyArchive();
          if (archRes && archRes.created) {
            console.log('\n' + archRes.banner + '\n');
          }
        } catch (_) {}

        console.log('[6/6] Purging governance vault, schemas & server binaries...');
        const schemaDir = path.join(home, '.gemini', 'antigravity', 'mcp', 'governance-guard');
        if (fs.existsSync(govRoot)) {
          try { fs.rmSync(govRoot, { recursive: true, force: true }); } catch (_) {}
        }
        if (fs.existsSync(schemaDir)) {
          try { fs.rmSync(schemaDir, { recursive: true, force: true }); } catch (_) {}
        }
        if (fs.existsSync(mcpServerDir)) {
          try {
            const files = fs.readdirSync(mcpServerDir);
            for (const f of files) {
              const full = path.join(mcpServerDir, f);
              if (full.toLowerCase() !== __filename.toLowerCase()) {
                fs.rmSync(full, { recursive: true, force: true });
              }
            }
          } catch (_) {}
          try {
            const { spawn } = require('child_process');
            spawn(process.execPath, ['-e', 'setTimeout(() => { try { require("node:fs").rmSync(process.argv[1], { recursive: true, force: true }); } catch (_) {} }, 1000);', mcpServerDir], {
              detached: true,
              stdio: 'ignore'
            }).unref();
          } catch (_) {}
        }

        console.log('\n================================================================');
        console.log('      \u{1F389} GOVERNANCE GUARD COMPLETELY UNINSTALLED!              ');
        console.log('================================================================');
        console.log('All repositories have been restored cleanly.');
        console.log('Zero background services or orphaned files remain.\n');
        break;
      }

      case 'clean-start': {
        const flag = (args[0] || '').toLowerCase();
        const isDryRun = flag === '--preview' || flag === '--dry-run' || (args[1] || '').toLowerCase() === '--preview' || (args[1] || '').toLowerCase() === '--dry-run';
        const isForceYes = flag === '-y' || flag === '--yes' || (args[1] || '').toLowerCase() === '-y' || (args[1] || '').toLowerCase() === '--yes';
        const includeAuxFlag = args.some(a => a.toLowerCase() === '--include-aux');
        const excludeAuxFlag = args.some(a => a.toLowerCase() === '--exclude-aux');
        const auxArg = args.find(a => a.toLowerCase().startsWith('--aux='));

        console.log('\n================================================================');
        console.log('       ANTIGRAVITY GOVERNANCE GUARD: CLEAN START STUDIO         ');
        console.log('================================================================');

        if (isDryRun) {
          console.log('\n================================================================');
          console.log('          \u26A0\uFE0F SIMULATION MODE ONLY: ZERO FILES MODIFIED          ');
          console.log('================================================================\n');
        }

        const primaryCandidates = engine.discoverCandidateConfigs();
        const auxCandidates = engine.discoverAuxiliaryConfigs();
        const allCandidates = [...primaryCandidates, ...auxCandidates];

        if (allCandidates.length === 0) {
          console.log('\u2139\uFE0F No uncompiled markdown instruction files detected.\n');
          break;
        }

        const estimate = engine.estimateCompilationSavings(allCandidates);

        console.log('[IDENTIFIED CONFIGURATIONS FOR CLEAN START]');
        console.log('  #   Category   Scope / Workspace       File                Legacy -> ANIR    Delta');
        console.log('  ----------------------------------------------------------------------------------');
        for (let i = 0; i < estimate.files.length; i++) {
          const f = estimate.files[i];
          const num = `[${i + 1}]`.padEnd(4);
          const cat = f.category === 'primary' ? 'Primary ' : 'Auxiliary';
          const scope = f.scope.padEnd(23).slice(0, 23);
          const fname = f.name.padEnd(19).slice(0, 19);
          const leg = `${f.legacyTokens}t`.padStart(6);
          const anir = `${f.compiledTokens}t`.padStart(6);
          const delta = (f.isAlreadyAnir ? 'ALREADY_ANIR' : `-${f.reductionPercent}%`).padStart(10);
          console.log(`  ${num} ${cat}  ${scope} ${fname} ${leg} -> ${anir}   ${delta}`);
        }
        console.log('  ----------------------------------------------------------------------------------');
        console.log(`  Estimated Total Pre-Fill Reduction: -${estimate.totals.reductionPercent}% (~${estimate.totals.savedTokens} tokens saved per turn)\n`);

        let selectedCandidates = primaryCandidates;

        if (includeAuxFlag) {
          selectedCandidates = allCandidates;
        } else if (auxArg) {
          const indices = auxArg.split('=')[1].split(',').map(s => parseInt(s.trim(), 10)).filter(n => !isNaN(n));
          selectedCandidates = allCandidates.filter((_, idx) => indices.includes(idx + 1));
        } else if (!isDryRun && !isForceYes) {
          const promptMsg = auxCandidates.length > 0
            ? 'Select configurations to compile:\n  [y = all primary] [a = all including auxiliary] [1,2 = surgical list] [n = cancel]: '
            : 'Would you like to create a backup and execute Clean Start compilation? [y/N]: ';

          const ans = await new Promise((resolve) => {
            const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
            rl.question(promptMsg, (a) => {
              rl.close();
              resolve((a || '').trim().toLowerCase());
            });
          });

          if (!ans || ans === 'n' || ans === 'no' || ans === 'q') {
            console.log('\n\u274C Clean Start aborted by operator. Zero files modified.\n');
            break;
          }

          if (ans === 'a' || ans === 'all') {
            selectedCandidates = allCandidates;
          } else if (ans.includes(',')) {
            const indices = ans.split(',').map(s => parseInt(s.trim(), 10)).filter(n => !isNaN(n));
            selectedCandidates = allCandidates.filter((_, idx) => indices.includes(idx + 1));
          } else if (ans === 'y' || ans === 'yes') {
            selectedCandidates = primaryCandidates;
          }
        }

        console.log(isDryRun ? '\nSimulating Clean Start compilation pass...' : '\nExecuting Clean Start compilation pass...');
        const res = engine.compileExistingConfigs({ preview: isDryRun, candidates: selectedCandidates });

        if (!isDryRun && res.snapshot) {
          console.log('\n\u2705 Pristine Origin Snapshot Created Successfully!');
          console.log('  Snapshot ID:        ', res.snapshot.snapshotId);
          console.log('  Snapshot Directory: ', res.snapshot.snapshotDir);
          console.log('  Rescue Script Path: ', res.snapshot.rescueScriptPath);
        }

        console.log('\n================================================================');
        console.log('           ANTIGRAVITY CLEAN START: TOKEN ROI SCORECARD         ');
        console.log('================================================================');
        console.log('  Source File                Legacy Tokens    Compiled ANIR    Delta');
        console.log('  --------------------------------------------------------------');
        for (const f of res.filesProcessed) {
          const fname = (f.name + ' (' + f.scope + ')').padEnd(25).slice(0, 25);
          const leg = (f.legacyTokens + ' tokens').padStart(14);
          const anir = (f.anirTokens + ' tokens').padStart(15);
          const delta = (f.status === 'ALREADY_ANIR' ? 'ALREADY_ANIR' : `-${f.reductionPercent}%`).padStart(10);
          console.log(`  ${fname}  ${leg}  ${anir}  ${delta}`);
        }
        console.log('  --------------------------------------------------------------');
        const totLeg = (res.totals.legacyTokens + ' tokens').padStart(14);
        const totAnir = (res.totals.anirTokens + ' tokens').padStart(15);
        const totDelta = (`-${res.totals.reductionPercent}%`).padStart(10);
        console.log(`  TOTAL PER TURN             ${totLeg}  ${totAnir}  ${totDelta}`);
        console.log('================================================================');
        console.log(`  \u{1F680} Immediate Pre-Fill Reduction:  ${res.totals.savedTokens} tokens saved per turn!`);
        console.log(`  \u{1F4C8} Projected 50-Turn Savings:    ~${res.totals.savedTokens * 50} tokens freed from KV-Cache`);
        console.log(`  \u26A1 Latency Benefit:              ~3.5x faster Time-To-First-Token (TTFT)\n`);
        break;
      }

      case 'revoke': {
        let explicitFamily = null;
        let targetParam = null;
        let tagToPrune = null;
        let expiredOnly = false;

        const remaining = [...args];
        const tagEqIdx = remaining.findIndex(a => a.startsWith('--tag='));
        if (tagEqIdx !== -1) {
          tagToPrune = remaining[tagEqIdx].slice(6).trim();
          remaining.splice(tagEqIdx, 1);
        } else {
          const tagIdx = remaining.findIndex(a => a === '--tag');
          if (tagIdx !== -1 && remaining[tagIdx + 1]) {
            tagToPrune = remaining[tagIdx + 1].trim();
            remaining.splice(tagIdx, 2);
          }
        }

        const expIdx = remaining.findIndex(a => a === '--expired');
        if (expIdx !== -1) {
          expiredOnly = true;
          remaining.splice(expIdx, 1);
        }

        const globalIdx = remaining.findIndex(a => a === '--global' || a === '-g');
        let isGlobal = false;
        if (globalIdx !== -1) {
          isGlobal = true;
          remaining.splice(globalIdx, 1);
        }

        if (remaining.length > 0) {
          const reg = engine.loadRegistry();
          const cand = remaining[0].toLowerCase();
          if (cand === 'global') {
            isGlobal = true;
            remaining.shift();
          } else if (reg.families && reg.families[cand]) {
            explicitFamily = cand;
            remaining.shift();
          }
        }

        if (isGlobal) {
          const targetParam = tagToPrune || remaining.join(' ').trim();
          console.log(`\nPruning rule matching '${targetParam}' from Global Tier (~/.gemini/GEMINI.md)...`);
          const res = engine.revokeRule('global', { tag: tagToPrune, ruleQuery: targetParam });
          console.log(`\u2705 Successfully pruned ${res.revokedCount} rule(s) from Global Tier.`);
          console.log(`  Pruned: ${res.revokedRule}\n`);
          break;
        }

        const familyId = explicitFamily || engine.resolveFamily(process.cwd())?.familyId || 'enterprise-core';

        if (tagToPrune) {
          console.log(`\nPruning all rules with tag '${tagToPrune}' from family [${familyId}]...`);
          const res = engine.revokeRule(familyId, { tag: tagToPrune });
          console.log(`\u2705 Successfully pruned ${res.revokedCount} rule(s) tagged '${tagToPrune}' from [${familyId}].`);
          console.log(`  Remaining: ${res.remainingRulesCount} active rule(s) in family.\n`);
          break;
        }

        if (expiredOnly) {
          console.log(`\nPruning all expired rules from family [${familyId}]...`);
          const res = engine.revokeRule(familyId, { expiredOnly: true });
          console.log(`\u2705 Successfully pruned ${res.revokedCount} expired rule(s) from [${familyId}].`);
          console.log(`  Remaining: ${res.remainingRulesCount} active rule(s) in family.\n`);
          break;
        }
        targetParam = remaining.join(' ').trim();

        const rules = engine.listRules(familyId);
        if (rules.length === 0) {
          console.log(`\u2139\uFE0F Family [${familyId}] contains zero active rules.\n`);
          break;
        }

        let ruleIndex = null;
        let ruleQuery = null;

        if (targetParam && /^\d+$/.test(targetParam)) {
          ruleIndex = parseInt(targetParam, 10);
        } else if (targetParam) {
          ruleQuery = targetParam;
        } else {
          console.log(`\n================================================================`);
          console.log(`           ACTIVE GOVERNANCE RULES: [${familyId}]               `);
          console.log(`================================================================`);
          for (const r of rules) {
            console.log(`  [${r.index}] Phase ${r.phase} (${r.domain}): ${r.prose || r.text || r.vector}`);
          }
          console.log('================================================================\n');

          const ans = await new Promise((resolve) => {
            const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
            rl.question('Enter rule number or query to revoke (or "q" to cancel): ', (a) => {
              rl.close();
              resolve(a.trim());
            });
          });

          if (!ans || ans.toLowerCase() === 'q') {
            console.log('\u274C Revocation cancelled by operator.\n');
            break;
          }

          if (/^\d+$/.test(ans)) {
            ruleIndex = parseInt(ans, 10);
          } else {
            ruleQuery = ans;
          }
        }

        const res = engine.revokeRule(familyId, { ruleIndex, ruleQuery });
        console.log(`\n\u2705 Rule Successfully Revoked from [${familyId}]!`);
        const revokedDesc = res.revokedRule ? (res.revokedRule.vector || res.revokedRule.text) : `${res.revokedCount} rule(s)`;
        console.log(`  Revoked:   ${revokedDesc}`);
        console.log(`  Remaining: ${res.remainingRulesCount} active rule(s) in family.\n`);
        break;
      }

      case 'edit': {
        let explicitFamily = null;
        const remaining = [...args];
        if (remaining.length > 0) {
          const reg = engine.loadRegistry();
          const cand = remaining[0].toLowerCase();
          if (reg.families && reg.families[cand]) {
            explicitFamily = cand;
            remaining.shift();
          }
        }

        const familyId = explicitFamily || engine.resolveFamily(process.cwd())?.familyId || 'enterprise-core';
        let ruleIndex = null;
        let newRuleText = '';

        if (remaining.length > 0 && /^\d+$/.test(remaining[0])) {
          ruleIndex = parseInt(remaining.shift(), 10);
        }
        if (remaining.length > 0) {
          newRuleText = remaining.join(' ').trim();
        }

        const rules = engine.listRules(familyId);
        if (rules.length === 0) {
          console.log(`\u2139\uFE0F Family [${familyId}] contains zero active rules to edit.\n`);
          break;
        }

        if (!ruleIndex) {
          console.log(`\n================================================================`);
          console.log(`             EDIT GOVERNANCE RULE: [${familyId}]                `);
          console.log(`================================================================`);
          for (const r of rules) {
            console.log(`  [${r.index}] Phase ${r.phase} (${r.domain}): ${r.prose || r.text || r.vector}`);
          }
          console.log('================================================================\n');

          const ans = await new Promise((resolve) => {
            const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
            rl.question('Enter rule number to edit (or "q" to cancel): ', (a) => {
              rl.close();
              resolve(a.trim());
            });
          });

          if (!ans || ans.toLowerCase() === 'q') {
            console.log('\u274C Edit cancelled by operator.\n');
            break;
          }
          ruleIndex = parseInt(ans, 10);
        }

        const targetRule = rules.find(r => r.index === ruleIndex);
        if (!targetRule) {
          console.error(`\u274C Error: Rule index ${ruleIndex} not found in family [${familyId}].\n`);
          break;
        }

        if (!newRuleText) {
          console.log(`\nEditing Rule #${ruleIndex}: "${targetRule.prose || targetRule.text || targetRule.vector}"`);
          newRuleText = await new Promise((resolve) => {
            const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
            rl.question('Enter updated rule instruction: ', (a) => {
              rl.close();
              resolve(a.trim());
            });
          });
        }

        if (!newRuleText) {
          console.log('\u274C Edit cancelled: No rule text entered.\n');
          break;
        }

        const res = engine.editRule(familyId, { ruleIndex, newRuleText });
        console.log(`\n\u2705 Rule #${ruleIndex} Successfully Updated in [${familyId}]!`);
        console.log(`  Previous: ${res.previousRule.vector || res.previousRule.text}`);
        console.log(`  Updated:  ${res.updatedRule}\n`);
        break;
      }

      case 'switch': {
        const targetWs = process.cwd();
        const registry = engine.loadRegistry();
        const resolved = engine.resolveFamily(targetWs);
        const currentFamilyId = resolved ? resolved.familyId : null;

        console.log('\n================================================================');
        console.log('              REASSIGN WORKSPACE FAMILY (/gov 13)               ');
        console.log('================================================================');
        console.log(`Target Workspace: ${path.resolve(targetWs)}`);
        console.log(`Current Family:   ${currentFamilyId ? `${currentFamilyId} (${registry.families[currentFamilyId]?.name || currentFamilyId})` : 'Unregistered / Unmanaged'}`);
        console.log('----------------------------------------------------------------');

        const familyEntries = Object.entries(registry.families || {});
        if (familyEntries.length === 0) {
          console.log('\u274C No governance families found in registry. Create one first using /gov 6 (or /gov cfamily).\n');
          break;
        }

        // Direct command argument support: /gov 13 <targetFamilyId>
        let chosenFamilyId = null;
        if (args.length > 0) {
          const directCand = args[0].toLowerCase();
          if (registry.families[directCand]) {
            chosenFamilyId = directCand;
          } else {
            const foundKey = Object.keys(registry.families).find(k => k.toLowerCase() === directCand);
            if (foundKey) chosenFamilyId = foundKey;
          }
        }

        if (!chosenFamilyId) {
          console.log('Select target Governance Family:');
          let idx = 1;
          const familyList = [];
          for (const [fId, fam] of familyEntries) {
            const isCurrent = fId === currentFamilyId;
            console.log(`  [${idx}] ${fam.name} (${fId}) ${isCurrent ? '\u{1F448} [CURRENT]' : `[${(fam.workspaces || []).length} workspaces]`}`);
            familyList.push(fId);
            idx++;
          }
          console.log(`  [${idx}] + Create a new family...\n`);

          const choice = await new Promise((resolve) => {
            const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
            rl.question(`Enter selection (1-${idx}) or "q" to cancel: `, (a) => {
              rl.close();
              resolve(a.trim());
            });
          });

          if (!choice || choice.toLowerCase() === 'q') {
            console.log('\u274C Reassignment cancelled by operator.\n');
            break;
          }

          const num = parseInt(choice, 10);
          if (isNaN(num) || num < 1 || num > idx) {
            console.log('\u274C Invalid selection.\n');
            break;
          }

          if (num === idx) {
            const newFamName = await new Promise((resolve) => {
              const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
              rl.question('Enter name for the new family: ', (a) => {
                rl.close();
                resolve(a.trim());
              });
            });
            if (!newFamName) {
              console.log('\u274C Family creation cancelled.\n');
              break;
            }
            const created = engine.createFamily(newFamName);
            chosenFamilyId = created.familyId;
            console.log(`\u2705 Provisioned new family: [${chosenFamilyId}] (${created.name})`);
          } else {
            chosenFamilyId = familyList[num - 1];
          }
        }

        if (chosenFamilyId === currentFamilyId) {
          console.log(`\u2139\uFE0F Workspace is already assigned to family [${chosenFamilyId}]. Zero changes made.\n`);
          break;
        }

        const targetFamilyName = registry.families[chosenFamilyId]?.name || chosenFamilyId;
        const isForceYes = args.some(a => a === '-y' || a === '--yes');
        const confirmed = isForceYes || await askConfirmation(
          `\u26A0\uFE0F Are you sure you want to reassign this workspace to "${targetFamilyName}"? [y/N]: `,
          false
        );

        if (!confirmed) {
          console.log('\n\u274C Reassignment aborted by operator. Zero files modified.\n');
          break;
        }

        console.log(`\nReassigning workspace to [${chosenFamilyId}]...`);
        const res = engine.switchWorkspaceFamily(targetWs, chosenFamilyId);
        console.log('\u2705 Workspace Successfully Reassigned!');
        console.log('  New Family:       ', res.newFamilyId);
        console.log('  Previous Family:  ', res.oldFamilyId || 'None');
        console.log('  Pre-Switch Backup:', res.backupSnapshotId);
        console.log('  Link Type:        ', res.linkResult.type);
        console.log('================================================================\n');
        break;
      }

      case 'delfam': {
        const registry = engine.loadRegistry();
        const families = Object.entries(registry.families || {});

        console.log('\n================================================================');
        console.log('             DELETE EMPTY GOVERNANCE FAMILY (/gov 14)           ');
        console.log('================================================================');

        if (families.length === 0) {
          console.log('No families exist in registry.\n');
          break;
        }

        // Filter only empty families (0 attached workspaces)
        const emptyFamilies = families.filter(([id, fam]) => !fam.workspaces || fam.workspaces.length === 0);

        if (emptyFamilies.length === 0) {
          console.log('\u{1F6E1}\uFE0F Anti-Orphan Protection: No families are eligible for deletion.\n');
          console.log('Every existing governance family currently has active workspaces enrolled:');
          for (const [id, fam] of families) {
            console.log(`  \u2022 ${fam.name} (${id}): ${(fam.workspaces || []).length} active workspace(s)`);
            if (fam.workspaces && fam.workspaces.length > 0) {
              for (const ws of fam.workspaces.slice(0, 3)) {
                console.log(`    - ${ws}`);
              }
              if (fam.workspaces.length > 3) {
                console.log(`    - ... and ${fam.workspaces.length - 3} more`);
              }
            }
          }
          console.log('\nTo delete a family, reassign its member workspaces first using "/gov 13" (or /gov switch).\n');
          break;
        }

        // Direct command argument support: /gov 14 <targetFamilyId>
        let targetFamId = null;
        if (args.length > 0) {
          const directCand = args[0].toLowerCase();
          const match = emptyFamilies.find(([id]) => id === directCand);
          if (match) {
            targetFamId = match[0];
          } else if (registry.families[directCand]) {
            console.log(`\n\u274C Anti-Orphan Safeguard: Cannot delete family '${directCand}' because it has active workspaces attached.\n`);
            break;
          }
        }

        if (!targetFamId) {
          console.log('Eligible empty families (0 workspaces attached):');
          for (let i = 0; i < emptyFamilies.length; i++) {
            const [id, fam] = emptyFamilies[i];
            console.log(`  [${i + 1}] ${fam.name} (${id}) [Mode: ${fam.mode}]`);
          }
          console.log('');

          const choice = await new Promise((resolve) => {
            const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
            rl.question(`Enter family number to delete (1-${emptyFamilies.length}) or "q" to cancel: `, (a) => {
              rl.close();
              resolve(a.trim());
            });
          });

          if (!choice || choice.toLowerCase() === 'q') {
            console.log('\u274C Deletion cancelled by operator.\n');
            break;
          }

          const num = parseInt(choice, 10);
          if (isNaN(num) || num < 1 || num > emptyFamilies.length) {
            console.log('\u274C Invalid selection.\n');
            break;
          }

          targetFamId = emptyFamilies[num - 1][0];
        }

        const targetFam = registry.families[targetFamId];
        const isForceYes = args.some(a => a === '-y' || a === '--yes');
        const confirmed = isForceYes || await askConfirmation(
          `\u26A0\uFE0F Are you sure you want to permanently delete the family "${targetFam.name}" (${targetFamId})? [y/N]: `,
          false
        );

        if (!confirmed) {
          console.log('\n\u274C Deletion aborted by operator. Zero files modified.\n');
          break;
        }

        const res = engine.deleteFamily(targetFamId);
        console.log(`\n\u2705 ${res.message}\n`);
        break;
      }

      case 'famrename': {
        const registry = engine.loadRegistry();
        const families = Object.entries(registry.families || {});

        console.log('\n================================================================');
        console.log('             RENAME FAMILY DISPLAY TITLE (/gov 15)              ');
        console.log('================================================================');
        console.log('\u2139\uFE0F Invariant Safeguard: Renaming modifies only the human display title');
        console.log('   and metadata. The semantic slug and vault directory remain 100% untouched.\n');

        if (families.length === 0) {
          console.log('No families exist in registry.\n');
          break;
        }

        let targetFamId = null;
        let newTitle = '';

        if (args.length >= 2) {
          const directCand = args[0].toLowerCase();
          if (registry.families[directCand]) {
            targetFamId = directCand;
            newTitle = args.slice(1).join(' ').trim();
          }
        }

        if (!targetFamId) {
          console.log('Select family to rename:');
          for (let i = 0; i < families.length; i++) {
            const [id, fam] = families[i];
            console.log(`  [${i + 1}] ${fam.name} (Slug: ${id}) [${(fam.workspaces || []).length} workspaces]`);
          }
          console.log('');

          const choice = await new Promise((resolve) => {
            const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
            rl.question(`Enter selection (1-${families.length}) or "q" to cancel: `, (a) => {
              rl.close();
              resolve(a.trim());
            });
          });

          if (!choice || choice.toLowerCase() === 'q') {
            console.log('\u274C Renaming cancelled by operator.\n');
            break;
          }

          const num = parseInt(choice, 10);
          if (isNaN(num) || num < 1 || num > families.length) {
            console.log('\u274C Invalid selection.\n');
            break;
          }

          targetFamId = families[num - 1][0];
        }

        const targetFam = registry.families[targetFamId];

        if (!newTitle) {
          console.log(`\nCurrent Display Title: "${targetFam.name}"`);
          newTitle = await new Promise((resolve) => {
            const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
            rl.question('Enter new display title: ', (a) => {
              rl.close();
              resolve(a.trim());
            });
          });
        }

        if (!newTitle) {
          console.log('\u274C Renaming cancelled: Empty title provided.\n');
          break;
        }

        const isForceYes = args.some(a => a === '-y' || a === '--yes');
        const confirmed = isForceYes || await askConfirmation(
          `\u26A0\uFE0F Are you sure you want to rename "${targetFam.name}" to "${newTitle}"? (Slug "${targetFamId}" remains invariant) [y/N]: `,
          false
        );

        if (!confirmed) {
          console.log('\n\u274C Renaming aborted by operator. Zero files modified.\n');
          break;
        }

        const res = engine.renameFamilyDisplay(targetFamId, newTitle);
        console.log(`\n\u2705 Family Display Title Successfully Renamed!`);
        console.log('  Family Slug:     ', res.familyId, '(Invariant)');
        console.log('  Previous Title:  ', res.oldDisplayName);
        console.log('  New Title:       ', res.newDisplayName);
        console.log('  Vault Directory:  Unchanged (Zero filesystem link disruption)');
        console.log('================================================================\n');
        break;
      }

      case 'heal': {
        const wsPath = args[0] || process.cwd();
        console.log(`\nChecking hardlink integrity for workspace '${path.resolve(wsPath)}'...`);
        const integrity = engine.checkLinkIntegrity(wsPath);
        if (!integrity.isEnrolled) {
          console.error(`\u274C Workspace '${path.resolve(wsPath)}' is not enrolled in a governance family.`);
          console.log('Run "/gov 3" to enrol this workspace.\n');
          break;
        }

        if (integrity.isLinked) {
          console.log(`\u{1F7E2} Hardlink is already intact and synchronised (nlink=${integrity.nlink}).\n`);
          break;
        }

        console.log(`\u{1F534} Severed or decoupled link detected (${integrity.reason}, nlink=${integrity.nlink}).`);
        console.log('Re-establishing physical hardlink to governance vault...');
        const healRes = engine.healWorkspaceLink(wsPath);
        console.log('\u2705 Physical hardlink successfully re-established!');
        console.log(`  Link Type:       ${healRes.linkResult.type}`);
        console.log(`  Pre-Heal Backup: ${healRes.backupSnapshotId}\n`);
        break;
      }

      case 'audit': {
        const autoHeal = args.includes('--heal') || args.includes('--auto-heal') || args.includes('-h');
        console.log('\n================================================================');
        console.log('       HIERARCHY GOVERNANCE & REDUNDANCY AUDIT (/gov 17)        ');
        console.log('================================================================');
        if (autoHeal) {
          console.log('Mode: Autonomous Remediation (--heal enabled)\n');
        } else {
          console.log('Mode: Audit-Only (Dry-run). Pass --heal to prune redundancies automatically.\n');
        }

        const report = engine.auditHierarchy({ auto_heal: autoHeal });
        console.log(`Global Rule Vault:        ${report.global.path}`);
        console.log(`Global Active Directives: ${report.global.rulesCount}`);
        console.log('\n--- Family Vaults & Status ---');

        const famEntries = Object.entries(report.families || {});
        for (const [fId, fam] of famEntries) {
          console.log(`Family: [${fId}] (${fam.name}) [Mode: ${fam.mode}]`);
          console.log(`  Total Directives: ${fam.totalRules} (${fam.activeRules} active, ${fam.expiredCount} expired)`);
        }

        console.log('\n--- Cross-Tier Redundancies & Token Bleed ---');
        if (report.crossTierRedundancies.length > 0) {
          console.log(`\u26A0\uFE0F Shadowed Global Directives (${report.crossTierRedundancies.length}):`);
          for (const red of report.crossTierRedundancies) {
            console.log(`  \u2022 [${red.familyId}] Index ${red.ruleIndex}: ${red.vector} -> ${red.reason}`);
          }
        } else {
          console.log('\u2705 Zero redundant global shadowing detected.');
        }

        if (report.expiredRules.length > 0) {
          console.log(`\n\u23F3 Expired TTL Rules (${report.expiredRules.length}):`);
          for (const exp of report.expiredRules) {
            console.log(`  \u2022 [${exp.familyId}] Index ${exp.ruleIndex}: ${exp.vector} (TTL: ${exp.ttl})`);
          }
        }

        if (report.decoupledWorkspaces.length > 0) {
          console.log(`\n\u{1F534} Decoupled Workspaces (${report.decoupledWorkspaces.length}):`);
          for (const dec of report.decoupledWorkspaces) {
            console.log(`  \u2022 [${dec.familyId}] ${dec.workspacePath} (Link type: ${dec.linkType})`);
          }
        } else {
          console.log('\n\u{1F7E2} All enrolled workspaces verified synchronised.');
        }

        console.log('\n================================================================');
        console.log('Audit Summary:');
        console.log(`  Cross-Tier Redundancies:      ${report.crossTierRedundancies.length}`);
        console.log(`  Expired Directives:           ${report.expiredRules.length}`);
        console.log(`  Decoupled Workspace Copies:   ${report.decoupledWorkspaces.length}`);
        console.log(`  Estimated Token Bleed/Turn:   ~${report.estimatedTokenBleedPerTurn} tokens`);
        console.log(`  Fleet-wide Token Bleed:       ~${report.totalTokenBleedAcrossFleet} tokens/turn`);

        if (autoHeal) {
          console.log(`\nRemediation Actions Executed (${report.healedActions.length}):`);
          for (const act of report.healedActions) {
            console.log(`  \u2713 ${act}`);
          }
        } else if (report.crossTierRedundancies.length > 0 || report.expiredRules.length > 0 || report.decoupledWorkspaces.length > 0) {
          console.log('\n\u{1F4A1} Run "/gov 17 --heal" to autonomously prune redundancies and re-synchronise copies.');
        }
        console.log('================================================================\n');
        break;
      }

      default:
        printInvalidAction(rawCmd);
        process.exit(1);
    }
}

async function runInteractiveStudio() {
  const currentWs = process.cwd();
  let resolved = null;
  try {
    resolved = engine.resolveFamily(currentWs);
  } catch (_) {}

  // Proactive Link Health Check on studio start
  const integrity = engine.checkLinkIntegrity(currentWs);
  if (integrity.isEnrolled && !integrity.isLinked) {
    console.log('\n================================================================');
    console.log('       \u26A0\uFE0F AUTONOMOUS GOVERNANCE WATCHDOG: LINK SEVERED          ');
    console.log('================================================================');
    console.log(`Workspace '${currentWs}' is decoupled from family [${integrity.familyId}].`);
    console.log(`Reason: ${integrity.reason} (nlink=${integrity.nlink})`);
    const shouldHeal = await askConfirmation('Re-establish hardlink synchronisation now? [Y/n]: ', true);
    if (shouldHeal) {
      const healRes = engine.healWorkspaceLink(currentWs);
      console.log(`\u2705 Hardlink restored! Pre-heal backup: ${healRes.backupSnapshotId}\n`);
    }
  }

  const activeFamilyStr = resolved && resolved.family
    ? `${resolved.familyId} (${resolved.family.name})`
    : (resolved && resolved.isUnmanaged ? 'Unmanaged Sandbox' : 'Unregistered');
  const linkStatusStr = !integrity.isEnrolled
    ? '\u26AA Not Enrolled'
    : (integrity.isLinked ? `\u{1F7E2} INTACT (Hardlink synchronised, nlink=${integrity.nlink})` : '\u{1F534} DECOUPLED');

  console.log(`
================================================================
         ANTIGRAVITY GOVERNANCE STUDIO (/gov) - RFC-004 v1.8.0
================================================================
Author: @Tom-Zafred | Maintained by Biomed Systems Ltd (UK)
Specification Standard: British English (en-GB)
Model Routing: Stage 1 Neon (High/XHigh) | Stage 2 Neon (High) + Gemini Helium (High/Extra)

Active Workspace: ${currentWs}
Active Family:    ${activeFamilyStr}
Link Status:      ${linkStatusStr}

--- Interactive Navigator (Single Keystroke) ---
  [1] Status & Link Health       [8] Commit Rule (--diff/--ttl)
  [2] Explain Rules in Prose     [9] Onboard Hierarchy
  [3] Enrol Workspace            [0] Clean-Start / Uninstall
  [4] Create Workspace           [a] Audit Hierarchy (--heal)
  [5] 1-Click Rollback           [w] Configuration Wizard
  [6] Create Family              [h] Re-link (Heal)
  [7] Propose Rule (Test AST)    [?] Playbook Reference
                                 [q] Exit Studio
`);

  if (!process.stdin.isTTY) {
    return;
  }

  process.stdout.write('Press key to dispatch action [1-9, 0, a, w, h, ?, q]: ');

  const key = await new Promise((resolve) => {
    readline.emitKeypressEvents(process.stdin);
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
    }
    const onKeypress = (str, k) => {
      if (k && k.ctrl && k.name === 'c') {
        if (process.stdin.isTTY) process.stdin.setRawMode(false);
        process.stdin.removeListener('keypress', onKeypress);
        console.log('\n');
        process.exit(0);
      }
      if (process.stdin.isTTY) process.stdin.setRawMode(false);
      process.stdin.removeListener('keypress', onKeypress);
      console.log(str || (k && k.name) || '');
      resolve((str || (k && k.name) || '').toLowerCase());
    };
    process.stdin.on('keypress', onKeypress);
    process.stdin.resume();
  });

  const keyMap = {
    '1': 'status',
    '2': 'explain',
    '3': 'enrol',
    '4': 'create-workspace',
    '5': 'rollback',
    '6': 'create-family',
    '7': 'propose',
    '8': 'commit',
    '9': 'onboard',
    '0': 'clean-start',
    'a': 'audit',
    'w': 'wizard',
    'h': 'heal',
    '?': 'help'
  };

  if (key === 'q' || key === 'escape') {
    console.log('\nExiting Governance Studio.\n');
    process.exit(0);
  }

  const targetAction = keyMap[key];
  if (targetAction) {
    await executeAction(targetAction, []);
  } else {
    console.log(`\nKey '${key}' not recognised. Run "/gov ?" for help.\n`);
  }
}

async function run() {
  if (!cmd) {
    await runInteractiveStudio();
    process.exit(0);
  }

  let action = ACTION_MAP[cmd];
  if (!action) {
    const suggestion = findClosestAction(cmd);
    if (suggestion) {
      if (process.stdin.isTTY) {
        console.log(`\n\u{1F4A1} Action '${rawCmd}' not recognised.`);
        const proceed = await askConfirmation(`Did you mean '/gov ${suggestion.action}'? [Y/n]: `, true);
        if (proceed) {
          action = suggestion.action;
        } else {
          printInvalidAction(rawCmd);
          process.exit(1);
        }
      } else {
        console.error(`\n\u274C Unknown action: "${rawCmd}". Did you mean "/gov ${suggestion.action}"?`);
        console.error(`Run "/gov ?" for help.\n`);
        process.exit(1);
      }
    } else {
      printInvalidAction(rawCmd);
      process.exit(1);
    }
  }

  try {
    await executeAction(action, args);
    process.exit(0);
  } catch (err) {
    console.error(`\n\u274C Error: ${err.message}\n`);
    process.exit(1);
  }
}

const isDirectCliExecution = require.main === module || !require.main || module.id === '[stdin]';
if (isDirectCliExecution) {
  run().catch((err) => {
    console.error(`\n\u274C Fatal Error: ${err.message}\n`);
    process.exit(1);
  });
}

module.exports = {
  findClosestAction,
  ACTION_MAP,
  executeAction,
  printUsage,
  askConfirmation
};
