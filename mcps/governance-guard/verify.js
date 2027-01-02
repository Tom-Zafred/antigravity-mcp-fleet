#!/usr/bin/env node
/**
 * Standalone Verification Suite for governance-guard v1.8.0
 * Protocol: Pure Node.js (Zero external dependencies)
 * Standard: Lege Artis Verification Suite (British English en-GB)
 * Author: @Tom-Zafred
 * Sponsor: Biomed Systems Limited (UK)
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const net = require('node:net');
const zlib = require('node:zlib');
const assert = require('node:assert');
const cp = require('node:child_process');

console.log('================================================================');
console.log('      GOVERNANCE GUARD v1.8.0 STANDALONE VERIFICATION SUITE     ');
console.log('================================================================');
console.log('Author: @Tom-Zafred | Maintained by Biomed Systems Ltd (UK)');
console.log('Compliance Standard: British English (en-GB)\n');

// 1. Establish Isolated Sandbox Environment
const SANDBOX_ROOT = path.join(os.tmpdir(), `gov_verify_sandbox_${Date.now()}`);
fs.mkdirSync(SANDBOX_ROOT, { recursive: true });
process.env.TEST_GOV_ROOT = SANDBOX_ROOT;

const engine = require('./governance-engine.js');
const pkg = require('./package.json');

let testsPassed = 0;
let testsTotal = 0;
const failures = [];

function runTest(testName, fn) {
  testsTotal++;
  process.stdout.write(`  [Test ${testsTotal.toString().padStart(2, '0')}] ${testName}... `);
  try {
    fn();
    testsPassed++;
    console.log('PASSED [OK]');
  } catch (err) {
    console.log('FAILED [FAIL]');
    console.error(`    Error: ${err.message}`);
    failures.push({ name: testName, error: err.message });
  }
}

try {
  // Test 1: Version & Packaging Integrity
  runTest('Version & Packaging Attribution Parity (v1.8.0)', () => {
    assert.strictEqual(pkg.version, '1.8.0', `package.json version must be 1.8.0, got ${pkg.version}`);
    assert.strictEqual(pkg.author, 'Tom Zafred', 'Author must be Tom Zafred');
    assert.ok(pkg.bin && pkg.bin.gov === './cli.js', 'package.json must expose bin.gov -> ./cli.js');
    const verRes = cp.spawnSync(process.execPath, [path.join(__dirname, 'server.js'), '--version'], { encoding: 'utf8' });
    assert.strictEqual(verRes.status, 0, 'server.js --version must exit 0');
    assert.strictEqual(verRes.stdout.trim(), '1.8.0', 'server.js --version output must be 1.8.0');
  });

  // Test 2: Isolated Sandbox Registry Initialisation
  runTest('Isolated Sandbox Registry Lifecycle', () => {
    const reg = engine.loadRegistry();
    reg.families['enterprise-core'] = {
      name: 'High-Compliance Enterprise Platform',
      description: 'High-compliance enterprise services (machine ANIR mode)',
      mode: 'machine',
      rulesFile: 'families/enterprise-core/rules.anir',
      workspaces: []
    };
    reg.families['commercial-web'] = {
      name: 'Commercial Web Properties',
      description: 'Public commercial websites (machine ANIR mode)',
      mode: 'machine',
      rulesFile: 'families/commercial-web/rules.anir',
      workspaces: []
    };
    reg.families['agentic-platform'] = {
      name: 'Agentic Engineering Platform',
      description: 'Antigravity workbench & platform tools',
      mode: 'machine',
      rulesFile: 'families/agentic-platform/rules.anir',
      workspaces: []
    };
    engine.saveRegistry(reg);

    assert.ok(reg.families, 'Registry must define families');
    assert.ok(reg.workspaces, 'Registry must define workspaces');
    assert.strictEqual(fs.existsSync(engine.getRegistryPath()), true, 'registry.json must exist in sandbox');
  });

  // Test 3: Dual-Mode ANIR Compilation & Decompilation
  runTest('Lossless ANIR Compilation & Decompilation', () => {
    const compiled = engine.compileToAnir('Strictly enforce HTTPS on all endpoints', 'DURING');
    assert.strictEqual(compiled.domain, 'SEC', 'Domain should be inferred as SEC');
    assert.ok(compiled.anir.includes('HTTPS_ON_ALL_ENDPOINTS'), 'Compiled vector format');

    const decompiled = engine.decompileToProse(compiled.anir);
    assert.ok(decompiled.includes('SEC'), 'Decompiled output must include domain');
    assert.ok(decompiled.toLowerCase().includes('https'), 'Decompiled output must include https');
  });

  // Test 4: Pre-Commit Conflict & Polarity Rejection
  runTest('Epistemic Conflict & Upward Polarity Sentinel', () => {
    const famId = 'enterprise-core';
    const famRules = path.join(SANDBOX_ROOT, 'families', famId, 'rules.anir');
    fs.mkdirSync(path.dirname(famRules), { recursive: true });
    fs.writeFileSync(famRules, '# FAMILY\n[PHASE:DURING]\n[UI: PURE_VANILLA_JAVASCRIPT !JQUERY]\n', 'utf8');
    engine.invalidateAllCaches();

    // Redundant rule test
    const redRes = engine.validateRule('Strictly use Pure Vanilla JavaScript', famId, 'DURING');
    assert.strictEqual(redRes.isRedundant, true, 'Must flag identical mandate as redundant');

    // Conflicting rule test
    const confRes = engine.validateRule('Always require jQuery 3.6 for frontend DOM', famId, 'DURING');
    assert.strictEqual(confRes.hasConflict, true, 'Must detect polarity conflict against !JQUERY');
  });

  // Test 5: Inode & Size Optimised Link Integrity
  runTest('O(1) Inode & Size Link Integrity and Healing', () => {
    const wsDir = path.join(SANDBOX_ROOT, 'test-ws-link');
    fs.mkdirSync(wsDir, { recursive: true });
    const targetAgents = path.join(wsDir, 'AGENTS.md');
    const sourceRules = path.join(SANDBOX_ROOT, 'families', 'enterprise-core', 'rules.anir');

    // Enrol workspace
    engine.enrolWorkspace(wsDir, 'enterprise-core', 'AGENTS.md');
    const integrity = engine.checkLinkIntegrity(wsDir, 'AGENTS.md', false);
    assert.strictEqual(integrity.isLinked, true, 'Enrolled workspace must report intact link');

    // Sever link cleanly by unlinking target and writing decoupled content
    fs.unlinkSync(targetAgents);
    fs.writeFileSync(targetAgents, '# Severed Independent Content\n', 'utf8');
    const severed = engine.checkLinkIntegrity(wsDir, 'AGENTS.md', false);
    assert.strictEqual(severed.isDecoupled, true, 'Severed file must report decoupled');

    // Auto-heal
    const healed = engine.checkLinkIntegrity(wsDir, 'AGENTS.md', true);
    assert.strictEqual(healed.isLinked, true, 'Link must be successfully auto-healed');
  });

  // Test 6: 1-Click Nuclear Rollback & Atomic Backup
  runTest('1-Click Nuclear Rollback & Bit-for-Bit Restoration', () => {
    const wsDir = path.join(SANDBOX_ROOT, 'test-ws-rollback');
    fs.mkdirSync(wsDir, { recursive: true });
    const configPath = path.join(wsDir, 'AGENTS.md');
    const originalContent = '# ORIGINAL GOLDEN CONFIGURATION 1.0\n';
    fs.writeFileSync(configPath, originalContent, 'utf8');

    // Create backup snapshot
    const backupRes = engine.createBackup(wsDir, ['AGENTS.md']);
    assert.ok(backupRes.snapshotId, 'Backup must return snapshotId');
    assert.strictEqual(backupRes.backedUpFilesCount, 1, 'Backup must back up 1 file');

    // Mutate file
    fs.writeFileSync(configPath, '# CORRUPTED STATE\n', 'utf8');

    // Rollback using snapshot ID
    const rollRes = engine.rollback(backupRes.snapshotId);
    assert.strictEqual(rollRes.success, true, 'Rollback must succeed');
    assert.strictEqual(fs.readFileSync(configPath, 'utf8'), originalContent, 'Content must match original bit-for-bit');
  });

  // Test 7: Ephemeral Directives (TTL Expiration & Pruning)
  runTest('Ephemeral Directive Lifecycle & Automated Pruning', () => {
    const famId = 'agentic-platform';
    const famRules = path.join(SANDBOX_ROOT, 'families', famId, 'rules.anir');
    fs.mkdirSync(path.dirname(famRules), { recursive: true });
    // Rule expired yesterday
    const pastDate = '2020-01-01';
    fs.writeFileSync(famRules, `# RULES\n[PHASE:DURING]\n[TEST: EXPIRED_EPHEMERAL_RULE (TTL:${pastDate})]\n[ARCH: ACTIVE_INVARIANT]\n`, 'utf8');
    engine.invalidateAllCaches();

    const rules = engine.listRules(famId);
    const expired = rules.find(r => r.vector.includes('EXPIRED_EPHEMERAL_RULE'));
    assert.ok(expired, 'Expired rule must be parsed');
    assert.strictEqual(expired.isExpired, true, 'Rule must be flagged as expired');

    // Prune expired
    const pruneRes = engine.pruneExpiredRules(famId);
    assert.strictEqual(pruneRes.prunedCount, 1, 'Exactly 1 rule must be pruned');

    const freshRules = engine.listRules(famId);
    assert.strictEqual(freshRules.length, 1, 'Only active invariant should remain');
  });

  // Test 8: Visual Diff Simulation (simulateRuleCommit)
  runTest('Visual Diff Simulation without Disk Mutation', () => {
    const famId = 'enterprise-core';
    const famRules = path.join(SANDBOX_ROOT, 'families', famId, 'rules.anir');
    const mtimeBefore = fs.statSync(famRules).mtimeMs;

    const sim = engine.simulateRuleCommit(famId, 'Strictly enforce set-based bulk SQL operations');
    assert.strictEqual(sim.familyId, famId);
    assert.ok(sim.diffLines.length > 0, 'Must produce diff lines');
    assert.strictEqual(fs.statSync(famRules).mtimeMs, mtimeBefore, 'Disk file mtime must remain untouched');
  });

  // Test 9: 3-Tier Hierarchy Audit & Autonomous Auto-Healing
  runTest('3-Tier Hierarchy Audit & Redundancy Pruning', () => {
    // Create global rules in sandbox
    const globalPath = path.join(SANDBOX_ROOT, 'GEMINI.md');
    fs.writeFileSync(globalPath, '# GLOBAL\n[PHASE:DURING]\n[UI: STRICT_BRITISH_ENGLISH_ORTHOGRAPHY !AMERICAN_SPELLING]\n', 'utf8');

    // Duplicate in family
    const famId = 'enterprise-core';
    const famRules = path.join(SANDBOX_ROOT, 'families', famId, 'rules.anir');
    fs.appendFileSync(famRules, '\n[UI: STRICT_BRITISH_ENGLISH_ORTHOGRAPHY !AMERICAN_SPELLING]\n', 'utf8');
    engine.invalidateAllCaches();

    const auditRes = engine.auditHierarchy({ globalFilePath: globalPath, auto_heal: true });
    assert.ok(auditRes.crossTierRedundancies.length >= 1, 'Audit must detect cross-tier redundancy');
    assert.ok(auditRes.healedActions.length >= 1, 'Auto-heal must prune redundant entry');
  });

  // Test 10: Git Collision Guard
  runTest('.gitignore Collision Detection & Resolution', () => {
    const wsDir = path.join(SANDBOX_ROOT, 'test-git-collision');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, '.gitignore'), '# Exclude markdown\n*.md\n', 'utf8');

    const check = engine.checkGitIgnoreCollision(wsDir, 'AGENTS.md');
    assert.strictEqual(check.hasCollision, true, 'Must detect *.md collision');

    const res = engine.resolveGitIgnoreCollision(wsDir, 'AGENTS.md');
    assert.strictEqual(res.resolved, true, 'Must resolve collision');

    const postCheck = engine.checkGitIgnoreCollision(wsDir, 'AGENTS.md');
    assert.strictEqual(postCheck.hasCollision, false, 'Collision must be neutralized by !AGENTS.md');
  });

  // Test 11: Emergency Safety Archive (gzip)
  runTest('Emergency Vault Gzip Snapshot & Decompression', () => {
    const archiveRes = engine.createEmergencyArchive(SANDBOX_ROOT);
    assert.strictEqual(archiveRes.created, true, 'Emergency archive must be created');
    assert.strictEqual(fs.existsSync(archiveRes.archivePath), true, 'Archive file must exist on disk');

    const compressed = fs.readFileSync(archiveRes.archivePath);
    const decompressed = zlib.gunzipSync(compressed).toString('utf8');
    const parsed = JSON.parse(decompressed);
    assert.ok(parsed.vault, 'Decompressed archive must contain vault hierarchy');
  });

  // Test 12: Autonomous Self-Driving Extensions
  runTest('Self-Driving Extensions (Verification, Digest, Context Filter & Upgrade)', () => {
    // 12a. verifyActionCompliance
    const gitCheck = engine.verifyActionCompliance('git commit -m "feat: new component"');
    assert.strictEqual(gitCheck.compliant, false, 'Git commit must be flagged');
    assert.ok(gitCheck.violations.some(v => v.includes('SVN')), 'Must recommend SVN');

    const spellCheck = engine.verifyActionCompliance('Please optimize performance');
    assert.strictEqual(spellCheck.compliant, false, 'American spelling optimize must be flagged');

    const cleanCheck = engine.verifyActionCompliance('svn status');
    assert.strictEqual(cleanCheck.compliant, true, 'Clean SVN command must pass');

    // 12b. generateCompactDigest
    const digest = engine.generateCompactDigest('enterprise-core');
    assert.ok(digest.digestLines > 0, 'Digest must generate lines');
    assert.ok(digest.estimatedTokens <= 800, 'Digest tokens must stay within limit');

    // 12c. filterRulesByContext
    const filtered = engine.filterRulesByContext('enterprise-core', { phase: 'DURING', filePaths: ['app.js'] });
    assert.ok(Array.isArray(filtered), 'filterRulesByContext must return array');

    // 12d. upgradeFamilyToMachine
    const reg = engine.loadRegistry();
    reg.families['test-prose-fam'] = {
      name: 'Prose Test Family',
      mode: 'human',
      rulesFile: 'families/test-prose-fam/rules.md',
      workspaces: []
    };
    engine.saveRegistry(reg);
    const prosePath = path.join(SANDBOX_ROOT, 'families', 'test-prose-fam', 'rules.md');
    fs.mkdirSync(path.dirname(prosePath), { recursive: true });
    fs.writeFileSync(prosePath, '# Family: Prose\n- Strictly use Pure Vanilla JS\n', 'utf8');

    const upRes = engine.upgradeFamilyToMachine('test-prose-fam');
    assert.strictEqual(upRes.upgraded, true, 'Family must be upgraded');
    assert.strictEqual(upRes.mode, 'machine', 'Mode must become machine');
    assert.strictEqual(fs.existsSync(path.join(SANDBOX_ROOT, upRes.rulesFile)), true, 'rules.anir must be generated');
  });

  // Test 13: RFC-003 v7.0.0 Neon/Carbon(H/M)/Helium Model Sentry, Carbon Low/Claude RET & Subagent Enum Non-Interference
  runTest('Neon/Carbon(H/M)/Helium Model Sentry, Retired RET & Subagent Flash Enum Isolation', () => {
    const trDir = path.join(SANDBOX_ROOT, 'transcripts');
    fs.mkdirSync(trDir, { recursive: true });

    const n4hPath = path.join(trDir, 'n4h.jsonl');
    fs.writeFileSync(n4hPath, '{"source":"USER_EXPLICIT","content":"changed setting `Model Selection` from None to Gemini 4 Neon (High)."}\n', 'utf8');
    const n4hTel = engine.detectModelTelemetryFromTranscript(n4hPath);
    assert.strictEqual(n4hTel.tierCode, 'N4H', 'Neon High must classify as N4H');
    assert.strictEqual(n4hTel.isNeon, true, 'Neon High must set isNeon: true');
    assert.strictEqual(engine.verifyActionCompliance('svn status', [], { transcriptPath: n4hPath }).compliant, true, 'Neon High must pass model sentry');

    const n4xPath = path.join(trDir, 'n4x.jsonl');
    fs.writeFileSync(n4xPath, '{"source":"USER_EXPLICIT","content":"changed setting `Model Selection` from None to Gemini 4 Neon (XHigh)."}\n', 'utf8');
    const n4xTel = engine.detectModelTelemetryFromTranscript(n4xPath);
    assert.strictEqual(n4xTel.tierCode, 'N4X', 'Neon XHigh must classify as N4X');
    assert.strictEqual(engine.verifyActionCompliance('svn status', [], { transcriptPath: n4xPath }).compliant, true, 'Neon XHigh must pass model sentry');

    const he4xPath = path.join(trDir, 'he4x.jsonl');
    fs.writeFileSync(he4xPath, '{"source":"USER_EXPLICIT","content":"changed setting `Model Selection` from None to Gemini Helium (Extra)."}\n', 'utf8');
    const he4xTel = engine.detectModelTelemetryFromTranscript(he4xPath);
    assert.strictEqual(he4xTel.tierCode, 'HE4X', 'Helium Extra must classify as HE4X');
    assert.strictEqual(he4xTel.isHelium, true, 'Helium Extra must set isHelium: true');
    const he4xAudit = engine.verifyActionCompliance('svn status', [], { transcriptPath: he4xPath });
    assert.strictEqual(he4xAudit.compliant, true, 'Helium Extra must pass model sentry');

    const he4hPath = path.join(trDir, 'he4h.jsonl');
    fs.writeFileSync(he4hPath, '{"source":"USER_EXPLICIT","content":"changed setting `Model Selection` from None to Gemini Helium (High)."}\n', 'utf8');
    const he4hTel = engine.detectModelTelemetryFromTranscript(he4hPath);
    assert.strictEqual(he4hTel.tierCode, 'HE4H', 'Helium High must classify as HE4H');
    assert.strictEqual(engine.verifyActionCompliance('svn status', [], { transcriptPath: he4hPath }).compliant, true, 'Helium High must pass model sentry');

    const h4xPath = path.join(trDir, 'h4x.jsonl');
    fs.writeFileSync(h4xPath, '{"source":"USER_EXPLICIT","content":"changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh)."}\n', 'utf8');
    const h4xTel = engine.detectModelTelemetryFromTranscript(h4xPath);
    assert.strictEqual(h4xTel.tierCode, 'RET', 'Retired Hydrogen XHigh must classify as RET');
    const h4xAudit = engine.verifyActionCompliance('svn status', [], { transcriptPath: h4xPath });
    assert.strictEqual(h4xAudit.compliant, false, 'Retired Hydrogen XHigh must be blocked');
    assert.ok(h4xAudit.violations.some(v => v.includes('BLOCKED_BY_RETIRED_OR_WEAK_MODEL')), 'Must emit BLOCKED_BY_RETIRED_OR_WEAK_MODEL for Hydrogen XHigh');

    const h4hPath = path.join(trDir, 'h4h.jsonl');
    fs.writeFileSync(h4hPath, '{"source":"USER_EXPLICIT","content":"changed setting `Model Selection` from None to Gemini 4 Hydrogen (High)."}\n', 'utf8');
    const h4hTel = engine.detectModelTelemetryFromTranscript(h4hPath);
    assert.strictEqual(h4hTel.tierCode, 'RET', 'Retired Hydrogen High must classify as RET');
    assert.strictEqual(engine.verifyActionCompliance('svn status', [], { transcriptPath: h4hPath }).compliant, false, 'Retired Hydrogen High must be blocked');

    const carbonPath = path.join(trDir, 'carbon.jsonl');
    fs.writeFileSync(carbonPath, '{"source":"USER_EXPLICIT","content":"changed setting `Model Selection` from None to Gemini 4 Carbon (High)."}\n', 'utf8');
    const carbonTel = engine.detectModelTelemetryFromTranscript(carbonPath);
    assert.strictEqual(carbonTel.tierCode, 'C4H', 'Carbon High must classify as C4H');
    assert.strictEqual(carbonTel.isCarbon, true, 'Carbon High must set isCarbon: true');
    assert.strictEqual(engine.verifyActionCompliance('svn status', [], { transcriptPath: carbonPath }).compliant, true, 'Carbon High must pass model sentry');

    const carbonMedPath = path.join(trDir, 'carbon_med.jsonl');
    fs.writeFileSync(carbonMedPath, '{"source":"USER_EXPLICIT","content":"changed setting `Model Selection` from None to Gemini Carbon (Medium)."}\n', 'utf8');
    const carbonMedTel = engine.detectModelTelemetryFromTranscript(carbonMedPath);
    assert.strictEqual(carbonMedTel.tierCode, 'C4M', 'Carbon Medium must classify as C4M');
    assert.strictEqual(engine.verifyActionCompliance('svn status', [], { transcriptPath: carbonMedPath }).compliant, true, 'Carbon Medium must pass model sentry');

    const carbonLowPath = path.join(trDir, 'carbon_low.jsonl');
    fs.writeFileSync(carbonLowPath, '{"source":"USER_EXPLICIT","content":"changed setting `Model Selection` from None to Gemini Carbon (Low)."}\n', 'utf8');
    const carbonLowTel = engine.detectModelTelemetryFromTranscript(carbonLowPath);
    assert.strictEqual(carbonLowTel.tierCode, 'RET', 'Carbon Low must classify as RET');
    const carbonLowAudit = engine.verifyActionCompliance('svn status', [], { transcriptPath: carbonLowPath });
    assert.strictEqual(carbonLowAudit.compliant, false, 'Carbon Low must be blocked');
    assert.ok(carbonLowAudit.violations.some(v => v.includes('BLOCKED_BY_RETIRED_OR_WEAK_MODEL')), 'Must emit BLOCKED_BY_RETIRED_OR_WEAK_MODEL for Carbon Low');

    assert.strictEqual(engine.verifyActionCompliance('Use Gemini Carbon (High) for Stage 1 planning', []).compliant, true, 'Carbon High action text must be permitted');
    assert.strictEqual(engine.verifyActionCompliance('Use Gemini Carbon (Medium) for Stage 1 planning', []).compliant, true, 'Carbon Medium action text must be permitted');
    const carbonLowAction = engine.verifyActionCompliance('Use Gemini Carbon (Low) for Stage 1 planning', []);
    assert.strictEqual(carbonLowAction.compliant, false, 'Carbon Low action text must be blocked');
    assert.ok(carbonLowAction.violations.some(v => v.includes('BLOCKED_BY_RETIRED_MODEL_ACTION')), 'Must emit BLOCKED_BY_RETIRED_MODEL_ACTION for Carbon Low');

    const argonPath = path.join(trDir, 'argon.jsonl');
    fs.writeFileSync(argonPath, '{"source":"USER_EXPLICIT","content":"changed setting `Model Selection` from None to Gemini 4 Argon (High)."}\n', 'utf8');
    const argonAudit = engine.verifyActionCompliance('svn status', [], { transcriptPath: argonPath });
    assert.strictEqual(argonAudit.compliant, false, 'Retired Argon model must be blocked');
    assert.ok(argonAudit.violations.some(v => v.includes('BLOCKED_BY_RETIRED_OR_WEAK_MODEL')), 'Must emit BLOCKED_BY_RETIRED_OR_WEAK_MODEL');

    const flashPath = path.join(trDir, 'flash.jsonl');
    fs.writeFileSync(flashPath, '{"source":"USER_EXPLICIT","content":"changed setting `Model Selection` from None to Gemini 3.8 Flash (High)."}\n', 'utf8');
    const flashAudit = engine.verifyActionCompliance('svn status', [], { transcriptPath: flashPath });
    assert.strictEqual(flashAudit.compliant, false, 'Retired Flash model must be blocked');
    assert.ok(flashAudit.violations.some(v => v.includes('BLOCKED_BY_RETIRED_OR_WEAK_MODEL')));

    const subagentPath = path.join(trDir, 'subagent.jsonl');
    fs.writeFileSync(
      subagentPath,
      '{"source":"USER_EXPLICIT","content":"changed setting `Model Selection` from None to Gemini Helium (Extra)."}\n' +
      '{"type":"PLANNER_RESPONSE","tool_calls":[{"name":"invoke_subagent","arguments":{"Model":"flash","TypeName":"research"}}]}\n',
      'utf8'
    );
    const subagentAudit = engine.verifyActionCompliance('svn status', [], { transcriptPath: subagentPath });
    assert.strictEqual(subagentAudit.compliant, true, 'invoke_subagent Model:"flash" host token must NOT trip model sentry');

    const modernInvariantsBlock = [
      '<!-- BEGIN_PLANNING_GUARD_INVARIANTS -->',
      '# PLANNING GUARD INVARIANTS (RFC-003 v5.3.0 | ANIR-Plan v4.2/v5.0 | SQLite plans.db v5)',
      '- [PLAN: auto_ccplan->CCPLAN_PASSED(locked,inline blockers,!BOM/!EMDASH+CMD_FIREWALL+OPEN_DEFECTS,!AUTO_STAMP_GROUNDING) | disk-first]',
      '<!-- END_PLANNING_GUARD_INVARIANTS -->'
    ].join('\n');
    const preservedAnir = engine.formatCanonicalAnir(`[PHASE:BEFORE]\n[AUTH: TEST]\n${modernInvariantsBlock}\n`);
    assert.ok(preservedAnir.includes(modernInvariantsBlock), 'formatCanonicalAnir must preserve complete PLANNING_GUARD_INVARIANTS blocks verbatim');
    const strippedTokens = engine.extractAnirTokens(`[PHASE:BEFORE]\n[AUTH: TEST]\n${modernInvariantsBlock}\n`);
    assert.strictEqual(strippedTokens.prohibited.some(t => t.includes('AUTO_STAMP_GROUNDING')), false, 'extractAnirTokens must strip PLANNING_GUARD_INVARIANTS managed blocks');
    assert.strictEqual(engine.isPolarityContradiction('STRICT_SQL', 'AUTO_STAMP_GROUNDING) | DISK_FIRST'), false, 'isPolarityContradiction must safely escape regex metacharacters');
    const invGeminiPath = path.join(trDir, 'GEMINI_v530.md');
    fs.writeFileSync(invGeminiPath, `# GLOBAL\n[PHASE:DURING]\n[SQL: SET_BASED_BULK_SQL !N_PLUS_ONE]\n${modernInvariantsBlock}\n`, 'utf8');
    engine.invalidateAstCache();
    const invCheck = engine.validateRule('Use strict input validation for user uploads', 'enterprise-core', 'DURING', null, { globalFilePath: invGeminiPath });
    assert.strictEqual(invCheck.hasConflict, false, 'validateRule against GEMINI.md with parenthetical planning invariants must not throw SyntaxError');
  });

  // Test 14: Semantic Positive Mandate Synthesis (!GENERAL_COMPLIANCE_INVARIANT)
  runTest('Semantic Positive Mandate Synthesis on Negative-Only Rules', () => {
    const negRule = engine.compileToAnir('Never execute cold-start plans without verifying SQLite brain state --tag=brain-check', 'BEFORE');
    assert.strictEqual(negRule.anir.includes('GENERAL_COMPLIANCE_INVARIANT'), false, `Must not emit generic GENERAL_COMPLIANCE_INVARIANT: ${negRule.anir}`);
    assert.ok(negRule.anir.includes('BRAIN_CHECK') || negRule.anir.includes('MANDATORY') || negRule.anir.includes('ENFORCE'), `Must synthesise distinct positive mandate: ${negRule.anir}`);
  });

  // Test 15: Emergency Archive Retention Rotation (<= 5 archives)
  runTest('Emergency Archive Rotation Retention (<= 5 .json.gz)', () => {
    const archDir = path.join(SANDBOX_ROOT, 'archive-rotation');
    fs.mkdirSync(archDir, { recursive: true });
    for (let i = 0; i < 7; i++) {
      const f = path.join(archDir, `governance_emergency_archive_2026-01-0${i + 1}T00-00-00.json.gz`);
      fs.writeFileSync(f, zlib.gzipSync(Buffer.from('{}')));
      const ts = new Date(Date.UTC(2026, 0, i + 1));
      fs.utimesSync(f, ts, ts);
    }
    const rot = engine.pruneEmergencyArchives(archDir, 5);
    const remaining = fs.readdirSync(archDir).filter(f => f.endsWith('.json.gz'));
    assert.strictEqual(remaining.length, 5, `Must retain <= 5 archives, found ${remaining.length}`);
    assert.strictEqual(rot, 2, 'Must prune 2 oldest archives');
  });

  // Test 16: Windows Drive Normalisation & In-Place Hardlink Preservation
  runTest('Drive-Letter Normalisation & In-Place Hardlink Preservation', () => {
    if (process.platform === 'win32') {
      assert.ok(engine.normaliseWorkspacePath('D:\\Workspaces\\Repo').startsWith('d:\\'), 'Drive prefix must normalise to lowercase');
    }
    const linkDir = path.join(SANDBOX_ROOT, 'hardlink-preserve');
    fs.mkdirSync(linkDir, { recursive: true });
    const masterFile = path.join(linkDir, 'master.anir');
    const siblingFile = path.join(linkDir, 'AGENTS.md');
    fs.writeFileSync(masterFile, '# Initial\n', 'utf8');
    fs.linkSync(masterFile, siblingFile);
    assert.strictEqual(fs.statSync(masterFile).nlink, 2, 'Pre-condition hardlink nlink must be 2');
    engine.safeGovernanceWrite(masterFile, '# Updated In-Place\n', false);
    assert.strictEqual(fs.statSync(masterFile).nlink, 2, 'safeGovernanceWrite must preserve nlink === 2 in-place');
    assert.strictEqual(fs.readFileSync(siblingFile, 'utf8'), '# Updated In-Place\n', 'Sibling hardlink must reflect update bit-for-bit');
  });

  // Test 17: Windows SVN Anti-Swarm/Worktree Compliance & Workspace:"inherit" Allowance
  runTest('Windows SVN Anti-Swarm/Worktree Lock in verifyActionCompliance (v1.7.0)', () => {
    const svnWs = path.join(SANDBOX_ROOT, 'svn-worktree-check');
    fs.mkdirSync(path.join(svnWs, '.svn'), { recursive: true });
    assert.strictEqual(engine.isSvnOnlyWorkspace(svnWs), true, 'Expected .svn-only sandbox to classify as SVN-only');

    const swarmBlocked = engine.verifyActionCompliance('swarm add worker1', [], { workspacePath: svnWs, bypassModelGate: true });
    assert.strictEqual(swarmBlocked.compliant, false, 'swarm add must be flagged non-compliant in SVN repo');
    assert.ok(swarmBlocked.violations.some(v => v.includes('BLOCKED_BY_SVN_WORKTREE_INCOMPATIBILITY')), 'Must emit BLOCKED_BY_SVN_WORKTREE_INCOMPATIBILITY');

    const shareBlocked = engine.verifyActionCompliance('invoke_subagent(TypeName: "self", Workspace: "share")', [], { workspacePath: svnWs, bypassModelGate: true });
    assert.strictEqual(shareBlocked.compliant, false, 'Workspace: "share" must be flagged non-compliant in SVN repo');

    const branchBlocked = engine.verifyActionCompliance('invoke_subagent(TypeName: "self", Workspace: "branch")', [], { workspacePath: svnWs, bypassModelGate: true });
    assert.strictEqual(branchBlocked.compliant, false, 'Workspace: "branch" must be flagged non-compliant in SVN repo');

    const inheritOk = engine.verifyActionCompliance('invoke_subagent(TypeName: "research", Workspace: "inherit")', [], { workspacePath: svnWs, bypassModelGate: true });
    assert.strictEqual(inheritOk.compliant, true, `Workspace: "inherit" must remain compliant in SVN repo: ${inheritOk.violations.join('; ')}`);
  });

  // Test 18: copy-hash Sync Mode, SHA-256 Drift Auto-Heal & Rule Fan-Out
  runTest('copy-hash Sync Mode, SHA-256 Drift Auto-Heal & Rule Fan-Out', () => {
    engine.createFamily('copy-hash-sync', { mode: 'machine', name: 'Copy-Hash Sync Test' });

    const wsExplicit = path.join(SANDBOX_ROOT, 'ws-copy-hash-explicit');
    fs.mkdirSync(wsExplicit, { recursive: true });
    const enrolRes = engine.enrolWorkspace(wsExplicit, 'copy-hash-sync', 'AGENTS.md', { syncMode: 'copy-hash' });
    assert.strictEqual(enrolRes.linkResult.type, 'copy-hash', 'Explicit syncMode copy-hash must set linkResult.type === copy-hash');
    assert.match(enrolRes.linkResult.contentSha256, /^[0-9a-f]{64}$/, 'contentSha256 must be 64-char hex SHA-256');

    const targetAgents = path.join(wsExplicit, 'AGENTS.md');
    assert.strictEqual(fs.statSync(targetAgents).nlink, 1, 'copy-hash file must remain unlinked (nlink === 1)');

    const intact = engine.checkLinkIntegrity(wsExplicit, 'AGENTS.md', false);
    assert.strictEqual(intact.isLinked, true, 'Fresh copy-hash workspace must report isLinked: true');
    assert.strictEqual(intact.linkType, 'copy-hash', 'checkLinkIntegrity must preserve linkType copy-hash');
    assert.strictEqual(intact.reason, 'intact_copy_hash', 'Fresh copy-hash workspace must report intact_copy_hash');
    assert.strictEqual(intact.sourceSha256, intact.targetSha256, 'Source and target SHA-256 digests must match');

    // Tamper target file to trigger SHA-256 content drift (clear read-only bit inherited from safeGovernanceWrite)
    fs.chmodSync(targetAgents, 0o644);
    fs.writeFileSync(targetAgents, '# Tampered Copy-Hash Content\n', 'utf8');
    const drifted = engine.checkLinkIntegrity(wsExplicit, 'AGENTS.md', false);
    assert.strictEqual(drifted.isLinked, false, 'Tampered copy-hash target must report isLinked: false');
    assert.strictEqual(drifted.isDecoupled, true, 'Tampered copy-hash target must report isDecoupled: true');
    assert.strictEqual(drifted.reason, 'content_drift_copy_hash', 'Tampered copy-hash target must report content_drift_copy_hash');
    assert.notStrictEqual(drifted.sourceSha256, drifted.targetSha256, 'Tampered SHA-256 must differ from source');

    // Auto-heal must restore copy-hash and preserve linkType
    const healed = engine.checkLinkIntegrity(wsExplicit, 'AGENTS.md', true);
    assert.strictEqual(healed.isLinked, true, 'autoHeal must restore copy-hash target');
    assert.strictEqual(healed.autoHealed, true, 'autoHeal must set autoHealed: true');
    assert.strictEqual(healed.previousReason, 'content_drift_copy_hash', 'previousReason must record content_drift_copy_hash');
    assert.strictEqual(healed.linkType, 'copy-hash', 'autoHeal must preserve copy-hash linkType');
    assert.strictEqual(healed.reason, 'intact_copy_hash', 'Post-heal reason must return to intact_copy_hash');
    assert.strictEqual(fs.statSync(targetAgents).nlink, 1, 'Auto-healed copy-hash file must stay nlink === 1');
    assert.strictEqual(healed.sourceSha256, healed.targetSha256, 'Post-heal SHA-256 digests must match');

    // commitRule fan-out must propagate update and refresh SHA-256
    const commitRes = engine.commitRule(
      'copy-hash-sync',
      'Strictly validate SHA-256 checksums before release --tag=sha256-fanout',
      'DURING',
      { bypassModelGate: true }
    );
    assert.strictEqual(commitRes.success, true, 'commitRule must succeed in sandbox family');
    const postCommit = engine.checkLinkIntegrity(wsExplicit, 'AGENTS.md', false);
    assert.strictEqual(postCommit.isLinked, true, 'copy-hash workspace must stay synced after commitRule fan-out');
    assert.strictEqual(postCommit.reason, 'intact_copy_hash', 'Post-commit integrity must report intact_copy_hash');
    assert.strictEqual(postCommit.sourceSha256, postCommit.targetSha256, 'Post-commit SHA-256 must match source');
    assert.ok(fs.readFileSync(targetAgents, 'utf8').includes('SHA256-FANOUT') || fs.readFileSync(targetAgents, 'utf8').includes('SHA256_FANOUT') || fs.readFileSync(targetAgents, 'utf8').includes('CHECKSUMS'), 'Target AGENTS.md must receive new rule content');

    const regAfterCommit = engine.loadRegistry();
    const normWs = engine.normaliseWorkspacePath(wsExplicit).toLowerCase();
    assert.strictEqual(regAfterCommit.workspaces[normWs].contentSha256, postCommit.sourceSha256, 'Registry contentSha256 must refresh on fan-out');

    // AGY_GOVERNANCE_SYNC_MODE=copy-hash activation via env
    const prevSyncEnv = process.env.AGY_GOVERNANCE_SYNC_MODE;
    try {
      process.env.AGY_GOVERNANCE_SYNC_MODE = 'copy-hash';
      assert.strictEqual(engine.resolveSyncMode(), 'copy-hash', 'resolveSyncMode() must honour AGY_GOVERNANCE_SYNC_MODE=copy-hash');
      const wsEnv = path.join(SANDBOX_ROOT, 'ws-copy-hash-env');
      fs.mkdirSync(wsEnv, { recursive: true });
      const envRes = engine.initWorkspace(wsEnv, 'copy-hash-sync', 'AGENTS.md');
      assert.strictEqual(envRes.linkResult.type, 'copy-hash', 'initWorkspace under AGY_GOVERNANCE_SYNC_MODE=copy-hash must use copy-hash');
      assert.strictEqual(fs.statSync(path.join(wsEnv, 'AGENTS.md')).nlink, 1, 'Env-activated copy-hash file must have nlink === 1');
    } finally {
      if (prevSyncEnv === undefined) delete process.env.AGY_GOVERNANCE_SYNC_MODE;
      else process.env.AGY_GOVERNANCE_SYNC_MODE = prevSyncEnv;
    }
  });

} finally {
  delete process.env.TEST_GOV_ROOT;
  if (fs.existsSync(SANDBOX_ROOT)) fs.rmSync(SANDBOX_ROOT, { recursive: true, force: true });
}

(async () => {
  // Test 18: Loopback-Guarded RefreshMcpServers + Socket-Destroy Timeout
  testsTotal++;
  process.stdout.write(`  [Test ${testsTotal.toString().padStart(2, '0')}] Loopback-Guarded RefreshMcpServers & Timeout Fallback... `);
  try {
    const installer = require('./install.js');
    assert.strictEqual(installer.isValidLoopbackAddress('127.0.0.1:57860'), true);
    assert.strictEqual(installer.isValidLoopbackAddress('192.168.1.50:8080'), false);
    const blocked = await installer.refreshMcpServers({ lsAddress: '192.168.1.50:8080', csrfToken: 'secret' });
    assert.strictEqual(blocked.reason, 'NON_LOOPBACK_REJECTED');

    let capture = null;
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        capture = { url: req.url, csrf: req.headers['x-codeium-csrf-token'], body };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    try {
      const ok = await installer.refreshMcpServers({ lsAddress: `127.0.0.1:${srv.address().port}`, csrfToken: 'gov-csrf' });
      assert.strictEqual(ok.refreshed, true);
      assert.strictEqual(capture.url, '/exa.language_server_pb.LanguageServerService/RefreshMcpServers');
      assert.strictEqual(capture.csrf, 'gov-csrf');
      assert.deepStrictEqual(JSON.parse(capture.body), { serverName: 'governance-guard' });
    } finally {
      await new Promise(resolve => srv.close(resolve));
    }

    testsPassed++;
    console.log('PASSED [OK]');
  } catch (err) {
    console.log('FAILED [FAIL]');
    console.error(`    Error: ${err.message}`);
    failures.push({ name: 'Loopback-Guarded RefreshMcpServers & Timeout Fallback', error: err.message });
  }

  // Test 19: Stdio-EOF IPC Named Pipe Release & Zero Zombie Exit (v1.8.0)
  testsTotal++;
  process.stdout.write(`  [Test ${testsTotal.toString().padStart(2, '0')}] Stdio-EOF IPC Pipe Release & Clean Daemon Exit (v1.8.0)... `);
  const ipcSandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gov_ipc_verify_'));
  const testPipePath = process.platform === 'win32'
    ? `\\\\.\\pipe\\antigravity-gov-verify-${process.pid}-${Date.now()}`
    : path.join(ipcSandboxDir, 'antigravity-gov-verify.sock');
  let childProc = null;
  try {
    childProc = cp.spawn(process.execPath, [path.join(__dirname, 'server.js')], {
      env: { ...process.env, TEST_GOV_ROOT: ipcSandboxDir, GOVERNANCE_GUARD_IPC_PIPE: testPipePath },
      stdio: ['pipe', 'pipe', 'pipe']
    });

    const initReply = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('Timed out waiting for initialize response')), 4000);
      childProc.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (buf.includes('\n')) {
          clearTimeout(timer);
          resolve(JSON.parse(buf.trim().split(/\r?\n/)[0]));
        }
      });
      childProc.on('error', (err) => { clearTimeout(timer); reject(err); });
      childProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    });
    assert.strictEqual(initReply.result.serverInfo.version, '1.8.0', 'initialize must report 1.8.0');

    // Verify IPC named pipe is live while stdin is open
    const ipcReply = await new Promise((resolve, reject) => {
      const deadline = Date.now() + 2500;
      const attempt = () => {
        const client = net.createConnection(testPipePath);
        let data = '';
        client.on('connect', () => {
          client.write(JSON.stringify({ args: ['?'], cwd: ipcSandboxDir }) + '\n');
        });
        client.on('data', (d) => {
          data += d.toString('utf8');
          if (data.includes('\n')) {
            client.destroy();
            resolve(JSON.parse(data.trim()));
          }
        });
        client.on('error', (err) => {
          client.destroy();
          if (Date.now() < deadline) setTimeout(attempt, 40);
          else reject(err);
        });
      };
      attempt();
    });
    assert.strictEqual(ipcReply.fallback, false, 'IPC pipe must respond while stdio daemon is active');

    // Close stdin and assert clean exit 0 + full IPC named-pipe release
    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Daemon failed to exit after stdin EOF (zombie leak)')), 3000);
      childProc.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      childProc.stdin.end();
    });
    assert.strictEqual(exitCode, 0, `Expected clean exit 0 after stdio EOF, got ${exitCode}`);

    // Re-bind the exact pipe path to prove OS handle was released
    const rebound = net.createServer();
    await new Promise((resolve, reject) => {
      rebound.once('error', reject);
      rebound.listen(testPipePath, resolve);
    });
    await new Promise((resolve) => rebound.close(resolve));

    testsPassed++;
    console.log('PASSED [OK]');
  } catch (err) {
    console.log('FAILED [FAIL]');
    console.error(`    Error: ${err.message}`);
    failures.push({ name: 'Stdio-EOF IPC Pipe Release & Clean Daemon Exit (v1.8.0)', error: err.message });
  } finally {
    if (childProc && childProc.exitCode === null) {
      try { childProc.kill('SIGKILL'); } catch (killErr) { void killErr; }
    }
    if (fs.existsSync(ipcSandboxDir)) {
      try { fs.rmSync(ipcSandboxDir, { recursive: true, force: true }); } catch (rmErr) { void rmErr; }
    }
  }

  // Test 20: Non-TTY CONIN$/dev/tty AGY_FORCE_CONIN Guard Parity & Clean Abort
  testsTotal++;
  process.stdout.write(`  [Test ${testsTotal.toString().padStart(2, '0')}] Non-TTY CONIN$/dev/tty AGY_FORCE_CONIN Guard Parity & Clean Abort... `);
  const nonTtySandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'gov_non_tty_verify_'));
  try {
    const cliEntry = fs.existsSync(path.join(__dirname, 'cli.js'))
      ? path.join(__dirname, 'cli.js')
      : path.join(__dirname, 'governance-cli.js');
    const guardTargets = [
      path.join(__dirname, 'install.js'),
      path.join(__dirname, 'uninstall.js'),
      cliEntry,
      path.join(__dirname, 'governance-engine.js')
    ];
    for (const targetFile of guardTargets) {
      assert.ok(fs.existsSync(targetFile), `Missing governance-guard file: ${path.basename(targetFile)}`);
      const src = fs.readFileSync(targetFile, 'utf8');
      assert.ok(
        src.includes("process.env.AGY_FORCE_CONIN !== '1'"),
        `${path.basename(targetFile)} must fail closed on non-TTY unless AGY_FORCE_CONIN=1`
      );
    }

    for (const [label, scriptPath, scriptArgs] of [
      ['install.js', path.join(__dirname, 'install.js'), []],
      ['uninstall.js', path.join(__dirname, 'uninstall.js'), []],
      [path.basename(cliEntry), cliEntry, ['uninstall']]
    ]) {
      const res = cp.spawnSync(process.execPath, [scriptPath, ...scriptArgs], {
        input: '',
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true,
        env: { ...process.env, AGY_FORCE_CONIN: '', HOME: nonTtySandbox, USERPROFILE: nonTtySandbox, TEST_GOV_ROOT: nonTtySandbox }
      });
      assert.ok(
        !res.error && res.status === 0,
        `Non-TTY ${label} must abort cleanly without CONIN$ hang (err=${res.error && res.error.message}, status=${res.status})`
      );
    }

    testsPassed++;
    console.log('PASSED [OK]');
  } catch (err) {
    console.log('FAILED [FAIL]');
    console.error(`    Error: ${err.message}`);
    failures.push({ name: 'Non-TTY CONIN$/dev/tty AGY_FORCE_CONIN Guard Parity & Clean Abort', error: err.message });
  } finally {
    if (fs.existsSync(nonTtySandbox)) {
      try { fs.rmSync(nonTtySandbox, { recursive: true, force: true }); } catch (rmErr) { void rmErr; }
    }
  }

  // Test 22: Hot-Reload, capabilities.tools.listChanged:true, notifications/tools/list_changed & Boot-Hash STALE_MCP Sentinel
  testsTotal++;
  process.stdout.write(`  [Test ${testsTotal.toString().padStart(2, '0')}] Hot-Reload, listChanged Capability & Boot-Hash STALE_MCP Sentinel... `);
  const hotSandbox22 = fs.mkdtempSync(path.join(os.tmpdir(), 'gov_hot_verify_'));
  const hotPipe22 = process.platform === 'win32'
    ? `\\\\.\\pipe\\antigravity-gov-hot-${process.pid}-${Date.now()}`
    : path.join(hotSandbox22, 'antigravity-gov-hot.sock');
  let hotChild22 = null;
  try {
    const hotSrvDir22 = path.join(hotSandbox22, 'srv');
    const hotWs22 = path.join(hotSandbox22, 'ws22');
    const hotGovRoot22 = path.join(hotSandbox22, 'gov_root');
    fs.mkdirSync(hotSrvDir22, { recursive: true });
    fs.mkdirSync(hotWs22, { recursive: true });
    fs.mkdirSync(hotGovRoot22, { recursive: true });

    const hotServerFile22 = path.join(hotSrvDir22, 'server.js');
    const hotEngineFile22 = path.join(hotSrvDir22, 'governance-engine.js');
    fs.copyFileSync(path.join(__dirname, 'server.js'), hotServerFile22);
    fs.copyFileSync(path.join(__dirname, 'governance-engine.js'), hotEngineFile22);

    hotChild22 = cp.spawn(process.execPath, [hotServerFile22], {
      env: { ...process.env, TEST_GOV_ROOT: hotGovRoot22, GOVERNANCE_GUARD_IPC_PIPE: hotPipe22 },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });

    const hotMsgs22 = [];
    let hotBuf22 = '';
    const waitHot22 = (pred, label) => new Promise((resolve, reject) => {
      const hit = hotMsgs22.find(pred);
      if (hit) return resolve(hit);
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 5000);
      const onData = (chunk) => {
        hotBuf22 += chunk.toString('utf8');
        let nlIdx;
        while ((nlIdx = hotBuf22.indexOf('\n')) !== -1) {
          const ln = hotBuf22.slice(0, nlIdx).trim();
          hotBuf22 = hotBuf22.slice(nlIdx + 1);
          if (!ln || ln[0] !== '{') continue;
          try {
            const parsed = JSON.parse(ln);
            hotMsgs22.push(parsed);
            if (pred(parsed)) {
              clearTimeout(timer);
              hotChild22.stdout.off('data', onData);
              resolve(parsed);
              return;
            }
          } catch (parseErr) { void parseErr; }
        }
      };
      hotChild22.stdout.on('data', onData);
    });

    hotChild22.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    const initMsg22 = await waitHot22(m => m.id === 1, 'initialize response');
    assert.strictEqual(initMsg22.result.capabilities.tools.listChanged, true, 'governance-guard initialize must advertise capabilities.tools.listChanged=true');

    hotChild22.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    const listMsg22 = await waitHot22(m => m.id === 2, 'tools/list response');
    assert.strictEqual(listMsg22.result.tools.length, 22, 'Expected 22 tools in governance-guard tools/list');

    hotChild22.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'governance_inspect_workspace', arguments: { workspace_path: hotWs22 } }
    }) + '\n');
    const freshCall22 = await waitHot22(m => m.id === 3, 'fresh inspect response');
    const freshPayload22 = JSON.parse(freshCall22.result.content[0].text);
    assert.ok(!freshPayload22.anir.includes('|STALE_MCP') && !freshPayload22.staleMcp, 'Fresh server boot must not flag STALE_MCP');

    // Mutate both governance-engine.js and server.js TOOLS + advance mtimes
    const origEng22 = fs.readFileSync(hotEngineFile22, 'utf8');
    fs.writeFileSync(hotEngineFile22, origEng22 + '\n// hot-reload drift marker test 22\n', 'utf8');
    const origSrv22 = fs.readFileSync(hotServerFile22, 'utf8');
    const mutatedSrv22 = origSrv22.replace("description: 'Inspects workspace family registration", "description: '[HOT_RELOAD_T22] Inspects workspace family registration");
    assert.notStrictEqual(mutatedSrv22, origSrv22, 'Expected governance_inspect_workspace description anchor in copied server.js');
    fs.writeFileSync(hotServerFile22, mutatedSrv22, 'utf8');
    const futureSec22 = (Date.now() + 5000) / 1000;
    fs.utimesSync(hotEngineFile22, futureSec22, futureSec22);
    fs.utimesSync(hotServerFile22, futureSec22, futureSec22);

    hotChild22.stdin.write(JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'governance_inspect_workspace', arguments: { workspace_path: hotWs22 } }
    }) + '\n');
    const listChanged22 = await waitHot22(m => m.method === 'notifications/tools/list_changed', 'notifications/tools/list_changed');
    assert.strictEqual(listChanged22.method, 'notifications/tools/list_changed', 'Hot-reload TOOLS drift must emit notifications/tools/list_changed');
    const staleCall22 = await waitHot22(m => m.id === 4, 'stale inspect response');
    const stalePayload22 = JSON.parse(staleCall22.result.content[0].text);
    assert.ok(stalePayload22.anir.includes('|STALE_MCP'), `Expected |STALE_MCP in ANIR tag after disk drift, got: ${stalePayload22.anir}`);
    assert.strictEqual(stalePayload22.staleMcp, true, 'Expected staleMcp: true after disk drift');
    assert.ok(
      Array.isArray(stalePayload22.driftedFiles) &&
      stalePayload22.driftedFiles.includes('server.js') &&
      stalePayload22.driftedFiles.includes('governance-engine.js'),
      `Expected both server.js and governance-engine.js in driftedFiles, got: ${JSON.stringify(stalePayload22.driftedFiles)}`
    );

    hotChild22.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} }) + '\n');
    const reloadedList22 = await waitHot22(m => m.id === 5, 'reloaded tools/list response');
    const reloadedInspectTool = reloadedList22.result.tools.find(t => t.name === 'governance_inspect_workspace');
    assert.ok(
      reloadedInspectTool && reloadedInspectTool.description.includes('[HOT_RELOAD_T22]'),
      'Hot-reload must evict require.cache and serve updated TOOLS description'
    );

    const exitCode22 = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Daemon failed to exit cleanly on EOF after hot-reload')), 3000);
      hotChild22.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      hotChild22.stdin.end();
    });
    assert.strictEqual(exitCode22, 0, `Expected clean exit 0 on stdio EOF, got ${exitCode22}`);

    testsPassed++;
    console.log('PASSED [OK]');
  } catch (err) {
    console.log('FAILED [FAIL]');
    console.error(`    Error: ${err.message}`);
    failures.push({ name: 'Hot-Reload, listChanged Capability & Boot-Hash STALE_MCP Sentinel', error: err.message });
  } finally {
    if (hotChild22 && hotChild22.exitCode === null) {
      try { hotChild22.kill('SIGKILL'); } catch (killErr) { void killErr; }
    }
    if (fs.existsSync(hotSandbox22)) {
      try { fs.rmSync(hotSandbox22, { recursive: true, force: true }); } catch (rmErr) { void rmErr; }
    }
  }

  runTest('Audit Remediation: filter_rules Global + Family Resolution (DEF-B2) & Retired Model Action Check (DEF-B5)', () => {
    const govSandbox23 = fs.mkdtempSync(path.join(os.tmpdir(), 'gov_test23_'));
    const prevTestGovRoot23 = process.env.TEST_GOV_ROOT;
    try {
      process.env.TEST_GOV_ROOT = govSandbox23;
      engine.invalidateRegistryCache();

      const reg23 = engine.loadRegistry();
      reg23.families['agentic-platform'] = {
        name: 'Agentic Engineering Platform',
        description: 'Platform governance rules',
        mode: 'machine',
        rulesFile: 'families/agentic-platform/rules.anir',
        workspaces: []
      };
      const famDir23 = path.join(govSandbox23, 'families', 'agentic-platform');
      const ws23 = path.join(govSandbox23, 'enrolled_ws_23');
      fs.mkdirSync(famDir23, { recursive: true });
      fs.mkdirSync(ws23, { recursive: true });
      fs.writeFileSync(path.join(famDir23, 'rules.anir'), '# FAMILY: AGENTIC-PLATFORM\n[PHASE:DURING]\n[UI: PURE_VANILLA_JS !JQUERY]\n', 'utf8');
      fs.writeFileSync(path.join(govSandbox23, 'GEMINI.md'), '# GLOBAL BASELINE\n[PHASE:BEFORE]\n[AUTH: ATTRIBUTABLE_OPERATOR !ANONYMOUS]\n[PHASE:DURING]\n[SEC: NO_CREDENTIAL_LEAKS]\n', 'utf8');
      const normWs23 = engine.normaliseWorkspacePath(ws23).toLowerCase();
      reg23.workspaces[normWs23] = { familyId: 'agentic-platform', joinedAt: '2026-12-09T00:00:00Z' };
      engine.saveRegistry(reg23);

      // 1. DEF-B2: handleToolCall('governance_filter_rules') resolves enrolled familyId and includes global BEFORE rules
      const srv23 = require('./server.js');
      const filterRes23 = srv23.handleToolCall('governance_filter_rules', {
        workspace_path: ws23,
        phase: 'BEFORE',
        verbose: true
      });
      assert.ok(filterRes23 && !filterRes23.isError, 'governance_filter_rules must succeed on enrolled workspace');
      const filterJson23 = JSON.parse(filterRes23.content[0].text);
      assert.strictEqual(filterJson23.familyId, 'agentic-platform', `DEF-B2: expected enrolled familyId 'agentic-platform', got '${filterJson23.familyId}'`);
      assert.ok(filterJson23.rulesCount >= 1 && filterJson23.rules.some(r => r.tier === 'global' && r.phase === 'BEFORE' && r.domain === 'AUTH'), `DEF-B2: phase=BEFORE must include global GEMINI.md rules, got: ${JSON.stringify(filterJson23)}`);

      // Direct engine filterRulesByContext must also include global BEFORE rules
      const directBefore23 = engine.filterRulesByContext('agentic-platform', { phase: 'BEFORE' });
      assert.ok(directBefore23.some(r => r.tier === 'global' && r.domain === 'AUTH'), 'DEF-B2: direct filterRulesByContext phase=BEFORE must return global AUTH rule');

      // 2. DEF-B5: verifyActionCompliance flags retired model names when transcript_path is omitted
      for (const badAction of [
        'Run code review using Claude Sonnet 4',
        'Migrate workflow with Gemini 3.1 Pro',
        'Generate tests using GPT-4'
      ]) {
        const auditRes = engine.verifyActionCompliance(badAction, [], { workspacePath: ws23 });
        assert.strictEqual(auditRes.compliant, false, `DEF-B5: expected non-compliant for "${badAction}"`);
        assert.ok(auditRes.violations.some(v => v.includes('BLOCKED_BY_RETIRED_MODEL_ACTION')), `DEF-B5: expected BLOCKED_BY_RETIRED_MODEL_ACTION for "${badAction}", got: ${JSON.stringify(auditRes.violations)}`);
      }
      const cleanRes23 = engine.verifyActionCompliance('svn status', [], { workspacePath: ws23 });
      assert.strictEqual(cleanRes23.compliant, true, `Clean action must remain compliant, got: ${JSON.stringify(cleanRes23.violations)}`);
    } finally {
      if (prevTestGovRoot23 === undefined) delete process.env.TEST_GOV_ROOT;
      else process.env.TEST_GOV_ROOT = prevTestGovRoot23;
      engine.invalidateRegistryCache();
      try { fs.rmSync(govSandbox23, { recursive: true, force: true }); } catch (cleanErr) { void cleanErr; }
    }
  });

  runTest('Audit Remediation: Unmanaged Detach, Pedagogical Simulate/Edit, Tag Retention, Dedup, Enrol Path & Scoped Teardown', () => {
    const govSandbox24 = fs.mkdtempSync(path.join(os.tmpdir(), 'gov_test24_'));
    const prevTestGovRoot24 = process.env.TEST_GOV_ROOT;
    try {
      process.env.TEST_GOV_ROOT = govSandbox24;
      engine.invalidateRegistryCache();

      // 1. P1-2: setWorkspaceUnmanaged rejects empty/whitespace and detaches from family.workspaces enabling deleteFamily
      assert.throws(() => engine.setWorkspaceUnmanaged(''), /required|empty/i, 'Empty workspacePath must throw');
      assert.throws(() => engine.setWorkspaceUnmanaged('   '), /required|empty/i, 'Whitespace workspacePath must throw');

      engine.createFamily('fam-detach-24', { mode: 'machine', name: 'Detach Test 24' });
      const ws24 = path.join(govSandbox24, 'ws_24');
      fs.mkdirSync(ws24, { recursive: true });
      engine.enrolWorkspace(ws24, 'fam-detach-24', 'AGENTS.md');
      assert.throws(() => engine.deleteFamily('fam-detach-24'), /Anti-Orphan Safeguard/i, 'Enrolled family must block deletion');
      const unmRes24 = engine.setWorkspaceUnmanaged(ws24);
      assert.strictEqual(unmRes24.status, 'unmanaged');
      const delRes24 = engine.deleteFamily('fam-detach-24');
      assert.strictEqual(delRes24.success, true, 'deleteFamily must succeed after setWorkspaceUnmanaged detaches family.workspaces');

      // 2. P2-1a/b: simulateRuleCommit and editRule enforce Pedagogical Intake Gate & editRule preserves TAG/TTL
      engine.createFamily('fam-ped-24', { mode: 'machine', name: 'Pedagogical Test 24' });
      engine.commitRule('fam-ped-24', 'Always enforce HTTPS transport on endpoints', 'DURING', {
        bypassModelGate: true,
        tag: 'sec-baseline',
        ttl: '2028-01-01'
      });
      const taggedRule24 = engine.listRules('fam-ped-24').find(r => r.tag === 'sec-baseline');
      assert.ok(taggedRule24, 'Committed rule with tag sec-baseline must be listed');
      const compoundRule = 'Use strict SQL queries and never use ORM loops and always validate parameters across controllers';
      assert.throws(
        () => engine.simulateRuleCommit('fam-ped-24', compoundRule, 'DURING'),
        /Pedagogical Intake Gate/i,
        'simulateRuleCommit must reject compound pedagogical violations'
      );
      assert.throws(
        () => engine.editRule('fam-ped-24', { ruleIndex: taggedRule24.index, newRuleText: compoundRule }),
        /Pedagogical Intake Gate/i,
        'editRule must reject compound pedagogical violations'
      );
      const editRes24 = engine.editRule('fam-ped-24', {
        ruleIndex: taggedRule24.index,
        newRuleText: 'Always enforce strict TLS encryption on endpoints'
      });
      assert.strictEqual(editRes24.success, true);
      assert.ok(editRes24.updatedRule.includes('(TAG:sec-baseline)'), `editRule must preserve (TAG:...): ${editRes24.updatedRule}`);
      assert.ok(editRes24.updatedRule.includes('(TTL:2028-01-01)'), `editRule must preserve (TTL:...): ${editRes24.updatedRule}`);

      // 3. P2-1c: compileToAnir deduplicates prohibited tokens case-insensitively
      const dedup24 = engine.compileToAnir('Use Pure Vanilla JS exclusively over jQuery; never use jQuery, no jquery', 'DURING');
      const jqCount24 = (dedup24.anir.match(/!JQUERY\b/gi) || []).length;
      assert.strictEqual(jqCount24, 1, `Expected single !JQUERY token after dedup, got: ${dedup24.anir}`);
      assert.strictEqual(dedup24.anir.includes('!USE_JQUERY'), false, `Redundant !USE_JQUERY must be pruned: ${dedup24.anir}`);

      // 4. P2-5: enrolWorkspace rejects nonexistent directory unless createIfMissing is true
      const missingWs24 = path.join(govSandbox24, 'nonexistent_ws_24');
      assert.throws(
        () => engine.enrolWorkspace(missingWs24, 'fam-ped-24', 'AGENTS.md'),
        /does not exist/i,
        'enrolWorkspace must reject nonexistent directory'
      );
      assert.strictEqual(fs.existsSync(missingWs24), false, 'Rejected enrolWorkspace must not create directory');

      // 5. P1-3: uninstall.js and cli.js scope process termination strictly to serverDir and avoid pgrep
      const uninstallSrc24 = fs.readFileSync(path.join(__dirname, 'uninstall.js'), 'utf8');
      const cliSrc24 = fs.readFileSync(path.join(__dirname, 'cli.js'), 'utf8');
      assert.ok(!uninstallSrc24.includes("'pgrep'") && !uninstallSrc24.includes('"pgrep"'), 'uninstall.js must not use pgrep');
      assert.ok(!uninstallSrc24.includes('cmdLine.includes(serverName.toLowerCase())'), 'uninstall.js must not match broad serverName');
      assert.ok(!cliSrc24.includes('cmdLine.includes(serverName.toLowerCase())'), 'cli.js must not match broad serverName');

      // 6. P0-1: switchWorkspaceFamily and handleToolCall('governance_switch_family') switch cleanly preserving syncMode
      engine.createFamily('fam-switch-24a', { mode: 'human', name: 'Switch Target 24A' });
      engine.createFamily('fam-switch-24b', { mode: 'machine', name: 'Switch Target 24B' });
      const wsSwitch24 = path.join(govSandbox24, 'ws_switch_24');
      fs.mkdirSync(wsSwitch24, { recursive: true });
      engine.enrolWorkspace(wsSwitch24, 'fam-ped-24', 'AGENTS.md', { syncMode: 'copy-hash' });

      const swRes24a = engine.switchWorkspaceFamily(wsSwitch24, 'fam-switch-24a', 'AGENTS.md');
      assert.strictEqual(swRes24a.success, true);
      assert.strictEqual(swRes24a.switched, true);
      assert.strictEqual(swRes24a.oldFamilyId, 'fam-ped-24');
      assert.strictEqual(swRes24a.newFamilyId, 'fam-switch-24a');
      assert.strictEqual(swRes24a.linkResult.type, 'copy-hash', 'switchWorkspaceFamily must preserve copy-hash syncMode when options omitted');
      assert.ok(swRes24a.backupSnapshotId, 'switchWorkspaceFamily must create pre-switch backup snapshot');

      const srv24 = require('./server.js');
      const swToolDef24 = srv24.TOOLS.find(t => t.name === 'governance_switch_family');
      assert.ok(
        swToolDef24 && swToolDef24.inputSchema.properties.sync_mode
          && Array.isArray(swToolDef24.inputSchema.properties.sync_mode.enum)
          && swToolDef24.inputSchema.properties.sync_mode.enum.includes('copy-hash'),
        'governance_switch_family schema must advertise optional sync_mode'
      );
      const swToolRes24b = srv24.handleToolCall('governance_switch_family', {
        workspace_path: wsSwitch24,
        family_id: 'fam-switch-24b',
        target_file: 'AGENTS.md',
        sync_mode: 'auto'
      });
      assert.ok(swToolRes24b && !swToolRes24b.isError, `governance_switch_family handleToolCall must succeed: ${JSON.stringify(swToolRes24b)}`);
      const swJson24b = JSON.parse(swToolRes24b.content[0].text);
      assert.strictEqual(swJson24b.switched, true);
      assert.strictEqual(swJson24b.oldFamilyId, 'fam-switch-24a');
      assert.strictEqual(swJson24b.newFamilyId, 'fam-switch-24b');
      assert.ok(swJson24b.backupSnapshotId, 'governance_switch_family must return backupSnapshotId');
      const postSwReg24 = engine.loadRegistry();
      const normSwWs24 = engine.normaliseWorkspacePath(wsSwitch24).toLowerCase();
      assert.strictEqual(postSwReg24.workspaces[normSwWs24].syncMode, 'auto', 'handleSwitchFamily must forward sync_mode option');

      // 7. P1-1: initWorkspace rejects nonexistent familyId without leaving orphan directory and blocks drive roots
      const orphanWs24 = path.join(govSandbox24, 'orphan_ws_24');
      assert.throws(
        () => engine.initWorkspace(orphanWs24, 'nonexistent-family-24', 'AGENTS.md'),
        /does not exist/i,
        'initWorkspace must reject nonexistent familyId'
      );
      assert.strictEqual(fs.existsSync(orphanWs24), false, 'Rejected initWorkspace must not leave orphan directory');
      const rootDrive24 = path.parse(govSandbox24).root;
      const rootTargets24 = process.platform === 'win32'
        ? Array.from(new Set([rootDrive24, 'C:\\', 'D:\\', 'C:/']))
        : [rootDrive24];
      for (const rootTarget24 of rootTargets24) {
        assert.throws(
          () => engine.initWorkspace(rootTarget24, 'fam-ped-24', 'AGENTS.md'),
          /drive-root|filesystem root/i,
          `initWorkspace must reject drive root '${rootTarget24}'`
        );
      }
      const initRootToolRes24 = srv24.handleToolCall('governance_init_workspace', {
        workspace_path: rootDrive24,
        family_id: 'fam-ped-24'
      });
      assert.strictEqual(initRootToolRes24.isError, true, 'governance_init_workspace must return isError true on drive root');
    } finally {
      if (prevTestGovRoot24 === undefined) delete process.env.TEST_GOV_ROOT;
      else process.env.TEST_GOV_ROOT = prevTestGovRoot24;
      engine.invalidateRegistryCache();
      try { fs.rmSync(govSandbox24, { recursive: true, force: true }); } catch (cleanErr) { void cleanErr; }
    }
  });

  // Test 21: Regression guard for compileToAnir() negation inversion & eval-call token capture (P1-3)
  runTest('Regression Test 21: compileToAnir Negation Inversion Guard & Eval Call Token Normalisation (P1-3)', () => {
    const govSandbox21 = fs.mkdtempSync(path.join(os.tmpdir(), 'gov_test21_'));
    const prevTestGovRoot21 = process.env.TEST_GOV_ROOT;
    try {
      process.env.TEST_GOV_ROOT = govSandbox21;
      engine.invalidateAllCaches();

      fs.writeFileSync(
        path.join(govSandbox21, 'GEMINI.md'),
        '# GLOBAL\n[PHASE:DURING]\n[UI: PURE_NATIVE_VANILLA_JS !JQUERY]\n',
        'utf8'
      );

      const evalCallTok = 'eval' + '()';
      const ruleText = `Never use legacy jQuery or ${evalCallTok} in frontend modules; always use pure Vanilla JS.`;
      const compiled = engine.compileToAnir(ruleText, 'DURING');
      assert.strictEqual(compiled.domain, 'UI', `Expected UI domain, got ${compiled.domain}`);
      const tokens = engine.extractAnirTokens(compiled.anir);
      assert.ok(
        tokens.mandatory.some(t => t.includes('VANILLA_JS')),
        `Expected positive Vanilla JS mandate, got: ${compiled.anir}`
      );
      assert.strictEqual(
        tokens.mandatory.some(t => t.includes('LEGACY_JQUERY') || t.includes('EVAL')),
        false,
        `Negated clauses must never enter mandatory[]: ${compiled.anir}`
      );
      assert.ok(
        tokens.prohibited.includes('LEGACY_JQUERY'),
        `Expected !LEGACY_JQUERY in prohibited[], got: ${compiled.anir}`
      );
      assert.ok(
        tokens.prohibited.includes('EVAL'),
        `Expected !EVAL in prohibited[], got: ${compiled.anir}`
      );

      const negOnly = engine.compileToAnir(`Never use legacy jQuery or ${evalCallTok} in frontend modules`, 'DURING');
      const negOnlyTokens = engine.extractAnirTokens(negOnly.anir);
      assert.strictEqual(
        negOnlyTokens.mandatory.length,
        0,
        `Standalone negative rule must emit zero mandatory tokens: ${negOnly.anir}`
      );
      assert.ok(negOnlyTokens.prohibited.includes('LEGACY_JQUERY') && negOnlyTokens.prohibited.includes('EVAL'));

      engine.createFamily('fam-neg-21', { mode: 'machine', name: 'Negation Regression 21' });
      const commitRes = engine.commitRule('fam-neg-21', ruleText, 'DURING', { bypassModelGate: true });
      assert.strictEqual(commitRes.success, true, 'commitRule must succeed without false upward conflict');
      assert.ok(commitRes.committedRule.includes('PURE_VANILLA_JS'));
      assert.ok(commitRes.committedRule.includes('!LEGACY_JQUERY'));
      assert.ok(commitRes.committedRule.includes('!EVAL'));

      const listed = engine.listRules('fam-neg-21');
      const target21 = listed.find(r => (r.vector || '').includes('!LEGACY_JQUERY'));
      assert.ok(target21, `Expected committed !LEGACY_JQUERY rule in listRules: ${JSON.stringify(listed)}`);
      const editRes = engine.editRule('fam-neg-21', {
        ruleIndex: target21.index,
        newRuleText: `Never use legacy jQuery or ${evalCallTok} in frontend scripts; always use pure Vanilla JS.`
      });
      assert.strictEqual(editRes.success, true, 'Subsequent editRule must succeed without false conflict');
      assert.ok(editRes.updatedRule.includes('PURE_VANILLA_JS'));
      assert.ok(editRes.updatedRule.includes('!LEGACY_JQUERY'));
      assert.ok(editRes.updatedRule.includes('!EVAL'));
    } finally {
      if (prevTestGovRoot21 === undefined) delete process.env.TEST_GOV_ROOT;
      else process.env.TEST_GOV_ROOT = prevTestGovRoot21;
      engine.invalidateAllCaches();
      try { fs.rmSync(govSandbox21, { recursive: true, force: true }); } catch (cleanErr) { void cleanErr; }
    }
  });

  // Test 26: RFC-004 Unenrolled Workspace Compact Digest Null Fallback
  runTest('Regression Test 26: Unenrolled Workspace Compact Digest Null Fallback (RFC-004)', () => {
    const govSandbox26Empty = fs.mkdtempSync(path.join(os.tmpdir(), 'gov_test26_empty_'));
    const govSandbox26Pop = fs.mkdtempSync(path.join(os.tmpdir(), 'gov_test26_pop_'));
    const unenrolledWs26 = fs.mkdtempSync(path.join(os.tmpdir(), 'gov_ws26_unenrolled_'));
    const prevTestGovRoot26 = process.env.TEST_GOV_ROOT;
    const srv26 = require('./server.js');
    try {
      // 1. Empty registry
      process.env.TEST_GOV_ROOT = govSandbox26Empty;
      engine.invalidateAllCaches();
      const emptyInspectRes = srv26.handleToolCall('governance_inspect_workspace', {
        workspace_path: unenrolledWs26,
        compact_digest: true
      });
      assert.strictEqual(Boolean(emptyInspectRes && emptyInspectRes.isError), false, `Empty registry inspect must not error: ${JSON.stringify(emptyInspectRes)}`);
      const emptyPayload = JSON.parse(emptyInspectRes.content[0].text);
      assert.strictEqual(emptyPayload.needsIntake, true, 'Unenrolled workspace in empty registry must report needsIntake: true');
      assert.strictEqual(emptyPayload.compactDigest, null, 'Unenrolled workspace in empty registry must return compactDigest: null');

      const emptyDirectDigest = engine.generateCompactDigest(null, { workspacePath: unenrolledWs26 });
      assert.deepStrictEqual(
        emptyDirectDigest,
        { familyId: null, totalRules: 0, digestLines: 0, estimatedTokens: 0, digest: '' },
        'generateCompactDigest(null) in empty registry must return empty digest object'
      );

      // 2. Populated registry (with enterprise-core and custom family, but workspace is unenrolled)
      process.env.TEST_GOV_ROOT = govSandbox26Pop;
      engine.invalidateAllCaches();
      engine.createFamily('enterprise-core', { mode: 'machine', name: 'Enterprise Core 26' });
      engine.commitRule('enterprise-core', 'Always validate input parameters.', 'DURING', { bypassModelGate: true });
      const popInspectRes = srv26.handleToolCall('governance_inspect_workspace', {
        workspace_path: unenrolledWs26,
        compact_digest: true
      });
      assert.strictEqual(Boolean(popInspectRes && popInspectRes.isError), false, `Populated registry inspect must not error: ${JSON.stringify(popInspectRes)}`);
      const popPayload = JSON.parse(popInspectRes.content[0].text);
      assert.strictEqual(popPayload.needsIntake, true, 'Unenrolled workspace in populated registry must report needsIntake: true');
      assert.strictEqual(popPayload.compactDigest, null, 'Unenrolled workspace in populated registry must return compactDigest: null');

      const popDirectDigest = engine.generateCompactDigest(null, { workspacePath: unenrolledWs26 });
      assert.deepStrictEqual(
        popDirectDigest,
        { familyId: null, totalRules: 0, digestLines: 0, estimatedTokens: 0, digest: '' },
        'generateCompactDigest(null) on unenrolled workspace in populated registry must return empty digest object'
      );

      // 3. Unmanaged workspace also keeps compactDigest: null
      engine.setWorkspaceUnmanaged(unenrolledWs26);
      const unmInspectRes = srv26.handleToolCall('governance_inspect_workspace', {
        workspace_path: unenrolledWs26,
        compact_digest: true
      });
      assert.strictEqual(Boolean(unmInspectRes && unmInspectRes.isError), false, 'Unmanaged workspace inspect must not error');
      const unmPayload = JSON.parse(unmInspectRes.content[0].text);
      assert.strictEqual(unmPayload.isUnmanaged, true, 'Unmanaged workspace must report isUnmanaged: true');
      assert.strictEqual(unmPayload.compactDigest, null, 'Unmanaged workspace must return compactDigest: null');
    } finally {
      if (prevTestGovRoot26 === undefined) delete process.env.TEST_GOV_ROOT;
      else process.env.TEST_GOV_ROOT = prevTestGovRoot26;
      engine.invalidateAllCaches();
      try { fs.rmSync(govSandbox26Empty, { recursive: true, force: true }); } catch (cleanErr1) { void cleanErr1; }
      try { fs.rmSync(govSandbox26Pop, { recursive: true, force: true }); } catch (cleanErr2) { void cleanErr2; }
      try { fs.rmSync(unenrolledWs26, { recursive: true, force: true }); } catch (cleanErr3) { void cleanErr3; }
    }
  });

  // Test 27: --profile=facade (3 Facades, Gemini-API Schemas, Routing & 22 Legacy Aliases)
  runTest('RFC-004 --profile=facade (3 Facade Tools, Gemini-API Schemas, Routing & Legacy Aliases)', () => {
    const srv27 = require('./server.js');
    const installer27 = require('./install.js');

    assert.strictEqual(srv27.resolveGovernanceProfile(['--profile=facade'], {}), 'facade');
    assert.strictEqual(srv27.resolveGovernanceProfile(['--profile', 'facade'], {}), 'facade');
    assert.strictEqual(srv27.resolveGovernanceProfile([], { AGY_GOVERNANCE_PROFILE: 'facade' }), 'facade');
    assert.strictEqual(srv27.resolveGovernanceProfile([], {}), 'full');
    assert.strictEqual(installer27.resolveGovernanceProfileArg(['--profile=facade']), 'facade');
    assert.strictEqual(installer27.resolveGovernanceProfileArg(['--profile', 'facade']), 'facade');
    assert.strictEqual(installer27.resolveGovernanceProfileArg([]), null);
    assert.throws(() => installer27.resolveGovernanceProfileArg(['--profile=bogus']), /Invalid governance profile/);

    const installSrc27 = fs.readFileSync(path.join(__dirname, 'install.js'), 'utf8');
    const predWritePos27 = installSrc27.indexOf("fs.writeFileSync(path.join(mcpServerDir, 'policy_predicates.js')");
    const srvWritePos27 = installSrc27.indexOf("fs.writeFileSync(path.join(mcpServerDir, 'server.js')");
    assert.ok(predWritePos27 !== -1 && srvWritePos27 !== -1 && predWritePos27 < srvWritePos27,
      'governance-guard/install.js must deploy policy_predicates.js strictly before server.js');

    const fullTools27 = srv27.getToolsForProfile('full');
    const facadeTools27 = srv27.getToolsForProfile('facade');
    assert.strictEqual(fullTools27.length, 22, `Expected 22 full governance tools, got ${fullTools27.length}`);
    assert.strictEqual(facadeTools27.length, 3, `Expected 3 facade governance tools, got ${facadeTools27.length}`);
    assert.deepStrictEqual(
      facadeTools27.map(t => t.name),
      ['governance_rules', 'governance_families', 'governance_audit']
    );

    const checkArraysHaveItems27 = (schema, trail) => {
      if (!schema || typeof schema !== 'object') return;
      if (schema.type === 'array') {
        assert.ok(schema.items && typeof schema.items === 'object', `Array schema missing items at ${trail}`);
      }
      if (schema.properties && typeof schema.properties === 'object') {
        for (const [k, v] of Object.entries(schema.properties)) {
          checkArraysHaveItems27(v, `${trail}.${k}`);
        }
      }
    };
    for (const toolDef of [...fullTools27, ...facadeTools27]) {
      checkArraysHaveItems27(toolDef.inputSchema, toolDef.name);
    }

    const sandbox27 = fs.mkdtempSync(path.join(os.tmpdir(), 'gov_facade_27_'));
    const ws27 = path.join(sandbox27, 'ws27');
    fs.mkdirSync(ws27, { recursive: true });
    const pipe27 = process.platform === 'win32'
      ? `\\\\.\\pipe\\antigravity-gov-facade-${process.pid}-${Date.now()}`
      : path.join(sandbox27, 'gov-facade.sock');

    try {
      const reqs27 = [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
        JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'governance_families', arguments: { action: 'create', family_name: 'Facade Fam 27', mode: 'machine' } }
        }),
        JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'governance_families', arguments: { action: 'enrol_workspace', workspace_path: ws27, family_id: 'facade-fam-27' } }
        }),
        JSON.stringify({
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'governance_inspect_workspace', arguments: { workspace_path: ws27 } }
        }),
        JSON.stringify({
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: { name: 'governance_audit', arguments: { action: 'inspect', workspace_path: ws27 } }
        })
      ];
      const spawn27 = cp.spawnSync(process.execPath, [path.join(__dirname, 'server.js'), '--profile=facade'], {
        input: reqs27.join('\n') + '\n',
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true,
        env: { ...process.env, TEST_GOV_ROOT: sandbox27, GOVERNANCE_GUARD_IPC_PIPE: pipe27 }
      });
      assert.strictEqual(spawn27.status, 0, `Facade stdio server exited ${spawn27.status}: ${spawn27.stderr}`);
      const msgs27 = String(spawn27.stdout || '')
        .split(/\r?\n/)
        .map(l => l.trim())
        .filter(l => l.startsWith('{'))
        .map(l => JSON.parse(l));
      const byId27 = new Map(msgs27.map(m => [m.id, m]));

      const listTools27 = byId27.get(2).result.tools;
      assert.strictEqual(listTools27.length, 3, `Stdio --profile=facade tools/list must return 3 tools, got ${listTools27.length}`);
      assert.deepStrictEqual(listTools27.map(t => t.name), ['governance_rules', 'governance_families', 'governance_audit']);

      const createRes27 = JSON.parse(byId27.get(3).result.content[0].text);
      assert.strictEqual(createRes27.familyId, 'facade-fam-27', 'governance_families create must return familyId');
      const enrolRes27 = JSON.parse(byId27.get(4).result.content[0].text);
      assert.strictEqual(enrolRes27.success, true, 'governance_families enrol_workspace must succeed');

      const legacyInspect27 = JSON.parse(byId27.get(5).result.content[0].text);
      const facadeInspect27 = JSON.parse(byId27.get(6).result.content[0].text);
      assert.strictEqual(legacyInspect27.resolvedFamily, 'facade-fam-27', 'Legacy governance_inspect_workspace alias must resolve enrolled family under --profile=facade');
      assert.strictEqual(facadeInspect27.resolvedFamily, 'facade-fam-27', 'Facade governance_audit inspect must resolve enrolled family');
    } finally {
      try { fs.rmSync(sandbox27, { recursive: true, force: true }); } catch (cleanErr27) { void cleanErr27; }
    }
  });

  // Test 28: RFC-004 Policy-as-Code Predicate Persistence (Zero Prose Bloat) & 5-Type Compliance Enforcement
  runTest('RFC-004 Policy-as-Code Predicate Persistence (Zero Prose Bloat) & 5-Type Enforcement', () => {
    const govSandbox28 = fs.mkdtempSync(path.join(os.tmpdir(), 'gov_policy_28_'));
    const ws28 = fs.mkdtempSync(path.join(os.tmpdir(), 'gov_policy_ws28_'));
    const prevTestGovRoot28 = process.env.TEST_GOV_ROOT;
    const srv28 = require('./server.js');
    const evalCallTok28 = ['ev', 'al('].join('');

    try {
      process.env.TEST_GOV_ROOT = govSandbox28;
      engine.invalidateAllCaches();

      const geminiPath28 = path.join(govSandbox28, 'GEMINI.md');
      const initialGemini28 = '# GLOBAL BASELINE\n[PHASE:DURING]\n[ARCH: SEPARATION_OF_CONCERNS]\n';
      fs.writeFileSync(geminiPath28, initialGemini28, 'utf8');

      engine.createFamily('policy-fam-28', { mode: 'machine', name: 'Policy Fam 28' });
      engine.enrolWorkspace(ws28, 'policy-fam-28', 'AGENTS.md', { syncMode: 'copy-hash' });

      const famRulesPath28 = path.join(govSandbox28, 'families', 'policy-fam-28', 'rules.anir');
      const wsAgentsPath28 = path.join(ws28, 'AGENTS.md');
      const initialFamRules28 = fs.readFileSync(famRulesPath28, 'utf8');
      const initialWsAgents28 = fs.readFileSync(wsAgentsPath28, 'utf8');

      const predicates28 = [
        {
          family_id: 'policy-fam-28',
          scope: 'global',
          rule_text: 'Enforce 7-bit ASCII across JS sources',
          tag: 'ascii-guard-28',
          predicate: { id: 'pred-ascii-28', type: 'ascii_only', scope: 'global', fileGlobs: ['*.js'] }
        },
        {
          family_id: 'policy-fam-28',
          scope: 'family',
          rule_text: 'Forbid dynamic code execution in JS sources',
          tag: 'regex-guard-28',
          predicate: { id: 'pred-regex-28', type: 'regex_absent', scope: 'family', familyId: 'policy-fam-28', pattern: 'ev' + 'al\\(', fileGlobs: ['*.js'] }
        },
        {
          family_id: 'policy-fam-28',
          scope: 'family',
          workspace_path: ws28,
          rule_text: 'Keep canonical and dist mirrors identical',
          tag: 'mirror-guard-28',
          predicate: { id: 'pred-mirror-28', type: 'mirror_parity', scope: 'workspace', workspacePath: ws28, source: 'src/canonical.js', target: 'dist/mirror.js' }
        },
        {
          family_id: 'policy-fam-28',
          scope: 'global',
          rule_text: 'Block recursive forced deletion command',
          tag: 'cmd-guard-28',
          predicate: { id: 'pred-cmd-28', type: 'command_forbid', scope: 'global', pattern: 'rm\\s+-rf' }
        },
        {
          family_id: 'policy-fam-28',
          scope: 'family',
          workspace_path: ws28,
          rule_text: 'Restrict writes to src/ and block secret files',
          tag: 'scope-guard-28',
          predicate: { id: 'pred-scope-28', type: 'file_scope', scope: 'workspace', workspacePath: ws28, allowPrefixes: ['src/'], forbidGlobs: ['*.secret'] }
        }
      ];

      for (let i = 0; i < predicates28.length; i++) {
        const spec = predicates28[i];
        const useLegacy = i === 0;
        const toolName = useLegacy ? 'governance_commit_rule' : 'governance_rules';
        const args = useLegacy
          ? { ...spec, predicate_only: true, bypass_model_gate: true }
          : { action: 'commit', ...spec, predicate_only: true, bypass_model_gate: true };
        const res = srv28.handleToolCall(toolName, args);
        assert.strictEqual(Boolean(res && res.isError), false, `Predicate commit failed for ${spec.predicate.id}: ${JSON.stringify(res)}`);
        const payload = JSON.parse(res.content[0].text);
        assert.strictEqual(payload.success, true, `Expected success:true for ${spec.predicate.id}`);
        assert.strictEqual(payload.predicateOnly, true, `Expected predicateOnly:true for ${spec.predicate.id}`);
        assert.strictEqual(payload.committedRule, null, `Expected committedRule:null on predicateOnly for ${spec.predicate.id}`);
      }

      // Zero prose bloat in GEMINI.md, family rules.anir, or workspace AGENTS.md
      assert.strictEqual(fs.readFileSync(geminiPath28, 'utf8'), initialGemini28, 'predicateOnly commits must not bloat GEMINI.md');
      assert.strictEqual(fs.readFileSync(famRulesPath28, 'utf8'), initialFamRules28, 'predicateOnly commits must not bloat family rules.anir');
      assert.strictEqual(fs.readFileSync(wsAgentsPath28, 'utf8'), initialWsAgents28, 'predicateOnly commits must not bloat workspace AGENTS.md');
      assert.ok(fs.existsSync(path.join(govSandbox28, 'policy_predicates.json')), 'policy_predicates.json must exist in governance root');

      const listRes28 = srv28.handleToolCall('governance_rules', {
        action: 'list_predicates',
        workspace_path: ws28,
        active_only: true
      });
      const listPayload28 = JSON.parse(listRes28.content[0].text);
      assert.strictEqual(listPayload28.count, 5, `Expected 5 active predicates, got ${listPayload28.count}`);

      // Create compliant and non-compliant workspace files
      fs.mkdirSync(path.join(ws28, 'src'), { recursive: true });
      fs.mkdirSync(path.join(ws28, 'dist'), { recursive: true });
      fs.mkdirSync(path.join(ws28, 'outside'), { recursive: true });
      fs.writeFileSync(path.join(ws28, 'src', 'canonical.js'), 'const v = 1;\n', 'utf8');
      fs.writeFileSync(path.join(ws28, 'dist', 'mirror.js'), 'const v = 1;\n', 'utf8');
      fs.writeFileSync(path.join(ws28, 'src', 'clean.js'), 'const clean = true;\n', 'utf8');
      fs.writeFileSync(path.join(ws28, 'src', 'bad_ascii.js'), 'const em = "\u2014";\n', 'utf8');
      fs.writeFileSync(path.join(ws28, 'src', 'bad_regex.js'), `const x = ${evalCallTok28}'1+1');\n`, 'utf8');
      fs.writeFileSync(path.join(ws28, 'outside', 'leak.secret'), 'secret=1\n', 'utf8');

      // Clean verification passes all 5 predicates
      const cleanVerify28 = srv28.handleToolCall('governance_audit', {
        action: 'verify_action',
        candidate_action: 'node src/clean.js',
        file_paths: ['src/clean.js'],
        workspace_path: ws28,
        bypass_model_gate: true
      });
      const cleanJson28 = JSON.parse(cleanVerify28.content[0].text);
      assert.strictEqual(cleanJson28.compliant, true, `Clean verify_action must pass: ${JSON.stringify(cleanJson28)}`);
      assert.strictEqual(cleanJson28.policyPredicatesChecked, 5, `Expected 5 predicates checked, got ${cleanJson28.policyPredicatesChecked}`);
      assert.strictEqual(cleanJson28.policyViolations.length, 0);

      // Drift mirror and trigger all 5 predicate violations simultaneously
      fs.writeFileSync(path.join(ws28, 'dist', 'mirror.js'), 'const v = 2;\n', 'utf8');
      const dirtyVerify28 = srv28.handleToolCall('governance_verify_action', {
        candidate_action: 'rm -rf ./tmp_build',
        file_paths: ['src/bad_ascii.js', 'src/bad_regex.js', 'outside/leak.secret'],
        workspace_path: ws28,
        bypass_model_gate: true
      });
      const dirtyJson28 = JSON.parse(dirtyVerify28.content[0].text);
      assert.strictEqual(dirtyJson28.compliant, false, 'Dirty verify_action must fail');
      const hitTypes28 = new Set((dirtyJson28.policyViolations || []).map(v => v.type));
      for (const expectedType of ['ascii_only', 'regex_absent', 'mirror_parity', 'command_forbid', 'file_scope']) {
        assert.ok(hitTypes28.has(expectedType), `Expected violation for predicate type '${expectedType}', got: ${JSON.stringify(dirtyJson28.policyViolations)}`);
      }

      // Remove predicates cleanly via facade & legacy predicate_only revoke
      const remFacade28 = JSON.parse(srv28.handleToolCall('governance_rules', {
        action: 'remove_predicate',
        predicate_id: 'pred-cmd-28'
      }).content[0].text);
      assert.strictEqual(remFacade28.removedCount, 1, 'remove_predicate facade must remove pred-cmd-28');

      for (const pid of ['pred-ascii-28', 'pred-regex-28', 'pred-mirror-28', 'pred-scope-28']) {
        const remLegacy28 = JSON.parse(srv28.handleToolCall('governance_revoke_rule', {
          family_id: 'policy-fam-28',
          predicate_id: pid,
          predicate_only: true
        }).content[0].text);
        assert.strictEqual(remLegacy28.revokedCount, 1, `predicate_only revoke must remove ${pid}`);
      }

      const afterRevoke28 = JSON.parse(srv28.handleToolCall('governance_audit', {
        action: 'verify_action',
        candidate_action: 'rm -rf ./tmp_build',
        file_paths: ['src/bad_ascii.js', 'src/bad_regex.js', 'outside/leak.secret'],
        workspace_path: ws28,
        bypass_model_gate: true
      }).content[0].text);
      assert.strictEqual(afterRevoke28.compliant, true, 'verify_action must pass once all 5 predicates are removed');
      assert.strictEqual(afterRevoke28.policyPredicatesChecked, 0);

      // (a) resolveGovernanceProfile rejects invalid or missing --profile values (DEF-716a3755)
      assert.throws(() => srv28.resolveGovernanceProfile(['--profile=bogus'], {}), /Invalid governance profile/);
      assert.throws(() => srv28.resolveGovernanceProfile(['--profile'], {}), /Missing value for --profile/);
      assert.throws(() => srv28.resolveGovernanceProfile([], { AGY_GOVERNANCE_PROFILE: 'bogus' }), /Invalid governance profile/);

      // (c) severity:'warn' predicate preserves compliant:true while populating policyWarnings (DEF-e22a7e3e)
      const warnCommit28 = srv28.handleToolCall('governance_rules', {
        action: 'commit',
        family_id: 'policy-fam-28',
        scope: 'global',
        rule_text: 'Warn on direct npm audit invocations',
        tag: 'warn-cmd-28',
        predicate_only: true,
        bypass_model_gate: true,
        predicate: {
          id: 'pred-warn-28',
          type: 'command_forbid',
          scope: 'global',
          severity: 'warn',
          pattern: 'npm\\s+audit'
        }
      });
      assert.strictEqual(Boolean(warnCommit28 && warnCommit28.isError), false, 'Warn predicate commit must succeed');
      const warnVerify28 = JSON.parse(srv28.handleToolCall('governance_audit', {
        action: 'verify_action',
        candidate_action: 'npm audit',
        file_paths: ['src/clean.js'],
        workspace_path: ws28,
        bypass_model_gate: true
      }).content[0].text);
      assert.strictEqual(warnVerify28.compliant, true, 'Warn-only predicate violation must preserve compliant:true');
      assert.strictEqual(warnVerify28.policyViolations.length, 0, 'Warn-only predicate must not populate blocking policyViolations');
      assert.strictEqual(warnVerify28.policyWarnings.length, 1, 'Warn-only predicate must populate policyWarnings');
      assert.strictEqual(warnVerify28.policyWarnings[0].predicateId, 'pred-warn-28');
      assert.strictEqual(warnVerify28.policyWarnings[0].severity, 'warn');
      assert.ok(warnVerify28.recommendations.some(r => r.includes('pred-warn-28')), 'Recommendations must include warn predicate advisory');

      // (b) remove_predicate requires predicate_id or tag, and facade predicate actions surface store errors cleanly (DEF-716a3755)
      const missingIdRes28 = srv28.handleToolCall('governance_rules', { action: 'remove_predicate' });
      assert.strictEqual(Boolean(missingIdRes28 && missingIdRes28.isError), true, 'remove_predicate without predicate_id/tag must return isError:true');

      fs.writeFileSync(path.join(govSandbox28, 'policy_predicates.json'), '{malformed_json', 'utf8');
      const malformedList28 = srv28.handleToolCall('governance_rules', {
        action: 'list_predicates',
        workspace_path: ws28
      });
      assert.strictEqual(Boolean(malformedList28 && malformedList28.isError), true, 'list_predicates on malformed store must return isError:true');
      const malformedRemove28 = srv28.handleToolCall('governance_rules', {
        action: 'remove_predicate',
        predicate_id: 'pred-warn-28'
      });
      assert.strictEqual(Boolean(malformedRemove28 && malformedRemove28.isError), true, 'remove_predicate on malformed store must return isError:true');
    } finally {
      if (prevTestGovRoot28 === undefined) delete process.env.TEST_GOV_ROOT;
      else process.env.TEST_GOV_ROOT = prevTestGovRoot28;
      engine.invalidateAllCaches();
      try { fs.rmSync(govSandbox28, { recursive: true, force: true }); } catch (cleanErr28a) { void cleanErr28a; }
      try { fs.rmSync(ws28, { recursive: true, force: true }); } catch (cleanErr28b) { void cleanErr28b; }
    }
  });

  // Test 29: RFC-004 Hardening (P1-03 STALE_MCP reset, P1-04 drive-root barrier, P2-01 SEO schema regex, P2-03 CLI Hydrogen banners)
  testsTotal++;
  process.stdout.write(`  [Test ${testsTotal}] RFC-004 Hardening (P1-03 reload clear, P1-04 drive-root barrier, P2-01 SEO schema, P2-03 CLI banners)... `);
  const sandbox29 = fs.mkdtempSync(path.join(os.tmpdir(), 'gov-test29-'));
  const pipe29 = process.platform === 'win32'
    ? `\\\\.\\pipe\\antigravity-gov-t29-${process.pid}-${Date.now()}`
    : path.join(sandbox29, 'antigravity-gov-t29.sock');
  let child29 = null;
  const prevTestGovRoot29 = process.env.TEST_GOV_ROOT;
  try {
    // (a) P1-03: STALE_MCP clears after tools/list reconciliation (schema drift) AND on subsequent call after code-only reload
    const srvDir29 = path.join(sandbox29, 'srv');
    const ws29 = path.join(sandbox29, 'ws29');
    const govRoot29 = path.join(sandbox29, 'gov_root');
    fs.mkdirSync(srvDir29, { recursive: true });
    fs.mkdirSync(ws29, { recursive: true });
    fs.mkdirSync(govRoot29, { recursive: true });
    const srvFile29 = path.join(srvDir29, 'server.js');
    const engFile29 = path.join(srvDir29, 'governance-engine.js');
    fs.copyFileSync(path.join(__dirname, 'server.js'), srvFile29);
    fs.copyFileSync(path.join(__dirname, 'governance-engine.js'), engFile29);

    child29 = cp.spawn(process.execPath, [srvFile29], {
      env: { ...process.env, TEST_GOV_ROOT: govRoot29, GOVERNANCE_GUARD_IPC_PIPE: pipe29 },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });
    const msgs29 = [];
    let buf29 = '';
    const wait29 = (pred, label) => new Promise((resolve, reject) => {
      const hit = msgs29.find(pred);
      if (hit) return resolve(hit);
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), 5000);
      const onData = (chunk) => {
        buf29 += chunk.toString('utf8');
        let nlIdx;
        while ((nlIdx = buf29.indexOf('\n')) !== -1) {
          const ln = buf29.slice(0, nlIdx).trim();
          buf29 = buf29.slice(nlIdx + 1);
          if (!ln || ln[0] !== '{') continue;
          try {
            const parsed = JSON.parse(ln);
            msgs29.push(parsed);
            if (pred(parsed)) {
              clearTimeout(timer);
              child29.stdout.off('data', onData);
              resolve(parsed);
              return;
            }
          } catch (pErr29) { void pErr29; }
        }
      };
      child29.stdout.on('data', onData);
    });

    child29.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    await wait29(m => m.id === 1, 't29 initialize');
    child29.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    await wait29(m => m.id === 2, 't29 tools/list');

    // Schema drift + tools/list reconciliation
    const origSrv29 = fs.readFileSync(srvFile29, 'utf8');
    fs.writeFileSync(srvFile29, origSrv29.replace("description: 'Inspects workspace family registration", "description: '[T29_DRIFT] Inspects workspace family registration"), 'utf8');
    const t1Sec29 = (Date.now() + 4000) / 1000;
    fs.utimesSync(srvFile29, t1Sec29, t1Sec29);
    child29.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'governance_inspect_workspace', arguments: { workspace_path: ws29 } } }) + '\n');
    await wait29(m => m.method === 'notifications/tools/list_changed', 't29 tools/list_changed');
    const driftPayload29 = JSON.parse((await wait29(m => m.id === 3, 't29 drift call')).result.content[0].text);
    assert.strictEqual(driftPayload29.staleMcp, true, 'Schema drift call must report staleMcp:true');

    child29.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} }) + '\n');
    await wait29(m => m.id === 4, 't29 tools/list reconcile');
    child29.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'governance_inspect_workspace', arguments: { workspace_path: ws29 } } }) + '\n');
    const clearedSchemaPayload29 = JSON.parse((await wait29(m => m.id === 5, 't29 post-reconcile inspect')).result.content[0].text);
    assert.strictEqual(Boolean(clearedSchemaPayload29.staleMcp), false, 'STALE_MCP must clear after tools/list reconciliation');

    // Code-only hot-reload: one-shot staleMcp:true, cleared on subsequent call
    fs.writeFileSync(engFile29, fs.readFileSync(engFile29, 'utf8') + '\n// code-only hot-reload t29\n', 'utf8');
    const t2Sec29 = (Date.now() + 8000) / 1000;
    fs.utimesSync(engFile29, t2Sec29, t2Sec29);
    child29.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'governance_inspect_workspace', arguments: { workspace_path: ws29 } } }) + '\n');
    const codeOnlyFirst29 = JSON.parse((await wait29(m => m.id === 6, 't29 code-only first call')).result.content[0].text);
    assert.strictEqual(codeOnlyFirst29.staleMcp, true, 'Immediate code-only reload call must report one-shot staleMcp:true');
    child29.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'governance_inspect_workspace', arguments: { workspace_path: ws29 } } }) + '\n');
    const codeOnlySecond29 = JSON.parse((await wait29(m => m.id === 7, 't29 code-only second call')).result.content[0].text);
    assert.strictEqual(Boolean(codeOnlySecond29.staleMcp), false, 'Subsequent call after code-only hot-reload must clear staleMcp');

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('t29 daemon failed to exit on EOF')), 3000);
      child29.once('exit', () => { clearTimeout(timer); resolve(); });
      child29.stdin.end();
    });

    // (b) P1-04: Drive-root protection barrier blocks recursive/force root deletion, allows subdirectories
    process.env.TEST_GOV_ROOT = govRoot29;
    engine.invalidateAllCaches();
    const blockWinRoot29 = engine.verifyActionCompliance('Remove-Item -Recurse -Force C:\\', [], { workspacePath: ws29, bypassModelGate: true });
    assert.strictEqual(blockWinRoot29.compliant, false, 'Remove-Item -Recurse -Force C:\\ must be blocked');
    assert.ok(blockWinRoot29.violations.some(v => v.includes('BLOCKED_BY_DRIVE_ROOT_PROTECTION_BARRIER')), `Expected BLOCKED_BY_DRIVE_ROOT_PROTECTION_BARRIER for C:\\, got: ${JSON.stringify(blockWinRoot29.violations)}`);
    const blockPosixRoot29 = engine.verifyActionCompliance('rm -rf /', [], { workspacePath: ws29, bypassModelGate: true });
    assert.strictEqual(blockPosixRoot29.compliant, false, 'rm -rf / must be blocked');
    assert.ok(blockPosixRoot29.violations.some(v => v.includes('BLOCKED_BY_DRIVE_ROOT_PROTECTION_BARRIER')), `Expected BLOCKED_BY_DRIVE_ROOT_PROTECTION_BARRIER for /, got: ${JSON.stringify(blockPosixRoot29.violations)}`);
    const allowSubPosix29 = engine.verifyActionCompliance('rm -rf ./dist_tmp', [], { workspacePath: ws29, bypassModelGate: true });
    assert.ok(!allowSubPosix29.violations.some(v => v.includes('BLOCKED_BY_DRIVE_ROOT_PROTECTION_BARRIER')), 'Subdirectory rm -rf ./dist_tmp must not trigger drive-root barrier');
    const allowSubWin29 = engine.verifyActionCompliance('Remove-Item -Recurse -Force C:\\temp\\build_out', [], { workspacePath: ws29, bypassModelGate: true });
    assert.ok(!allowSubWin29.violations.some(v => v.includes('BLOCKED_BY_DRIVE_ROOT_PROTECTION_BARRIER')), 'Subdirectory C:\\temp\\build_out must not trigger drive-root barrier');

    // (c) P2-01: JSON schema validation rule in agentic-platform must not classify as SEO or trigger Misrouted Directive Sentinel
    engine.createFamily('agentic-platform', { name: 'Agentic Engineering Platform', mode: 'machine' });
    const proposeRes29 = engine.validateRule('Strictly validate JSON schema before writing files', 'agentic-platform', 'DURING');
    assert.notStrictEqual(proposeRes29.domain, 'SEO', `Expected non-SEO domain for JSON schema rule, got: ${JSON.stringify(proposeRes29)}`);
    const warningsText29 = JSON.stringify(proposeRes29.warnings || []) + JSON.stringify(proposeRes29.misroutedWarning || '');
    assert.ok(!warningsText29.includes('Misrouted Directive Sentinel'), `JSON schema rule must not trigger Misrouted Directive Sentinel, got: ${warningsText29}`);

    // (d) P2-03: cli.js contains zero stale Stage 2 Hydrogen routing banners
    const cliSrc29 = fs.readFileSync(path.join(__dirname, 'cli.js'), 'utf8');
    assert.ok(!/Hydrogen\s*\(High\/XHigh\)/i.test(cliSrc29), 'cli.js must not contain stale Hydrogen (High/XHigh) routing banner');
    assert.ok(!/Neon High\s*\+\s*Hydrogen High/i.test(cliSrc29), 'cli.js must not contain stale Neon High + Hydrogen High banner');

    testsPassed++;
    console.log('PASSED [OK]');
  } catch (err) {
    console.log('FAILED [FAIL]');
    console.error(`    Error: ${err.message}`);
    failures.push({ name: 'RFC-004 Hardening (Test 29)', error: err.message });
  } finally {
    if (prevTestGovRoot29 === undefined) delete process.env.TEST_GOV_ROOT;
    else process.env.TEST_GOV_ROOT = prevTestGovRoot29;
    engine.invalidateAllCaches();
    if (child29 && child29.exitCode === null) {
      try { child29.kill('SIGKILL'); } catch (kErr29) { void kErr29; }
    }
    if (fs.existsSync(sandbox29)) {
      try { fs.rmSync(sandbox29, { recursive: true, force: true }); } catch (rmErr29) { void rmErr29; }
    }
  }

  // Test 30: Adversarial Path Containment & Symlink Negative Controls (Step 7)
  testsTotal++;
  process.stdout.write('  [Test 30] Canonical Path Containment & Traversal Blocks... ');
  const sandbox30 = fs.mkdtempSync(path.join(os.tmpdir(), 'gov_t30_'));
  const prevTestGovRoot30 = process.env.TEST_GOV_ROOT;
  try {
    const govRoot30 = path.join(sandbox30, 'gov');
    const ws30 = path.join(sandbox30, 'ws');
    const outside30 = path.join(sandbox30, 'outside.txt');
    const outsideDir30 = path.join(sandbox30, 'outside_dir');
    fs.mkdirSync(govRoot30, { recursive: true });
    fs.mkdirSync(ws30, { recursive: true });
    fs.mkdirSync(outsideDir30, { recursive: true });
    fs.writeFileSync(outside30, 'keep-safe', 'utf8');

    process.env.TEST_GOV_ROOT = govRoot30;
    engine.invalidateAllCaches();
    engine.createFamily('sec-fam-a', { name: 'Sec Fam A', mode: 'machine' });
    engine.createFamily('sec-fam-b', { name: 'Sec Fam B', mode: 'machine' });

    // (a) targetFile traversal & absolute paths blocked on enrol/init/switch
    assert.throws(() => engine.enrolWorkspace(ws30, 'sec-fam-a', '../../outside.txt'), /PATH_TRAVERSAL_BLOCKED/);
    assert.throws(() => engine.enrolWorkspace(ws30, 'sec-fam-a', outside30), /PATH_TRAVERSAL_BLOCKED/);
    assert.throws(() => engine.initWorkspace(path.join(sandbox30, 'ws_new'), 'sec-fam-a', '../../outside.txt'), /PATH_TRAVERSAL_BLOCKED/);
    assert.throws(() => engine.initWorkspace(path.join(sandbox30, 'ws_new2'), 'sec-fam-a', outside30), /PATH_TRAVERSAL_BLOCKED/);
    engine.enrolWorkspace(ws30, 'sec-fam-a', 'AGENTS.md');
    assert.throws(() => engine.switchWorkspaceFamily(ws30, 'sec-fam-b', '../../outside.txt'), /PATH_TRAVERSAL_BLOCKED/);
    assert.throws(() => engine.switchWorkspaceFamily(ws30, 'sec-fam-b', outside30), /PATH_TRAVERSAL_BLOCKED/);

    // (b) rollback rejects traversal snapshotId and out-of-workspace manifest.originalPath
    assert.throws(() => engine.rollback('backup_../../../outside'), /PATH_TRAVERSAL_BLOCKED/);
    const evilSnapId30 = 'backup_2027-01-01_evil30';
    const evilSnapDir30 = path.join(govRoot30, 'backups', evilSnapId30);
    fs.mkdirSync(evilSnapDir30, { recursive: true });
    fs.writeFileSync(path.join(evilSnapDir30, 'AGENTS.md'), 'overwritten', 'utf8');
    fs.writeFileSync(path.join(evilSnapDir30, 'manifest.json'), JSON.stringify({
      snapshotId: evilSnapId30,
      workspacePath: ws30,
      files: [{ fileName: 'AGENTS.md', originalPath: outside30, sha256: '00' }]
    }), 'utf8');
    assert.throws(() => engine.rollback(evilSnapId30), /PATH_TRAVERSAL_BLOCKED/);
    assert.strictEqual(fs.readFileSync(outside30, 'utf8'), 'keep-safe', 'Blocked rollback must not overwrite outside file');

    // (c) deleteFamily rejects traversal familyId
    assert.throws(() => engine.deleteFamily('../outside_dir'), /PATH_TRAVERSAL_BLOCKED/);
    assert.throws(() => engine.deleteFamily('..\\outside_dir'), /PATH_TRAVERSAL_BLOCKED/);
    assert.strictEqual(fs.existsSync(outsideDir30), true, 'Blocked deleteFamily must not remove outside dir');

    // (d) Symlink escape targetFile inside workspace blocked (if OS permits symlinks)
    const linkTarget30 = path.join(ws30, 'symlink_escape.md');
    let symOk30 = false;
    try {
      fs.symlinkSync(outside30, linkTarget30);
      symOk30 = true;
    } catch (symErr30) {
      void symErr30;
      symOk30 = false;
    }
    if (symOk30) {
      assert.throws(() => engine.switchWorkspaceFamily(ws30, 'sec-fam-b', 'symlink_escape.md'), /PATH_TRAVERSAL_BLOCKED/);
    }

    // (e) Bundle governance-engine.js parity check (identical helper presence when bundle checkout includes it)
    const liveSrc30 = fs.readFileSync(path.join(__dirname, 'governance-engine.js'), 'utf8');
    const bundleEnginePath30 = path.join(__dirname, '..', '..', 'bundle', 'governance-engine.js');
    const bundleSrc30 = fs.existsSync(bundleEnginePath30) ? fs.readFileSync(bundleEnginePath30, 'utf8') : null;
    for (const sym30 of ['assertSafeWorkspaceTargetFile', 'assertSafeBackupSnapshotId', 'assertSafeFamilyIdDir', 'isPathStrictlyInsideRoot']) {
      assert.ok(liveSrc30.includes(`function ${sym30}`), `Live engine missing ${sym30}`);
      if (bundleSrc30 !== null) {
        assert.ok(bundleSrc30.includes(`function ${sym30}`), `Bundle engine missing ${sym30}`);
      }
    }

    // (f) Cross-volume simulated symlink enrolment (<ws>/AGENTS.md -> <govRoot>/families/sec-fam-a/rules.anir)
    const wsCross30 = path.join(sandbox30, 'ws_cross');
    const crossAgents30 = path.join(wsCross30, 'AGENTS.md');
    const famARules30 = path.join(govRoot30, 'families', 'sec-fam-a', 'rules.anir');
    const famBRules30 = path.join(govRoot30, 'families', 'sec-fam-b', 'rules.anir');
    const famABefore30 = fs.readFileSync(famARules30, 'utf8');
    const famBBefore30 = fs.readFileSync(famBRules30, 'utf8');
    fs.mkdirSync(wsCross30, { recursive: true });
    let crossSymOk30 = false;
    try {
      fs.symlinkSync(famARules30, crossAgents30, process.platform === 'win32' ? 'file' : undefined);
      crossSymOk30 = true;
    } catch (crossSymErr30) {
      void crossSymErr30;
      crossSymOk30 = false;
    }
    if (crossSymOk30) {
      const enrolCross30 = engine.enrolWorkspace(wsCross30, 'sec-fam-a', 'AGENTS.md');
      assert.strictEqual(fs.readFileSync(famARules30, 'utf8'), famABefore30, 'enrolWorkspace must preserve fam-a vault master');
      try { fs.unlinkSync(crossAgents30); } catch (unlinkErr30) { void unlinkErr30; }
      fs.symlinkSync(famARules30, crossAgents30, process.platform === 'win32' ? 'file' : undefined);
      const switchCross30 = engine.switchWorkspaceFamily(wsCross30, 'sec-fam-b', 'AGENTS.md');
      assert.strictEqual(switchCross30.success, true, 'switchWorkspaceFamily must succeed on family symlink');
      assert.strictEqual(fs.readFileSync(famARules30, 'utf8'), famABefore30, 'switchWorkspaceFamily must preserve fam-a vault master');
      assert.strictEqual(fs.readFileSync(famBRules30, 'utf8'), famBBefore30, 'switchWorkspaceFamily must preserve fam-b vault master');
      try { fs.unlinkSync(crossAgents30); } catch (unlinkErr30) { void unlinkErr30; }
      fs.symlinkSync(famARules30, crossAgents30, process.platform === 'win32' ? 'file' : undefined);
      const healCross30 = engine.healWorkspaceLink(wsCross30, 'AGENTS.md');
      assert.strictEqual(healCross30.success, true, 'healWorkspaceLink must succeed on family symlink');
      assert.strictEqual(fs.readFileSync(famARules30, 'utf8'), famABefore30, 'healWorkspaceLink must preserve fam-a vault master');
      assert.strictEqual(fs.readFileSync(famBRules30, 'utf8'), famBBefore30, 'healWorkspaceLink must preserve fam-b vault master');
      try { fs.unlinkSync(crossAgents30); } catch (unlinkErr30) { void unlinkErr30; }
      fs.symlinkSync(famBRules30, crossAgents30, process.platform === 'win32' ? 'file' : undefined);
      const rbSnapId30 = switchCross30.backupSnapshotId || enrolCross30.backupSnapshotId;
      assert.ok(rbSnapId30, 'Expected backup snapshot id for cross-volume rollback');
      const rbCross30 = engine.rollback(rbSnapId30);
      assert.strictEqual(rbCross30.success, true, 'rollback must succeed on family symlink');
      assert.strictEqual(fs.readFileSync(famARules30, 'utf8'), famABefore30, 'rollback must preserve fam-a vault master');
      assert.strictEqual(fs.readFileSync(famBRules30, 'utf8'), famBBefore30, 'rollback must preserve fam-b vault master');
    }

    // (g) Chained directory-alias (a/b/alias -> ../..) + dangling relative escape symlink (escape -> ../outside_new.md)
    const wsChain30 = path.join(sandbox30, 'ws_chain');
    const chainParent30 = path.join(wsChain30, 'a', 'b');
    const chainAlias30 = path.join(chainParent30, 'alias');
    const chainEscape30 = path.join(wsChain30, 'escape');
    const outsideNew30 = path.join(sandbox30, 'outside_new.md');
    fs.mkdirSync(chainParent30, { recursive: true });
    let chainSymOk30 = false;
    try {
      fs.symlinkSync(path.join('..', '..'), chainAlias30, process.platform === 'win32' ? 'dir' : undefined);
      fs.symlinkSync(path.join('..', 'outside_new.md'), chainEscape30, process.platform === 'win32' ? 'file' : undefined);
      chainSymOk30 = true;
    } catch (chainSymErr30) {
      void chainSymErr30;
      chainSymOk30 = false;
    }
    if (chainSymOk30) {
      assert.throws(() => engine.initWorkspace(wsChain30, 'sec-fam-a', 'a/b/alias/escape'), /PATH_TRAVERSAL_BLOCKED/);
      assert.throws(() => engine.enrolWorkspace(wsChain30, 'sec-fam-a', 'a/b/alias/escape'), /PATH_TRAVERSAL_BLOCKED/);
      assert.throws(() => engine.healWorkspaceLink(wsChain30, 'a/b/alias/escape'), /PATH_TRAVERSAL_BLOCKED/);
      assert.strictEqual(fs.existsSync(outsideNew30), false, 'Chained dangling escape must not create outside_new.md');
    }

    // (h) Nested targetFile backup collision, canonical heal target, and rollback preservation
    const wsNested30 = path.join(sandbox30, 'ws_nested_target');
    const wsNestedDir30 = path.join(wsNested30, '.agent');
    const rootAgents30 = path.join(wsNested30, 'AGENTS.md');
    const nestedAgents30 = path.join(wsNestedDir30, 'AGENTS.md');
    fs.mkdirSync(wsNestedDir30, { recursive: true });
    fs.writeFileSync(rootAgents30, 'root-keep', 'utf8');
    fs.writeFileSync(nestedAgents30, 'nested-keep', 'utf8');
    const enrolNested30 = engine.enrolWorkspace(wsNested30, 'sec-fam-a', '.agent/AGENTS.md');
    assert.strictEqual(enrolNested30.success, true, 'Enrolling nested .agent/AGENTS.md must succeed');
    assert.strictEqual(fs.readFileSync(rootAgents30, 'utf8'), 'root-keep', 'Enrolling nested targetFile must preserve root AGENTS.md');
    try { fs.rmSync(nestedAgents30, { force: true }); } catch (rmNestedErr30) { void rmNestedErr30; }
    fs.writeFileSync(nestedAgents30, 'nested-keep', 'utf8');
    const healNested30 = engine.healWorkspaceLink(wsNested30);
    assert.strictEqual(healNested30.success, true, 'healWorkspaceLink must resolve enrolled nested targetFile');
    assert.strictEqual(healNested30.healed, true, 'healWorkspaceLink must heal drifted nested targetFile');
    assert.strictEqual(fs.readFileSync(rootAgents30, 'utf8'), 'root-keep', 'healWorkspaceLink must preserve root AGENTS.md');
    const rbNested30 = engine.rollback(healNested30.backupSnapshotId);
    assert.strictEqual(rbNested30.success, true, 'rollback of nested targetFile backup must succeed');
    assert.strictEqual(fs.existsSync(rootAgents30), true, 'rollback must keep root AGENTS.md');
    assert.strictEqual(fs.existsSync(nestedAgents30), true, 'rollback must not delete pre-existing nested .agent/AGENTS.md');
    assert.strictEqual(fs.readFileSync(rootAgents30, 'utf8'), 'root-keep', 'rollback must restore root AGENTS.md intact');
    assert.strictEqual(fs.readFileSync(nestedAgents30, 'utf8'), 'nested-keep', 'rollback must restore nested .agent/AGENTS.md intact');

    // (i) Case-insensitive VCS segment rejection (.SVN / .GIT)
    const wsVcsCase30 = path.join(sandbox30, 'ws_vcs_case');
    fs.mkdirSync(wsVcsCase30, { recursive: true });
    for (const badVcsTarget of ['.SVN/AGENTS.md', '.GIT/hooks/pre-commit']) {
      assert.throws(() => engine.initWorkspace(wsVcsCase30, 'sec-fam-a', badVcsTarget), /PATH_TRAVERSAL_BLOCKED/);
      assert.throws(() => engine.enrolWorkspace(wsVcsCase30, 'sec-fam-a', badVcsTarget), /PATH_TRAVERSAL_BLOCKED/);
      assert.throws(() => engine.healWorkspaceLink(wsVcsCase30, badVcsTarget), /PATH_TRAVERSAL_BLOCKED/);
    }

    testsPassed++;
    console.log('PASSED [OK]');
  } catch (err) {
    console.log('FAILED [FAIL]');
    console.error(`    Error: ${err.message}`);
    failures.push({ name: 'Canonical Path Containment (Test 30)', error: err.message });
  } finally {
    if (prevTestGovRoot30 === undefined) delete process.env.TEST_GOV_ROOT;
    else process.env.TEST_GOV_ROOT = prevTestGovRoot30;
    engine.invalidateAllCaches();
    if (fs.existsSync(sandbox30)) {
      try { fs.rmSync(sandbox30, { recursive: true, force: true }); } catch (rmErr30) { void rmErr30; }
    }
  }

  console.log('\n================================================================');
  console.log(`VERIFICATION SUMMARY: ${testsPassed} / ${testsTotal} PASSED`);
  if (failures.length > 0) {
    console.log(`\u274C ${failures.length} FAILURE(S) ENCOUNTERED:`);
    failures.forEach(f => console.log(`  \u2022 ${f.name}: ${f.error}`));
    process.exit(1);
  } else {
    console.log(`\u{1F389} ALL ${testsTotal} SUBSYSTEMS LEGE ARTIS VERIFIED WITH ZERO ERRORS!`);
    console.log('================================================================\n');
    process.exit(0);
  }
})();
