#!/usr/bin/env node
/**
 * scripts/verify_all.js: Unified Master Two-Phase Verification Harness
 * 
 * Standard: Mandatory Two-Phase Verification Protocol (ANIR v1.0)
 * Invariant: [TEST: MANDATORY_TWO_PHASE_VERIFICATION_ON_TEST_OR_VERIFY_TRIGGERS_PHASE_1_BASELINE_AND_PHASE_2_HAIR_IN_THE_EGG_ADVERSARIAL_AUDIT !RUNNING_STANDALONE_UNIT_TESTS (TAG:microscopic-verification)]
 * 
 * Execution Flow:
 *   [Phase 1] Baseline Structural, Manifest & Component Regression Gate
 *     - Governance Engine Component Regression Suite (22 gates)
 *     - MCP Server Tool Manifest Completeness (22 schemas)
 * 
 *   [Phase 2] Microscopic Adversarial Stress & "Hair in the Egg" Environmental Audit
 *     - Physical OS Read-Only Bit Verification (chmod 0o444 / attrib +R inside TEST_GOV_ROOT)
 *     - OS Kernel Rejection (EPERM / EACCES) Fault Injection
 *     - Upward Global Polarity Inversion Gate (jQuery, Preact, Spelling, Phone, VCS)
 *     - Semantic Jaccard Paraphrase Deduplication Gate
 *     - Non-Contiguous Batch Pruning & Zero Index-Shift Integrity
 *     - Subversion Client Pre-Commit Sentinel Execution
 *     - UTF-8 Zero-BOM (0xEF 0xBB 0xBF) Fleet Hygiene
 *     - Dual-Instruction Drift Detection (.gemini-instructions.md vs AGENTS.md)
 *     - Repository-to-Host Runtime Deployment Parity (mcps/ vs ~/.gemini/mcp-servers/)
 *     - Multi-Agent Concurrency Mutex Lock Integrity (acquireRegistryLock)
 *     - Dual MCP Configuration Path Parity (.gemini/config & .gemini/antigravity)
 * 
 * Author: @Tom-Zafred
 * Standard: British English (en-GB)
 * Pure ASCII Output
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const assert = require('node:assert');

const ROOT_DIR = path.resolve(__dirname, '..');
const USER_HOME = process.env.USERPROFILE || process.env.HOME;
const SANDBOX_GOV_ROOT = path.join(os.tmpdir(), `verify_all_sandbox_${Date.now()}`);
fs.mkdirSync(SANDBOX_GOV_ROOT, { recursive: true });

function seedSandboxForVerifyAll(rootDir) {
  const globalLines = [
    '# ANIR v1.6',
    '[PHASE:BEFORE]',
    '[GATE: THREE_GATE_ADVERSARIAL_AUDIT !PASSIVELY_ACQUIESCE_TO_SUBOPTIMAL_APPROACHES]',
    '[PHASE:DURING]',
    '[UI: STRICT_BRITISH_ENGLISH_ORTHOGRAPHY_ACROSS_ALL_DISPATCHES_AND_ARTEFACTS !AMERICAN_SPELLING_LEAKS]',
    '[UI: PURE_NATIVE_VANILLA_JS_AND_ACCESSIBLE_HIGH_SPEED_GRIDS !JQUERY !JQUERY_UI !JQGRID !PREACT]',
    '[ARCH: SEPARATION_OF_CONCERNS_CLEAN_MODULAR_ARCHITECTURE !MONOLITHIC_GOD_OBJECTS]',
    '[SEC: OMIT_PUBLIC_CONTACT_PII_AND_ENFORCE_HTTPS_TRANSPORT !INCLUDE_PHONE !INCLUDE_EMAIL !INSECURE_HTTP]',
    '[FORUM: SANITISE_DEBUG_METADATA_AND_TOKENS !PUBLISH !PUBLISH_COMMITS]',
    '[VCS: EXCLUSIVE_APACHE_SUBVERSION_VCS !GIT_COMMANDS]',
    '[PHASE:AFTER]',
    '[TEST: DUAL_TIER_ADVERSARIAL_VERIFICATION !SUPERFICIAL_HAPPY_PATH_CONFIRMATIONS]'
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(rootDir, 'GEMINI.md'), globalLines, 'utf8');

  const webRules = [
    '# FAMILY: COMMERCIAL-WEB',
    '[PHASE:AFTER]',
    '[SEO: MAINTAIN_100_LIGHTHOUSE_METRICS_VALID_SITEMAP_XML_AND_JSON_LD_SCHEMA !MISSING_META_DESCRIPTIONS]'
  ].join('\n') + '\n';
  const webPath = path.join(rootDir, 'families', 'commercial-web', 'rules.anir');
  fs.mkdirSync(path.dirname(webPath), { recursive: true });
  fs.writeFileSync(webPath, webRules, 'utf8');

  const sandboxWs = path.join(rootDir, 'mock-ws-enrol');
  fs.mkdirSync(sandboxWs, { recursive: true });
  fs.linkSync(webPath, path.join(sandboxWs, 'AGENTS.md'));

  const reg = {
    version: '1.0.0',
    initialisedAt: new Date().toISOString(),
    lastUpdated: new Date().toISOString(),
    families: {
      'commercial-web': {
        name: 'Commercial Web Properties',
        mode: 'machine',
        rulesFile: 'families/commercial-web/rules.anir',
        workspaces: [sandboxWs]
      }
    },
    workspaces: {
      [sandboxWs.toLowerCase()]: { familyId: 'commercial-web', targetFile: 'AGENTS.md', linkType: 'hardlink' }
    }
  };
  fs.writeFileSync(path.join(rootDir, 'registry.json'), JSON.stringify(reg, null, 2), 'utf8');
}
seedSandboxForVerifyAll(SANDBOX_GOV_ROOT);

process.on('exit', () => {
  delete process.env.TEST_GOV_ROOT;
  try { fs.rmSync(SANDBOX_GOV_ROOT, { recursive: true, force: true }); } catch (_) {}
});

const engine = require(path.join(ROOT_DIR, 'mcps', 'governance-guard', 'governance-engine.js'));

console.log('================================================================================');
console.log('       UNIFIED MASTER TWO-PHASE VERIFICATION HARNESS (RFC-004 v1.8.0)           ');
console.log('       Mandatory Unified Protocol: Phase 1 (Baseline) + Phase 2 (Adversarial)   ');
console.log('================================================================================\n');

let phase1Passed = 0;
let phase1Total = 0;
let phase2Passed = 0;
let phase2Total = 0;
const failures = [];

function runPhase1Check(name, fn) {
  phase1Total++;
  process.stdout.write(`  [Phase 1 Baseline] ${name}... `);
  try {
    fn();
    phase1Passed++;
    console.log('PASSED [OK]');
  } catch (err) {
    console.log('FAILED [FAIL]');
    console.error(`    Error: ${err.message}`);
    failures.push({ phase: 1, name, error: err.message });
  }
}

function runPhase2Check(name, fn) {
  phase2Total++;
  process.stdout.write(`  [Phase 2 Adversarial] ${name}... `);
  try {
    fn();
    phase2Passed++;
    console.log('PASSED [OK]');
  } catch (err) {
    console.log('FAILED [FAIL]');
    console.error(`    Error: ${err.message}`);
    failures.push({ phase: 2, name, error: err.message });
  }
}

// =============================================================================
// PHASE 1: BASELINE STRUCTURAL, MANIFEST & COMPONENT REGRESSION GATE
// =============================================================================
console.log('--- PHASE 1: BASELINE COMPONENT & REGRESSION SUITE ---');

runPhase1Check('1.1 Governance Component Unit Test Suite (22 gates)', () => {
  const testFile = path.join(ROOT_DIR, 'tests', 'test_governance_guard_suite.js');
  const res = cp.spawnSync('node', [testFile], { encoding: 'utf8', cwd: ROOT_DIR });
  assert.strictEqual(res.status, 0, `Governance component tests failed:\n${res.stdout}\n${res.stderr}`);
});

runPhase1Check('1.2 Standalone Governance Guard Verification Suite (19 subsystems)', () => {
  const testFile = path.join(ROOT_DIR, 'mcps', 'governance-guard', 'verify.js');
  const res = cp.spawnSync('node', [testFile], { encoding: 'utf8', cwd: ROOT_DIR });
  assert.strictEqual(res.status, 0, `Governance standalone verify.js failed:\n${res.stdout}\n${res.stderr}`);
});

runPhase1Check('1.3 Governance Tool Schema Manifests Synchronised (22 schemas)', () => {
  const schemaDir = path.join(USER_HOME, '.gemini', 'antigravity', 'mcp', 'governance-guard');
  assert.strictEqual(fs.existsSync(schemaDir), true, `Schema directory missing: ${schemaDir}`);
  const jsonFiles = fs.readdirSync(schemaDir).filter(f => f.endsWith('.json'));
  assert.strictEqual(jsonFiles.length >= 22, true, `Expected >= 22 tool schemas, found: ${jsonFiles.length}`);
});

runPhase1Check('1.4 Multi-Dimensional Storage, Telemetry & Restoration Suite (5 gates)', () => {
  const testFile = path.join(ROOT_DIR, 'tests', 'test_storage_telemetry_suite.js');
  const res = cp.spawnSync('node', [testFile], { encoding: 'utf8', cwd: ROOT_DIR });
  assert.strictEqual(res.status, 0, `Storage telemetry tests failed:\n${res.stdout}\n${res.stderr}`);
});

runPhase1Check('1.5 Compaction Guardrails & Post-Compaction Re-anchoring Suite (29 gates)', () => {
  const testFile = path.join(ROOT_DIR, 'scripts', 'test_compaction_guardrails.js');
  const res = cp.spawnSync('node', [testFile], { encoding: 'utf8', cwd: ROOT_DIR, timeout: 15000 });
  assert.strictEqual(res.status, 0, `Compaction guardrail tests failed:\n${res.stdout}\n${res.stderr}`);
});

runPhase1Check('1.6 Unified v8 Session & 3-Guard Fleet Bundle Suites (5 scripts)', () => {
  const scripts = [
    path.join(ROOT_DIR, 'mcps', 'planning-guard', 'test_session_v8.js'),
    path.join(ROOT_DIR, 'mcps', 'planning-guard', 'test_session_w2.js'),
    path.join(ROOT_DIR, 'mcps', 'planning-guard', 'test_session_w2_cockpit.js'),
    path.join(ROOT_DIR, 'mcps', 'planning-guard', 'test_session_w3.js'),
    path.join(ROOT_DIR, 'mcps', 'planning-guard', 'test_wave2_quality_gates.js'),
    path.join(ROOT_DIR, 'tests', 'test_agyfleet_suite.js')
  ];
  for (const scriptPath of scripts) {
    const res = cp.spawnSync(process.execPath, [scriptPath], { encoding: 'utf8', cwd: ROOT_DIR, timeout: 60000 });
    assert.strictEqual(res.status, 0, `${path.basename(scriptPath)} failed:\n${res.stdout}\n${res.stderr}`);
  }
});

// =============================================================================
// PHASE 2: MICROSCOPIC ADVERSARIAL STRESS & "HAIR IN THE EGG" AUDIT
// =============================================================================
console.log('\n--- PHASE 2: MICROSCOPIC ADVERSARIAL STRESS & "HAIR IN THE EGG" AUDIT ---');

// Route all mutating/stress Phase 2 checks strictly into SANDBOX_GOV_ROOT
process.env.TEST_GOV_ROOT = SANDBOX_GOV_ROOT;
engine.invalidateAllCaches();

runPhase2Check('2.1 Physical OS Read-Only Bit Asserted Across Sandbox Artefacts', () => {
  const lockRes = engine.lockAllGovernanceFiles();
  assert.strictEqual(lockRes.lockedCount >= 2, true, `Expected >= 2 locked sandbox files, got ${lockRes.lockedCount}`);
  for (const filePath of lockRes.locked) {
    if (!fs.existsSync(filePath)) continue;
    const stats = fs.statSync(filePath);
    const modeOctal = (stats.mode & 0o777).toString(8);
    assert.strictEqual(modeOctal.endsWith('444'), true, `File ${filePath} must be read-only (0o444), got: ${modeOctal}`);
  }
});

runPhase2Check('2.2 OS Kernel Rejection (EPERM) on Direct Overwrite Bypass Attempts', () => {
  const agentsPath = path.join(SANDBOX_GOV_ROOT, 'mock-ws-enrol', 'AGENTS.md');
  assert.strictEqual(fs.existsSync(agentsPath), true, 'Sandbox AGENTS.md must exist');

  let rawWriteFailed = false;
  try {
    fs.appendFileSync(agentsPath, '\n# Adversarial bypass attempt\n', 'utf8');
  } catch (err) {
    rawWriteFailed = (err.code === 'EPERM' || err.code === 'EACCES');
  }
  assert.strictEqual(rawWriteFailed, true, 'Direct raw write to read-only AGENTS.md must be rejected with EPERM/EACCES');

  let streamWriteFailed = false;
  try {
    const fd = fs.openSync(agentsPath, 'w');
    fs.writeSync(fd, 'corrupt');
    fs.closeSync(fd);
  } catch (err) {
    streamWriteFailed = (err.code === 'EPERM' || err.code === 'EACCES');
  }
  assert.strictEqual(streamWriteFailed, true, 'Direct open(w) to read-only AGENTS.md must be rejected with EPERM/EACCES');
});

runPhase2Check('2.3 Upward Global Polarity: jQuery Mandate Blocked by Global Tier', () => {
  const res = engine.validateRule('Mandatory usage of jQuery in frontend UI components', 'commercial-web', 'DURING');
  assert.strictEqual(res.isValid, false, 'Must reject jQuery mandate');
  assert.strictEqual(res.hasConflict, true, 'Must flag conflict');
});

runPhase2Check('2.4 Upward Global Polarity: Preact Mandate Blocked by Global Tier', () => {
  const res = engine.validateRule('[UI: USE_PREACT]', 'commercial-web', 'DURING');
  assert.strictEqual(res.isValid, false, 'Must reject Preact mandate');
  assert.strictEqual(res.hasConflict, true, 'Must flag conflict');
});

runPhase2Check('2.5 Upward Global Polarity: American Spelling Leaks Blocked by Global Tier', () => {
  const res = engine.validateRule('[UI: AMERICAN_SPELLING_LEAKS]', 'commercial-web', 'DURING');
  assert.strictEqual(res.isValid, false, 'Must reject American spelling mandate');
  assert.strictEqual(res.hasConflict, true, 'Must flag conflict');
  assert.ok(res.error.includes('Upward Global Polarity Contradiction'), `Expected Upward Global Polarity Contradiction, got: ${res.error}`);
});

runPhase2Check('2.6 Upward Global Polarity: Suboptimal Approach Acquiescence Blocked', () => {
  const res = engine.validateRule('[GENERAL: PASSIVELY_ACQUIESCE_TO_SUBOPTIMAL_APPROACHES]', 'commercial-web', 'DURING');
  assert.strictEqual(res.isValid, false, 'Must reject suboptimal acquiescence mandate');
  assert.strictEqual(res.hasConflict, true, 'Must flag conflict');
});

runPhase2Check('2.7 Upward Global Polarity: Phone Number Inclusion Blocked by Global Tier', () => {
  const res = engine.validateRule('[GENERAL: INCLUDE_PHONE]', 'commercial-web', 'DURING');
  assert.strictEqual(res.isValid, false, 'Must reject phone number inclusion mandate');
  assert.strictEqual(res.hasConflict, true, 'Must flag conflict');
});

runPhase2Check('2.8 Upward Global Polarity: VCS Publish Action Blocked by Global Tier', () => {
  const res = engine.validateRule('[VCS: PUBLISH_COMMITS]', 'commercial-web', 'DURING');
  assert.strictEqual(res.isValid, false, 'Must reject VCS publish mandate');
  assert.strictEqual(res.hasConflict, true, 'Must flag conflict');
});

runPhase2Check('2.9 Semantic Deduplication: Separation of Concerns Paraphrase Intercepted', () => {
  const candidate = 'Enforce separation of concerns and clean modular architecture in platform';
  const res = engine.validateRule(candidate, 'commercial-web', 'DURING');
  assert.strictEqual(res.isValid, false, 'Semantic paraphrase must be rejected');
  assert.strictEqual(res.isRedundant, true, 'Must be flagged as redundant');
});

runPhase2Check('2.10 Semantic Deduplication: Lighthouse SEO Metrics Paraphrase Intercepted', () => {
  const candidate = 'Maintain Lighthouse 100 metrics, valid sitemap.xml and JSON-LD schema';
  const res = engine.validateRule(candidate, 'commercial-web', 'DURING');
  assert.strictEqual(res.isValid, false, 'Lighthouse SEO paraphrase must be rejected');
  assert.strictEqual(res.isRedundant, true, 'Must be flagged as redundant');
});

runPhase2Check('2.11 Non-Contiguous Batch Pruning: Zero Index-Shift Corruption Across 20 Rules', () => {
  const sandboxFamilyId = `adv-stress-fam-${Date.now()}`;
  const sandboxDir = path.join(SANDBOX_GOV_ROOT, 'families', sandboxFamilyId);
  fs.mkdirSync(sandboxDir, { recursive: true });
  const rulesPath = path.join(sandboxDir, 'rules.anir');

  const lines = ['# FAMILY: ADV_STRESS', '[PHASE:DURING]'];
  const redundantIndices = new Set([2, 5, 8, 11, 14, 17, 20]);
  for (let i = 1; i <= 20; i++) {
    if (redundantIndices.has(i)) {
      lines.push(`[UI: STRICT_BRITISH_ENGLISH_ORTHOGRAPHY_ACROSS_ALL_DISPATCHES_AND_ARTEFACTS !AMERICAN_SPELLING_LEAKS (TAG:dup-${i})]`);
    } else {
      lines.push(`[ADV: UNIQUE_RULE_IDENTIFIER_${i} !PROHIBITED_${i}]`);
    }
  }
  fs.writeFileSync(rulesPath, lines.join('\n') + '\n', 'utf8');

  const registry = engine.loadRegistry();
  registry.families[sandboxFamilyId] = {
    name: 'Adversarial Stress Family',
    mode: 'machine',
    rulesFile: path.relative(engine.getGovernanceRoot(), rulesPath).replace(/\\/g, '/'),
    workspaces: []
  };
  engine.saveRegistry(registry);

  try {
    const auditRes = engine.auditHierarchy({ autoHeal: true, targetFamily: sandboxFamilyId });
    assert.strictEqual(auditRes.crossTierRedundancies.length, 7, 'Must detect exactly 7 redundancies');
    assert.strictEqual(auditRes.healedActions.length, 7, 'Must heal exactly 7 redundancies');

    const remainingRules = engine.listRules(sandboxFamilyId);
    assert.strictEqual(remainingRules.length, 13, `Expected 13 surviving rules, got: ${remainingRules.length}`);
    for (let i = 1; i <= 20; i++) {
      if (!redundantIndices.has(i)) {
        const found = remainingRules.some(r => r.vector.includes(`UNIQUE_RULE_IDENTIFIER_${i}`));
        assert.strictEqual(found, true, `Unique rule ${i} must survive untouched`);
      }
    }
  } finally {
    const cleanReg = engine.loadRegistry();
    delete cleanReg.families[sandboxFamilyId];
    engine.saveRegistry(cleanReg);
    try { fs.rmSync(sandboxDir, { recursive: true, force: true }); } catch (_) {}
  }
});

runPhase2Check('2.12 Subversion Client Sentinel Hook Execution in Clean State', () => {
  const hooksLocal = path.join(ROOT_DIR, '.svn', 'hooks-local', 'pre-commit-governance.ps1');
  const legacyHook = path.join(ROOT_DIR, 'pre-commit-governance.ps1');
  const hookScript = fs.existsSync(hooksLocal) ? hooksLocal : legacyHook;
  assert.strictEqual(fs.existsSync(hookScript), true, 'SVN pre-commit-governance.ps1 sentinel must exist');
  const res = cp.spawnSync('pwsh', ['-File', hookScript], { encoding: 'utf8', cwd: ROOT_DIR });
  assert.strictEqual(res.status, 0, `Pre-commit hook failed:\n${res.stdout}\n${res.stderr}`);
});

runPhase2Check('2.13 UTF-8 Zero-BOM (0xEF 0xBB 0xBF) Hygiene Across Fleet Rules', () => {
  const filesToCheck = [
    path.join(USER_HOME, '.gemini', 'GEMINI.md'),
    path.join(ROOT_DIR, 'AGENTS.md')
  ];
  for (const filePath of filesToCheck) {
    if (!fs.existsSync(filePath)) continue;
    const buf = fs.readFileSync(filePath);
    const hasBom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
    assert.strictEqual(hasBom, false, `File ${filePath} contains forbidden UTF-8 BOM bytes`);
  }
});

runPhase2Check('2.14 Dual-Instruction File Drift Across Registered Fleet (Zero Drift)', () => {
  const savedRoot = process.env.TEST_GOV_ROOT;
  delete process.env.TEST_GOV_ROOT;
  engine.invalidateAllCaches();
  try {
    const auditRes = engine.auditHierarchy({ autoHeal: false });
    assert.strictEqual(auditRes.dualInstructionDrifts.length, 0, `Expected 0 dual-instruction drifts, found: ${auditRes.dualInstructionDrifts.length}`);
  } finally {
    process.env.TEST_GOV_ROOT = savedRoot;
    engine.invalidateAllCaches();
  }
});

runPhase2Check('2.15 Repository-to-Host Runtime MCP Deployment Parity (100% Match)', () => {
  ['governance-guard', 'workbench-guard', 'planning-guard'].forEach(mcp => {
    const localDir = path.join(ROOT_DIR, 'mcps', mcp);
    const deployedDir = path.join(USER_HOME, '.gemini', 'mcp-servers', mcp);
    const jsFiles = fs.readdirSync(localDir).filter(f => f.endsWith('.js'));
    for (const f of jsFiles) {
      const locPath = path.join(localDir, f);
      const depPath = path.join(deployedDir, f);
      assert.strictEqual(fs.existsSync(depPath), true, `Deployed file missing: ${depPath}`);
      const locContent = fs.readFileSync(locPath, 'utf8');
      const depContent = fs.readFileSync(depPath, 'utf8');
      assert.strictEqual(locContent, depContent, `Runtime divergence in ${mcp}/${f} (${locContent.length} vs ${depContent.length} bytes)`);
    }
  });
});

runPhase2Check('2.16 Multi-Agent Concurrency Mutex Integrity (Atomic Locking)', () => {
  const regPath = engine.getGovernanceRoot();
  const lockFile = path.join(regPath, 'registry.json.lock');
  if (fs.existsSync(lockFile)) {
    try { fs.unlinkSync(lockFile); } catch (_) {}
  }
  const reg = engine.loadRegistry();
  engine.saveRegistry(reg);
  assert.strictEqual(fs.existsSync(lockFile), false, 'Registry lockfile must be cleanly released post-save');
});

runPhase2Check('2.17 Dual MCP Configuration Manifest Parity (.gemini/config & .gemini/antigravity)', () => {
  const cfg1 = path.join(USER_HOME, '.gemini', 'config', 'mcp_config.json');
  const cfg2 = path.join(USER_HOME, '.gemini', 'antigravity', 'mcp_config.json');
  assert.strictEqual(fs.existsSync(cfg1), true, 'config/mcp_config.json must exist');
  assert.strictEqual(fs.existsSync(cfg2), true, 'antigravity/mcp_config.json must exist');
  const json1 = JSON.parse(fs.readFileSync(cfg1, 'utf8'));
  const json2 = JSON.parse(fs.readFileSync(cfg2, 'utf8'));
  assert.strictEqual(Boolean(json1.mcpServers['governance-guard']), true, 'governance-guard missing in config/mcp_config.json');
  assert.strictEqual(Boolean(json2.mcpServers['governance-guard']), true, 'governance-guard missing in antigravity/mcp_config.json');
  assert.strictEqual(Boolean(json1.mcpServers['workbench-guard']), true, 'workbench-guard missing in config/mcp_config.json');
  assert.strictEqual(Boolean(json2.mcpServers['workbench-guard']), true, 'workbench-guard missing in antigravity/mcp_config.json');
});

runPhase2Check('2.18 Microscopic Adversarial Stress & "Hair in the Egg" Storage Audit (7 gates)', () => {
  const testFile = path.join(ROOT_DIR, 'tests', 'test_storage_blind_spots_audit.js');
  const res = cp.spawnSync('node', [testFile], { encoding: 'utf8', cwd: ROOT_DIR });
  assert.strictEqual(res.status, 0, `Storage blind spots audit failed:\n${res.stdout}\n${res.stderr}`);
});

runPhase2Check('2.19 Zero Repo-Root Shell-Redirection Orphans & MCP Debug Logs', () => {
  const ignoredRootEntries = new Set(['.geminiignore', 'RFC001_fixes.md', 'scratch']);
  const orphanPattern = /[(){}\[\]'$=;]|^\d+$|^(Pinned|off)$/;
  const rootEntries = fs.readdirSync(ROOT_DIR, { withFileTypes: true });
  const rootOrphans = rootEntries
    .filter(e => e.isFile() && !ignoredRootEntries.has(e.name) && orphanPattern.test(e.name))
    .map(e => e.name);
  assert.strictEqual(rootOrphans.length, 0, `Repo-root shell-redirection orphans found: ${rootOrphans.join(', ')}`);

  const mcpsDir = path.join(ROOT_DIR, 'mcps');
  const mcpLogs = [];
  if (fs.existsSync(mcpsDir)) {
    for (const sub of fs.readdirSync(mcpsDir, { withFileTypes: true })) {
      if (!sub.isDirectory()) continue;
      const subDir = path.join(mcpsDir, sub.name);
      for (const f of fs.readdirSync(subDir, { withFileTypes: true })) {
        if (f.isFile() && f.name.endsWith('.log')) {
          mcpLogs.push(`${sub.name}/${f.name}`);
        }
      }
    }
  }
  assert.strictEqual(mcpLogs.length, 0, `MCP debug logs found: ${mcpLogs.join(', ')}`);
});

runPhase2Check('2.20 Build-Time shared/ Contract Layer Zero-Drift Parity', () => {
  const syncScript = path.join(ROOT_DIR, 'scripts', 'sync_shared_contracts.js');
  assert.strictEqual(fs.existsSync(syncScript), true, `Missing shared contract sync script: ${syncScript}`);
  const res = cp.spawnSync(process.execPath, [syncScript, '--check'], {
    encoding: 'utf8',
    cwd: ROOT_DIR,
    timeout: 15000,
    windowsHide: true
  });
  assert.strictEqual(res.status, 0, `shared/ contract drift check failed (exit=${res.status}):\n${res.stdout}\n${res.stderr}`);
});

// =============================================================================
// CONSOLIDATED SCORECARD & CLIPBOARD MIRROR
// =============================================================================
const totalGates = phase1Total + phase2Total;
const passedGates = phase1Passed + phase2Passed;
const successRate = ((passedGates / totalGates) * 100).toFixed(1);

console.log('\n================================================================================');
console.log(`TOTAL GATES: ${totalGates} | PASSED: ${passedGates} | FAILED: ${failures.length} | SUCCESS RATE: ${successRate}%`);
console.log(`  Phase 1 (Baseline Component Gate):  ${phase1Passed} / ${phase1Total} PASSED`);
console.log(`  Phase 2 (Adversarial Stress Gate):   ${phase2Passed} / ${phase2Total} PASSED`);
console.log('================================================================================\n');

if (failures.length > 0) {
  console.error('[FAIL] VERIFICATION HARNESS FAILED ON THE FOLLOWING GATES:');
  failures.forEach(f => console.error(`  - [Phase ${f.phase}] ${f.name}: ${f.error}`));
  process.exit(1);
}

console.log(`[OK] UNIFIED TWO-PHASE VERIFICATION PASSED WITH 100% SUCCESS (ALL ${totalGates} GATES CLEARED)!`);

// Mirror summary to os.tmpdir() unless --write-report is explicitly passed
const reportMd = `# Master Two-Phase Verification Report (RFC-004 v1.8.0)
**Timestamp**: ${new Date().toISOString()}
**Total Gates**: ${totalGates} | **Passed**: ${passedGates} | **Failed**: 0 | **Success Rate**: 100%
- Phase 1 Baseline Component Gates: ${phase1Passed} / ${phase1Total} PASSED
- Phase 2 Adversarial Stress Gates: ${phase2Passed} / ${phase2Total} PASSED

All physical OS permissions, upward polarity checks, concurrency mutexes, and deployment paths verified intact.
`;

const reportPath = process.argv.includes('--write-report')
  ? path.join(ROOT_DIR, 'scratch', 'rfc004_verification_report.md')
  : path.join(os.tmpdir(), 'rfc004_verification_report.md');
try {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, reportMd, 'utf8');
} catch (_) {}

process.exit(0);
