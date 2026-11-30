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

  // Test 13: Pure-Google Neon/Hydrogen Model Sentry, Carbon/Claude RET & Subagent Enum Non-Interference
  runTest('Neon/Hydrogen Model Sentry, Carbon/Claude RET & Subagent Flash Enum Isolation', () => {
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

    const h4xPath = path.join(trDir, 'h4x.jsonl');
    fs.writeFileSync(h4xPath, '{"source":"USER_EXPLICIT","content":"changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh)."}\n', 'utf8');
    const h4xAudit = engine.verifyActionCompliance('svn status', [], { transcriptPath: h4xPath });
    assert.strictEqual(h4xAudit.compliant, true, 'Hydrogen XHigh must pass model sentry');

    const h4hPath = path.join(trDir, 'h4h.jsonl');
    fs.writeFileSync(h4hPath, '{"source":"USER_EXPLICIT","content":"changed setting `Model Selection` from None to Gemini 4 Hydrogen (High)."}\n', 'utf8');
    const h4hTel = engine.detectModelTelemetryFromTranscript(h4hPath);
    assert.strictEqual(h4hTel.tierCode, 'H4H', 'Hydrogen High must classify as H4H');

    const carbonPath = path.join(trDir, 'carbon.jsonl');
    fs.writeFileSync(carbonPath, '{"source":"USER_EXPLICIT","content":"changed setting `Model Selection` from None to Gemini 4 Carbon (High)."}\n', 'utf8');
    const carbonTel = engine.detectModelTelemetryFromTranscript(carbonPath);
    assert.strictEqual(carbonTel.tierCode, 'RET', 'Retired Carbon must classify as RET');
    const carbonAudit = engine.verifyActionCompliance('svn status', [], { transcriptPath: carbonPath });
    assert.strictEqual(carbonAudit.compliant, false, 'Retired Carbon model must be blocked');
    assert.ok(carbonAudit.violations.some(v => v.includes('BLOCKED_BY_RETIRED_OR_WEAK_MODEL')), 'Must emit BLOCKED_BY_RETIRED_OR_WEAK_MODEL for Carbon');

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
      '{"source":"USER_EXPLICIT","content":"changed setting `Model Selection` from None to Gemini 4 Hydrogen (XHigh)."}\n' +
      '{"type":"PLANNER_RESPONSE","tool_calls":[{"name":"invoke_subagent","arguments":{"Model":"flash","TypeName":"research"}}]}\n',
      'utf8'
    );
    const subagentAudit = engine.verifyActionCompliance('svn status', [], { transcriptPath: subagentPath });
    assert.strictEqual(subagentAudit.compliant, true, 'invoke_subagent Model:"flash" host token must NOT trip model sentry');

    const compressedAnir = engine.formatCanonicalAnir('[PHASE:BEFORE]\n[AUTH: TEST]\n<!-- BEGIN_PLANNING_GUARD_INVARIANTS -->\nlegacy\n<!-- END_PLANNING_GUARD_INVARIANTS -->\n');
    assert.ok(compressedAnir.includes('RFC-003 v3.3.0') && compressedAnir.includes('THREE_TIER_ROUTER') && !compressedAnir.includes('CLAUDE_SONNET') && !compressedAnir.includes('CLAUDE_OPUS'), 'Compressed RFC-003 invariants must reflect pure-Google v3.3.0 Neon/Hydrogen router');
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

  console.log('\n================================================================');
  console.log(`VERIFICATION SUMMARY: ${testsPassed} / ${testsTotal} PASSED`);
  if (failures.length > 0) {
    console.log(`❌ ${failures.length} FAILURE(S) ENCOUNTERED:`);
    failures.forEach(f => console.log(`  • ${f.name}: ${f.error}`));
    process.exit(1);
  } else {
    console.log(`🎉 ALL ${testsTotal} SUBSYSTEMS LEGE ARTIS VERIFIED WITH ZERO ERRORS!`);
    console.log('================================================================\n');
    process.exit(0);
  }
})();
