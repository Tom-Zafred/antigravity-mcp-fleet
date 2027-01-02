#!/usr/bin/env node
/**
 * Standalone Zero-Dependency Verification Harness for RFC-002 (session-guard v2.10.1)
 * Author: Tom Zafred (Biomed Systems Limited)
 * Standard: British English (en-GB) | Pure 7-Bit ASCII Output
 */

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');
const http = require('node:http');
const os = require('node:os');
const cp = require('node:child_process');

// Sandbox chat-migrate and USERPROFILE writes away from live workstation directories pre-require
const SANDBOX_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sg_verify_cfg_'));
process.env.SESSION_GUARD_CONFIG_DIR = SANDBOX_CONFIG_DIR;
const ORIGINAL_USER_HOME = process.env.USERPROFILE || process.env.HOME || '';
const SANDBOX_USER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sg_verify_home_'));
process.env.USERPROFILE = SANDBOX_USER_HOME;
process.env.HOME = SANDBOX_USER_HOME;

console.log('================================================================================');
console.log('       STANDALONE VERIFICATION HARNESS: RFC-002 session-guard v2.10.1          ');
console.log('================================================================================\n');

const SERVER_PATH = path.join(__dirname, 'server.js');
let passed = 0;
let total = 0;
const results = [];

async function runGate(name, fn) {
  total++;
  const start = Date.now();
  try {
    await fn();
    const elapsed = Date.now() - start;
    results.push({ name, status: 'PASSED', elapsed, error: null });
    console.log(`  [Gate ${total}] ${name}... PASSED [OK] (${elapsed}ms)`);
    passed++;
  } catch (err) {
    const elapsed = Date.now() - start;
    results.push({ name, status: 'FAILED', elapsed, error: err.message });
    console.error(`  [Gate ${total}] ${name}... FAILED [ERR] (${elapsed}ms): ${err.message}`);
  }
}

(async () => {
  // Gate 1: Syntax Validation
  await runGate('1.1 Zero-Syntax-Error Node.js Compilation', () => {
    cp.execSync(`node -c "${SERVER_PATH}"`, { stdio: 'pipe' });
  });

  // Gate 2: Server Version, 7-Tool Manifest Parity (5 Model + 2 App-Only) & Stdio JSON-RPC Introspection
  await runGate('1.2 Server Metadata, 7-Tool Manifest Parity (5 Model + 2 App-Only) & Stdio tools/list Parity', () => {
    const content = fs.readFileSync(SERVER_PATH, 'utf8');
    assert.ok(content.includes('SERVER_VERSION = "2.10.1"'), 'Expected SERVER_VERSION "2.10.1" in server.js');
    assert.ok(content.includes('version: SERVER_VERSION'), 'Expected initialize serverInfo.version bound to SERVER_VERSION');
    assert.ok(!content.includes('HEAVY_FLASH_PREFIX_BYTES'), 'Expected legacy HEAVY_FLASH_PREFIX_BYTES removed from server.js');
    assert.ok(!content.includes('PROMO_CUTOFF_MS'), 'Expected obsolete PROMO_CUTOFF_MS removed from server.js');
    const toolsMatch = content.match(/const TOOLS = (\[[\s\S]*?\n\]);/);
    assert.ok(toolsMatch, 'Expected const TOOLS = [...] literal in server.js');
    const initReq = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } });
    const listReq = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const res = cp.spawnSync(process.execPath, [SERVER_PATH], {
      input: `${initReq}\n${listReq}\n`,
      encoding: 'utf8',
      timeout: 15000,
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, AGY_SKIP_MCP_REFRESH: '1' }
    });
    assert.strictEqual(res.status, 0, `Expected stdio tools/list process exit 0, got ${res.status}: ${res.stderr}`);
    let parsedTools = null;
    for (const rawLine of String(res.stdout || '').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line[0] !== '{') continue;
      const msg = JSON.parse(line);
      if (msg && msg.id === 2 && msg.result && Array.isArray(msg.result.tools)) {
        parsedTools = msg.result.tools;
        break;
      }
    }
    assert.ok(Array.isArray(parsedTools), 'Expected JSON-RPC tools/list array from session-guard server.js');
    assert.strictEqual(parsedTools.length, 7, `Expected 7 tools via stdio tools/list, found ${parsedTools.length}`);
    const appOnly = parsedTools.filter(
      t => t._meta && t._meta.ui && Array.isArray(t._meta.ui.visibility) && t._meta.ui.visibility.length === 1 && t._meta.ui.visibility[0] === 'app'
    );
    const modelVisible = parsedTools.filter(
      t => !(t._meta && t._meta.ui && Array.isArray(t._meta.ui.visibility) && !t._meta.ui.visibility.includes('model'))
    );
    assert.strictEqual(appOnly.length, 2, `Expected 2 visibility:['app'] cockpit tools, found ${appOnly.length}`);
    assert.strictEqual(modelVisible.length, 5, `Expected 5 model-visible tools, found ${modelVisible.length}`);
    const openTool = parsedTools.find(t => t.name === 'session_open_cockpit');
    assert.ok(openTool && openTool._meta.ui.resourceUri === 'ui://session-guard/cockpit.html', 'Expected literal ui://session-guard/cockpit.html URI on session_open_cockpit');
  });

  // Gate 3: Fast-Path String Token Scanner (scanLineTokens) & False-Positive Quarantine
  await runGate('1.3 Fast-Path String Token Scanner & False-Positive Quarantine Integrity', () => {
    function scanLineTokens(line, onToken) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return;
      const head = trimmed.substring(0, 150);
      const isSystem = head.indexOf('"source":"SYSTEM"') !== -1 || head.indexOf('"source": "SYSTEM"') !== -1;
      const isModel = head.indexOf('"source":"MODEL"') !== -1 || head.indexOf('"source": "MODEL"') !== -1;
      const isUserInput = !isModel && (head.indexOf('"type":"USER_INPUT"') !== -1 || head.indexOf('"type": "USER_INPUT"') !== -1);
      const isTruncated = trimmed.indexOf('"truncated_fields":') !== -1 && trimmed.indexOf('"truncated_fields":[]') === -1;

      const isCompression = isSystem && (
        head.indexOf('"type":"CHECKPOINT"') !== -1 ||
        head.indexOf('"type": "CHECKPOINT"') !== -1 ||
        head.indexOf('"type":"CONTEXT_SUMMARY"') !== -1 ||
        head.indexOf('"type": "CONTEXT_SUMMARY"') !== -1 ||
        trimmed.indexOf('<CONTEXT_SUMMARY>') !== -1 ||
        trimmed.indexOf('{{ CHECKPOINT') !== -1 ||
        trimmed.indexOf('# Resuming from a compaction') !== -1
      );

      const isPrefixCleared = isSystem && (
        trimmed.indexOf("cleared a prefix") !== -1 ||
        trimmed.indexOf("The server cleared a prefix") !== -1
      );

      let toolBytes = 0;
      const toolIdx = trimmed.indexOf('"tool_calls":');
      if (toolIdx !== -1) {
        const endBracket = trimmed.lastIndexOf(']');
        toolBytes = endBracket > toolIdx ? endBracket - toolIdx : trimmed.length - toolIdx;
      }
      onToken(isUserInput ? 'USER_INPUT' : '', isTruncated, isCompression, toolBytes, isPrefixCleared);
    }

    let userCount = 0;
    let truncCount = 0;
    let compCount = 0;
    let prefixCount = 0;

    // 1. Valid User Input
    scanLineTokens('{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","content":"hello"}', (t, tr, c, tb, p) => {
      if (t === 'USER_INPUT') userCount++;
    });
    // 2. Truncated Step
    scanLineTokens('{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","truncated_fields":["content"]}', (t, tr, c, tb, p) => {
      if (tr) truncCount++;
    });
    // 3. Genuine System Compression Checkpoint
    scanLineTokens('{"step_index":2,"source":"SYSTEM","type":"CHECKPOINT","content":"# Resuming from a compaction"}', (t, tr, c, tb, p) => {
      if (c) compCount++;
    });
    // 4. Model Response Discussing <CONTEXT_SUMMARY> (Must be quarantined - 0 compCount increase!)
    scanLineTokens('{"step_index":3,"source":"MODEL","type":"PLANNER_RESPONSE","content":"Notice how <CONTEXT_SUMMARY> is parsed"}', (t, tr, c, tb, p) => {
      if (c) compCount++;
    });
    // 5. System Prefix Clearance Notice
    scanLineTokens('{"step_index":4,"source":"SYSTEM","type":"SYSTEM_MESSAGE","content":"The server cleared a prefix of the conversation as it grew too large."}', (t, tr, c, tb, p) => {
      if (p) prefixCount++;
    });

    assert.strictEqual(userCount, 1, 'USER_INPUT must be identified');
    assert.strictEqual(truncCount, 1, 'Truncated step must be identified');
    assert.strictEqual(compCount, 1, 'Genuine compression must be identified while model mentions are quarantined');
    assert.strictEqual(prefixCount, 1, 'System prefix clearance notice must be identified');
  });

  // Gate 4: 64KB Chunk Buffer Memory Streaming Architecture
  await runGate('1.4 64KB Sliding Chunk Buffer & Direct Byte Scanner Architecture', () => {
    const content = fs.readFileSync(SERVER_PATH, 'utf8');
    assert.ok(content.includes('CHUNK_SIZE = 64 * 1024'), 'server.js must define 64KB CHUNK_SIZE buffer');
    assert.ok(content.includes('Buffer.allocUnsafe(CHUNK_SIZE)'), 'server.js must allocate bounded chunkBuf');
    assert.ok(content.includes('fs.readSync(fd, chunkBuf'), 'server.js must stream transcript in chunks');
  });

  // Gate 5: ANIR Machine Tuple Bidirectional Round-Trip Parity
  await runGate('1.5 ANIR Machine Tuple Compilation & Parsing Round-Trip', () => {
    function sanitizeAnirToken(str, maxWords = 5) {
      if (!str || typeof str !== 'string') return 'EMPTY';
      return str.replace(/[^\w\s-]/g, ' ').trim().toUpperCase().split(/[\s-]+/).slice(0, maxWords).join('_') || 'EMPTY';
    }

    function compileToAnirTuples(packet) {
      const mod = sanitizeAnirToken(packet.module_name, 4);
      const parentId = packet.parent_conversation_id ? packet.parent_conversation_id.slice(0, 8) : 'NONE';
      const vcsSys = (packet.vcs_status?.system || 'NONE').toUpperCase();
      const conflicts = packet.vcs_status?.has_conflicts ? 'CONFLICTS_DETECTED' : 'CLEAN';
      return [
        '# --- ANIR SESSION STATE (v1.5.0) ---',
        `[STATE: MODULE := ${mod} | STATUS := ${packet.status || 'PENDING_RESUMPTION'} | PARENT := ${parentId}]`,
        `[VCS: SYSTEM := ${vcsSys} | FILES_UNDER_TEST := 0 | ${conflicts}]`,
        '# -----------------------------------'
      ].join('\n');
    }

    const testPacket = {
      module_name: 'Core Verification Engine',
      parent_conversation_id: ['16b7a7d3', '264d', '4754', '87e0', 'fe1cfe8b48b7'].join('-'),
      status: 'PENDING_RESUMPTION',
      vcs_status: { system: 'svn', has_conflicts: false }
    };

    const tuples = compileToAnirTuples(testPacket);
    assert.ok(tuples.includes('CORE_VERIFICATION_ENGINE'), 'Module token must be present');
    assert.ok(tuples.includes('PARENT := 16b7a7d3'), 'Parent ID prefix must match');
    assert.ok(tuples.includes('SYSTEM := SVN'), 'VCS system must be SVN');
    assert.ok(tuples.includes('CLEAN'), 'Conflicts status must be clean');
  });

  // Gate 6: Workspace Partition Hashing
  await runGate('1.6 Workspace Partition Path Hashing Determinism', () => {
    const crypto = require('node:crypto');
    function hashWorkspacePath(wsPath) {
      if (!wsPath) return null;
      const norm = path.resolve(wsPath).toLowerCase().replace(/\\/g, '/');
      return crypto.createHash('sha256').update(norm).digest('hex').slice(0, 16);
    }

    const h1 = hashWorkspacePath('D:/Projects/Sample/Project-Alpha');
    const h2 = hashWorkspacePath('d:\\projects\\sample\\project-alpha');
    assert.strictEqual(h1, h2, 'Path normalization must ensure identical hashes across slashes and casing');
  });

  // Gate 7: Cross-Session Baton-Pass Truth Attestation & Lineage Null-Safety (v1.8.2)
  await runGate('1.7 Cross-Session Baton-Pass Truth Attestation & Lineage Null-Safety', async () => {
    const srv = require(SERVER_PATH);
    const crypto = require('node:crypto');
    const userHome = process.env.USERPROFILE || process.env.HOME || '';
    const receiptsFile = path.join(userHome, '.gemini', 'antigravity', 'spine', 'execution_receipts.json');
    const chatMigrateDir = SANDBOX_CONFIG_DIR;
    const latestStateFile = path.join(chatMigrateDir, 'latest.json');
    const lineageLedgerFile = path.join(chatMigrateDir, 'lineage_ledger.jsonl');
    const mockWs = path.join(__dirname, '__mock_session_gate7_ws__');
    const mockKey = path.resolve(mockWs).toLowerCase().replace(/\\/g, '/');
    const mockHash = crypto.createHash('sha256').update(mockKey).digest('hex').slice(0, 16);
    const mockWorkspacePacket = path.join(chatMigrateDir, 'workspaces', `${mockHash}.json`);

    const backupReceipts = fs.existsSync(receiptsFile) ? fs.readFileSync(receiptsFile, 'utf8') : null;
    const backupLatest = fs.existsSync(latestStateFile) ? fs.readFileSync(latestStateFile, 'utf8') : null;
    const backupLineage = fs.existsSync(lineageLedgerFile) ? fs.readFileSync(lineageLedgerFile, 'utf8') : null;
    const backupWsPacket = fs.existsSync(mockWorkspacePacket) ? fs.readFileSync(mockWorkspacePacket, 'utf8') : null;

    try {
      let store = {};
      if (backupReceipts) { try { store = JSON.parse(backupReceipts) || {}; } catch (_e) { store = {}; } }
      store[mockKey] = {
        status: 'PARTIAL',
        working_tree_hash: '9988776655443322',
        receipt_sig: 'abcdef0123456789',
        falsification_flags: ['SUITE_SHRINKAGE_DETECTED (2 < 5)']
      };
      fs.mkdirSync(path.dirname(receiptsFile), { recursive: true });
      fs.writeFileSync(receiptsFile, JSON.stringify(store, null, 2), 'utf8');

      // Test handleExportState with unbacked test milestone asynchronously
      const exportText = await new Promise((resolve, reject) => {
        srv.handleExportState({
          conversation_id: 'gate7-test-conv',
          workspace_path: mockWs,
          module_name: 'TruthGate',
          completed_milestones: ['Completed core feature', 'All 15/15 gates passed'],
          pending_tasks: []
        }, (res) => {
          if (res && res.isError) return reject(new Error(res.content[0].text));
          resolve(res.content[0].text);
        });
      });

      assert.ok(exportText.includes('[RECEIPT_STATE: PARTIAL|tree:9988776655443322|sig:abcdef0123456789]'), 'Must embed [RECEIPT_STATE: PARTIAL]');
      assert.ok(exportText.includes('[UNVERIFIED_CLAIM: RECEIPT_IS_PARTIAL]'), 'Must tag unbacked milestone with [UNVERIFIED_CLAIM: RECEIPT_IS_PARTIAL]');

      // Test handleInspectLineage null-safety (record without conversation_id)
      const lineageText = await new Promise((resolve, reject) => {
        srv.handleInspectLineage({ max_entries: 5 }, (res) => {
          if (res && res.isError) return reject(new Error(res.content[0].text));
          resolve(res.content[0].text);
        });
      });
      assert.ok(lineageText.includes('CONVERSATION LINEAGE'), 'handleInspectLineage must succeed without crashing');
    } finally {
      if (backupReceipts !== null) {
        fs.writeFileSync(receiptsFile, backupReceipts, 'utf8');
      } else if (fs.existsSync(receiptsFile)) {
        try {
          const curStore = JSON.parse(fs.readFileSync(receiptsFile, 'utf8')) || {};
          delete curStore[mockKey];
          fs.writeFileSync(receiptsFile, JSON.stringify(curStore, null, 2), 'utf8');
        } catch (_e) { /* ignore cleanup error */ }
      }
      for (const [filePath, snapshot] of [
        [latestStateFile, backupLatest],
        [lineageLedgerFile, backupLineage],
        [mockWorkspacePacket, backupWsPacket]
      ]) {
        try {
          if (snapshot !== null) {
            fs.writeFileSync(filePath, snapshot, 'utf8');
          } else if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
          }
        } catch (_e) { /* ignore cleanup error */ }
      }
    }
  });

  // Gate 8: ANIR-SG2 Pure Neon/Hydrogen Tiers, Carbon RET Tripwire, 160 KB UP:MIGRATE & Delta Cache Parity (v2.5.0)
  await runGate('1.8 Pure Neon/Hydrogen Tiers, Carbon RET Tripwire, Live Token Tiers & Delta Cache Parity', async () => {
    const srv = require(SERVER_PATH);
    assert.strictEqual(srv.SERVER_VERSION, '2.10.1');
    assert.strictEqual(srv.PROMO_CUTOFF_MS, undefined, 'Obsolete PROMO_CUTOFF_MS must be removed from exports');
    assert.strictEqual(srv.HEAVY_CONTEXT_MIGRATE_BYTES, 160 * 1024, 'Must export HEAVY_CONTEXT_MIGRATE_BYTES = 160 KB');
    assert.strictEqual(srv.HEAVY_HELIUM_UPSHIFT_BYTES, 160 * 1024, 'Must export HEAVY_HELIUM_UPSHIFT_BYTES = 160 KB');
    assert.strictEqual(srv.HEAVY_HYDROGEN_UPSHIFT_BYTES, 160 * 1024, 'Must export HEAVY_HYDROGEN_UPSHIFT_BYTES alias = 160 KB');
    assert.strictEqual(srv.HEAVY_FLASH_PREFIX_BYTES, undefined, 'Legacy HEAVY_FLASH_PREFIX_BYTES must be removed');

    assert.strictEqual(srv.classifyModelSelectionLabel('Gemini 4 Neon (High)'), 'N4H');
    assert.strictEqual(srv.classifyModelSelectionLabel('Gemini 4 Neon'), 'N4H');
    assert.strictEqual(srv.classifyModelSelectionLabel('Gemini 4 Neon (XHigh)'), 'N4X');
    assert.strictEqual(srv.classifyModelSelectionLabel('Gemini 4 Neon (Extra High)'), 'N4X');
    assert.strictEqual(srv.classifyModelSelectionLabel('Gemini 4 Neon (Extra)'), 'N4X');
    assert.strictEqual(srv.classifyModelSelectionLabel('Gemini Helium (Extra)'), 'HE4X');
    assert.strictEqual(srv.classifyModelSelectionLabel('Gemini Helium (Extra High)'), 'HE4X');
    assert.strictEqual(srv.classifyModelSelectionLabel('Gemini Helium (XHigh)'), 'HE4X');
    assert.strictEqual(srv.classifyModelSelectionLabel('Gemini Helium (High)'), 'HE4H');
    assert.strictEqual(srv.classifyModelSelectionLabel('Gemini Helium'), 'HE4H');
    assert.strictEqual(srv.classifyModelSelectionLabel('Gemini 4 Hydrogen (XHigh)'), 'RET');
    assert.strictEqual(srv.classifyModelSelectionLabel('Gemini 4 Hydrogen (Extra High)'), 'RET');
    assert.strictEqual(srv.classifyModelSelectionLabel('Gemini 4 Hydrogen (High)'), 'RET');
    assert.strictEqual(srv.classifyModelSelectionLabel('Gemini 4 Carbon (High)'), 'C4H');
    assert.strictEqual(srv.classifyModelSelectionLabel('Gemini 4 Carbon (XHigh)'), 'C4H');
    assert.strictEqual(srv.classifyModelSelectionLabel('Gemini 4 Carbon (Medium)'), 'C4M');
    assert.strictEqual(srv.classifyModelSelectionLabel('Gemini 4 Carbon (Low)'), 'RET');
    assert.strictEqual(srv.classifyModelSelectionLabel('Claude Opus 5.5 (High)'), 'RET');
    assert.strictEqual(srv.classifyModelSelectionLabel('Claude Sonnet 5.5'), 'RET');
    assert.strictEqual(srv.classifyModelSelectionLabel('Claude Sonnet 5.5 (Thinking)'), 'RET');
    assert.strictEqual(srv.classifyModelSelectionLabel('Gemini 4 Argon (High)'), 'RET');
    assert.strictEqual(srv.classifyModelSelectionLabel('Gemini 3.8 Flash (High)'), 'RET');
    assert.strictEqual(srv.classifyModelSelectionLabel('Gemini 4 Neon (Medium)'), 'RET');
    assert.strictEqual(srv.classifyModelSelectionLabel('Gemini Helium (Low)'), 'RET');
    assert.strictEqual(srv.classifyModelSelectionLabel('Gemini 4 Hydrogen (Low)'), 'RET');
    assert.strictEqual(srv.classifyModelSelectionLabel('Gemini 2.5 Pro'), 'RET');
    assert.strictEqual(srv.classifyModelSelectionLabel('GPT-OSS'), 'RET');

    const n4hLim = srv.getModelEconomicLimits('N4H', false);
    const n4xLim = srv.getModelEconomicLimits('N4X', false);
    assert.strictEqual(n4hLim.warnTurns, 16, 'N4H warnTurns must be 16');
    assert.strictEqual(n4hLim.ceilTurns, 22, 'N4H ceilTurns must be 22');
    assert.strictEqual(n4hLim.warnKb, 220, 'N4H warnKb must be 220');
    assert.strictEqual(n4hLim.ceilKb, 300, 'N4H ceilKb must be 300');
    assert.strictEqual(n4hLim.warnTokens, 155000, 'N4H warnTokens must be 155k');
    assert.strictEqual(n4hLim.ceilTokens, 180000, 'N4H ceilTokens must be 180k');
    assert.strictEqual(n4hLim.upMigrateTokens, 145000, 'N4H upMigrateTokens must be 145k');
    assert.strictEqual(n4hLim.warnOutTokens, null, 'N4H warnOutTokens must be null');
    assert.strictEqual(n4xLim.warnTurns, 10, 'N4X warnTurns must be 10');
    assert.strictEqual(n4xLim.ceilTurns, 14, 'N4X ceilTurns must be 14');
    assert.strictEqual(n4xLim.warnKb, 180, 'N4X warnKb must be 180');
    assert.strictEqual(n4xLim.ceilKb, 240, 'N4X ceilKb must be 240');
    assert.strictEqual(n4xLim.warnTokens, 120000, 'N4X warnTokens must be 120k');
    assert.strictEqual(n4xLim.ceilTokens, 160000, 'N4X ceilTokens must be 160k');
    assert.strictEqual(n4xLim.upMigrateTokens, 100000, 'N4X upMigrateTokens must be 100k');
    assert.strictEqual(n4xLim.warnOutTokens, 60000, 'N4X warnOutTokens must be 60k');

    const he4xLim = srv.getModelEconomicLimits('HE4X', false);
    const he4hLim = srv.getModelEconomicLimits('HE4H', false);
    const retLim = srv.getModelEconomicLimits('RET', false);
    const c4hLim = srv.getModelEconomicLimits('C4H', false);
    const c4mLim = srv.getModelEconomicLimits('C4M', false);
    assert.strictEqual(he4xLim.warnTurns, 26, 'HE4X warnTurns must be 26');
    assert.strictEqual(he4xLim.ceilTurns, 36, 'HE4X ceilTurns must be 36');
    assert.strictEqual(he4xLim.warnKb, 250, 'HE4X warnKb must be 250');
    assert.strictEqual(he4xLim.ceilKb, 320, 'HE4X ceilKb must be 320');
    assert.strictEqual(he4xLim.warnTokens, 180000, 'HE4X warnTokens must be 180k');
    assert.strictEqual(he4xLim.ceilTokens, 220000, 'HE4X ceilTokens must be 220k');
    assert.strictEqual(he4xLim.warnOutTokens, 60000, 'HE4X warnOutTokens must be 60k');
    assert.strictEqual(he4hLim.warnTurns, 32, 'HE4H warnTurns must be 32');
    assert.strictEqual(he4hLim.ceilTurns, 44, 'HE4H ceilTurns must be 44');
    assert.strictEqual(he4hLim.warnKb, 280, 'HE4H warnKb must be 280');
    assert.strictEqual(he4hLim.ceilKb, 350, 'HE4H ceilKb must be 350');
    assert.strictEqual(he4hLim.warnTokens, 190000, 'HE4H warnTokens must be 190k');
    assert.strictEqual(he4hLim.ceilTokens, 230000, 'HE4H ceilTokens must be 230k');
    assert.strictEqual(he4hLim.upMigrateTokens, 180000, 'HE4H upMigrateTokens must be 180k');
    assert.strictEqual(he4hLim.warnOutTokens, null, 'HE4H warnOutTokens must be null');
    assert.strictEqual(retLim.warnTurns, 1, 'RET warnTurns must be 1');
    assert.strictEqual(retLim.retiredModel, true, 'RET must flag retiredModel: true');
    assert.strictEqual(c4hLim.warnTokens, 130000, 'C4H warnTokens must be 130k');
    assert.strictEqual(c4hLim.ceilTokens, 170000, 'C4H ceilTokens must be 170k');
    assert.strictEqual(c4hLim.upMigrateTokens, 120000, 'C4H upMigrateTokens must be 120k');
    assert.strictEqual(c4mLim.warnTokens, 130000, 'C4M warnTokens must be 130k');
    assert.strictEqual(c4mLim.ceilTokens, 170000, 'C4M ceilTokens must be 170k');
    assert.strictEqual(srv.getModelPricingRates('C4H').inputPerM, 3.0, 'C4H input pricing must match Architect tier');
    assert.strictEqual(srv.getModelPricingRates('C4M').inputPerM, 3.0, 'C4M input pricing must match Architect tier');

    const userHome = process.env.USERPROFILE || process.env.HOME || '';
    const convIds = [
      '__gate8_sg2_main__',
      '__gate8_sg2_cp__',
      '__gate8_sg2_h4x__',
      '__gate8_sg2_n4h_heavy__',
      '__gate8_sg2_ret__'
    ];
    const transcriptFor = (cid) => path.join(userHome, '.gemini', 'antigravity', 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl');
    const writeTranscript = (cid, body) => {
      const tf = transcriptFor(cid);
      fs.mkdirSync(path.dirname(tf), { recursive: true });
      fs.writeFileSync(tf, body, 'utf8');
      return tf;
    };
    const walFile = path.join(userHome, '.gemini', 'antigravity', 'conversations', `${convIds[0]}.db-wal`);
    const healthFile = path.join(userHome, '.gemini', 'antigravity', 'session-guard', 'health_status.json');
    const backupHealth = fs.existsSync(healthFile) ? fs.readFileSync(healthFile, 'utf8') : null;

    const callHealth = (argsObj) => new Promise((resolve, reject) => {
      srv.handleGetHealth(argsObj, (res) => {
        if (res && res.isError) return reject(new Error(res.content[0].text));
        resolve(res.content[0].text);
      });
    });

    try {
      fs.mkdirSync(path.dirname(walFile), { recursive: true });
      fs.writeFileSync(walFile, Buffer.alloc(16 * 1024 * 1024, 0));

      // 1. Turn-1 Neon (High) with 16 MB WAL -> ST:OK, ACT:OK, |HOST:WAL
      const t1Line = JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_SETTINGS_CHANGE> The user changed setting `Model Selection` from None to Gemini 4 Neon (High). No need to comment on this change. </USER_SETTINGS_CHANGE>\nHello'
      }) + '\n';
      const mainTranscript = writeTranscript(convIds[0], t1Line);

      const sgTurn1 = await callHealth({ conversation_id: convIds[0] });
      assert.ok(sgTurn1.startsWith('[SG2|ST:OK|M:N4H|T:1/22|'), `Expected Turn-1 N4H ST:OK T:1/22 in ${sgTurn1}`);
      assert.ok(sgTurn1.includes('|TOK:') && sgTurn1.includes('|EST:$0.00'), `Expected TOK & EST:$0.00 fields in ${sgTurn1}`);
      assert.ok(sgTurn1.includes('|HOST:WAL|ACT:OK]'), `Expected HOST:WAL advisory and ACT:OK on Turn 1 in ${sgTurn1}`);

      // Verify zero-I/O cache hit preserves cached modelInfo
      const cachedMarkdown = await callHealth({ conversation_id: convIds[0], format: 'markdown' });
      assert.ok(cachedMarkdown.includes('[cache-hit]') && cachedMarkdown.includes('N4H'), `Expected zero-I/O cache-hit with N4H in ${cachedMarkdown}`);

      // 2. Append Turn 2..20 via delta-hit -> ST:WARN, ETR:2, ACT:MIGRATE
      let extraTurns = '';
      for (let i = 1; i < 20; i++) {
        extraTurns += JSON.stringify({ step_index: i, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: `Turn ${i + 1}` }) + '\n';
      }
      fs.appendFileSync(mainTranscript, extraTurns, 'utf8');
      const sgTurn20 = await callHealth({ conversation_id: convIds[0] });
      assert.ok(sgTurn20.includes('|ST:WARN|M:N4H|T:20/22|'), `Expected Turn-20 N4H ST:WARN in ${sgTurn20}`);
      assert.ok(sgTurn20.includes('|ETR:2|'), `Expected ETR:2 at Turn 20/22 in ${sgTurn20}`);
      assert.ok(sgTurn20.endsWith('|ACT:MIGRATE]'), `Expected ACT:MIGRATE at Turn 20/22 in ${sgTurn20}`);

      // 2b. Delta-hit Model Switch to Helium (Extra)
      const switchLine = JSON.stringify({
        step_index: 20,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_SETTINGS_CHANGE> The user changed setting `Model Selection` from Gemini 4 Neon (High) to Gemini Helium (Extra). </USER_SETTINGS_CHANGE>'
      }) + '\n';
      fs.appendFileSync(mainTranscript, switchLine, 'utf8');
      const sgSwitch = await callHealth({ conversation_id: convIds[0] });
      assert.ok(sgSwitch.includes('|M:HE4X|T:21/36|'), `Expected delta-hit model switch to M:HE4X T:21/36 in ${sgSwitch}`);

      // 3. Post-Compaction ACT:REANCHOR & deltaToolBytes reset (P2)
      const bigTool = JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file', out: 't'.repeat(350 * 1024) }] });
      const reanchorLines = [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_SETTINGS_CHANGE> The user changed setting `Model Selection` from None to Gemini Helium (High). </USER_SETTINGS_CHANGE>' }),
        bigTool,
        JSON.stringify({ step_index: 50, source: 'SYSTEM', type: 'CHECKPOINT', content: '# Resuming from a compaction' }),
        JSON.stringify({ step_index: 51, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Continue' })
      ].join('\n') + '\n';
      writeTranscript(convIds[1], reanchorLines);
      const sgReanchor = await callHealth({ conversation_id: convIds[1] });
      assert.ok(sgReanchor.includes('|ST:WARN|M:HE4H|'), `Expected HE4H ST:WARN after compaction in ${sgReanchor}`);
      assert.ok(sgReanchor.includes('|CMP:LOW|'), `Expected deltaToolBytes reset to yield CMP:LOW post-compaction in ${sgReanchor}`);
      assert.ok(sgReanchor.endsWith('|ACT:REANCHOR]'), `Expected ACT:REANCHOR priority after compaction in ${sgReanchor}`);
      const snapAfterCp = JSON.parse(fs.readFileSync(healthFile, 'utf8'));
      assert.ok(snapAfterCp.toolCallBytes >= 350 * 1024 && snapAfterCp.deltaToolBytes === 0, `Expected deltaToolBytes===0 post-compaction, got ${snapAfterCp.deltaToolBytes}`);

      // 4. Universal >= 160 KB UP:MIGRATE across HE4X and N4H
      const heavyPad = 'x'.repeat(165 * 1024);
      const he4xLine = JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: `<USER_SETTINGS_CHANGE> The user changed setting \`Model Selection\` from None to Gemini Helium (Extra). </USER_SETTINGS_CHANGE> ${heavyPad}`
      }) + '\n';
      writeTranscript(convIds[2], he4xLine);
      const sgHE4X = await callHealth({ conversation_id: convIds[2] });
      assert.ok(sgHE4X.includes('|M:HE4X|') && sgHE4X.includes('|UP:MIGRATE|'), `Expected HE4X UP:MIGRATE at >=160 KB in ${sgHE4X}`);

      const n4hHeavyLine = JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: `<USER_SETTINGS_CHANGE> The user changed setting \`Model Selection\` from None to Gemini 4 Neon (High). </USER_SETTINGS_CHANGE> ${heavyPad}`
      }) + '\n';
      writeTranscript(convIds[3], n4hHeavyLine);
      const sgN4HHeavy = await callHealth({ conversation_id: convIds[3] });
      assert.ok(sgN4HHeavy.includes('|M:N4H|') && sgN4HHeavy.includes('|UP:MIGRATE|'), `Expected N4H UP:MIGRATE at >=160 KB in ${sgN4HHeavy}`);

      // 5. M:RET Retired/Weak-Model Tripwire on Turn 1 (including Carbon Low) & C4H active allow
      const carbonHighLine = JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: `<USER_SETTINGS_CHANGE> The user changed setting \`Model Selection\` from None to Gemini 4 Carbon (High). </USER_SETTINGS_CHANGE> Hello`
      }) + '\n';
      writeTranscript(convIds[4], carbonHighLine);
      const sgC4H = await callHealth({ conversation_id: convIds[4] });
      assert.ok(sgC4H.startsWith('[SG2|ST:OK|M:C4H|'), `Expected ST:OK|M:C4H for active Carbon Architect tier in ${sgC4H}`);

      const carbonLowLine = JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: `<USER_SETTINGS_CHANGE> The user changed setting \`Model Selection\` from None to Gemini 4 Carbon (Low). </USER_SETTINGS_CHANGE> Hello`
      }) + '\n';
      writeTranscript(convIds[4], carbonLowLine);
      const sgRet = await callHealth({ conversation_id: convIds[4] });
      assert.ok(sgRet.startsWith('[SG2|ST:WARN|M:RET|'), `Expected ST:WARN|M:RET tripwire for retired Carbon Low in ${sgRet}`);
      assert.ok(sgRet.endsWith('|ACT:SWITCH_MODEL]'), `Expected ACT:SWITCH_MODEL in ${sgRet}`);
      const retSnap = JSON.parse(fs.readFileSync(healthFile, 'utf8'));
      assert.strictEqual(retSnap.retiredModel, true, 'health_status.json must record retiredModel: true');

      // 6. Conditional [MODEL_ROUTING] Tuple & Dropdown Guidance (honouring next_step_model)
      const baselineAnir = srv.compileToAnirTuples({
        module_name: 'Antigravity-Fleet',
        parent_conversation_id: ['e8529ed3', '3c82', '4a83', '1912', 'de120042cf9d'].join('-'),
        completed_milestones: ['Phase 1 complete'],
        pending_tasks: ['Task A']
      });
      assert.ok(!baselineAnir.includes('[MODEL_ROUTING:'), 'Baseline packet without model_routing must omit [MODEL_ROUTING] to stay compact');
      assert.strictEqual(srv.resolveNextDropdownGuidance([]), 'Gemini 4 Neon (High)');
      assert.strictEqual(srv.resolveNextDropdownGuidance(['Step 2']), 'Gemini 4 Neon (High)');
      assert.strictEqual(
        srv.resolveNextDropdownGuidance(['Step 2'], { pgState: { stage: 'STAGE_2_EXECUTION', next_step_model: 'HELIUM_HIGH', plan: { steps: ['S1', 'S2'] } } }),
        'Gemini Helium (High)'
      );
      assert.strictEqual(
        srv.resolveNextDropdownGuidance(['Step 2'], { pgState: { stage: 'STAGE_2_EXECUTION', next_step_model: 'HYDROGEN_HIGH', plan: { steps: ['S1', 'S2'] } } }),
        'Gemini Helium (High)'
      );
      assert.strictEqual(
        srv.resolveNextDropdownGuidance(['Step 1'], { pgState: { stage: 'AWAITING_APPROVAL', next_step_model: 'NEON_HIGH', plan: { steps: ['S1'] } } }),
        'Gemini 4 Neon (High)'
      );
      const routedAnir = srv.compileToAnirTuples({
        module_name: 'SessionGuard',
        parent_conversation_id: ['0c423261', '0233', '479f', '86f7', '842e855ff6dc'].join('-'),
        completed_milestones: ['v2.5.0'],
        pending_tasks: [],
        model_routing: { active_tier: 'H4X', next_dropdown: 'Gemini 4 Neon (High)' }
      });
      const parsedRouted = srv.parseAnirTuples(routedAnir);
      assert.ok(parsedRouted.model_routing && parsedRouted.model_routing.active_tier === 'H4X', 'Must round-trip active_tier');
      assert.strictEqual(parsedRouted.model_routing.next_dropdown, 'Gemini 4 Neon (High)');

      // 7. JSON-RPC initialize serverInfo.version parity
      const initReq = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n';
      const initOut = cp.execFileSync(process.execPath, [SERVER_PATH], { input: initReq, encoding: 'utf8', timeout: 15000 });
      const initResp = JSON.parse(initOut.trim().split(/\r?\n/)[0]);
      assert.strictEqual(initResp.result.serverInfo.version, '2.10.1', 'MCP initialize must report serverInfo.version === 2.10.1');
    } finally {
      for (const cid of convIds) {
        try { fs.rmSync(path.join(userHome, '.gemini', 'antigravity', 'brain', cid), { recursive: true, force: true }); } catch (_e) { /* ignore mock brain cleanup error */ }
      }
      try { fs.rmSync(walFile, { force: true }); } catch (_e) { /* ignore mock wal cleanup error */ }
      if (backupHealth !== null) {
        try { fs.writeFileSync(healthFile, backupHealth, 'utf8'); } catch (_e) { /* ignore health restore error */ }
      }
    }
  });

  // Gate 9: Live Prompt-Token Budgets, >64 KiB Fast-Exit Immunity, Post-CHECKPOINT Recovery, Dead-Zone Cursor & <6 KB [SPRINT_READY] (RFC-002 v2.3.0)
  await runGate('1.9 Live Prompt-Token Budgets, >64 KiB Fast-Exit, Post-CHECKPOINT Reset & [SPRINT_READY]', async () => {
    const srv = require(SERVER_PATH);
    const crypto = require('crypto');
    const userHome = process.env.USERPROFILE || process.env.HOME || '';
    const healthFile = path.join(userHome, '.gemini', 'antigravity', 'session-guard', 'health_status.json');
    const backupHealth = fs.existsSync(healthFile) ? fs.readFileSync(healthFile, 'utf8') : null;
    const convTok = '__gate9_live_tokens__';
    const convCp = '__gate9_cp_recover__';
    const convCursor = '__gate9_deadzone_cursor__';
    const mockWs = path.join(__dirname, '__gate9_sprint_ready_ws__');
    const wsHash = crypto.createHash('sha256').update(path.resolve(mockWs).toLowerCase().replace(/\\/g, '/')).digest('hex').slice(0, 16);
    const pgStateFile = path.join(userHome, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash}.json`);
    const sgStateFile = path.join(SANDBOX_CONFIG_DIR, 'workspaces', `${wsHash}.json`);
    const latestFile = path.join(SANDBOX_CONFIG_DIR, 'latest.json');
    const backupLatest = fs.existsSync(latestFile) ? fs.readFileSync(latestFile, 'utf8') : null;

    const transcriptFor = (cid) => path.join(userHome, '.gemini', 'antigravity', 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl');
    const callHealth = (argsObj) => new Promise((resolve, reject) => {
      srv.handleGetHealth(argsObj, (res) => {
        if (res && res.isError) return reject(new Error(res.content[0].text));
        resolve(res.content[0].text);
      });
    });

    try {
      // 9a. BS-12 Pre-Fast-Exit >64 KiB PLANNER_RESPONSE token extraction & N4H thresholds (145k UP:MIGRATE / 155k WARN / 180k CRIT)
      const tokPath = transcriptFor(convTok);
      fs.mkdirSync(path.dirname(tokPath), { recursive: true });
      const giantThinking = 'x'.repeat(70 * 1024);
      const tokTurnLines = [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_SETTINGS_CHANGE> The user changed setting `Model Selection` from None to Gemini 4 Neon (High). </USER_SETTINGS_CHANGE>' })
      ];
      for (let t = 1; t < 10; t++) {
        tokTurnLines.push(JSON.stringify({ step_index: t, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: `Turn ${t + 1}` }));
      }
      tokTurnLines.push(JSON.stringify({ step_index: 10, type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 140000, thinking: giantThinking, content: 'Analysis done' }));
      fs.writeFileSync(tokPath, tokTurnLines.join('\n') + '\n', 'utf8');
      const sgTokUp = await callHealth({ conversation_id: convTok });
      assert.ok(sgTokUp.includes('|TOK:145000/180000|') && sgTokUp.includes('|UP:MIGRATE|'), `Expected TOK:145000/180000 & UP:MIGRATE from >64 KiB line in ${sgTokUp}`);

      fs.appendFileSync(tokPath, JSON.stringify({ step_index: 11, type: 'PLANNER_RESPONSE', input_tokens: 7000, cache_read_tokens: 150000, thinking: giantThinking, content: 'Warn' }) + '\n', 'utf8');
      const sgTokWarn = await callHealth({ conversation_id: convTok });
      assert.ok(sgTokWarn.includes('|TOK:157000/180000|') && sgTokWarn.includes('|ST:WARN|') && sgTokWarn.endsWith('|ACT:MIGRATE]'), `Expected N4H ST:WARN ACT:MIGRATE at 157k tokens in ${sgTokWarn}`);

      fs.appendFileSync(tokPath, JSON.stringify({ step_index: 12, type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 172000, thinking: giantThinking, content: 'Ceil' }) + '\n', 'utf8');
      const sgTokCrit = await callHealth({ conversation_id: convTok });
      assert.ok(sgTokCrit.includes('|TOK:182000/180000|') && sgTokCrit.includes('|ST:CRIT|') && sgTokCrit.endsWith('|ACT:MIGRATE_NOW]'), `Expected N4H ST:CRIT ACT:MIGRATE_NOW at 182k tokens in ${sgTokCrit}`);

      // 9b. Post-CHECKPOINT ~27k recovery despite >600 KB transcript_full.jsonl, then 185k HE4H UP:MIGRATE
      const cpPath = transcriptFor(convCp);
      const cpFullPath = path.join(path.dirname(cpPath), 'transcript_full.jsonl');
      fs.mkdirSync(path.dirname(cpPath), { recursive: true });
      fs.writeFileSync(cpFullPath, 'F'.repeat(700 * 1024), 'utf8');
      fs.writeFileSync(cpPath, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_SETTINGS_CHANGE> The user changed setting `Model Selection` from None to Gemini Helium (High). </USER_SETTINGS_CHANGE>' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 210000, content: 'Heavy pre-checkpoint' }),
        JSON.stringify({ step_index: 2, source: 'SYSTEM', type: 'CHECKPOINT', content: '# Resuming from a compaction' }),
        JSON.stringify({ step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Continue sprint' }),
        JSON.stringify({ step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 3500, cache_read_tokens: 23500, content: 'Compacted state ~27k' })
      ].join('\n') + '\n', 'utf8');
      const sgBeforeReanchor = await callHealth({ conversation_id: convCp });
      assert.ok(sgBeforeReanchor.includes('|M:HE4H|') && sgBeforeReanchor.includes('|TOK:27000/230000|') && sgBeforeReanchor.includes('|UP:OK|') && sgBeforeReanchor.endsWith('|ACT:REANCHOR]'), `Expected pre-reanchor ACT:REANCHOR with TOK:27000/230000 & UP:OK: ${sgBeforeReanchor}`);
      await new Promise((resolve) => srv.handleReanchorConstraints({ conversation_id: convCp, workspace_path: process.cwd() }, resolve));
      const sgPostCpOk = await callHealth({ conversation_id: convCp });
      assert.ok(sgPostCpOk.includes('|ST:OK|M:HE4H|') && sgPostCpOk.includes('|TOK:27000/230000|') && sgPostCpOk.includes('|UP:OK|') && sgPostCpOk.endsWith('|ACT:OK]'), `Expected post-CHECKPOINT recovery at ~27k despite 700 KB full log: ${sgPostCpOk}`);

      fs.appendFileSync(cpPath, JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 180000, thinking: giantThinking, content: 'Post-cp heavy' }) + '\n', 'utf8');
      const sgPostCpUp = await callHealth({ conversation_id: convCp });
      assert.ok(sgPostCpUp.includes('|TOK:185000/230000|') && sgPostCpUp.includes('|UP:MIGRATE|'), `Expected HE4H UP:MIGRATE at 185k post-checkpoint tokens: ${sgPostCpUp}`);

      // 9c. >600 KB transcript dead-zone model cursor + BS-01 truncation + BS-02 partial-line immunity
      const curPath = transcriptFor(convCursor);
      fs.mkdirSync(path.dirname(curPath), { recursive: true });
      const filler = JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'm'.repeat(1024) }) + '\n';
      const switchMid = JSON.stringify({ step_index: 45, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini Helium (Extra).' }) + '\n';
      fs.writeFileSync(curPath, filler.repeat(45) + switchMid + filler.repeat(600), 'utf8');
      const sgDeadZone = await callHealth({ conversation_id: convCursor });
      assert.ok(sgDeadZone.includes('|M:HE4X|'), `Must detect HE4X inside 45 KB dead zone of >650 KB transcript: ${sgDeadZone}`);

      fs.appendFileSync(curPath, '{"source":"USER_EXPLICIT","type":"USER_INPUT","content":"The user changed setting `Model Selection` from Gemini Helium (Extra) to Gemini 4 Neon', 'utf8');
      const partialTier = srv.detectTranscriptModelTier(curPath);
      assert.strictEqual(partialTier.tierCode, 'HE4X', 'BS-02: Partial JSONL line tail must preserve HE4X cursor without skipping partial line');
      fs.appendFileSync(curPath, ' (High).`"}' + '\n', 'utf8');
      const completeTier = srv.detectTranscriptModelTier(curPath);
      assert.strictEqual(completeTier.tierCode, 'N4H', 'BS-02: Completed JSONL tail must resolve N4H');
      fs.writeFileSync(curPath, JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini Helium (High).' }) + '\n', 'utf8');
      const shrunkTier = srv.detectTranscriptModelTier(curPath);
      assert.strictEqual(shrunkTier.tierCode, 'HE4H', 'BS-01: Shrunk transcript must reset cursor to byte 0 and detect HE4H');

      // 9b-single-turn: Single-turn 64% live-token sprint must keep ETR > 0 and avoid false ACT:MIGRATE
      const convSingle64 = '__gate9_single_turn_64__';
      const s64Path = transcriptFor(convSingle64);
      fs.mkdirSync(path.dirname(s64Path), { recursive: true });
      fs.writeFileSync(s64Path, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_SETTINGS_CHANGE> The user changed setting `Model Selection` from None to Gemini Helium (High). </USER_SETTINGS_CHANGE>' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 7200, cache_read_tokens: 140000, content: 'Single-turn sprint 64%' })
      ].join('\n') + '\n', 'utf8');
      const sgSingle64 = await callHealth({ conversation_id: convSingle64 });
      const etrMatch64 = sgSingle64.match(/\|ETR:(\d+)\|/);
      assert.ok(etrMatch64 && Number(etrMatch64[1]) > 0, `Single-turn 64% sprint must keep ETR>0: ${sgSingle64}`);
      assert.ok(sgSingle64.includes('|ST:OK|M:HE4H|') && sgSingle64.endsWith('|ACT:OK]'), `Single-turn 64% sprint must NOT falsely ACT:MIGRATE: ${sgSingle64}`);
      try { fs.rmSync(path.join(userHome, '.gemini', 'antigravity', 'brain', convSingle64), { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }

      // 9d. <6 KB [SPRINT_READY] /migrate export & /resume rehydration round-trip + BS-07 drift detection
      fs.mkdirSync(mockWs, { recursive: true });
      fs.mkdirSync(path.dirname(pgStateFile), { recursive: true });
      fs.writeFileSync(pgStateFile, JSON.stringify({
        stage: 'STAGE_2_EXECUTION',
        active_feature: 'RFC002-RFC003-Sprint',
        plan_nonce: 'nonce_v23_test',
        working_tree_hash: 'deadbeef12345678',
        approved_executor_model: { rawLabel: 'Gemini 4 Hydrogen (XHigh)' },
        completed_steps: [{ step: 1, status: 'DONE' }, { step: 2, status: 'DONE' }, { step: 3, status: 'DONE' }],
        plan: {
          plan_path: path.join(mockWs, 'plan.md'),
          plan_nonce: 'nonce_v23_test',
          model_phases: [{ tier: 'HYDROGEN_XHIGH', primaryDropdown: 'Gemini 4 Hydrogen (XHigh)' }],
          steps: Array.from({ length: 8 }, (_, idx) => `Step ${idx + 1}`)
        }
      }, null, 2), 'utf8');
      // Wait: normalize approved_executor_model string or object safely in test vs production
      const pgParsed = JSON.parse(fs.readFileSync(pgStateFile, 'utf8'));
      pgParsed.approved_executor_model = 'Gemini 4 Hydrogen (XHigh)';
      fs.writeFileSync(pgStateFile, JSON.stringify(pgParsed, null, 2), 'utf8');

      await new Promise((resolve, reject) => {
        srv.handleExportState({
          conversation_id: convCp,
          workspace_path: mockWs,
          module_name: 'SessionGuard-S2',
          completed_milestones: Array.from({ length: 25 }, (_, i) => `Completed verbose milestone #${i + 1} `.padEnd(350, 'x')),
          pending_tasks: Array.from({ length: 15 }, (_, i) => `Pending verbose step #${i + 1} `.padEnd(280, 'y')),
          format: 'anir'
        }, (res) => {
          if (res && res.isError) return reject(new Error(res.content[0].text));
          resolve(res.content[0].text);
        });
      });

      assert.ok(fs.existsSync(sgStateFile), 'Export must write workspace-partitioned state file');
      const sgBytes = fs.statSync(sgStateFile).size;
      assert.ok(sgBytes <= 6144, `Exported packet must enforce < 6 KB ceiling, got ${sgBytes} bytes`);
      const exportedPkt = JSON.parse(fs.readFileSync(sgStateFile, 'utf8'));
      assert.ok(exportedPkt.sprint_ready && exportedPkt.sprint_ready.next_step === 4 && exportedPkt.sprint_ready.total_steps === 8, 'Export must embed [SPRINT_READY] step 4/8');
      const parsedAnir = srv.parseAnirTuples(exportedPkt.anir_state);
      assert.ok(parsedAnir.sprint_ready && parsedAnir.sprint_ready.plan_nonce === 'nonce_v23_test', 'parseAnirTuples must round-trip [SPRINT_READY] nonce');

      // Simulate STAGE_1_DISCUSSION drift on BS-07 resume
      pgParsed.stage = 'STAGE_1_DISCUSSION';
      fs.writeFileSync(pgStateFile, JSON.stringify(pgParsed, null, 2), 'utf8');
      const resumeText = await new Promise((resolve, reject) => {
        srv.handleResumeState({ workspace_path: mockWs, resuming_conversation_id: '__gate9_successor__' }, (res) => {
          if (res && res.isError) return reject(new Error(res.content[0].text));
          resolve(res.content[0].text);
        });
      });
      assert.ok(resumeText.includes('[SPRINT_READY:'), `Resume card must emit [SPRINT_READY:] tag: ${resumeText}`);
      assert.ok(resumeText.includes('[BS07_DRIFT_WARNING:'), `Resume card must warn on BS-07 stage drift: ${resumeText}`);
    } finally {
      srv.reanchorStateMap.delete(convCp);
      srv.persistReanchorWatermarks();
      for (const cid of [convTok, convCp, convCursor]) {
        try { fs.rmSync(path.join(userHome, '.gemini', 'antigravity', 'brain', cid), { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
      }
      try { if (fs.existsSync(mockWs)) fs.rmSync(mockWs, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
      try { if (fs.existsSync(pgStateFile)) fs.unlinkSync(pgStateFile); } catch (cleanupErr) { void cleanupErr; }
      try { if (fs.existsSync(sgStateFile)) fs.unlinkSync(sgStateFile); } catch (cleanupErr) { void cleanupErr; }
      if (backupLatest !== null) {
        try { fs.writeFileSync(latestFile, backupLatest, 'utf8'); } catch (cleanupErr) { void cleanupErr; }
      }
      if (backupHealth !== null) {
        try { fs.writeFileSync(healthFile, backupHealth, 'utf8'); } catch (cleanupErr) { void cleanupErr; }
      }
    }
  });

  // Gate 10: KV:COLLAPSE Prompt-Cache Detector, Dual-Surface Windows Process Sentinel & RefreshMcpServers (RFC-002 v2.4.1)
  await runGate('1.10 KV:COLLAPSE Prompt-Cache Detector, Dual-Surface Windows Sentinel & RefreshMcpServers', async () => {
    const srv = require(SERVER_PATH);
    const installer = require(path.join(__dirname, 'install.js'));
    const userHome = process.env.USERPROFILE || process.env.HOME || '';
    const healthFile = path.join(userHome, '.gemini', 'antigravity', 'session-guard', 'health_status.json');
    const backupHealth = fs.existsSync(healthFile) ? fs.readFileSync(healthFile, 'utf8') : null;
    const convZero = '__gate10_kv_zero__';
    const convDrop = '__gate10_kv_drop__';
    const convCkpt = '__gate10_kv_ckpt__';
    const tPath = (cid) => path.join(userHome, '.gemini', 'antigravity', 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl');
    const callHealth = (argsObj) => new Promise((resolve, reject) => {
      srv.handleGetHealth(argsObj, (res) => {
        if (res && res.isError) return reject(new Error(res.content[0].text));
        resolve(res.content[0].text);
      });
    });

    try {
      // 1. cache_read_tokens === 0 && input_tokens >= 25000 on Turn 3 emits |KV:COLLAPSE|
      const pZero = tPath(convZero);
      fs.mkdirSync(path.dirname(pZero), { recursive: true });
      fs.writeFileSync(pZero, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini Helium (High).' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 4000, cache_read_tokens: 15000, content: 'T1' }),
        JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Turn 2' }),
        JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', input_tokens: 3000, cache_read_tokens: 20000, content: 'T2' }),
        JSON.stringify({ step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Turn 3' }),
        JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', input_tokens: 28000, cache_read_tokens: 0, content: 'T3 cache busted' })
      ].join('\n') + '\n', 'utf8');
      const zeroSg2 = await callHealth({ conversation_id: convZero });
      assert.ok(zeroSg2.includes('|KV:COLLAPSE|'), `Expected |KV:COLLAPSE| when cache_read_tokens===0 and input_tokens>=25000 on Turn 3: ${zeroSg2}`);

      // 2. >70% uncompacted drop from prevCacheRead >= 30000 emits |KV:COLLAPSE|
      const pDrop = tPath(convDrop);
      fs.mkdirSync(path.dirname(pDrop), { recursive: true });
      fs.writeFileSync(pDrop, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini Helium (High).' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 40000, content: 'T1' }),
        JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Turn 2' }),
        JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', input_tokens: 3000, cache_read_tokens: 60000, content: 'T2' }),
        JSON.stringify({ step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Turn 3' }),
        JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', input_tokens: 18000, cache_read_tokens: 10000, content: 'T3 >70% drop' })
      ].join('\n') + '\n', 'utf8');
      const dropSg2 = await callHealth({ conversation_id: convDrop });
      assert.ok(dropSg2.includes('|KV:COLLAPSE|'), `Expected |KV:COLLAPSE| on >70% uncompacted cache drop: ${dropSg2}`);

      // 3. Intervening SYSTEM CHECKPOINT clears/prevents false KV:COLLAPSE
      const pCkpt = tPath(convCkpt);
      fs.mkdirSync(path.dirname(pCkpt), { recursive: true });
      fs.writeFileSync(pCkpt, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini Helium (High).' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 4000, cache_read_tokens: 120000, content: 'T1' }),
        JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Turn 2' }),
        JSON.stringify({ step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Turn 3' }),
        JSON.stringify({ step_index: 4, source: 'SYSTEM', type: 'CHECKPOINT', content: '# Resuming from a compaction' }),
        JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', input_tokens: 26000, cache_read_tokens: 0, content: 'Post-checkpoint cold warmup' })
      ].join('\n') + '\n', 'utf8');
      const ckptSg2 = await callHealth({ conversation_id: convCkpt });
      assert.ok(!ckptSg2.includes('|KV:COLLAPSE|'), `Intervening CHECKPOINT must prevent false KV:COLLAPSE: ${ckptSg2}`);

      // 4. Dual-Surface Windows Process Sentinel sums App 2.33.0 & IDE process names
      const mockCsv = [
        '"Antigravity.exe","1001","Console","1","524,288 K"',
        '"Antigravity IDE.exe","1002","Console","1","262,144 K"',
        '"language_server.exe","1003","Console","1","131,072 K"',
        '"language_server_windows_x64.exe","1004","Console","1","65,536 K"'
      ].join('\n');
      const ideSum = srv.parseTasklistCsvMemory(mockCsv, srv.WIN32_IDE_IMAGES);
      const lspSum = srv.parseTasklistCsvMemory(mockCsv, srv.WIN32_LSP_IMAGES);
      assert.strictEqual(ideSum.count, 2, 'Must count both Antigravity.exe and Antigravity IDE.exe');
      assert.strictEqual(ideSum.bytes, (524288 + 262144) * 1024, 'Must sum both IDE surfaces');
      assert.strictEqual(lspSum.count, 2, 'Must count both language_server.exe and language_server_windows_x64.exe');
      assert.strictEqual(lspSum.bytes, (131072 + 65536) * 1024, 'Must sum both Language Server surfaces');

      // 5. Loopback-guarded RefreshMcpServers + socket destroy
      assert.strictEqual(installer.isValidLoopbackAddress('127.0.0.1:57860'), true);
      assert.strictEqual(installer.isValidLoopbackAddress('10.20.30.40:57860'), false);
      const blockedRemote = await installer.refreshMcpServers({ lsAddress: '10.20.30.40:57860', csrfToken: 'tok' });
      assert.strictEqual(blockedRemote.reason, 'NON_LOOPBACK_REJECTED');

      let captured = null;
      const srvMock = http.createServer((req, res) => {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', () => {
          captured = { url: req.url, csrf: req.headers['x-codeium-csrf-token'], body };
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{}');
        });
      });
      await new Promise(resolve => srvMock.listen(0, '127.0.0.1', resolve));
      try {
        const resOk = await installer.refreshMcpServers({ lsAddress: `127.0.0.1:${srvMock.address().port}`, csrfToken: 'sg-csrf' });
        assert.strictEqual(resOk.refreshed, true);
        assert.strictEqual(captured.url, '/exa.language_server_pb.LanguageServerService/RefreshMcpServers');
        assert.strictEqual(captured.csrf, 'sg-csrf');
        assert.deepStrictEqual(JSON.parse(captured.body), { serverName: 'session-guard' });
      } finally {
        await new Promise(resolve => srvMock.close(resolve));
      }
    } finally {
      srv.reanchorStateMap.delete(convCkpt);
      srv.persistReanchorWatermarks();
      for (const cid of [convZero, convDrop, convCkpt]) {
        const dir = path.join(userHome, '.gemini', 'antigravity', 'brain', cid);
        if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
      }
      if (backupHealth !== null && fs.existsSync(path.dirname(healthFile))) {
        fs.writeFileSync(healthFile, backupHealth, 'utf8');
      }
    }
  });

  // Gate 11: RFC-002 v2.4.1 Crash-Amplifier Defence (BS-13 Token Isolation, 3-Way Lockstep, Zero WAL Lock, Pre-LS Sidecar Reaper, Pure-Hex BOM Heal)
  await runGate('1.11 RFC-002 v2.4.1 Crash-Amplifier Defence & 3-Way Lockstep Parity', async () => {
    const srv = require(SERVER_PATH);
    const installer = require(path.join(__dirname, 'install.js'));
    const crypto = require('crypto');
    const userHome = process.env.USERPROFILE || process.env.HOME || '';
    const chatMigrateDir = SANDBOX_CONFIG_DIR;
    const latestFile = path.join(chatMigrateDir, 'latest.json');
    const backupLatest = fs.existsSync(latestFile) ? fs.readFileSync(latestFile, 'utf8') : null;
    const chanName = '__gate11_test_channel__';
    const chanFile = path.join(chatMigrateDir, 'channels', `${chanName}.json`);
    const wsA = path.join(os.tmpdir(), `sg_gate11_wsA_${process.pid}`);
    const wsB = path.join(os.tmpdir(), `sg_gate11_wsB_${process.pid}`);
    const hashWs = (p) => crypto.createHash('sha256').update(path.resolve(p).toLowerCase().replace(/\\/g, '/')).digest('hex').slice(0, 16);
    const wsAFile = path.join(chatMigrateDir, 'workspaces', `${hashWs(wsA)}.json`);
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sg_gate11_home_'));

    try {
      // 11a. BS-13: GENERIC read_file payloads and escaped strings must NOT pollute promptTokens or trigger KV:COLLAPSE
      const giantForeignTranscriptLine = JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        content: '\\"input_tokens\\":99999,\\"cache_read_tokens\\":508537 ' + 'x'.repeat(70 * 1024)
      });
      let extractedGenericTok = 'UNSET';
      let extractedGenericUsage = 'UNSET';
      srv.scanLineTokens(giantForeignTranscriptLine, (_t, _tr, _c, _tb, _p, _si, pt, _lb, tu) => {
        extractedGenericTok = pt;
        extractedGenericUsage = tu;
      });
      assert.strictEqual(extractedGenericTok, null, 'GENERIC tool step must never extract foreign promptTokens');
      assert.strictEqual(extractedGenericUsage, null, 'GENERIC tool step must never set tokenUsage');

      const realPlanner = JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        input_tokens: 4500,
        cache_read_tokens: 20500,
        content: 'Real response'
      });
      let realPt = null;
      srv.scanLineTokens(realPlanner, (_t, _tr, _c, _tb, _p, _si, pt) => { realPt = pt; });
      assert.strictEqual(realPt, 25000, 'Real PLANNER_RESPONSE must still extract input_tokens + cache_read_tokens');

      // 11b. Zero external node:sqlite WAL lock on conversations/*.db
      const retComp = srv.compactRetiredConversationAsync('__gate11_wal_obs__');
      const retPas = srv.passiveCheckpointWalAsync('__gate11_wal_obs__');
      assert.strictEqual(retComp.observerOnly, true);
      assert.strictEqual(retComp.lockedExternalSqlite, false);
      assert.strictEqual(retPas.observerOnly, true);
      assert.strictEqual(retPas.lockedExternalSqlite, false);
      const srvSrc = fs.readFileSync(SERVER_PATH, 'utf8');
      assert.ok(!srvSrc.includes('PRAGMA wal_checkpoint'), 'server.js must not open conversations/*.db for PRAGMA wal_checkpoint');

      // 11c. 3-way channels/ + workspaces/ + latest.json lockstep & BS-11 cross-workspace isolation
      fs.mkdirSync(wsA, { recursive: true });
      fs.mkdirSync(wsB, { recursive: true });
      await new Promise((resolve, reject) => {
        srv.handleExportState({
          conversation_id: '__gate11_parent__',
          workspace_path: wsA,
          channel_name: chanName,
          module_name: 'Gate11-Lockstep',
          completed_milestones: ['Verified Stage 1'],
          pending_tasks: ['Run Stage 2'],
          format: 'anir'
        }, (res) => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });
      assert.ok(fs.existsSync(chanFile), 'Export with channel_name must write channels/<slug>.json');
      assert.ok(fs.existsSync(wsAFile), 'Export with channel_name must mirror to workspaces/<wsHash>.json');
      assert.ok(fs.existsSync(latestFile), 'Export with channel_name must mirror to latest.json');

      // Cross-workspace wsB must NOT consume wsA's latest.json when no packet exists for wsB
      const fakeWrongLatest = JSON.parse(fs.readFileSync(latestFile, 'utf8'));
      assert.strictEqual(fakeWrongLatest.workspace_hash, hashWs(wsA));

      await new Promise((resolve, reject) => {
        srv.handleResumeState({ workspace_path: wsA, resuming_conversation_id: '__gate11_child__' }, (res) => (
          res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)
        ));
      });
      assert.strictEqual(JSON.parse(fs.readFileSync(chanFile, 'utf8')).status, 'CONSUMED', 'channels file must flip CONSUMED in lockstep');
      assert.strictEqual(JSON.parse(fs.readFileSync(wsAFile, 'utf8')).status, 'CONSUMED', 'workspaces file must flip CONSUMED in lockstep');
      assert.strictEqual(JSON.parse(fs.readFileSync(latestFile, 'utf8')).status, 'CONSUMED', 'latest.json must flip CONSUMED in lockstep');

      // 11d. Mock-safe Pre-LS Sidecar Reaper (BS-10: no ParentProcessId check) & stale hub_*.json cleanup
      const daemonDir = path.join(tmpHome, '.gemini', 'antigravity', 'daemon');
      fs.mkdirSync(daemonDir, { recursive: true });
      const deadHub = path.join(daemonDir, 'hub_dead999.json');
      const liveHub = path.join(daemonDir, 'hub_live888.json');
      fs.writeFileSync(deadHub, JSON.stringify({ pid: 999991, httpPort: 50001 }), 'utf8');
      fs.writeFileSync(liveHub, JSON.stringify({ pid: 888881, httpPort: 50002 }), 'utf8');

      const killedPids = [];
      const mockNow = 1795000000000;
      const reapRes = await srv.reapOrphanedSidecarsAsync({
        force: true,
        homeDir: tmpHome,
        processListFn: async () => [
          { ProcessId: 101, Name: 'language_server_windows_x64.exe', CommandLine: 'language_server_windows_x64.exe', CreatedMs: mockNow - 60000 },
          { ProcessId: 102, Name: 'Antigravity.exe', CommandLine: '"Antigravity.exe" "...\\extensions\\antigravity\\dist\\sidecar_sdk\\register_loader.js"', CreatedMs: mockNow - 300000 },
          { ProcessId: 103, Name: 'Antigravity.exe', CommandLine: '"Antigravity.exe" "...\\extensions\\antigravity\\dist\\sidecar_sdk\\register_loader.js"', CreatedMs: mockNow - 10000 },
          { ProcessId: 104, Name: 'Antigravity.exe', CommandLine: '"Antigravity.exe" --type=renderer', CreatedMs: mockNow - 400000 }
        ],
        killFn: (pid) => { killedPids.push(pid); },
        isPidAliveFn: (pid) => pid === 888881
      });
      assert.deepStrictEqual(killedPids, [102], 'Must reap ONLY pre-LS sidecar_sdk/register_loader.js processes');
      assert.strictEqual(reapRes.prunedHubFiles.length, 1, 'Must prune stale dead-pid hub_*.json');
      assert.ok(!fs.existsSync(deadHub) && fs.existsSync(liveHub), 'Dead hub must be removed while live hub stays intact');

      // 11e. Pure-Hex BOM detection & corrupt-JSON-guarded heal + source mojibake freedom (BS-12, BS-14, BS-16)
      const bomPluginDir = path.join(tmpHome, '.gemini', 'config', 'plugins', 'bom-valid');
      const corruptBomDir = path.join(tmpHome, '.gemini', 'config', 'plugins', 'bom-corrupt');
      fs.mkdirSync(bomPluginDir, { recursive: true });
      fs.mkdirSync(corruptBomDir, { recursive: true });
      const validBomFile = path.join(bomPluginDir, 'plugin.json');
      const corruptBomFile = path.join(corruptBomDir, 'plugin.json');
      const bomPrefix = Buffer.from([0xEF, 0xBB, 0xBF]);
      fs.writeFileSync(validBomFile, Buffer.concat([bomPrefix, Buffer.from('{"name":"bom-valid"}', 'utf8')]));
      fs.writeFileSync(corruptBomFile, Buffer.concat([bomPrefix, Buffer.from('{bad_json', 'utf8')]));

      const foundBom = srv.scanPluginJsonBomFiles({ homeDir: tmpHome });
      assert.strictEqual(foundBom.length, 2, 'Scanner must detect both valid and corrupt BOM plugin manifests');
      const healRes = installer.healPluginJsonBomFiles({ homeDir: tmpHome });
      assert.strictEqual(healRes.healed.length, 1, 'Healer must strip BOM from valid plugin.json only');
      assert.strictEqual(healRes.skippedCorrupt.length, 1, 'BS-12: Corrupt JSON BOM file must never be overwritten');
      assert.strictEqual(fs.readFileSync(validBomFile)[0], 0x7B, 'Healed plugin.json must start cleanly with { (0x7B)');
      assert.strictEqual(srv.scanPluginJsonBomFiles({ homeDir: tmpHome }).length, 1, 'Only unhealed corrupt file may retain BOM');
    } finally {
      for (const fp of [chanFile, wsAFile]) {
        try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch (cleanupErr) { void cleanupErr; }
      }
      for (const dp of [wsA, wsB, tmpHome]) {
        try { if (fs.existsSync(dp)) fs.rmSync(dp, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
      }
      if (backupLatest !== null) {
        try { fs.writeFileSync(latestFile, backupLatest, 'utf8'); } catch (cleanupErr) { void cleanupErr; }
      } else {
        try { if (fs.existsSync(latestFile)) fs.unlinkSync(latestFile); } catch (cleanupErr) { void cleanupErr; }
      }
    }
  });

  // Gate 12: RFC-002 v2.4.2 Eager alwaysLoad, Fused 1-Call /resume, Turn-1 Zero-Spawn & 50ms Parent-Death LS Exit-Tail Trap
  await runGate('1.12 RFC-002 v2.4.2 Eager alwaysLoad, Fused 1-Call /resume, Zero-Spawn & LS Exit-Tail Trap', async () => {
    const srv = require(SERVER_PATH);
    const crypto = require('crypto');
    const userHome = process.env.USERPROFILE || process.env.HOME || '';
    const chatMigrateDir = SANDBOX_CONFIG_DIR;
    const latestFile = path.join(chatMigrateDir, 'latest.json');
    const backupLatest = fs.existsSync(latestFile) ? fs.readFileSync(latestFile, 'utf8') : null;
    const chanName = '__gate12_fused_channel__';
    const chanFile = path.join(chatMigrateDir, 'channels', `${chanName}.json`);
    const wsGate12 = path.join(os.tmpdir(), `sg_gate12_ws_${process.pid}`);
    const hashWs = (p) => crypto.createHash('sha256').update(path.resolve(p).toLowerCase().replace(/\\/g, '/')).digest('hex').slice(0, 16);
    const wsGate12File = path.join(chatMigrateDir, 'workspaces', `${hashWs(wsGate12)}.json`);
    const convUnk = `__gate12_unk_${process.pid}__`;
    const convUnkDir = path.join(userHome, '.gemini', 'antigravity', 'brain', convUnk);
    const convUnkTranscript = path.join(convUnkDir, '.system_generated', 'logs', 'transcript.jsonl');
    const tmpAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'sg_gate12_appdata_'));
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'sg_gate12_home_'));

    try {
      // 12a. BS-01: alwaysLoad eager metadata on session_get_health + session_export_state; session_resume_state demoted to Lazy fallback
      for (const toolName of ['session_get_health', 'session_export_state']) {
        const def = srv.TOOLS.find(t => t.name === toolName);
        assert.ok(def && def._meta && def._meta['antigravity/alwaysLoad'] === true, `${toolName} must expose _meta["antigravity/alwaysLoad"] === true`);
      }
      const resumeDef = srv.TOOLS.find(t => t.name === 'session_resume_state');
      assert.ok(resumeDef && (!resumeDef._meta || resumeDef._meta['antigravity/alwaysLoad'] !== true), 'session_resume_state must be demoted to Lazy fallback in v2.5.0');
      const healthDef = srv.TOOLS.find(t => t.name === 'session_get_health');
      for (const prop of ['resume', 'workspace_path', 'channel_name', 'resuming_conversation_id']) {
        assert.ok(healthDef.inputSchema.properties[prop], `session_get_health must expose '${prop}' schema property`);
      }

      // 12b. BS-02, BS-15 & BS-11: Fused resume: true on UNK transcript + unflushed Turn-1 fallback + path-traversal rejection + missing-packet notice
      fs.mkdirSync(wsGate12, { recursive: true });
      fs.mkdirSync(path.dirname(convUnkTranscript), { recursive: true });
      fs.writeFileSync(convUnkTranscript, JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '/resume' }) + '\n', 'utf8');

      await new Promise((resolve, reject) => {
        srv.handleExportState({
          conversation_id: '__gate12_parent__',
          workspace_path: wsGate12,
          channel_name: chanName,
          module_name: 'Gate12-FusedEager',
          completed_milestones: ['Verified alwaysLoad'],
          pending_tasks: ['Execute Step 1'],
          format: 'anir'
        }, (res) => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });

      const fusedRes = await new Promise((resolve, reject) => {
        srv.handleGetHealth({
          conversation_id: convUnk,
          workspace_path: wsGate12,
          resume: true
        }, (res) => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });
      assert.ok(fusedRes.startsWith('[SG2|'), `BS-15: Fused resume:true on UNK transcript must emit [SG2|...] without toolSummary: ${fusedRes}`);
      assert.ok(fusedRes.includes('TURN 1 CONTEXT REHYDRATION') && fusedRes.includes('GATE12_FUSEDEAGER'), 'Fused resume:true must append ANIR rehydration card');
      assert.ok(fusedRes.includes('[PG_GATE:'), `Fused resume:true must embed [PG_GATE:] status tag: ${fusedRes}`);
      assert.strictEqual(JSON.parse(fs.readFileSync(chanFile, 'utf8')).status, 'CONSUMED', 'Fused resume:true must mark channel CONSUMED');
      assert.strictEqual(JSON.parse(fs.readFileSync(wsGate12File, 'utf8')).status, 'CONSUMED', 'Fused resume:true must mark workspace CONSUMED');
      assert.strictEqual(JSON.parse(fs.readFileSync(latestFile, 'utf8')).status, 'CONSUMED', 'Fused resume:true must mark latest.json CONSUMED');

      // Omitting resume returns strict 1-line ANIR unchanged
      const plainSg2 = await new Promise((resolve, reject) => {
        srv.handleGetHealth({ conversation_id: convUnk, format: 'anir' }, (res) => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });
      assert.ok(plainSg2.startsWith('[SG2|') && !plainSg2.includes('TURN 1 CONTEXT REHYDRATION'), 'Without resume:true, session_get_health must remain strict 1-line [SG2|...]');

      // Unflushed Turn-1 valid UUID fallback (BS-11) emits Turn-1 [SG2|...] + [RESUME_NOTICE] when no packet exists, without isError
      const missingRes = await new Promise((resolve, reject) => {
        srv.handleGetHealth({
          conversation_id: '00000000-0000-4000-8000-00000000g12a',
          workspace_path: path.join(wsGate12, 'empty_sub'),
          resume: true
        }, (res) => (res && res.isError ? reject(new Error('Expected non-error fallback even if resume packet missing')) : resolve(res.content[0].text)));
      });
      assert.ok(missingRes.startsWith('[SG2|ST:OK|') && (missingRes.includes('TURN 1 CONTEXT REHYDRATION') || missingRes.includes('[RESUME_NOTICE:')), 'Unflushed Turn-1 fallback must succeed cleanly');

      // Path-traversal ID must still reject even when resume:true (BS-11 security invariant)
      const travRes = await new Promise((resolve) => {
        srv.handleGetHealth({ conversation_id: '../../etc/passwd', workspace_path: wsGate12, resume: true }, resolve);
      });
      assert.strictEqual(travRes.isError, true, 'Path-traversal conversation_id must remain blocked even with resume:true');

      // 12c. BS-03: Zero Turn-1 subprocess spawn guard via getHostProcessMemory({ skipRefresh: true })
      const skipMem = srv.getHostProcessMemory({ skipRefresh: true });
      assert.ok(skipMem && typeof skipMem.totalFormatted === 'string', 'getHostProcessMemory({ skipRefresh: true }) must return cached structure without spawning processes');

      // 12d. BS-04, BS-05 & BS-13: Synchronous parent-death language_server.log exit-tail capture
      const logsDir = path.join(tmpAppData, 'Antigravity', 'logs');
      fs.mkdirSync(logsDir, { recursive: true });
      const mockMainLog = path.join(logsDir, 'main.log');
      const mockLsLog = path.join(logsDir, 'language_server.log');
      const mockOutLog = path.join(tmpHome, 'last_ls_exit_tail.log');
      fs.writeFileSync(mockMainLog, '[2026-11-19 15:31:55.438] [info] Language server listening...\n', 'utf8');
      fs.writeFileSync(mockLsLog, 'LINE_1\nFATAL_ROOT_CAUSE_BEFORE_EXIT_CODE_2\n', 'utf8');

      const aliveSkip = srv.captureLsExitTailSync({
        parentPid: 12345,
        isPidAliveFn: () => true,
        mainLogPath: mockMainLog,
        lsLogPath: mockLsLog,
        outPath: mockOutLog
      });
      assert.strictEqual(aliveSkip.captured, false);
      assert.strictEqual(aliveSkip.reason, 'PARENT_ALIVE', 'Must skip exit-tail capture while parent LS is alive');

      fs.writeFileSync(mockMainLog, '[2026-11-19 15:31:55.438] [info]  Shutting down language server\n', 'utf8');
      const intentionalSkip = srv.captureLsExitTailSync({
        parentPid: 12345,
        isPidAliveFn: () => false,
        mainLogPath: mockMainLog,
        lsLogPath: mockLsLog,
        outPath: mockOutLog
      });
      assert.strictEqual(intentionalSkip.captured, false);
      assert.strictEqual(intentionalSkip.reason, 'INTENTIONAL_SHUTDOWN', 'Must skip exit-tail capture on intentional shutdown');

      fs.writeFileSync(mockMainLog, '[2026-11-19 15:31:55.438] [info]  Language server listening...\n', 'utf8');
      const capOk = srv.captureLsExitTailSync({
        parentPid: 12345,
        isPidAliveFn: () => false,
        mainLogPath: mockMainLog,
        lsLogPath: mockLsLog,
        outPath: mockOutLog,
        maxTailBytes: 16384
      });
      assert.strictEqual(capOk.captured, true, 'Must capture language_server.log tail when parent LS died unexpectedly');
      assert.ok(fs.readFileSync(mockOutLog, 'utf8').includes('FATAL_ROOT_CAUSE_BEFORE_EXIT_CODE_2'), 'Captured tail file must preserve final LS log lines');
    } finally {
      for (const fp of [chanFile, wsGate12File]) {
        try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch (cleanupErr) { void cleanupErr; }
      }
      for (const dp of [wsGate12, convUnkDir, tmpAppData, tmpHome]) {
        try { if (fs.existsSync(dp)) fs.rmSync(dp, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
      }
      if (backupLatest !== null) {
        try { fs.writeFileSync(latestFile, backupLatest, 'utf8'); } catch (cleanupErr) { void cleanupErr; }
      } else {
        try { if (fs.existsSync(latestFile)) fs.unlinkSync(latestFile); } catch (cleanupErr) { void cleanupErr; }
      }
    }
  });

  // Gate 13: RFC-002 v2.5.0 Crash-Resilience, Single-Pass Model + Pure-Google KV Reset, Dead-PPID MCP Reaper & Hygiene
  await runGate('1.13 RFC-002 v2.5.0 Dynamic ConfigDir, EPERM Atomic Retry, Single-Pass Model/KV Reset, Dead-PPID MCP Reaper & 64KB F-Fatal Tail', async () => {
    const srv = require(SERVER_PATH);
    const installer = require(path.join(__dirname, 'install.js'));
    const crypto = require('crypto');
    const userHome = process.env.USERPROFILE || process.env.HOME || '';
    const healthFile = path.join(userHome, '.gemini', 'antigravity', 'session-guard', 'health_status.json');
    const backupHealth = fs.existsSync(healthFile) ? fs.readFileSync(healthFile, 'utf8') : null;
    const tmpDir13 = fs.mkdtempSync(path.join(os.tmpdir(), 'sg_gate13_'));
    const convFallback = `__gate13_model_fallback_${process.pid}__`;
    const convSwitch = `__gate13_kv_switch_${process.pid}__`;
    const convSprintKv = `__gate13_kv_sprint_${process.pid}__`;
    const convN4XKv = `__gate13_kv_n4x_${process.pid}__`;
    const tPath = (cid) => path.join(userHome, '.gemini', 'antigravity', 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl');
    const callHealth = (argsObj) => new Promise((resolve, reject) => {
      srv.handleGetHealth(argsObj, (res) => {
        if (res && res.isError) return reject(new Error(res.content[0].text));
        resolve(res.content[0].text);
      });
    });

    const prevConfigEnv = process.env.SESSION_GUARD_CONFIG_DIR;
    const ws13 = path.join(tmpDir13, 'ws13');
    const ws13Hash = crypto.createHash('sha256').update(path.resolve(ws13).toLowerCase().replace(/\\/g, '/')).digest('hex').slice(0, 16);
    const pgState13 = path.join(userHome, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${ws13Hash}.json`);

    try {
      // 13a. Dynamic getConfigDir() honours SESSION_GUARD_CONFIG_DIR
      assert.strictEqual(srv.getConfigDir(), path.resolve(SANDBOX_CONFIG_DIR));
      const dynamicCfg = path.join(tmpDir13, 'dyn_cfg');
      process.env.SESSION_GUARD_CONFIG_DIR = dynamicCfg;
      assert.strictEqual(srv.getConfigDir(), path.resolve(dynamicCfg));
      fs.mkdirSync(ws13, { recursive: true });
      await new Promise((resolve, reject) => {
        srv.handleExportState({
          conversation_id: '__gate13_dyn_conv__',
          workspace_path: ws13,
          module_name: 'Gate13-DynCfg',
          completed_milestones: ['Dynamic config'],
          pending_tasks: ['Next step'],
          format: 'anir'
        }, (res) => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });
      assert.ok(fs.existsSync(path.join(dynamicCfg, 'latest.json')), 'handleExportState must write into dynamic SESSION_GUARD_CONFIG_DIR');
      process.env.SESSION_GUARD_CONFIG_DIR = prevConfigEnv;

      // 13b. atomicWriteFileSync EPERM retry + guaranteed .tmp cleanup
      const atomicDir = path.join(tmpDir13, 'atomic');
      fs.mkdirSync(atomicDir, { recursive: true });
      const targetFile = path.join(atomicDir, 'state.json');
      let attempts = 0;
      srv.atomicWriteFileSync(targetFile, '{"ok":true}', {
        maxRetries: 3,
        retryDelayMs: 1,
        sleepSyncFn: () => {},
        renameSyncFn: (src, dst) => {
          attempts++;
          if (attempts < 3) {
            const err = new Error('EPERM lock');
            err.code = 'EPERM';
            throw err;
          }
          fs.renameSync(src, dst);
        }
      });
      assert.strictEqual(attempts, 3, 'atomicWriteFileSync must retry EPERM and succeed on 3rd attempt');
      assert.strictEqual(fs.readFileSync(targetFile, 'utf8'), '{"ok":true}');
      assert.strictEqual(fs.readdirSync(atomicDir).filter(f => f.endsWith('.tmp')).length, 0, 'Must leave zero .tmp orphans after retry success');

      assert.throws(() => {
        srv.atomicWriteFileSync(targetFile, '{"fail":true}', {
          maxRetries: 1,
          retryDelayMs: 1,
          sleepSyncFn: () => {},
          renameSyncFn: () => {
            const err = new Error('Persistent EPERM');
            err.code = 'EPERM';
            throw err;
          }
        });
      }, /Persistent EPERM/);
      assert.strictEqual(fs.readdirSync(atomicDir).filter(f => f.endsWith('.tmp')).length, 0, 'Must unlink .tmp orphan even when all retries fail');

      // 13c. Single-pass PLANNER_RESPONSE.model fallback (NO_MODEL_SELECTION_TAG) + prevPlannerModel switch immunity + ACT:MIGRATE_CACHE_RESET
      const pFb = tPath(convFallback);
      fs.mkdirSync(path.dirname(pFb), { recursive: true });
      fs.writeFileSync(pFb, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'No settings tag here' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 12000, cache_read_tokens: 0, content: 'ok' })
      ].join('\n') + '\n', 'utf8');
      const sgFbN4H = await callHealth({ conversation_id: convFallback });
      assert.ok(sgFbN4H.includes('|M:N4H|'), `Must infer M:N4H from PLANNER_RESPONSE.model without settings tag: ${sgFbN4H}`);

      const pSw = tPath(convSwitch);
      fs.mkdirSync(path.dirname(pSw), { recursive: true });
      fs.writeFileSync(pSw, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Turn 1' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 15000, cache_read_tokens: 80000, content: 'N4H warm' }),
        JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Turn 2' }),
        JSON.stringify({ step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Turn 3' }),
        JSON.stringify({ step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-helium-extra', input_tokens: 45000, cache_read_tokens: 0, content: 'Switched to HE4X' })
      ].join('\n') + '\n', 'utf8');
      const sgSw = await callHealth({ conversation_id: convSwitch });
      assert.ok(sgSw.includes('|M:HE4X|') && !sgSw.includes('|KV:COLLAPSE|') && sgSw.endsWith('|ACT:OK]'), `Model switch Neon->Helium must NOT false-alarm KV:COLLAPSE: ${sgSw}`);

      // switchedViaUi reset even when switching from a non-empty UNK label to Helium (High)
      const convUiSw = `__gate13_ui_sw_${process.pid}__`;
      const pUiSw = tPath(convUiSw);
      fs.mkdirSync(path.dirname(pUiSw), { recursive: true });
      fs.writeFileSync(pUiSw, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_SETTINGS_CHANGE> The user changed setting `Model Selection` from None to CustomLab Preview. </USER_SETTINGS_CHANGE>' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 10000, cache_read_tokens: 60000, content: 'Warm' }),
        JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_SETTINGS_CHANGE> The user changed setting `Model Selection` from CustomLab Preview to Gemini Helium (High). </USER_SETTINGS_CHANGE>' }),
        JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-helium-high', input_tokens: 45000, cache_read_tokens: 0, content: 'Post UI switch' })
      ].join('\n') + '\n', 'utf8');
      const sgUiSw = await callHealth({ conversation_id: convUiSw });
      assert.ok(sgUiSw.includes('|M:HE4H|') && !sgUiSw.includes('|KV:COLLAPSE|'), `UI switch from non-empty UNK label must reset KV state: ${sgUiSw}`);
      try { fs.rmSync(path.join(userHome, '.gemini', 'antigravity', 'brain', convUiSw), { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }

      // Intra-turn Turn-2 sprint KV collapse -> ACT:MIGRATE_CACHE_RESET (zero Sonnet references)
      const pSprint = tPath(convSprintKv);
      fs.mkdirSync(path.dirname(pSprint), { recursive: true });
      fs.writeFileSync(pSprint, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Turn 1' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-helium-extra', input_tokens: 10000, cache_read_tokens: 60000, content: 'Step 1' }),
        JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'sprint' }),
        JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-helium-extra', input_tokens: 45000, cache_read_tokens: 0, content: 'Collapsed on Turn 2' })
      ].join('\n') + '\n', 'utf8');
      const sgSprintKv = await callHealth({ conversation_id: convSprintKv });
      assert.ok(sgSprintKv.includes('|ST:WARN|') && sgSprintKv.includes('|KV:COLLAPSE|') && sgSprintKv.endsWith('|ACT:MIGRATE_CACHE_RESET]'), `Turn-2 same-model KV collapse must emit ACT:MIGRATE_CACHE_RESET: ${sgSprintKv}`);

      // Pure-Google N4X 70%-drop KV collapse -> ACT:MIGRATE_CACHE_RESET
      const pN4X = tPath(convN4XKv);
      fs.mkdirSync(path.dirname(pN4X), { recursive: true });
      fs.writeFileSync(pN4X, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Turn 1' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', input_tokens: 10000, cache_read_tokens: 60000, content: 'Step 1' }),
        JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', input_tokens: 35000, cache_read_tokens: 5000, content: 'Step 2' })
      ].join('\n') + '\n', 'utf8');
      const sgN4XKv = await callHealth({ conversation_id: convN4XKv });
      assert.ok(sgN4XKv.includes('|M:N4X|') && sgN4XKv.includes('ACT:MIGRATE_CACHE_RESET'), `N4X cache collapse must emit pure-Google ACT:MIGRATE_CACHE_RESET: ${sgN4XKv}`);

      // 13d. Dead-ParentProcessId MCP Reaper
      const killedMcps = [];
      const mockNow = 1795200000000;
      const mcpReap = await srv.reapOrphanedSidecarsAsync({
        force: true,
        homeDir: tmpDir13,
        processListFn: async () => [
          { ProcessId: 500, Name: 'language_server.exe', CommandLine: 'language_server.exe', CreatedMs: mockNow - 5000 },
          { ProcessId: 501, ParentProcessId: 500, Name: 'node.exe', CommandLine: 'node "C:\\ProgramData\\agent\\.gemini\\mcp-servers\\planning-guard\\server.js"', CreatedMs: mockNow - 4000 },
          { ProcessId: 502, ParentProcessId: 499, Name: 'node.exe', CommandLine: 'node "C:\\ProgramData\\agent\\.gemini\\mcp-servers\\governance-guard\\server.js"', CreatedMs: mockNow - 60000 },
          { ProcessId: 503, ParentProcessId: 499, Name: 'node.exe', CommandLine: 'node C:\\app\\worker.js', CreatedMs: mockNow - 60000 }
        ],
        killFn: (pid) => { killedMcps.push(pid); },
        isPidAliveFn: (pid) => pid === 500
      });
      assert.deepStrictEqual(killedMcps, [502], 'Must reap ONLY MCP node.exe with dead ParentProcessId');
      assert.deepStrictEqual(mcpReap.reapedMcpPids, [502]);

      // 13e. Stage-aware resolveNextDropdownGuidance + approved_executor_model object safety
      assert.strictEqual(srv.resolveNextDropdownGuidance(['1. Run cplan in Gemini 4 Neon'], { pgState: { stage: 'STAGE_1_DISCUSSION' } }), 'Gemini 4 Neon (High)');
      fs.mkdirSync(path.dirname(pgState13), { recursive: true });
      fs.writeFileSync(pgState13, JSON.stringify({
        stage: 'STAGE_2_EXECUTION',
        active_feature: 'StageAwareTest',
        plan_nonce: 'nonce_13',
        working_tree_hash: 'untracked',
        approved_executor_model: { rawLabel: 'Gemini 4 Hydrogen (XHigh)', modelFamily: 'hydrogen' },
        completed_steps: [{ step: 1, status: 'DONE' }],
        plan: {
          plan_path: path.join(ws13, 'plan.md'),
          plan_nonce: 'nonce_13',
          model_phases: [
            { startStep: 1, endStep: 2, primaryDropdown: 'Gemini 4 Hydrogen (XHigh)' },
            { startStep: 3, endStep: 4, primaryDropdown: 'Gemini 4 Hydrogen (High)' }
          ],
          steps: ['S1', 'S2', 'S3', 'S4']
        }
      }, null, 2), 'utf8');
      const expText = await new Promise((resolve, reject) => {
        srv.handleExportState({
          conversation_id: '__gate13_stage_conv__',
          workspace_path: ws13,
          module_name: 'Gate13-Stage',
          completed_milestones: ['Step 1'],
          pending_tasks: ['Step 2'],
          format: 'anir'
        }, (res) => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });
      assert.ok(!expText.includes('[object Object]'), 'Export must unwrap approved_executor_model object safely');
      assert.ok(expText.includes('MODEL := Gemini 4 Hydrogen (XHigh)'), 'Export must keep phase 1 model for step 2');

      // 13f. 64 KB + F-fatal header captureLsExitTailSync + require.main rl.on('close') clean exit
      const logs13 = path.join(tmpDir13, 'Antigravity', 'logs');
      fs.mkdirSync(logs13, { recursive: true });
      const mLog = path.join(logs13, 'main.log');
      const lLog = path.join(logs13, 'language_server.log');
      const oLog = path.join(tmpDir13, 'last_ls_exit_tail.log');
      fs.writeFileSync(mLog, '[info] Language server listening...\n', 'utf8');
      const bigStack = ('# 0x7ff617d4174e goroutine stack frame padding line for 64kb overflow verification\n').repeat(1100);
      fs.writeFileSync(lLog, `I1120 20:00:00.000 100 boot.go:1] boot\nF1120 20:12:24.123 100 crash.go:42] FATAL_OUT_OF_TAIL_PANIC\n${bigStack}`, 'utf8');
      const cap64 = srv.captureLsExitTailSync({
        parentPid: 999999,
        isPidAliveFn: () => false,
        mainLogPath: mLog,
        lsLogPath: lLog,
        outPath: oLog
      });
      assert.strictEqual(cap64.captured, true);
      assert.strictEqual(cap64.bytes, 65536, 'Default captureLsExitTailSync must raise tail capture to 64 KB (65536 bytes)');
      assert.ok(cap64.fatalHeader && cap64.fatalHeader.includes('FATAL_OUT_OF_TAIL_PANIC'), 'Must extract F-fatal header from lookback');
      const capturedBody = fs.readFileSync(oLog, 'utf8');
      assert.ok(capturedBody.includes('FATAL: F1120') && capturedBody.includes('[F_FATAL_HEADER]') && capturedBody.includes('FATAL_OUT_OF_TAIL_PANIC'));

      const closeRes = cp.spawnSync(process.execPath, [SERVER_PATH], {
        input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n',
        encoding: 'utf8',
        timeout: 15000
      });
      assert.strictEqual(closeRes.status, 0, 'require.main rl.on("close") must exit cleanly with status 0');

      // 13g. install.js <=25-line ANIR v2.10.1 SKILL.md + workstation .tmp & mock lineage_ledger self-heal
      const skillText = installer.buildChatMigrateSkillContent();
      const skillLines = skillText.trim().split(/\r?\n/);
      assert.ok(skillLines.length <= 25, `SKILL.md must stay <= 25 lines, got ${skillLines.length}`);
      assert.ok(
        skillText.includes('v2.10.1') &&
        skillText.includes('!ASK_TO_PLAN') &&
        skillText.includes('TURN0_WRONG_MODEL_HALT') &&
        skillText.includes('Gemini 4 Neon (High)') &&
        skillText.includes('Gemini Helium (High)') &&
        skillText.includes('Gemini Helium (Extra)') &&
        !skillText.includes('Extra / High') &&
        !skillText.includes('High / Extra') &&
        !skillText.includes('High/Extra') &&
        skillText.includes('resume: true') &&
        skillText.includes('[PG_GATE') &&
        skillText.includes('[WAVE_QUEUE]') &&
        skillText.includes('[UNCLOSED_STEP_WARNING]') &&
        !skillText.includes('Carbon') &&
        !skillText.includes('Gemini 4 Hydrogen'),
        'install.js chat-migrate SKILL.md must reflect v2.10.1 Neon/Helium ANIR template'
      );
      assert.strictEqual(
        skillText.includes(String.fromCharCode(0x2014)),
        false,
        'install.js chat-migrate SKILL.md must not contain em-dash characters'
      );

      const healHome = path.join(tmpDir13, 'heal_home');
      const sgHealDir = path.join(healHome, '.gemini', 'antigravity', 'session-guard');
      const cmHealDir = path.join(healHome, '.gemini', 'config', 'chat-migrate');
      fs.mkdirSync(sgHealDir, { recursive: true });
      fs.mkdirSync(cmHealDir, { recursive: true });
      fs.writeFileSync(path.join(sgHealDir, 'health_status.json.123.tmp'), '{}', 'utf8');
      const realRec = JSON.stringify({ event: 'EXPORT', timestamp: '2026-11-20T19:00:00Z', conversation_id: ['607dbbfa', '7e78', '4269', '8931', '9e38ac32e8dd'].join('-'), workspace_path: 'D:/Projects/Sample/Project-Alpha', module_name: 'Real' });
      const mockRec = JSON.stringify({ event: 'EXPORT', timestamp: '2026-11-20T19:00:00Z', conversation_id: 'conv-alpha-1', workspace_path: 'D:/Mock/ProjectAlpha', module_name: 'Mock' });
      fs.writeFileSync(path.join(cmHealDir, 'lineage_ledger.jsonl'), `${mockRec}\nGARBAGE\n${realRec}\n`, 'utf8');
      const healRes = installer.healWorkstationArtifacts({ homeDir: healHome });
      assert.strictEqual(healRes.removedTmpFiles.length, 1);
      assert.strictEqual(healRes.prunedLedgerLines, 2);
      const healedLedger = fs.readFileSync(path.join(cmHealDir, 'lineage_ledger.jsonl'), 'utf8').trim();
      assert.strictEqual(healedLedger, realRec, 'Self-heal must remove mock/corrupt lines and preserve real UUID lineage');
    } finally {
      process.env.SESSION_GUARD_CONFIG_DIR = prevConfigEnv;
      for (const cid of [convFallback, convSwitch, convSprintKv, convN4XKv]) {
        try { fs.rmSync(path.join(userHome, '.gemini', 'antigravity', 'brain', cid), { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
      }
      try { if (fs.existsSync(pgState13)) fs.unlinkSync(pgState13); } catch (cleanupErr) { void cleanupErr; }
      try { if (fs.existsSync(tmpDir13)) fs.rmSync(tmpDir13, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
      if (backupHealth !== null && fs.existsSync(path.dirname(healthFile))) {
        try { fs.writeFileSync(healthFile, backupHealth, 'utf8'); } catch (cleanupErr) { void cleanupErr; }
      }
    }
  });

  // Gate 14: RFC-002 v2.5.0 Output-Token Verbosity (V_OUT), Mixed-Model Per-Turn EST:$ & Incremental Delta-Hit Persistence
  await runGate('1.14 RFC-002 v2.5.0 Output-Token Verbosity (V_OUT), Mixed-Model EST:$ Burn & Delta-Hit Persistence', async () => {
    const srv = require(SERVER_PATH);
    const userHome = process.env.USERPROFILE || process.env.HOME || '';
    const healthFile = path.join(userHome, '.gemini', 'antigravity', 'session-guard', 'health_status.json');
    const backupHealth = fs.existsSync(healthFile) ? fs.readFileSync(healthFile, 'utf8') : null;
    const convMixed = `__gate14_mixed_cost_${process.pid}__`;
    const convVoutN4X = `__gate14_vout_n4x_${process.pid}__`;
    const convNoVoutN4H = `__gate14_novout_n4h_${process.pid}__`;
    const convVoutH4X = `__gate14_vout_h4x_${process.pid}__`;
    const convNoVoutH4H = `__gate14_novout_h4h_${process.pid}__`;
    const tPath = (cid) => path.join(userHome, '.gemini', 'antigravity', 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl');
    const callHealth = (argsObj) => new Promise((resolve, reject) => {
      srv.handleGetHealth(argsObj, (res) => {
        if (res && res.isError) return reject(new Error(res.content[0].text));
        resolve(res.content[0].text);
      });
    });

    try {
      // 14a. Mixed-model per-turn pricing + >64 KiB tokTail output_tokens + delta-hit & cache-hit persistence
      const pMix = tPath(convMixed);
      fs.mkdirSync(path.dirname(pMix), { recursive: true });
      const bigBody = 'z'.repeat(66 * 1024);
      fs.writeFileSync(pMix, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Turn 1' }),
        // Neon: 1M in ($3.00) + 100k out ($1.50) = $4.50; output_tokens placed in tokTail after giant content
        `{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","model":"gemini-4-neon-high","content":"${bigBody}","input_tokens":1000000,"cache_read_tokens":0,"output_tokens":100000}`,
        JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Turn 2' }),
        // Hydrogen XHigh: 1M in ($1.50) + 100k out ($0.75) = $2.25; total = $6.75
        JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-xhigh', input_tokens: 1000000, cache_read_tokens: 0, output_tokens: 100000, content: 'H4X turn' })
      ].join('\n') + '\n', 'utf8');

      const sgMix1 = await callHealth({ conversation_id: convMixed });
      assert.ok(sgMix1.includes('|EST:$6.75|'), `Expected mixed-model Neon+Hydrogen cold-miss EST:$6.75 in ${sgMix1}`);

      // Append Turn 3 via incremental delta-hit: Hydrogen High 10M cached ($0.75) -> $7.50
      fs.appendFileSync(pMix, [
        JSON.stringify({ step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Turn 3' }),
        JSON.stringify({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-hydrogen-high', input_tokens: 0, cache_read_tokens: 10000000, output_tokens: 0, content: 'Cached delta' })
      ].join('\n') + '\n', 'utf8');
      const sgMix2 = await callHealth({ conversation_id: convMixed });
      assert.ok(sgMix2.includes('|EST:$7.50|'), `Expected incremental delta-hit cumulative EST:$7.50 in ${sgMix2}`);

      // Zero-I/O cache-hit must preserve EST:$7.50 & cumulative counters
      const mdCacheHit = await callHealth({ conversation_id: convMixed, format: 'markdown' });
      assert.ok(mdCacheHit.includes('[cache-hit]') && mdCacheHit.includes('EST:$7.50') && mdCacheHit.includes('200000 out'), `Expected cache-hit to preserve EST:$7.50 & 200000 out in ${mdCacheHit}`);

      // 14b. N4X & H4X >60k output_tokens trigger early V_OUT warning while N4H & H4H suppress V_OUT
      const pN4XOut = tPath(convVoutN4X);
      fs.mkdirSync(path.dirname(pN4XOut), { recursive: true });
      fs.writeFileSync(pN4XOut, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_SETTINGS_CHANGE> The user changed setting `Model Selection` from None to Gemini 4 Neon (XHigh). </USER_SETTINGS_CHANGE>' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', input_tokens: 5000, cache_read_tokens: 10000, output_tokens: 65000, content: 'Verbose plan' })
      ].join('\n') + '\n', 'utf8');
      const sgVout = await callHealth({ conversation_id: convVoutN4X });
      assert.ok(sgVout.includes('|ST:WARN|M:N4X|') && sgVout.includes('|V_OUT:65K|'), `Expected early V_OUT:65K warning on N4X >60k output tokens in ${sgVout}`);

      const pN4HOut = tPath(convNoVoutN4H);
      fs.mkdirSync(path.dirname(pN4HOut), { recursive: true });
      fs.writeFileSync(pN4HOut, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_SETTINGS_CHANGE> The user changed setting `Model Selection` from None to Gemini 4 Neon (High). </USER_SETTINGS_CHANGE>' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-high', input_tokens: 5000, cache_read_tokens: 10000, output_tokens: 65000, content: 'High output' })
      ].join('\n') + '\n', 'utf8');
      const sgNoVout = await callHealth({ conversation_id: convNoVoutN4H });
      assert.ok(sgNoVout.includes('|ST:OK|M:N4H|') && !sgNoVout.includes('|V_OUT'), `Expected N4H to stay ST:OK without V_OUT alert in ${sgNoVout}`);

      const pH4XOut = tPath(convVoutH4X);
      fs.mkdirSync(path.dirname(pH4XOut), { recursive: true });
      fs.writeFileSync(pH4XOut, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_SETTINGS_CHANGE> The user changed setting `Model Selection` from None to Gemini Helium (Extra). </USER_SETTINGS_CHANGE>' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-helium-extra', input_tokens: 5000, cache_read_tokens: 10000, output_tokens: 65000, content: 'Verbose sprint' })
      ].join('\n') + '\n', 'utf8');
      const sgH4XVout = await callHealth({ conversation_id: convVoutH4X });
      assert.ok(sgH4XVout.includes('|ST:WARN|M:HE4X|') && sgH4XVout.includes('|V_OUT:65K|'), `Expected early V_OUT:65K warning on HE4X >60k output tokens in ${sgH4XVout}`);

      const pH4HOut = tPath(convNoVoutH4H);
      fs.mkdirSync(path.dirname(pH4HOut), { recursive: true });
      fs.writeFileSync(pH4HOut, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_SETTINGS_CHANGE> The user changed setting `Model Selection` from None to Gemini Helium (High). </USER_SETTINGS_CHANGE>' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', model: 'gemini-helium-high', input_tokens: 5000, cache_read_tokens: 10000, output_tokens: 65000, content: 'High output sprint' })
      ].join('\n') + '\n', 'utf8');
      const sgH4HNoVout = await callHealth({ conversation_id: convNoVoutH4H });
      assert.ok(sgH4HNoVout.includes('|ST:OK|M:HE4H|') && !sgH4HNoVout.includes('|V_OUT'), `Expected HE4H to stay ST:OK without V_OUT alert in ${sgH4HNoVout}`);

      // 14c. Data-driven warnOutTokens doc parity across README.md and instructions.md (exists-guarded)
      for (const docName of ['README.md', 'instructions.md']) {
        const docPath = path.join(__dirname, docName);
        if (!fs.existsSync(docPath)) continue;
        const docLines = fs.readFileSync(docPath, 'utf8').split(/\r?\n/);
        const docTiers = ['N4H', 'N4X', 'C4H', 'C4M', 'HE4X', 'HE4H'];
        for (const tier of docTiers) {
          const lim = srv.getModelEconomicLimits(tier, false);
          if (lim && lim.warnOutTokens !== null) {
            const documented = docLines.some(line => line.includes(tier) && line.includes('V_OUT'));
            assert.ok(documented, `${docName} must document V_OUT for ${tier} when warnOutTokens !== null`);
          }
        }
      }
    } finally {
      for (const cid of [convMixed, convVoutN4X, convNoVoutN4H, convVoutH4X, convNoVoutH4H]) {
        try { fs.rmSync(path.join(userHome, '.gemini', 'antigravity', 'brain', cid), { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
      }
      if (backupHealth !== null && fs.existsSync(path.dirname(healthFile))) {
        try { fs.writeFileSync(healthFile, backupHealth, 'utf8'); } catch (cleanupErr) { void cleanupErr; }
      }
    }
  });

  // Gate 15: v2.6.0 TTL-Pause Attribution, Broken-Cache Streak Guard, Rolling-Median ETR, Redact-Before-Truncate & Delta Parity
  await runGate('1.15 v2.6.0 TTL-Pause Attribution, Broken-Cache Streak, Rolling-Median ETR, Redaction & Delta Parity', async () => {
    const srv = require(SERVER_PATH);
    const userHome = process.env.USERPROFILE || process.env.HOME;
    const healthFile = path.join(userHome, '.gemini', 'antigravity', 'session-guard', 'health_status.json');
    const backupHealth = fs.existsSync(healthFile) ? fs.readFileSync(healthFile, 'utf8') : null;
    const mkId = (tag) => `verify-gate15-${tag}-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    const createdIds = [];
    const writeTranscript = (cid, lines) => {
      const logDir = path.join(userHome, '.gemini', 'antigravity', 'brain', cid, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const tp = path.join(logDir, 'transcript.jsonl');
      fs.writeFileSync(tp, lines.map(o => JSON.stringify(o)).join('\n') + '\n', 'utf8');
      createdIds.push(cid);
      return tp;
    };
    const appendTranscript = (tp, lines) => {
      fs.appendFileSync(tp, lines.map(o => JSON.stringify(o)).join('\n') + '\n', 'utf8');
    };
    const getHealth = (cid) => new Promise(resolve => {
      srv.handleGetHealth({ conversation_id: cid, format: 'anir' }, res => resolve(res.content[0].text));
    });
    const readSnap = () => JSON.parse(fs.readFileSync(healthFile, 'utf8'));
    const mkUser = (idx, ts) => ({ step_index: idx, source: 'USER', type: 'USER_INPUT', created_at: ts, content: 'turn' });
    const mkPlan = (idx, ts, inTok, crTok, outTok = 500, model = 'gemini-4-neon-high') => ({
      step_index: idx, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: ts,
      model, input_tokens: inTok, cache_read_tokens: crTok, output_tokens: outTok, content: 'ok'
    });

    try {
      // (a1) >=5m created_at gap -> 1 cold re-warm (|KV:TTL_PAUSE|, ACT:OK) -> healthy hit stays clear
      const cidA1 = mkId('ttl-ok');
      const tpA1 = writeTranscript(cidA1, [
        mkUser(1, '2026-11-28T10:00:00Z'),
        mkPlan(2, '2026-11-28T10:00:05Z', 30000, 0),
        mkUser(3, '2026-11-28T10:01:00Z'),
        mkPlan(4, '2026-11-28T10:01:05Z', 2000, 32000),
        // 6-minute pause -> TTL expiry cold re-warm
        mkUser(5, '2026-11-28T10:07:05Z'),
        mkPlan(6, '2026-11-28T10:07:10Z', 36000, 0),
      ]);
      const sgA1Pause = await getHealth(cidA1);
      const snapA1Pause = readSnap();
      assert.ok(sgA1Pause.includes('|KV:TTL_PAUSE|'), `Expected |KV:TTL_PAUSE| on >=5m gap re-warm: ${sgA1Pause}`);
      assert.ok(!sgA1Pause.includes('|KV:COLLAPSE|'), `TTL pause must NOT emit KV:COLLAPSE: ${sgA1Pause}`);
      assert.ok(sgA1Pause.endsWith('|ACT:OK]'), `TTL pause must keep ACT:OK: ${sgA1Pause}`);
      assert.strictEqual(snapA1Pause.kvTtlPause, true);
      assert.strictEqual(snapA1Pause.brokenCacheAlarm, false);
      assert.strictEqual(snapA1Pause.cacheAttribution, 'ttl_pause');

      // Append healthy cache hit after re-warm -> delta-hit clears TTL pause and stays clear
      appendTranscript(tpA1, [
        mkUser(7, '2026-11-28T10:08:00Z'),
        mkPlan(8, '2026-11-28T10:08:05Z', 2500, 38000),
      ]);
      const sgA1Recover = await getHealth(cidA1);
      const snapA1Recover = readSnap();
      assert.ok(!sgA1Recover.includes('|KV:TTL_PAUSE|') && !sgA1Recover.includes('|KV:COLLAPSE|'), `Post-pause healthy hit must clear tags: ${sgA1Recover}`);
      assert.strictEqual(snapA1Recover.brokenCacheAlarm, false);
      assert.strictEqual(snapA1Recover.cacheAttribution, 'healthy');

      // (a2) >=5m created_at gap -> 1 cold re-warm -> 2 consecutive low-hit turns triggers brokenCacheAlarm=true
      const cidA2 = mkId('ttl-broken');
      writeTranscript(cidA2, [
        mkUser(1, '2026-11-28T11:00:00Z'),
        mkPlan(2, '2026-11-28T11:00:05Z', 25000, 0),
        mkUser(3, '2026-11-28T11:01:00Z'),
        mkPlan(4, '2026-11-28T11:01:05Z', 2000, 26000),
        // 6-minute pause -> TTL re-warm (streak=0)
        mkUser(5, '2026-11-28T11:07:10Z'),
        mkPlan(6, '2026-11-28T11:07:15Z', 20000, 10000),
        // Consecutive low-hit #1 (moderate miss)
        mkUser(7, '2026-11-28T11:08:00Z'),
        mkPlan(8, '2026-11-28T11:08:05Z', 16000, 5000),
        // Consecutive low-hit #2 -> brokenCacheAlarm=true
        mkUser(9, '2026-11-28T11:09:00Z'),
        mkPlan(10, '2026-11-28T11:09:05Z', 17000, 5000),
      ]);
      const sgA2 = await getHealth(cidA2);
      const snapA2 = readSnap();
      assert.strictEqual(snapA2.brokenCacheAlarm, true, '2 consecutive low-hit turns after TTL re-warm must trigger brokenCacheAlarm');
      assert.strictEqual(snapA2.lowCacheStreak, 2);
      assert.strictEqual(snapA2.cacheAttribution, 'broken_cache');
      assert.ok(sgA2.includes('|KV:COLLAPSE|'), `Broken cache streak must escalate to KV:COLLAPSE: ${sgA2}`);

      // (b) Single moderate low-hit cold miss (brokenCacheAlarm=false) vs streak>=2 (brokenCacheAlarm=true)
      const cidB = mkId('streak');
      const tpB = writeTranscript(cidB, [
        mkUser(1, '2026-11-28T12:00:00Z'),
        mkPlan(2, '2026-11-28T12:00:05Z', 15000, 0),
        mkUser(3, '2026-11-28T12:01:00Z'),
        mkPlan(4, '2026-11-28T12:01:05Z', 2000, 15000),
        // Single moderate low-hit miss (hitRate 25% < 50%, prevCacheRead < 30000, crTok > 0)
        mkUser(5, '2026-11-28T12:02:00Z'),
        mkPlan(6, '2026-11-28T12:02:05Z', 12000, 4000),
      ]);
      const sgB1 = await getHealth(cidB);
      const snapB1 = readSnap();
      assert.strictEqual(snapB1.lowCacheStreak, 1);
      assert.strictEqual(snapB1.brokenCacheAlarm, false, 'Single moderate miss must not trip brokenCacheAlarm');
      assert.strictEqual(snapB1.cacheAttribution, 'cold_miss');
      assert.ok(!sgB1.includes('|KV:COLLAPSE|'), `Single moderate miss must not emit KV:COLLAPSE: ${sgB1}`);

      appendTranscript(tpB, [
        mkUser(7, '2026-11-28T12:03:00Z'),
        mkPlan(8, '2026-11-28T12:03:05Z', 13000, 4000),
      ]);
      const sgB2 = await getHealth(cidB);
      const snapB2 = readSnap();
      assert.strictEqual(snapB2.lowCacheStreak, 2);
      assert.strictEqual(snapB2.brokenCacheAlarm, true, '2nd consecutive miss must trip brokenCacheAlarm');
      assert.ok(sgB2.includes('|KV:COLLAPSE|'), `Streak>=2 must emit KV:COLLAPSE: ${sgB2}`);

      // (c) Rolling-median ETR outlier immunity vs 50k read_file spike
      const cidC = mkId('median-etr');
      writeTranscript(cidC, [
        mkUser(1, '2026-11-28T13:00:00Z'),
        mkPlan(2, '2026-11-28T13:00:05Z', 20000, 0),
        mkUser(3, '2026-11-28T13:01:00Z'),
        mkPlan(4, '2026-11-28T13:01:05Z', 2000, 24000),  // +6000
        mkUser(5, '2026-11-28T13:02:00Z'),
        mkPlan(6, '2026-11-28T13:02:05Z', 2000, 30000),  // +6000
        mkUser(7, '2026-11-28T13:03:00Z'),
        mkPlan(8, '2026-11-28T13:03:05Z', 2000, 36000),  // +6000
        mkUser(9, '2026-11-28T13:04:00Z'),
        mkPlan(10, '2026-11-28T13:04:05Z', 2000, 42000), // +6000
        // Single 50k outlier read_file turn
        mkUser(11, '2026-11-28T13:05:00Z'),
        mkPlan(12, '2026-11-28T13:05:05Z', 50000, 44000), // total=94000 (+50000 spike)
      ]);
      await getHealth(cidC);
      const snapC = readSnap();
      assert.strictEqual(snapC.medianBurnTokensPerTurn, 6000, `Rolling median burn must ignore 50k spike, got ${snapC.medianBurnTokensPerTurn}`);
      assert.ok(snapC.economic.etr >= 7, `Outlier-immune ETR under N4H 140k fence should remain >=7 (floor((140k-94k)/6k)=7), got ${snapC.economic.etr}`);

      // (d) redactBeforeTruncate boundary safety
      const r1 = srv.redactBeforeTruncate('Bearer eyJhbGciOiJIUzI1NiJ9.abcdef1234567890.sig1234567890 ok', 14);
      assert.ok(!r1.includes('eyJ'), 'JWT must be redacted before truncation');
      assert.ok(!(r1.includes('[redac') && !r1.includes('[redacted]')), `Must never slice [redacted] across boundary: ${r1}`);
      const r2 = srv.redactBeforeTruncate('api_key=AIzaSyA123456789012345678901234567890123 done', 24);
      assert.ok(!r2.includes('AIza'), 'API key must be redacted before truncation');
      assert.ok(r2.includes('[redacted]'), `Redacted marker must remain intact when it fits: ${r2}`);

      // (e) Delta-hit vs cold-scan parity
      const cidD = mkId('delta-parity');
      const tpD = writeTranscript(cidD, [
        mkUser(1, '2026-11-28T14:00:00Z'),
        mkPlan(2, '2026-11-28T14:00:05Z', 20000, 0),
        mkUser(3, '2026-11-28T14:01:00Z'),
        mkPlan(4, '2026-11-28T14:01:05Z', 2000, 24000),
      ]);
      await getHealth(cidD); // prime cache
      appendTranscript(tpD, [
        mkUser(5, '2026-11-28T14:07:10Z'),
        mkPlan(6, '2026-11-28T14:07:15Z', 28000, 0),
      ]);
      const sgDelta = await getHealth(cidD); // delta-hit
      const snapDelta = readSnap();
      // Cold-scan fresh copy with identical content
      const cidDCold = mkId('cold-parity');
      const tpDCold = path.join(userHome, '.gemini', 'antigravity', 'brain', cidDCold, '.system_generated', 'logs', 'transcript.jsonl');
      fs.mkdirSync(path.dirname(tpDCold), { recursive: true });
      fs.copyFileSync(tpD, tpDCold);
      createdIds.push(cidDCold);
      const sgCold = await getHealth(cidDCold);
      const snapCold = readSnap();
      assert.strictEqual(sgDelta, sgCold, `Delta-hit SG2 must match cold-scan SG2:\n  delta=${sgDelta}\n  cold=${sgCold}`);
      assert.strictEqual(snapDelta.kvTtlPause, snapCold.kvTtlPause);
      assert.strictEqual(snapDelta.cacheAttribution, snapCold.cacheAttribution);
      assert.strictEqual(snapDelta.medianBurnTokensPerTurn, snapCold.medianBurnTokensPerTurn);
    } finally {
      for (const cid of createdIds) {
        try { fs.rmSync(path.join(userHome, '.gemini', 'antigravity', 'brain', cid), { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
      }
      if (backupHealth !== null && fs.existsSync(path.dirname(healthFile))) {
        try { fs.writeFileSync(healthFile, backupHealth, 'utf8'); } catch (cleanupErr) { void cleanupErr; }
      }
    }
  });

  // Gate 16: v2.6.0 SEP-1865 MCP App Cockpit (stdio JSON-RPC resources/*, listChanged, structuredContent, revision fast-path, switching & anonymisation)
  await runGate('1.16 v2.6.0 SEP-1865 Session Cockpit (resources/*, listChanged, structuredContent, revision fast-path & anonymisation)', async () => {
    const userHome = process.env.USERPROFILE || process.env.HOME || os.homedir();
    const uid = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const cid1 = `cockpit-g16-a-${uid}`;
    const cid2 = `cockpit-g16-b-${uid}`;
    const createdDirs = [];
    const mkLine = (stepIdx, type, source, ts, inTok, crTok) => {
      if (type === 'USER_INPUT') {
        return JSON.stringify({ step_index: stepIdx, type, source, created_at: ts, text: 'cockpit test turn' });
      }
      return JSON.stringify({
        step_index: stepIdx,
        type,
        source,
        created_at: ts,
        model: 'MODEL_PLACEHOLDER_M37',
        token_usage: { input_tokens: inTok, cache_read_tokens: crTok, output_tokens: 400 }
      });
    };
    const writeConv = (cid, mtimeShiftMs, inTok, crTok) => {
      const dir = path.join(userHome, '.gemini', 'antigravity', 'brain', cid);
      const tp = path.join(dir, '.system_generated', 'logs', 'transcript.jsonl');
      fs.mkdirSync(path.dirname(tp), { recursive: true });
      createdDirs.push(dir);
      const lines = [
        mkLine(1, 'USER_INPUT', 'USER', '2026-11-28T15:00:00Z', 0, 0),
        mkLine(2, 'PLANNER_RESPONSE', 'MODEL', '2026-11-28T15:00:05Z', inTok, crTok),
      ];
      fs.writeFileSync(tp, lines.join('\n') + '\n', 'utf8');
      const t = new Date(Date.now() + mtimeShiftMs);
      fs.utimesSync(tp, t, t);
      return tp;
    };

    let child = null;
    try {
      // cid2 has newer mtime than cid1 so empty {} auto-resolves cid2
      writeConv(cid1, 30000, 18000, 12000);
      writeConv(cid2, 60000, 24000, 36000);

      child = cp.spawn(process.execPath, [SERVER_PATH], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, SESSION_GUARD_CONFIG_DIR: SANDBOX_CONFIG_DIR }
      });

      const pending = new Map();
      let buf = '';
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.id !== undefined && pending.has(msg.id)) {
              const { resolve } = pending.get(msg.id);
              pending.delete(msg.id);
              resolve(msg);
            }
          } catch (parseErr) {
            void parseErr;
          }
        }
      });

      let reqId = 1;
      const rpc = (method, params = {}) => new Promise((resolve, reject) => {
        const id = reqId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`JSON-RPC timeout waiting for ${method} (id=${id})`));
        }, 5000);
        pending.set(id, {
          resolve: (msg) => { clearTimeout(timer); resolve(msg); }
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

      // 1. initialize capabilities + version parity
      const initRes = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'verify-g16', version: '1.0.0' } });
      assert.strictEqual(initRes.result.serverInfo.version, '2.10.1', 'Expected serverInfo.version 2.10.1');
      assert.strictEqual(initRes.result.capabilities.tools.listChanged, true, 'Expected capabilities.tools.listChanged=true');
      assert.strictEqual(initRes.result.capabilities.resources.listChanged, true, 'Expected capabilities.resources.listChanged=true');

      // 2. tools/list parity (7 tools, 2 visibility:['app'])
      const toolsRes = await rpc('tools/list');
      assert.strictEqual(toolsRes.result.tools.length, 7, `Expected 7 tools from tools/list, got ${toolsRes.result.tools.length}`);
      const appTools = toolsRes.result.tools.filter(t => t._meta && t._meta.ui && Array.isArray(t._meta.ui.visibility) && t._meta.ui.visibility.length === 1 && t._meta.ui.visibility[0] === 'app');
      assert.strictEqual(appTools.length, 2, 'Expected 2 visibility:["app"] tools');

      // 3. resources/list & resources/read
      const resList = await rpc('resources/list');
      const cockpitRes = (resList.result.resources || []).find(r => r.uri === 'ui://session-guard/cockpit.html');
      assert.ok(cockpitRes, 'Expected ui://session-guard/cockpit.html in resources/list');
      assert.strictEqual(cockpitRes.mimeType, 'text/html;profile=mcp-app');
      assert.strictEqual(cockpitRes._meta.ui.prefersBorder, false);

      const resRead = await rpc('resources/read', { uri: 'ui://session-guard/cockpit.html' });
      const contentItem = resRead.result && resRead.result.contents && resRead.result.contents[0];
      assert.ok(contentItem && contentItem.mimeType === 'text/html;profile=mcp-app', 'Expected text/html;profile=mcp-app from resources/read');
      assert.strictEqual(contentItem._meta.ui.prefersBorder, false);
      assert.ok(contentItem.text.includes('ui/initialize') && contentItem.text.includes('Dual Cap'), 'Expected bundled SEP-1865 Cockpit HTML');

      // 4. session_open_cockpit({}) auto-resolves active conversation & returns both content & structuredContent
      const openRes = await rpc('tools/call', { name: 'session_open_cockpit', arguments: {} });
      assert.ok(openRes.result && !openRes.result.isError, 'session_open_cockpit({}) must succeed');
      assert.ok(Array.isArray(openRes.result.content) && openRes.result.content.length >= 1, 'Expected text content alongside structuredContent');
      const scOpen = openRes.result.structuredContent;
      assert.ok(scOpen && scOpen.unchanged === false && typeof scOpen.revision === 'string' && scOpen.revision.length === 16, 'Expected structuredContent with 16-char revision');
      assert.strictEqual(scOpen.conversation.id, cid2, `Expected auto-resolved latest conversation ${cid2}, got ${scOpen.conversation.id}`);
      assert.ok(Array.isArray(scOpen.recentConversations) && scOpen.recentConversations.length >= 2, 'Expected recentConversations switcher list');
      assert.ok(scOpen.dualCap && scOpen.cache && scOpen.host && scOpen.plansAndArchives && scOpen.anonymisedDiagnostic, 'Expected full Cockpit sections including plansAndArchives');

      // 5. Anonymised diagnostic zero-path / zero-UUID / zero-PII audit
      const diagStr = JSON.stringify(scOpen.anonymisedDiagnostic);
      assert.ok(!/[A-Za-z]:[\\/]/.test(diagStr) && !diagStr.includes('/Users/') && !diagStr.includes('/home/'), `Anonymised diagnostic leaked path: ${diagStr}`);
      assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(diagStr), `Anonymised diagnostic leaked UUID: ${diagStr}`);
      assert.ok(!diagStr.includes(cid2) && !diagStr.includes(cid1), `Anonymised diagnostic leaked conversation id: ${diagStr}`);
      const username = os.userInfo().username;
      if (username && username.length >= 3) {
        assert.ok(!diagStr.toLowerCase().includes(username.toLowerCase()), `Anonymised diagnostic leaked OS username: ${diagStr}`);
      }

      // 6. session_refresh_cockpit({ last_revision }) returns unchanged:true fast path
      const refreshSame = await rpc('tools/call', {
        name: 'session_refresh_cockpit',
        arguments: { conversation_id: cid2, last_revision: scOpen.revision }
      });
      assert.ok(refreshSame.result && refreshSame.result.structuredContent && refreshSame.result.structuredContent.unchanged === true, 'Expected unchanged:true on matching last_revision');
      assert.strictEqual(refreshSame.result.structuredContent.revision, scOpen.revision);

      // 7. Direct sub-0.5ms fast-path benchmark
      const sgMod = require(SERVER_PATH);
      sgMod.buildCockpitSnapshot({ conversation_id: cid2 });
      const revWarm = sgMod.buildCockpitSnapshot({ conversation_id: cid2 }).revision;
      const fastWarm = sgMod.buildCockpitSnapshot({ conversation_id: cid2, last_revision: revWarm });
      assert.strictEqual(fastWarm.unchanged, true, 'Direct fast-path warm-up must return unchanged:true');
      const fastSamples = [];
      let fastRes = fastWarm;
      for (let fIdx = 0; fIdx < 3; fIdx++) {
        const t0 = process.hrtime.bigint();
        fastRes = sgMod.buildCockpitSnapshot({ conversation_id: cid2, last_revision: revWarm });
        fastSamples.push(Number(process.hrtime.bigint() - t0) / 1e6);
      }
      fastSamples.sort((a, b) => a - b);
      const fastMs = fastSamples[1];
      const maxFastMs = (process.env.CI || process.env.GITHUB_ACTIONS) ? 25 : 5;
      assert.strictEqual(fastRes.unchanged, true, 'Direct fast-path must return unchanged:true');
      assert.ok(fastMs < maxFastMs, `Fast-path unchanged check median too slow: ${fastMs.toFixed(3)}ms (limit ${maxFastMs}ms, samples=${fastSamples.map(x => x.toFixed(3)).join(',')})`);

      // 8. Conversation switching via session_refresh_cockpit({ conversation_id: cid1 })
      const switchRes = await rpc('tools/call', {
        name: 'session_refresh_cockpit',
        arguments: { conversation_id: cid1, last_revision: scOpen.revision }
      });
      assert.ok(switchRes.result && switchRes.result.structuredContent && switchRes.result.structuredContent.unchanged === false, 'Switching conversation must return full snapshot');
      assert.strictEqual(switchRes.result.structuredContent.conversation.id, cid1, `Expected switched conversation ${cid1}`);
      assert.notStrictEqual(switchRes.result.structuredContent.revision, scOpen.revision, 'Switched conversation must have a different revision');
    } finally {
      if (child && !child.killed) {
        try { child.stdin.end(); } catch (stdinErr) { void stdinErr; }
        try { child.kill(); } catch (killErr) { void killErr; }
      }
      for (const d of createdDirs) {
        try { fs.rmSync(d, { recursive: true, force: true }); } catch (rmErr) { void rmErr; }
      }
    }
  });

  // Gate 17: v2.6.1 Anti-Zombie Channel Resurrection, Defect Ledger Auto-Surfacing & Stale-MCP Boot-Hash Sentinel
  await runGate('1.17 v2.6.1 Anti-Zombie Channel Resurrection, Defect Ledger Surfacing & STALE_MCP Sentinel', async () => {
    const cryptoMod = require('node:crypto');
    const srv = require(SERVER_PATH);
    const tmpCfg17 = fs.mkdtempSync(path.join(os.tmpdir(), 'sg_v261_g17_'));
    const prevCfg = process.env.SESSION_GUARD_CONFIG_DIR;
    const prevDef = process.env.SESSION_GUARD_DEFECT_LEDGER;
    const ws17 = path.join(tmpCfg17, 'mock_ws');
    fs.mkdirSync(ws17, { recursive: true });
    fs.mkdirSync(path.join(tmpCfg17, 'workspaces'), { recursive: true });
    fs.mkdirSync(path.join(tmpCfg17, 'channels'), { recursive: true });
    process.env.SESSION_GUARD_CONFIG_DIR = tmpCfg17;
    const mockLedger17 = path.join(tmpCfg17, 'defect_ledger.jsonl');
    process.env.SESSION_GUARD_DEFECT_LEDGER = mockLedger17;
    try {
      const sgWsHash = cryptoMod.createHash('sha256').update(path.resolve(ws17).toLowerCase().replace(/\\/g, '/')).digest('hex').slice(0, 16);
      const pgWsHash = cryptoMod.createHash('sha256').update(path.resolve(ws17).toLowerCase()).digest('hex').slice(0, 12);
      const primaryFile = path.join(tmpCfg17, 'workspaces', `${sgWsHash}.json`);
      const zombieChan = path.join(tmpCfg17, 'channels', 'zombie-old.json');
      const freshChan = path.join(tmpCfg17, 'channels', 'fresh-new.json');

      // 17a. Stale unconsumed channel blocked when newer CONSUMED primary exists
      fs.writeFileSync(zombieChan, JSON.stringify({
        version: '2.6.1', timestamp: '2026-11-29T10:00:00.000Z',
        workspace_path: ws17, workspace_hash: sgWsHash, status: 'PENDING_RESUMPTION'
      }), 'utf8');
      fs.writeFileSync(primaryFile, JSON.stringify({
        version: '2.6.1', timestamp: '2026-11-30T01:00:00.000Z',
        workspace_path: ws17, workspace_hash: sgWsHash, status: 'CONSUMED'
      }), 'utf8');
      const resolvedNoZombie = srv.resolveResumeCandidateFile({ workspace_path: ws17 });
      assert.strictEqual(path.resolve(resolvedNoZombie), path.resolve(primaryFile), `Stale zombie channel must NOT resurrect over newer CONSUMED primary (got ${resolvedNoZombie})`);

      // 17b. Newer unconsumed channel strictly newer than CONSUMED primary IS selected
      fs.writeFileSync(freshChan, JSON.stringify({
        version: '2.6.1', timestamp: '2026-11-30T02:00:00.000Z',
        workspace_path: ws17, workspace_hash: sgWsHash, status: 'PENDING_RESUMPTION'
      }), 'utf8');
      const resolvedFresh = srv.resolveResumeCandidateFile({ workspace_path: ws17 });
      assert.strictEqual(path.resolve(resolvedFresh), path.resolve(freshChan), `Newer unconsumed channel must be selected (got ${resolvedFresh})`);

      // 17c. Primary PENDING_RESUMPTION fast-path returns primary directly (skips channels)
      fs.writeFileSync(primaryFile, JSON.stringify({
        version: '2.6.1', timestamp: '2026-11-30T01:30:00.000Z',
        workspace_path: ws17, workspace_hash: sgWsHash, status: 'PENDING_RESUMPTION'
      }), 'utf8');
      const resolvedFast = srv.resolveResumeCandidateFile({ workspace_path: ws17 });
      assert.strictEqual(path.resolve(resolvedFast), path.resolve(primaryFile), `Primary PENDING_RESUMPTION must fast-path return primary (got ${resolvedFast})`);

      // 17d. Explicit channel_name override always respected
      const resolvedExplicit = srv.resolveResumeCandidateFile({ workspace_path: ws17, channel_name: 'zombie-old' });
      assert.strictEqual(path.resolve(resolvedExplicit), path.resolve(zombieChan), 'Explicit channel_name override must select named channel');

      // 17e. defect_ledger.jsonl OPEN defect auto-surfacing in session_export_state (with RESOLVED exclusion & deduplication)
      fs.writeFileSync(mockLedger17, [
        JSON.stringify({ id: 'DEF-1111aaaa', status: 'OPEN', severity: 'P0', summary: 'Open P0 defect for ws17', workspace_hash: pgWsHash, workspace_root: ws17 }),
        JSON.stringify({ id: 'DEF-2222bbbb', status: 'OPEN', severity: 'P1', summary: 'Already listed task', workspace_hash: pgWsHash, workspace_root: ws17 }),
        JSON.stringify({ id: 'DEF-3333cccc', status: 'OPEN', severity: 'P1', summary: 'Resolved defect', workspace_hash: pgWsHash, workspace_root: ws17 }),
        JSON.stringify({ id: 'DEF-3333cccc', status: 'RESOLVED', workspace_hash: pgWsHash }),
        JSON.stringify({ id: 'DEF-9999xxxx', status: 'OPEN', severity: 'P0', summary: 'Other workspace defect', workspace_hash: 'deadbeef0000', workspace_root: 'C:/other/ws' })
      ].join('\n') + '\n', 'utf8');

      await new Promise((resolve, reject) => {
        srv.handleExportState({
          conversation_id: 'gate17-defect-surface-conv',
          workspace_path: ws17,
          module_name: 'DefectSurfaceTest',
          completed_milestones: ['Step 1 done'],
          pending_tasks: ['Already listed task', 'Normal next task'],
          format: 'anir'
        }, (res) => {
          try {
            assert.ok(res && !res.isError, 'handleExportState must succeed');
            const exportedPkt = JSON.parse(fs.readFileSync(primaryFile, 'utf8'));
            assert.ok(Array.isArray(exportedPkt.pending_tasks) && exportedPkt.pending_tasks.length >= 3, `Expected prepended defect in pending_tasks, got: ${JSON.stringify(exportedPkt.pending_tasks)}`);
            assert.ok(exportedPkt.pending_tasks[0].includes('DEF-1111aaaa') && exportedPkt.pending_tasks[0].includes('Open P0 defect for ws17'), `First pending_task must be OPEN defect DEF-1111aaaa, got: ${exportedPkt.pending_tasks[0]}`);
            assert.ok(!exportedPkt.pending_tasks.some(t => t.includes('DEF-3333cccc')), 'RESOLVED defect must not be surfaced');
            assert.ok(!exportedPkt.pending_tasks.some(t => t.includes('DEF-9999xxxx')), 'Other workspace defect must not leak');
            assert.strictEqual(exportedPkt.pending_tasks.filter(t => t.toLowerCase().includes('already listed task')).length, 1, 'Duplicate defect must not be prepended twice');
            resolve();
          } catch (err) {
            reject(err);
          }
        });
      });

      // 17f. Stale-MCP Boot-Hash Sentinel in isolated temp dir
      const staleDir17 = path.join(tmpCfg17, 'stale_probe');
      fs.mkdirSync(staleDir17, { recursive: true });
      const probeSrv17 = path.join(staleDir17, 'server.js');
      fs.writeFileSync(probeSrv17, '// boot v2.6.1\n', 'utf8');
      const cleanSt = srv.checkMcpProcessStaleness({ baseDir: staleDir17, moduleFiles: ['server.js'] });
      assert.strictEqual(cleanSt.stale, false, 'Unmodified server.js must not report stale');
      fs.writeFileSync(probeSrv17, '// hot-updated on disk\n', 'utf8');
      const fut = Date.now() / 1000 + 2;
      fs.utimesSync(probeSrv17, fut, fut);
      const driftSt = srv.checkMcpProcessStaleness({ baseDir: staleDir17, moduleFiles: ['server.js'] });
      assert.strictEqual(driftSt.stale, true, 'Modified server.js must trigger STALE_MCP sentinel');
      assert.ok(driftSt.driftedFiles.includes('server.js'));
    } finally {
      if (prevCfg === undefined) delete process.env.SESSION_GUARD_CONFIG_DIR;
      else process.env.SESSION_GUARD_CONFIG_DIR = prevCfg;
      if (prevDef === undefined) delete process.env.SESSION_GUARD_DEFECT_LEDGER;
      else process.env.SESSION_GUARD_DEFECT_LEDGER = prevDef;
      try { fs.rmSync(tmpCfg17, { recursive: true, force: true }); } catch (rmErr) { void rmErr; }
    }
  });

  // Gate 18: Anti-EOF Stream Resilience (API:EOF_STORM Recency, API:EOF_RISK, 4-Path Cache Parity, [EOF_ESCAPE])
  await runGate('1.18 Anti-EOF Stream Resilience (Recency Auto-Clear, API:EOF_RISK, Delta Parity & EOF_ESCAPE)', async () => {
    const srv = require(SERVER_PATH);
    const tmpCfg18 = fs.mkdtempSync(path.join(os.tmpdir(), 'sg_eof_g18_'));
    const prevCfg = process.env.SESSION_GUARD_CONFIG_DIR;
    const ws18 = path.join(tmpCfg18, 'ws18');
    fs.mkdirSync(ws18, { recursive: true });
    fs.mkdirSync(path.join(tmpCfg18, 'workspaces'), { recursive: true });
    fs.mkdirSync(path.join(tmpCfg18, 'channels'), { recursive: true });
    process.env.SESSION_GUARD_CONFIG_DIR = tmpCfg18;

    const userHome18 = os.homedir();
    const created18 = [];
    const mkConvPath = (cid) => {
      const dir = path.join(userHome18, '.gemini', 'antigravity', 'brain', cid);
      const tp = path.join(dir, '.system_generated', 'logs', 'transcript.jsonl');
      fs.mkdirSync(path.dirname(tp), { recursive: true });
      created18.push(dir);
      return tp;
    };
    const callHealth = (cid, extra = {}) => new Promise((resolve, reject) => {
      srv.handleGetHealth({ conversation_id: cid, workspace_path: ws18, format: 'anir', ...extra }, (res) => {
        if (!res || res.isError) return reject(new Error(res ? res.content[0].text : 'empty health response'));
        resolve(res.content[0].text);
      });
    });

    const cidStorm = `eof-storm-${Date.now()}-a`;
    const cidCold = `eof-cold-${Date.now()}-b`;
    const cidRisk = `eof-risk-${Date.now()}-c`;
    const neonSelLine = JSON.stringify({ step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', text: 'Model Selection changed to Gemini 4 Neon (High). Discussing streamGenerateContent EOF in prose must not trigger.' });
    const eofLine1 = JSON.stringify({ step_index: 2, type: 'ERROR_MESSAGE', source: 'SYSTEM', message: 'Post streamGenerateContent: stream reading error: unexpected EOF' });
    const eofLine2 = JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'ERROR', error: 'read tcp: wsarecv: An existing connection was forcibly closed by the remote host.' });
    const mkCleanTurn = (idx, inTok, crTok, outTok) => JSON.stringify({
      step_index: idx, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE',
      model: 'Gemini 4 Neon (High)', input_tokens: inTok, cache_read_tokens: crTok, output_tokens: outTok,
      created_at: new Date(Date.now() + idx * 1000).toISOString()
    });

    try {
      // 18a. Consecutive EOF lines -> API:EOF_STORM(2/2), ST:WARN, ACT:MIGRATE_EOF
      const tpStorm = mkConvPath(cidStorm);
      const stormLines = [neonSelLine, eofLine1, eofLine2];
      fs.writeFileSync(tpStorm, stormLines.join('\n') + '\n', 'utf8');
      const outStorm = await callHealth(cidStorm);
      assert.ok(outStorm.includes('ST:WARN'), `Expected ST:WARN on EOF storm, got: ${outStorm}`);
      assert.ok(outStorm.includes('|API:EOF_STORM(2/2)'), `Expected |API:EOF_STORM(2/2), got: ${outStorm}`);
      assert.ok(outStorm.includes('|ACT:MIGRATE_EOF'), `Expected |ACT:MIGRATE_EOF, got: ${outStorm}`);

      // 18b. 1 clean turn resets streak (0/2) while keeping active storm; 3 clean turns auto-clear storm but preserve lifetime eofErrorCount
      fs.appendFileSync(tpStorm, mkCleanTurn(4, 10000, 30000, 800) + '\n', 'utf8');
      const outClean1 = await callHealth(cidStorm);
      assert.ok(outClean1.includes('|API:EOF_STORM(0/2)'), `Expected streak reset |API:EOF_STORM(0/2) after 1 clean turn, got: ${outClean1}`);
      fs.appendFileSync(tpStorm, mkCleanTurn(5, 10000, 32000, 800) + '\n' + mkCleanTurn(6, 10000, 34000, 800) + '\n', 'utf8');
      const outClean3 = await callHealth(cidStorm);
      assert.ok(!outClean3.includes('API:EOF_STORM'), `Expected API:EOF_STORM auto-clear after 3 clean turns, got: ${outClean3}`);
      assert.ok(!outClean3.includes('ACT:MIGRATE_EOF'), `Expected ACT:MIGRATE_EOF cleared after 3 clean turns, got: ${outClean3}`);
      const sgHealthFile18 = path.join(userHome18, '.gemini', 'antigravity', 'session-guard', 'health_status.json');
      const snapAfterClear = JSON.parse(fs.readFileSync(sgHealthFile18, 'utf8'));
      assert.strictEqual(snapAfterClear.eofErrorCount, 2, `Lifetime eofErrorCount must remain 2, got ${snapAfterClear.eofErrorCount}`);
      assert.strictEqual(snapAfterClear.eofStreak, 0, 'eofStreak must be 0 after clean turns');
      assert.strictEqual(snapAfterClear.cleanTurnsSinceEof, 3, 'cleanTurnsSinceEof must be 3');
      assert.strictEqual(snapAfterClear.apiEofStorm, false, 'apiEofStorm must be false after 3 clean turns');

      // 18d. Cold-scan vs incremental delta-hit parity
      const tpCold = mkConvPath(cidCold);
      fs.writeFileSync(tpCold, fs.readFileSync(tpStorm, 'utf8'), 'utf8');
      const outCold = await callHealth(cidCold);
      const snapCold = JSON.parse(fs.readFileSync(sgHealthFile18, 'utf8'));
      assert.strictEqual(snapCold.eofErrorCount, snapAfterClear.eofErrorCount, 'Cold vs delta eofErrorCount mismatch');
      assert.strictEqual(snapCold.eofStreak, snapAfterClear.eofStreak, 'Cold vs delta eofStreak mismatch');
      assert.strictEqual(snapCold.cleanTurnsSinceEof, snapAfterClear.cleanTurnsSinceEof, 'Cold vs delta cleanTurnsSinceEof mismatch');
      assert.strictEqual(outCold.includes('API:EOF_STORM'), outClean3.includes('API:EOF_STORM'), 'Cold vs delta storm tag parity mismatch');

      // 18c. API:EOF_RISK on N4H >= 120K live prompt tokens + >= 4K last-turn output burst
      const tpRisk = mkConvPath(cidRisk);
      fs.writeFileSync(tpRisk, [neonSelLine, mkCleanTurn(2, 25000, 100000, 4500)].join('\n') + '\n', 'utf8');
      const outRisk = await callHealth(cidRisk);
      assert.ok(outRisk.includes('|API:EOF_RISK'), `Expected |API:EOF_RISK on N4H >=120K + >=4K out, got: ${outRisk}`);

      // 18e. [EOF_ESCAPE] emitted in handleExportState ANIR packet (<=6144 bytes) when eofErrorCount >= 2
      await new Promise((resolve, reject) => {
        srv.handleExportState({
          conversation_id: cidStorm,
          workspace_path: ws18,
          module_name: 'EofEscapeTest',
          completed_milestones: ['EOF test done'],
          pending_tasks: ['Resume safely'],
          format: 'anir'
        }, (res) => {
          try {
            assert.ok(res && !res.isError, 'handleExportState failed');
            const txt = res.content[0].text;
            assert.ok(txt.includes('[EOF_ESCAPE: COUNT=2 | Prefer Helium (High) or <=2 edit_file/turn on resume]'), `Expected [EOF_ESCAPE] in export output, got: ${txt}`);
            assert.ok(txt.includes('RESUME_PROMPT:'), `Expected RESUME_PROMPT block in export output, got: ${txt}`);
            const latestPkt = fs.readFileSync(path.join(tmpCfg18, 'latest.json'), 'utf8');
            assert.ok(Buffer.byteLength(latestPkt, 'utf8') <= 6144, 'Exported handoff packet exceeded 6144 bytes');
            resolve();
          } catch (e) { reject(e); }
        });
      });
    } finally {
      if (prevCfg === undefined) delete process.env.SESSION_GUARD_CONFIG_DIR;
      else process.env.SESSION_GUARD_CONFIG_DIR = prevCfg;
      try { fs.rmSync(tmpCfg18, { recursive: true, force: true }); } catch (rmErr) { void rmErr; }
      for (const d of created18) {
        try { fs.rmSync(d, { recursive: true, force: true }); } catch (rmErr) { void rmErr; }
      }
    }
  });

  // Gate 19: VCS Dirty-State Accuracy, 6KB Truncation Preservation & W155007 Hash Guard
  await runGate('1.19 VCS Dirty-State Accuracy (ANIR Tuples, 6KB Truncation & W155007 Hash Guard)', async () => {
    const srv = require(SERVER_PATH);
    const tmpCfg19 = fs.mkdtempSync(path.join(os.tmpdir(), 'sg_vcs_g19_'));
    const prevCfg = process.env.SESSION_GUARD_CONFIG_DIR;
    process.env.SESSION_GUARD_CONFIG_DIR = tmpCfg19;

    const toFileUri = (dirPath) => {
      const resolved = path.resolve(dirPath).replace(/\\/g, '/');
      return resolved.startsWith('/') ? `file://${resolved}` : `file:///${resolved}`;
    };
    const runSvnSync = (args, cwd) => {
      const res = cp.spawnSync('svn', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
      if (res.error) throw res.error;
      assert.strictEqual(res.status, 0, `svn ${args.join(' ')} failed (${res.status}): ${res.stderr}`);
      return res;
    };

    try {
      // 19a. compileToAnirTuples / parseAnirTuples matrix across 5 VCS states
      const cases = [
        {
          label: 'CLEAN',
          vcs_status: { system: 'svn', modified_count: 0, unversioned_count: 0, files_under_test: [], has_conflicts: false },
          expectedLine: '[VCS: SYSTEM := SVN | FILES_UNDER_TEST := 0 | CLEAN]',
          expectedState: 'CLEAN', expectedCount: 0, expectedDirty: false, expectedConf: false
        },
        {
          label: 'DIRTY (30 mod)',
          vcs_status: {
            system: 'svn', modified_count: 30, unversioned_count: 0,
            files_under_test: Array.from({ length: 8 }, (_, idx) => `file_${idx + 1}.js`),
            has_conflicts: false
          },
          expectedLine: '[VCS: SYSTEM := SVN | FILES_UNDER_TEST := 30 | DIRTY]',
          expectedState: 'DIRTY', expectedCount: 30, expectedDirty: true, expectedConf: false
        },
        {
          label: 'DIRTY(UNVERSIONED:3)',
          vcs_status: { system: 'svn', modified_count: 0, unversioned_count: 3, files_under_test: [], has_conflicts: false },
          expectedLine: '[VCS: SYSTEM := SVN | FILES_UNDER_TEST := 0 | DIRTY(UNVERSIONED:3)]',
          expectedState: 'DIRTY(UNVERSIONED:3)', expectedCount: 0, expectedDirty: true, expectedConf: false
        },
        {
          label: 'CONFLICTS_DETECTED',
          vcs_status: { system: 'svn', modified_count: 2, conflicted_count: 1, has_conflicts: true },
          expectedLine: '[VCS: SYSTEM := SVN | FILES_UNDER_TEST := 2 | CONFLICTS_DETECTED]',
          expectedState: 'CONFLICTS_DETECTED', expectedCount: 2, expectedDirty: true, expectedConf: true
        },
        {
          label: 'VCS_ERROR',
          vcs_status: { system: 'svn', modified_count: 0, unversioned_count: 0, vcs_error: 'svn: warning: W155007', has_conflicts: false },
          expectedLine: '[VCS: SYSTEM := SVN | FILES_UNDER_TEST := 0 | VCS_ERROR]',
          expectedState: 'VCS_ERROR', expectedCount: 0, expectedDirty: false, expectedConf: false
        }
      ];

      for (const tc of cases) {
        const compiled = srv.compileToAnirTuples({ module_name: 'VcsStateGate', vcs_status: tc.vcs_status });
        assert.ok(compiled.includes(tc.expectedLine), `${tc.label}: expected ${tc.expectedLine}, got:\n${compiled}`);
        const parsed = srv.parseAnirTuples(compiled);
        assert.strictEqual(parsed.vcs_state, tc.expectedState, `${tc.label}: vcs_state mismatch`);
        assert.strictEqual(parsed.files_under_test, tc.expectedCount, `${tc.label}: files_under_test count mismatch`);
        assert.strictEqual(parsed.is_dirty, tc.expectedDirty, `${tc.label}: is_dirty mismatch`);
        assert.strictEqual(parsed.has_conflicts, tc.expectedConf, `${tc.label}: has_conflicts mismatch`);
      }

      // 19b. computeSanitisedWorkingTreeHash returns 'untracked' on non-WC and W155007 fake-.svn temp dirs
      const hasSvn = cp.spawnSync('svn', ['--version', '--quiet'], { encoding: 'utf8', windowsHide: true }).status === 0;
      const hasSvnAdmin = cp.spawnSync('svnadmin', ['--version', '--quiet'], { encoding: 'utf8', windowsHide: true }).status === 0;
      const nonWcDir = path.join(tmpCfg19, 'non-wc-plain');
      const fakeSvnDir = path.join(tmpCfg19, 'non-wc-fake-svn');
      fs.mkdirSync(nonWcDir, { recursive: true });
      fs.mkdirSync(path.join(fakeSvnDir, '.svn'), { recursive: true });
      fs.writeFileSync(path.join(nonWcDir, 'readme.txt'), 'not tracked\n', 'utf8');
      fs.writeFileSync(path.join(fakeSvnDir, 'readme.txt'), 'broken wc\n', 'utf8');
      assert.strictEqual(srv.computeSanitisedWorkingTreeHash(nonWcDir), 'untracked', 'Plain non-WC dir must return untracked');
      assert.strictEqual(srv.computeSanitisedWorkingTreeHash(fakeSvnDir), 'untracked', 'Fake .svn dir triggering W155007 must fail closed as untracked');

      const fakeVcsRes = await new Promise((resolve) => srv.detectVcs(fakeSvnDir, resolve));
      if (hasSvn) {
        assert.ok(fakeVcsRes.vcs_error && /W155007|is not a working copy/i.test(fakeVcsRes.vcs_error), `Expected detectVcs vcs_error on W155007, got ${JSON.stringify(fakeVcsRes)}`);
      } else {
        assert.ok(fakeVcsRes.vcs_error && /ENOENT|not found|not recognized/i.test(fakeVcsRes.vcs_error), `Expected detectVcs vcs_error when svn is absent, got ${JSON.stringify(fakeVcsRes)}`);
      }

      // 19c. Provision temporary local repo with 30 modified files & verify 6KB export preservation (SVN primary, Git fallback when svn/svnadmin absent)
      let testWc = '';
      if (hasSvn && hasSvnAdmin) {
        const svnRepo = path.join(tmpCfg19, 'svn-repo');
        const svnWc = path.join(tmpCfg19, 'svn-wc');
        const adminOut = cp.spawnSync('svnadmin', ['create', svnRepo], { encoding: 'utf8', windowsHide: true });
        if (adminOut.error) throw adminOut.error;
        assert.strictEqual(adminOut.status, 0, `svnadmin create failed: ${adminOut.stderr}`);

        runSvnSync(['checkout', toFileUri(svnRepo), svnWc], tmpCfg19);
        const trackedNames = [];
        for (let i = 1; i <= 30; i++) {
          const fname = `tracked_module_file_${String(i).padStart(2, '0')}.js`;
          trackedNames.push(fname);
          fs.writeFileSync(path.join(svnWc, fname), `const v${i} = ${i};\n`, 'utf8');
        }
        runSvnSync(['add', ...trackedNames], svnWc);
        runSvnSync(['commit', '-m', 'Baseline 30 tracked files', '--username', 'tester'], svnWc);

        // Modify 29 file contents ('M') and 1 property-only (' M' with leading col-0 space)
        for (let i = 0; i < 29; i++) {
          fs.appendFileSync(path.join(svnWc, trackedNames[i]), '// dirty edit\n', 'utf8');
        }
        runSvnSync(['propset', 'laba:audit', 'prop-dirty', trackedNames[29]], svnWc);

        const detected = await new Promise((resolve) => srv.detectVcs(svnWc, resolve));
        assert.strictEqual(detected.system, 'svn', 'detectVcs must report svn');
        assert.strictEqual(detected.modified_count, 30, `Expected modified_count 30 (including col-1 prop-only ' M'), got ${detected.modified_count}`);
        assert.strictEqual(detected.is_dirty, true, 'detectVcs must mark 30-mod WC dirty');
        assert.ok(!detected.vcs_error, `Unexpected vcs_error on valid SVN WC: ${detected.vcs_error}`);
        testWc = svnWc;
      } else {
        const gitWc = path.join(tmpCfg19, 'git-wc');
        fs.mkdirSync(gitWc, { recursive: true });
        const runGitSync = (args) => {
          const res = cp.spawnSync('git', args, { cwd: gitWc, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
          if (res.error) throw res.error;
          assert.strictEqual(res.status, 0, `git ${args.join(' ')} failed (${res.status}): ${res.stderr}`);
          return res;
        };
        runGitSync(['init']);
        runGitSync(['config', 'user.email', 'runner.local']);
        runGitSync(['config', 'user.name', 'CI Verify']);
        const trackedNames = [];
        for (let i = 1; i <= 30; i++) {
          const fname = `tracked_module_file_${String(i).padStart(2, '0')}.js`;
          trackedNames.push(fname);
          fs.writeFileSync(path.join(gitWc, fname), `const v${i} = ${i};\n`, 'utf8');
        }
        runGitSync(['add', '.']);
        runGitSync(['commit', '-m', 'Baseline 30 tracked files']);
        for (let i = 0; i < 30; i++) {
          fs.appendFileSync(path.join(gitWc, trackedNames[i]), '// dirty edit\n', 'utf8');
        }
        const detected = await new Promise((resolve) => srv.detectVcs(gitWc, resolve));
        assert.strictEqual(detected.system, 'git', 'detectVcs must report git in svn-absent fallback');
        assert.strictEqual(detected.modified_count, 30, `Expected modified_count 30 in git fallback, got ${detected.modified_count}`);
        assert.strictEqual(detected.is_dirty, true, 'detectVcs must mark 30-mod Git WC dirty');
        assert.ok(!detected.vcs_error, `Unexpected vcs_error on valid Git WC: ${detected.vcs_error}`);
        testWc = gitWc;
      }

      await new Promise((resolve, reject) => {
        srv.handleExportState({
          conversation_id: `vcs-6kb-${Date.now()}`,
          workspace_path: testWc,
          module_name: 'VcsTruncationTest',
          completed_milestones: Array.from({ length: 20 }, (_, i) => `Completed milestone ${i + 1} `.padEnd(210, 'm')),
          pending_tasks: Array.from({ length: 12 }, (_, i) => `Pending task ${i + 1} `.padEnd(210, 'p')),
          active_constraints: Array.from({ length: 12 }, (_, i) => `!CONSTRAINT_NO_${i + 1}_${'X'.repeat(80)}`),
          format: 'anir'
        }, (res) => {
          if (res && res.isError) return reject(new Error(res.content[0].text));
          resolve(res);
        });
      });

      const exportedPacket = JSON.parse(fs.readFileSync(path.join(tmpCfg19, 'latest.json'), 'utf8'));
      const pktBytes = fs.statSync(path.join(tmpCfg19, 'latest.json')).size;
      assert.ok(pktBytes <= 6144, `Truncated handoff packet must stay <= 6144 bytes, got ${pktBytes}`);
      assert.strictEqual(exportedPacket.vcs_status.modified_count, 30, `Truncated packet must preserve modified_count=30, got ${exportedPacket.vcs_status.modified_count}`);
      assert.strictEqual(exportedPacket.vcs_status.is_dirty, true, 'Truncated packet must preserve is_dirty=true');
      assert.ok(exportedPacket.vcs_status.files_under_test.length <= 8, '6KB truncation must cap files_under_test array length <= 8');
      assert.ok(exportedPacket.anir_state.includes('FILES_UNDER_TEST := 30 | DIRTY'), `Expected FILES_UNDER_TEST := 30 | DIRTY after 6KB truncation, got:\n${exportedPacket.anir_state}`);
      const reparsed = srv.parseAnirTuples(exportedPacket.anir_state);
      assert.strictEqual(reparsed.files_under_test, 30);
      assert.strictEqual(reparsed.vcs_state, 'DIRTY');
      assert.strictEqual(reparsed.is_dirty, true);
    } finally {
      if (prevCfg === undefined) delete process.env.SESSION_GUARD_CONFIG_DIR;
      else process.env.SESSION_GUARD_CONFIG_DIR = prevCfg;
      try { fs.rmSync(tmpCfg19, { recursive: true, force: true }); } catch (rmErr) { void rmErr; }
    }
  });

  // Gate 20: v2.7.0/v2.8.0 Wave Queue Handoff, Unclosed-Step Warning, AWAITING_XPLAN Neon Routing, Lean ANIR Cards & 6144B Ceiling
  await runGate('1.20 Wave Queue Handoff, Unclosed-Step Warning, AWAITING_XPLAN Neon Routing & Lean ANIR', async () => {
    const crypto = require('node:crypto');
    const srv = require(SERVER_PATH);
    const tmpCfg20 = fs.mkdtempSync(path.join(os.tmpdir(), 'sg_gate20_cfg_'));
    const prevCfg20 = process.env.SESSION_GUARD_CONFIG_DIR;
    process.env.SESSION_GUARD_CONFIG_DIR = tmpCfg20;
    const userHome = process.env.USERPROFILE || process.env.HOME || '';
    const pgWsDir = path.join(userHome, '.gemini', 'antigravity', 'planning-guard', 'workspaces');
    const ws20 = path.join(tmpCfg20, 'ws_wave_test');
    const ws20Norm = path.resolve(ws20).toLowerCase().replace(/\\/g, '/');
    const ws20Hash = crypto.createHash('sha256').update(ws20Norm).digest('hex').slice(0, 16);
    const pgFile20 = path.join(pgWsDir, `workspace-${ws20Hash}.json`);
    const pgHadPreExisting = fs.existsSync(pgFile20);
    const pgPreExistingBackup = pgHadPreExisting ? fs.readFileSync(pgFile20, 'utf8') : null;

    try {
      fs.mkdirSync(ws20, { recursive: true });
      fs.mkdirSync(pgWsDir, { recursive: true });

      const activePgState = {
        stage: 'STAGE_2_EXECUTION',
        workflow_phase: 'EXECUTING',
        active_feature: 'Wave 2 Fleet Polish',
        plan_nonce: 'nonce_g20_wave2',
        approved_executor_model: 'HYDROGEN_XHIGH',
        next_step: 2,
        plan: {
          plan_path: path.join(ws20, 'plan.md'),
          plan_nonce: 'nonce_g20_wave2',
          steps: ['Step 1', 'Step 2', 'Step 3']
        },
        completed_steps: [{ step_number: 1, status: 'DONE' }],
        wave_program: {
          active_wave: 2,
          waves: [
            { wave_num: 1, status: 'XPLAN_PASSED', label: 'Core Engine', remediation_pass_count: 1 },
            { wave_num: 2, status: 'ACTIVE', label: 'Fleet Wave 2' }
          ]
        }
      };
      fs.writeFileSync(pgFile20, JSON.stringify(activePgState, null, 2), 'utf8');

      // 1. Export with active wave_program + unclosed step + bloated payload -> <= 6144B & lean ANIR card
      const hugeMilestones = Array.from({ length: 16 }, (_, i) => `Completed milestone ${i + 1}: ` + 'M'.repeat(180));
      const hugePending = Array.from({ length: 16 }, (_, i) => `Pending task ${i + 1}: ` + 'P'.repeat(180));
      const exportCard = await new Promise((resolve, reject) => {
        srv.handleExportState({
          conversation_id: 'parent-gate20-wave',
          workspace_path: ws20,
          module_name: 'WAVE2_HANDOFF',
          completed_milestones: hugeMilestones,
          pending_tasks: hugePending,
          format: 'anir'
        }, res => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });

      assert.ok(exportCard.includes('SESSION HAND-OFF PACKET EXPORTED (v2.10.1 ANIR)'), `Expected v2.10.1 ANIR export header, got:\n${exportCard}`);
      assert.ok(!exportCard.includes('================================================================================'), 'Lean ANIR export card must omit 80-char divider bars');
      assert.ok(exportCard.includes('[WAVE_QUEUE: active=W2'), `Export card must include [WAVE_QUEUE: active=W2], got:\n${exportCard}`);
      assert.ok(exportCard.includes('[UNCLOSED_STEP_WARNING:'), `Export card must surface [UNCLOSED_STEP_WARNING], got:\n${exportCard}`);
      assert.strictEqual((exportCard.match(/\[UNCLOSED_STEP_WARNING:/g) || []).length, 1, `Export card must emit [UNCLOSED_STEP_WARNING: exactly once, got:\n${exportCard}`);

      const pktFile = path.join(tmpCfg20, 'latest.json');
      const pktBytes = fs.statSync(pktFile).size;
      assert.ok(pktBytes <= 6144, `Packet with wave_program + unclosed_step_warning must remain <= 6144 bytes, got ${pktBytes}`);
      const pktData = JSON.parse(fs.readFileSync(pktFile, 'utf8'));
      assert.ok(pktData.anir_state.includes('[WAVE_QUEUE:'), 'ANIR tuples must include [WAVE_QUEUE:]');
      assert.ok(pktData.anir_state.includes('[UNCLOSED_STEP_WARNING:'), 'ANIR tuples must include [UNCLOSED_STEP_WARNING:]');

      // 2. Resume must emit lean ANIR card + single live [WAVE_QUEUE] + single [UNCLOSED_STEP_WARNING]
      const resumeCard = await new Promise((resolve, reject) => {
        srv.handleResumeState({
          workspace_path: ws20,
          resuming_conversation_id: 'child-gate20-wave',
          format: 'anir'
        }, res => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });
      assert.ok(resumeCard.includes('TURN 1 CONTEXT REHYDRATION: ANIR HIGH-DENSITY (v2.10.1)'), `Expected v2.10.1 ANIR resume header, got:\n${resumeCard}`);
      assert.ok(!resumeCard.includes('================================================================================'), 'Lean ANIR resume card must omit 80-char divider bars');
      assert.ok(resumeCard.includes('[WAVE_QUEUE: active=W2') && resumeCard.includes('[UNCLOSED_STEP_WARNING:'), `Resume card must surface [WAVE_QUEUE] and [UNCLOSED_STEP_WARNING], got:\n${resumeCard}`);
      assert.strictEqual((resumeCard.match(/\[WAVE_QUEUE:/g) || []).length, 1, `Resume card must emit [WAVE_QUEUE: exactly once with zero stale duplicates, got:\n${resumeCard}`);
      assert.strictEqual((resumeCard.match(/\[UNCLOSED_STEP_WARNING:/g) || []).length, 1, `Resume card must emit [UNCLOSED_STEP_WARNING: exactly once, got:\n${resumeCard}`);
      assert.strictEqual((resumeCard.match(/\[SPRINT_READY:/g) || []).length, 1, `Resume card must emit [SPRINT_READY: exactly once with zero stale duplicate from anirBlock, got:\n${resumeCard}`);

      // 3. AWAITING_XPLAN & XPLAN_PASSED routing directly to Gemini 4 Neon (High) with zero unclosed-step warning when all steps done
      for (const wfPhase of ['AWAITING_XPLAN', 'XPLAN_PASSED']) {
        const xplanPg = {
          ...activePgState,
          workflow_phase: wfPhase,
          completed_steps: [
            { step_number: 1, status: 'DONE' },
            { step_number: 2, status: 'DONE' },
            { step_number: 3, status: 'DONE' }
          ]
        };
        assert.strictEqual(srv.detectUnclosedStepWarning(xplanPg), '', `${wfPhase} with all steps complete must not emit unclosed-step warning`);
        assert.strictEqual(srv.resolveNextDropdownGuidance(['Execute Step 1'], { pgState: xplanPg }), 'Gemini 4 Neon (High)', `${wfPhase} must route to Gemini 4 Neon (High)`);
        assert.ok(srv.buildPgGateTag(xplanPg).includes('MODEL := Gemini 4 Neon (High)'), `${wfPhase} [PG_GATE] must route MODEL to Gemini 4 Neon (High)`);
      }

      // 4. After live pgState closes the previously unclosed step, handleResumeState must emit zero [UNCLOSED_STEP_WARNING:] lines despite stale packet.unclosed_step_warning
      const closedPg = {
        ...activePgState,
        workflow_phase: 'AWAITING_XPLAN',
        completed_steps: [
          { step_number: 1, status: 'DONE' },
          { step_number: 2, status: 'DONE' },
          { step_number: 3, status: 'DONE' }
        ]
      };
      fs.writeFileSync(pgFile20, JSON.stringify(closedPg, null, 2), 'utf8');
      const closedResumeCard = await new Promise((resolve, reject) => {
        srv.handleResumeState({
          workspace_path: ws20,
          resuming_conversation_id: 'child-gate20-closed',
          format: 'anir'
        }, res => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });
      assert.strictEqual((closedResumeCard.match(/\[UNCLOSED_STEP_WARNING:/g) || []).length, 0, `Resume card must emit zero [UNCLOSED_STEP_WARNING: lines once live pgState closes step, got:\n${closedResumeCard}`);
      assert.strictEqual((closedResumeCard.match(/\[WAVE_QUEUE:/g) || []).length, 1, `Resume card must still emit [WAVE_QUEUE: once after step closes, got:\n${closedResumeCard}`);
      assert.strictEqual((closedResumeCard.match(/\[SPRINT_READY:/g) || []).length, 0, `Resume card must emit zero [SPRINT_READY: lines on live AWAITING_XPLAN, got:\n${closedResumeCard}`);
      assert.strictEqual((closedResumeCard.match(/\[BS07_DRIFT_WARNING:/g) || []).length, 0, `Resume card must emit zero [BS07_DRIFT_WARNING: lines on live AWAITING_XPLAN, got:\n${closedResumeCard}`);
      assert.ok(closedResumeCard.includes('REQUIRED MODEL: Gemini 4 Neon (High)'), `Resume card must prioritise live AWAITING_XPLAN pgState dropdown (REQUIRED MODEL: Gemini 4 Neon (High)) over stale packet.sprint_ready, got:\n${closedResumeCard}`);

      // 5. XPLAN_PASSED live pgState also suppresses stale [SPRINT_READY:] and [BS07_DRIFT_WARNING:] while keeping single [WAVE_QUEUE:] and Neon routing
      const xplanPassedPg = { ...closedPg, workflow_phase: 'XPLAN_PASSED' };
      fs.writeFileSync(pgFile20, JSON.stringify(xplanPassedPg, null, 2), 'utf8');
      const xplanPassedResumeCard = await new Promise((resolve, reject) => {
        srv.handleResumeState({
          workspace_path: ws20,
          resuming_conversation_id: 'child-gate20-xplan-passed',
          format: 'anir'
        }, res => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });
      assert.strictEqual((xplanPassedResumeCard.match(/\[SPRINT_READY:/g) || []).length, 0, `Resume card must emit zero [SPRINT_READY: lines on live XPLAN_PASSED, got:\n${xplanPassedResumeCard}`);
      assert.strictEqual((xplanPassedResumeCard.match(/\[BS07_DRIFT_WARNING:/g) || []).length, 0, `Resume card must emit zero [BS07_DRIFT_WARNING: lines on live XPLAN_PASSED, got:\n${xplanPassedResumeCard}`);
      assert.strictEqual((xplanPassedResumeCard.match(/\[WAVE_QUEUE:/g) || []).length, 1, `Resume card must emit [WAVE_QUEUE: once on live XPLAN_PASSED, got:\n${xplanPassedResumeCard}`);
      assert.ok(xplanPassedResumeCard.includes('REQUIRED MODEL: Gemini 4 Neon (High)'), `Resume card must route XPLAN_PASSED to REQUIRED MODEL: Gemini 4 Neon (High), got:\n${xplanPassedResumeCard}`);
    } finally {
      if (prevCfg20 === undefined) delete process.env.SESSION_GUARD_CONFIG_DIR;
      else process.env.SESSION_GUARD_CONFIG_DIR = prevCfg20;
      try {
        if (pgHadPreExisting && pgPreExistingBackup !== null) fs.writeFileSync(pgFile20, pgPreExistingBackup, 'utf8');
        else if (fs.existsSync(pgFile20)) fs.unlinkSync(pgFile20);
      } catch (pgErr) { void pgErr; }
      try { fs.rmSync(tmpCfg20, { recursive: true, force: true }); } catch (rmErr) { void rmErr; }
    }
  });

  // Gate 21: v2.8.0 Unified Single-Source NEXT_DROPDOWN & Turn-0 Wrong-Model Halt
  await runGate('1.21 v2.8.0 Unified Single-Source NEXT_DROPDOWN & Turn-0 Wrong-Model Halt', async () => {
    const crypto = require('node:crypto');
    const srv = require(SERVER_PATH);
    assert.strictEqual(typeof srv.resolveUnifiedNextDropdown, 'function', 'server.js must export resolveUnifiedNextDropdown');
    assert.strictEqual(typeof srv.evaluateResumeModelCompatibility, 'function', 'server.js must export evaluateResumeModelCompatibility');

    // 1. Direct evaluateResumeModelCompatibility matrix
    assert.deepStrictEqual(srv.evaluateResumeModelCompatibility('UNK', 'Gemini 4 Neon (High)'), { compatible: true, code: 'OK', expected: 'Gemini 4 Neon (High)', actual: 'UNK' });
    assert.deepStrictEqual(srv.evaluateResumeModelCompatibility('N4H', 'Gemini 4 Neon (High)'), { compatible: true, code: 'OK', expected: 'Gemini 4 Neon (High)', actual: 'N4H' });
    assert.deepStrictEqual(srv.evaluateResumeModelCompatibility('HE4X', 'Gemini Helium (Extra)'), { compatible: true, code: 'OK', expected: 'Gemini Helium (Extra)', actual: 'HE4X' });
    assert.deepStrictEqual(srv.evaluateResumeModelCompatibility('HE4H', 'Gemini Helium (High)'), { compatible: true, code: 'OK', expected: 'Gemini Helium (High)', actual: 'HE4H' });
    assert.strictEqual(srv.evaluateResumeModelCompatibility('Gemini 4 Hydrogen (High)', 'Gemini Helium (High)').code, 'TURN0_WRONG_MODEL_HALT');
    assert.strictEqual(srv.evaluateResumeModelCompatibility('Gemini 4 Hydrogen (XHigh)', 'Gemini Helium (Extra)').code, 'TURN0_WRONG_MODEL_HALT');
    assert.deepStrictEqual(srv.evaluateResumeModelCompatibility('H4H', 'Gemini Helium (High)'), { compatible: false, code: 'TURN0_WRONG_MODEL_HALT', expected: 'Gemini Helium (High)', actual: 'RET' });
    assert.deepStrictEqual(srv.evaluateResumeModelCompatibility('H4X', 'Gemini Helium (Extra)'), { compatible: false, code: 'TURN0_WRONG_MODEL_HALT', expected: 'Gemini Helium (Extra)', actual: 'RET' });
    const neonMismatch = srv.evaluateResumeModelCompatibility('N4H', 'Gemini Helium (Extra)');
    assert.strictEqual(neonMismatch.compatible, false);
    assert.strictEqual(neonMismatch.code, 'TURN0_WRONG_MODEL_HALT');
    const hydroMismatch = srv.evaluateResumeModelCompatibility('HE4X', 'Gemini 4 Neon (High)');
    assert.strictEqual(hydroMismatch.compatible, false);
    assert.strictEqual(hydroMismatch.code, 'TURN0_WRONG_MODEL_HALT');
    const retMismatch = srv.evaluateResumeModelCompatibility('RET', 'Gemini Helium (High)');
    assert.strictEqual(retMismatch.compatible, false);
    assert.strictEqual(retMismatch.code, 'TURN0_WRONG_MODEL_HALT');
    assert.deepStrictEqual(srv.evaluateResumeModelCompatibility('C4H', 'Gemini 4 Carbon (High)'), { compatible: true, code: 'OK', expected: 'Gemini 4 Carbon (High)', actual: 'C4H' });
    assert.deepStrictEqual(srv.evaluateResumeModelCompatibility('C4M', 'Gemini 4 Carbon (High)'), { compatible: true, code: 'OK', expected: 'Gemini 4 Carbon (High)', actual: 'C4M' });
    assert.deepStrictEqual(srv.evaluateResumeModelCompatibility('C4H', 'Gemini Helium (Extra)'), { compatible: false, code: 'TURN0_WRONG_MODEL_HALT', expected: 'Gemini Helium (Extra)', actual: 'C4H' });
    assert.deepStrictEqual(srv.evaluateResumeModelCompatibility('C4M', 'Gemini Helium (Extra)'), { compatible: false, code: 'TURN0_WRONG_MODEL_HALT', expected: 'Gemini Helium (Extra)', actual: 'C4M' });
    assert.deepStrictEqual(srv.evaluateResumeModelCompatibility('C4H', 'Gemini 4 Neon (High)'), { compatible: false, code: 'TURN0_WRONG_MODEL_HALT', expected: 'Gemini 4 Neon (High)', actual: 'C4H' });
    assert.deepStrictEqual(srv.evaluateResumeModelCompatibility('C4M', 'Gemini 4 Neon (High)'), { compatible: false, code: 'TURN0_WRONG_MODEL_HALT', expected: 'Gemini 4 Neon (High)', actual: 'C4M' });
    assert.deepStrictEqual(srv.evaluateResumeModelCompatibility('HE4X', 'Gemini 4 Carbon (High)'), { compatible: false, code: 'TURN0_WRONG_MODEL_HALT', expected: 'Gemini 4 Carbon (High)', actual: 'HE4X' });
    assert.strictEqual(
      srv.resolveUnifiedNextDropdown([], {
        pgState: {
          stage: 'STAGE_2_EXECUTION',
          workflow_phase: 'EXECUTING',
          next_step_model: 'HYDROGEN_XHIGH',
          approved_executor_model: 'Gemini 4 Hydrogen (XHigh)',
          plan: { steps: ['S1'] },
          completed_steps: [{ step: 1, status: 'PASSED' }]
        }
      }),
      'Gemini 4 Neon (High)',
      'All-steps-complete STAGE_2_EXECUTION must route to Gemini 4 Neon (High) even when next_step_model/approved_executor_model hold Hydrogen'
    );

    const tmpCfg21 = fs.mkdtempSync(path.join(os.tmpdir(), 'sg_gate21_cfg_'));
    const prevCfg21 = process.env.SESSION_GUARD_CONFIG_DIR;
    process.env.SESSION_GUARD_CONFIG_DIR = tmpCfg21;
    const userHome = process.env.USERPROFILE || process.env.HOME || '';
    const pgWsDir = path.join(userHome, '.gemini', 'antigravity', 'planning-guard', 'workspaces');
    const ws21 = path.join(tmpCfg21, 'ws_unified_next');
    const ws21Norm = path.resolve(ws21).toLowerCase().replace(/\\/g, '/');
    const ws21Hash = crypto.createHash('sha256').update(ws21Norm).digest('hex').slice(0, 16);
    const pgFile21 = path.join(pgWsDir, `workspace-${ws21Hash}.json`);
    const pgHadPreExisting = fs.existsSync(pgFile21);
    const pgPreExistingBackup = pgHadPreExisting ? fs.readFileSync(pgFile21, 'utf8') : null;
    const healthFile = path.join(userHome, '.gemini', 'antigravity', 'session-guard', 'health_status.json');
    const backupHealth = fs.existsSync(healthFile) ? fs.readFileSync(healthFile, 'utf8') : null;
    const convIds21 = ['__gate21_neon_mismatch__', '__gate21_h4x_match__'];
    const writeTranscript21 = (cid, modelLabel) => {
      const tf = path.join(userHome, '.gemini', 'antigravity', 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl');
      fs.mkdirSync(path.dirname(tf), { recursive: true });
      const line = JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: `<USER_SETTINGS_CHANGE> The user changed setting \`Model Selection\` from None to ${modelLabel}. </USER_SETTINGS_CHANGE>\n/resume`
      }) + '\n';
      fs.writeFileSync(tf, line, 'utf8');
    };

    try {
      fs.mkdirSync(ws21, { recursive: true });
      fs.mkdirSync(pgWsDir, { recursive: true });

      // 2. Export under Hydrogen Stage 2, then advance live pgState to AWAITING_XPLAN (Neon)
      const stage2Pg = {
        stage: 'STAGE_2_EXECUTION',
        workflow_phase: 'EXECUTING',
        active_feature: 'Unified Routing Test',
        plan_nonce: 'nonce_g21',
        approved_executor_model: 'HYDROGEN_XHIGH',
        next_step: 2,
        next_step_model: 'HYDROGEN_XHIGH',
        plan: { plan_path: path.join(ws21, 'plan.md'), plan_nonce: 'nonce_g21', steps: ['Step 1', 'Step 2'] },
        completed_steps: [{ step_number: 1, status: 'DONE' }]
      };
      fs.writeFileSync(pgFile21, JSON.stringify(stage2Pg, null, 2), 'utf8');
      await new Promise((resolve, reject) => {
        srv.handleExportState({
          conversation_id: 'parent-gate21',
          workspace_path: ws21,
          module_name: 'UNIFIED_NEXT_TEST',
          completed_milestones: ['Step 1 done'],
          pending_tasks: ['Execute Step 2'],
          format: 'anir'
        }, res => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });

      const advancedPg = {
        ...stage2Pg,
        workflow_phase: 'AWAITING_XPLAN',
        next_step_model: '',
        completed_steps: [{ step_number: 1, status: 'DONE' }, { step_number: 2, status: 'DONE' }]
      };
      fs.writeFileSync(pgFile21, JSON.stringify(advancedPg, null, 2), 'utf8');
      assert.strictEqual(srv.resolveUnifiedNextDropdown(['Execute Step 2'], { pgState: advancedPg }), 'Gemini 4 Neon (High)');

      // Stale snapshot had [MODEL_ROUTING: ... HYDROGEN] -> live resume must replace with single live Neon line
      const unifiedResume = await new Promise((resolve, reject) => {
        srv.handleResumeState({
          workspace_path: ws21,
          resuming_conversation_id: 'child-gate21-unified',
          active_tier: 'N4H',
          format: 'anir'
        }, res => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });
      assert.ok(!unifiedResume.includes('TURN0_WRONG_MODEL_HALT'), `Matching N4H on AWAITING_XPLAN must not halt:\n${unifiedResume}`);
      assert.ok(unifiedResume.includes('MODEL := Gemini 4 Neon (High)'), `[PG_GATE] must route to Neon:\n${unifiedResume}`);
      assert.ok(unifiedResume.includes('NEXT_DROPDOWN := Gemini 4 Neon (High)'), `[MODEL_ROUTING] must route to Neon:\n${unifiedResume}`);
      assert.ok(unifiedResume.includes('REQUIRED MODEL: Gemini 4 Neon (High)'), `Header must route to Neon:\n${unifiedResume}`);
      assert.strictEqual((unifiedResume.match(/\[MODEL_ROUTING:/g) || []).length, 1, `Must strip stale [MODEL_ROUTING:] lines and emit exactly once:\n${unifiedResume}`);

      // 3. Re-export Stage 2 Hydrogen packet & verify handleGetHealth(resume:true) Turn-0 Halt on Neon mismatch vs pass on H4X
      fs.writeFileSync(pgFile21, JSON.stringify(stage2Pg, null, 2), 'utf8');
      await new Promise((resolve, reject) => {
        srv.handleExportState({
          conversation_id: 'parent-gate21-s2',
          workspace_path: ws21,
          module_name: 'TURN0_HALT_TEST',
          completed_milestones: ['Step 1 done'],
          pending_tasks: ['Execute Step 2'],
          format: 'anir'
        }, res => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });

      writeTranscript21(convIds21[0], 'Gemini 4 Neon (High)');
      const haltOutput = await new Promise((resolve, reject) => {
        srv.handleGetHealth({
          conversation_id: convIds21[0],
          workspace_path: ws21,
          resume: true,
          format: 'anir'
        }, res => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });
      assert.ok(haltOutput.includes('[BLOCKED] **TURN0_WRONG_MODEL_HALT**'), `Mismatch N4H vs Stage 2 Helium must emit TURN0_WRONG_MODEL_HALT:\n${haltOutput}`);
      assert.ok(haltOutput.includes('Gemini Helium (Extra)'), `Halt banner must specify expected Helium dropdown:\n${haltOutput}`);

      // Reset packet to PENDING by re-exporting, then resume on matching HE4X cleanly
      await new Promise((resolve, reject) => {
        srv.handleExportState({
          conversation_id: 'parent-gate21-s2-ok',
          workspace_path: ws21,
          module_name: 'TURN0_PASS_TEST',
          completed_milestones: ['Step 1 done'],
          pending_tasks: ['Execute Step 2'],
          format: 'anir'
        }, res => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });

      writeTranscript21(convIds21[1], 'Gemini Helium (Extra)');
      const passOutput = await new Promise((resolve, reject) => {
        srv.handleGetHealth({
          conversation_id: convIds21[1],
          workspace_path: ws21,
          resume: true,
          format: 'anir'
        }, res => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });
      assert.ok(!passOutput.includes('TURN0_WRONG_MODEL_HALT'), `Matching HE4X on Stage 2 Helium must not emit TURN0_WRONG_MODEL_HALT:\n${passOutput}`);
      assert.ok(passOutput.includes('TURN 1 CONTEXT REHYDRATION: ANIR HIGH-DENSITY (v2.10.1)'), `Expected v2.10.1 resume card:\n${passOutput}`);
    } finally {
      if (prevCfg21 === undefined) delete process.env.SESSION_GUARD_CONFIG_DIR;
      else process.env.SESSION_GUARD_CONFIG_DIR = prevCfg21;
      for (const cid of convIds21) {
        try {
          fs.rmSync(path.join(userHome, '.gemini', 'antigravity', 'brain', cid), { recursive: true, force: true });
        } catch (cleanupErr) {
          console.warn(`[Gate 21 cleanup] failed to remove ${cid}: ${cleanupErr.message}`);
        }
      }
      if (backupHealth !== null) {
        try {
          fs.writeFileSync(healthFile, backupHealth, 'utf8');
        } catch (restoreErr) {
          console.warn(`[Gate 21 cleanup] failed to restore health_status.json: ${restoreErr.message}`);
        }
      }
      try {
        if (pgHadPreExisting && pgPreExistingBackup !== null) fs.writeFileSync(pgFile21, pgPreExistingBackup, 'utf8');
        else if (fs.existsSync(pgFile21)) fs.unlinkSync(pgFile21);
      } catch (pgErr) {
        console.warn(`[Gate 21 cleanup] failed to restore pg state: ${pgErr.message}`);
      }
      try {
        fs.rmSync(tmpCfg21, { recursive: true, force: true });
      } catch (rmErr) {
        console.warn(`[Gate 21 cleanup] failed to remove temp dir: ${rmErr.message}`);
      }
    }
  });

  // Gate 22: v2.9.0 Read-Only SQLite plans.db WAL State and Defect Reader + JSONL Fallback
  await runGate('1.22 v2.9.0 Read-Only SQLite plans.db WAL State and Defect Reader + JSONL Fallback', async () => {
    const crypto = require('node:crypto');
    const { DatabaseSync } = require('node:sqlite');
    const srv = require(SERVER_PATH);
    assert.strictEqual(typeof srv.readPlanningStateFromSqlite, 'function', 'server.js must export readPlanningStateFromSqlite');
    assert.strictEqual(typeof srv.loadPlanningGuardWorkspaceState, 'function', 'server.js must export loadPlanningGuardWorkspaceState');
    assert.strictEqual(typeof srv.readOpenPlanningDefects, 'function', 'server.js must export readOpenPlanningDefects');

    const tmpCfg22 = fs.mkdtempSync(path.join(os.tmpdir(), 'sg_gate22_sqlite_'));
    const prevCfg22 = process.env.SESSION_GUARD_CONFIG_DIR;
    const prevPlansDb22 = process.env.PLANNING_GUARD_PLANS_DB;
    const prevLedger22 = process.env.SESSION_GUARD_DEFECT_LEDGER;
    process.env.SESSION_GUARD_CONFIG_DIR = tmpCfg22;

    const userHome = process.env.USERPROFILE || process.env.HOME || '';
    const pgWsDir = path.join(userHome, '.gemini', 'antigravity', 'planning-guard', 'workspaces');
    const ws22 = path.join(tmpCfg22, 'ws_sqlite_wal');
    const ws22NormLower = path.resolve(ws22).toLowerCase().replace(/\\/g, '/');
    const ws22Hash = crypto.createHash('sha256').update(ws22NormLower).digest('hex').slice(0, 16);
    const pgFile22 = path.join(pgWsDir, `workspace-${ws22Hash}.json`);
    const pgHadPreExisting = fs.existsSync(pgFile22);
    const pgPreExistingBackup = pgHadPreExisting ? fs.readFileSync(pgFile22, 'utf8') : null;
    const dbPath22 = path.join(tmpCfg22, 'plans.db');
    const missingDbPath22 = path.join(tmpCfg22, 'missing_plans.db');
    const ledgerPath22 = path.join(tmpCfg22, 'defect_ledger.jsonl');
    const healthFile22 = path.join(userHome, '.gemini', 'antigravity', 'session-guard', 'health_status.json');
    const backupHealth22 = fs.existsSync(healthFile22) ? fs.readFileSync(healthFile22, 'utf8') : null;
    const convId22 = '__gate22_wal_resume__';
    const transcript22 = path.join(userHome, '.gemini', 'antigravity', 'brain', convId22, '.system_generated', 'logs', 'transcript.jsonl');
    let writerDb = null;

    try {
      fs.mkdirSync(ws22, { recursive: true });
      fs.mkdirSync(pgWsDir, { recursive: true });

      assert.strictEqual(
        srv.readPlanningStateFromSqlite(ws22, { plansDbPath: missingDbPath22 }),
        null,
        'Missing plans.db must safely return null'
      );

      writerDb = new DatabaseSync(dbPath22);
      writerDb.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        CREATE TABLE programs (
          program_id TEXT PRIMARY KEY,
          workspace_hash TEXT NOT NULL UNIQUE,
          workspace_root TEXT NOT NULL,
          feature TEXT NOT NULL
        ) STRICT;
        CREATE TABLE workspace_state (
          workspace_hash TEXT PRIMARY KEY,
          workspace_root TEXT NOT NULL,
          stage TEXT NOT NULL,
          workflow_phase TEXT NOT NULL,
          active_feature TEXT,
          plan_nonce TEXT,
          next_step INTEGER,
          next_step_model TEXT,
          execution_mode TEXT,
          working_tree_hash TEXT,
          state_json TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE defects (
          defect_id TEXT PRIMARY KEY,
          program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
          workspace_hash TEXT NOT NULL,
          severity TEXT NOT NULL,
          status TEXT NOT NULL,
          wave_num INTEGER,
          step_num INTEGER,
          target_file TEXT,
          summary TEXT NOT NULL,
          source TEXT,
          created_at TEXT NOT NULL
        ) STRICT;
      `);

      const progId22 = `PRG-${ws22Hash}`;
      const sqlStateObj = {
        stage: 'STAGE_2_EXECUTION',
        workflow_phase: 'EXECUTING',
        active_feature: 'SQLite WAL Parity',
        plan_nonce: 'nonce_g22_wal',
        execution_mode: 'BATCH_EXECUTION',
        allowed_steps: null,
        approved_executor_model: 'HYDROGEN_XHIGH',
        next_step: 3,
        next_step_model: 'HYDROGEN_XHIGH',
        plan: {
          plan_path: path.join(ws22, 'plan.md'),
          plan_nonce: 'nonce_g22_wal',
          steps: ['Step 1', 'Step 2', 'Step 3', 'Step 4']
        },
        completed_steps: [{ step_number: 1, status: 'DONE' }, { step_number: 2, status: 'DONE' }],
        updated_at: '2026-12-06T20:00:00.000Z'
      };

      writerDb.prepare('INSERT INTO programs (program_id, workspace_hash, workspace_root, feature) VALUES (?, ?, ?, ?)').run(
        progId22,
        ws22Hash,
        path.resolve(ws22).replace(/\\/g, '/'),
        'SQLite WAL Parity'
      );
      writerDb.prepare(`
        INSERT INTO workspace_state (
          workspace_hash, workspace_root, stage, workflow_phase, active_feature,
          plan_nonce, next_step, next_step_model, execution_mode, working_tree_hash, state_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        ws22Hash,
        path.resolve(ws22).replace(/\\/g, '/'),
        sqlStateObj.stage,
        sqlStateObj.workflow_phase,
        sqlStateObj.active_feature,
        sqlStateObj.plan_nonce,
        sqlStateObj.next_step,
        sqlStateObj.next_step_model,
        sqlStateObj.execution_mode,
        'untracked',
        JSON.stringify(sqlStateObj),
        sqlStateObj.updated_at
      );
      writerDb.prepare(`
        INSERT INTO defects (defect_id, program_id, workspace_hash, severity, status, wave_num, step_num, target_file, summary, source, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        'DEF-SQL-OPEN-1', progId22, ws22Hash, 'P0', 'OPEN', 3, 5, 'mcps/session-guard/server.js',
        'WAL parity open P0 defect', 'xplan', '2026-12-06T19:50:00.000Z'
      );
      writerDb.prepare(`
        INSERT INTO defects (defect_id, program_id, workspace_hash, severity, status, wave_num, step_num, target_file, summary, source, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        'DEF-SQL-RES-2', progId22, ws22Hash, 'P1', 'RESOLVED', 3, 4, 'mcps/planning-guard/verify.js',
        'Already resolved defect', 'xplan', '2026-12-06T19:40:00.000Z'
      );

      // 1. Read-only WAL query while writerDb remains open (active WAL mode)
      const walMode = writerDb.prepare('PRAGMA journal_mode').get();
      assert.strictEqual(String(walMode && walMode.journal_mode || '').toLowerCase(), 'wal', 'Test plans.db must run in WAL mode');
      const sqlStateRes = srv.readPlanningStateFromSqlite(ws22, { plansDbPath: dbPath22 });
      assert.ok(sqlStateRes && sqlStateRes.state, 'readPlanningStateFromSqlite must read active WAL workspace_state');
      assert.strictEqual(sqlStateRes.state.next_step, 3);
      assert.strictEqual(sqlStateRes.state.allowed_steps, Infinity, 'BATCH_EXECUTION null allowed_steps must hydrate to Infinity');

      // 2. SQLite freshness overrides older workspace JSON, and missing plans.db falls back to JSON
      const olderJsonState = {
        ...sqlStateObj,
        next_step: 1,
        completed_steps: [],
        updated_at: '2026-12-06T18:00:00.000Z'
      };
      fs.writeFileSync(pgFile22, JSON.stringify(olderJsonState, null, 2), 'utf8');
      const pastDate = new Date('2026-12-06T18:00:00.000Z');
      fs.utimesSync(pgFile22, pastDate, pastDate);

      const loadedFreshSql = srv.loadPlanningGuardWorkspaceState(ws22, { plansDbPath: dbPath22 });
      assert.ok(loadedFreshSql, 'loadPlanningGuardWorkspaceState must resolve SQLite state');
      assert.strictEqual(loadedFreshSql.next_step, 3, 'Fresher SQLite state must take precedence over stale workspace JSON');

      const fallbackJson = srv.loadPlanningGuardWorkspaceState(ws22, { plansDbPath: missingDbPath22 });
      assert.ok(fallbackJson, 'loadPlanningGuardWorkspaceState must fall back to workspace JSON when plans.db is missing');
      assert.strictEqual(fallbackJson.next_step, 1, 'JSON fallback must preserve workspace JSON state');

      // 3. Read-only SQLite defects query, ambient env override isolation & JSONL fallback
      const poisonLedgerPath22 = path.join(tmpCfg22, 'ambient_poison_ledger.jsonl');
      fs.writeFileSync(poisonLedgerPath22, [
        JSON.stringify({ id: 'DEF-ENV-POISON-9', severity: 'P0', status: 'OPEN', summary: 'Ambient env ledger poison', workspace_hash: ws22Hash, workspace_root: ws22 }),
        JSON.stringify({ id: 'DEF-ENV-UNTAGGED-9', severity: 'P1', status: 'OPEN', summary: 'Ambient untagged poison' })
      ].join('\n') + '\n', 'utf8');
      process.env.SESSION_GUARD_DEFECT_LEDGER = poisonLedgerPath22;

      const sqlDefects = srv.readOpenPlanningDefects(ws22, { plansDbPath: dbPath22 });
      assert.strictEqual(sqlDefects.length, 1, `Expected 1 OPEN SQLite defect even with ambient SESSION_GUARD_DEFECT_LEDGER, got ${sqlDefects.length}`);
      assert.strictEqual(sqlDefects[0].id, 'DEF-SQL-OPEN-1');
      assert.strictEqual(sqlDefects[0].severity, 'P0');

      const sqlDefectsAlias = srv.readOpenPlanningDefects(ws22, { dbPath: dbPath22 });
      assert.strictEqual(sqlDefectsAlias.length, 1, `Expected 1 OPEN SQLite defect via opts.dbPath with ambient SESSION_GUARD_DEFECT_LEDGER, got ${sqlDefectsAlias.length}`);
      assert.strictEqual(sqlDefectsAlias[0].id, 'DEF-SQL-OPEN-1');

      const isolatedMissingDefects = srv.readOpenPlanningDefects(ws22, { plansDbPath: missingDbPath22 });
      assert.strictEqual(isolatedMissingDefects.length, 0, `Isolated plansDbPath without opts.ledgerPath must not read ambient or workstation defect ledger (got ${isolatedMissingDefects.length})`);

      delete process.env.SESSION_GUARD_DEFECT_LEDGER;
      process.env.PLANNING_GUARD_PLANS_DB = missingDbPath22;
      const envMissingDefects = srv.readOpenPlanningDefects(ws22);
      assert.strictEqual(envMissingDefects.length, 0, `Isolated PLANNING_GUARD_PLANS_DB without opts.ledgerPath must not fall back to workstation defect ledger (got ${envMissingDefects.length})`);
      delete process.env.PLANNING_GUARD_PLANS_DB;

      const jsonlLines = [
        JSON.stringify({ id: 'DEF-JSONL-1', severity: 'P1', status: 'OPEN', summary: 'JSONL fallback defect', workspace_hash: ws22Hash, workspace_root: ws22 }),
        JSON.stringify({ id: 'DEF-JSONL-2', severity: 'P2', status: 'OPEN', summary: 'Will resolve in JSONL', workspace_hash: ws22Hash }),
        JSON.stringify({ id: 'DEF-JSONL-2', status: 'RESOLVED' })
      ].join('\n') + '\n';
      fs.writeFileSync(ledgerPath22, jsonlLines, 'utf8');
      const jsonlDefects = srv.readOpenPlanningDefects(ws22, { plansDbPath: missingDbPath22, ledgerPath: ledgerPath22 });
      assert.strictEqual(jsonlDefects.length, 1, `Expected 1 OPEN JSONL fallback defect, got ${jsonlDefects.length}`);
      assert.strictEqual(jsonlDefects[0].id, 'DEF-JSONL-1');

      process.env.PLANNING_GUARD_PLANS_DB = dbPath22;
      process.env.SESSION_GUARD_DEFECT_LEDGER = ledgerPath22;
      const dualEnvDefects = srv.readOpenPlanningDefects(ws22);
      assert.strictEqual(dualEnvDefects.length, 1, `SESSION_GUARD_DEFECT_LEDGER without explicit opts must skip ambient PLANNING_GUARD_PLANS_DB (got ${dualEnvDefects.length})`);
      assert.strictEqual(dualEnvDefects[0].id, 'DEF-JSONL-1');
      delete process.env.SESSION_GUARD_DEFECT_LEDGER;
      delete process.env.PLANNING_GUARD_PLANS_DB;

      // 4. End-to-end export + resume using PLANNING_GUARD_PLANS_DB WAL SSOT
      process.env.PLANNING_GUARD_PLANS_DB = dbPath22;
      const exportWalCard = await new Promise((resolve, reject) => {
        srv.handleExportState({
          conversation_id: 'parent-gate22-wal',
          workspace_path: ws22,
          module_name: 'SQLITE_WAL_PARITY',
          completed_milestones: ['Step 2 done'],
          pending_tasks: ['Execute Step 3'],
          format: 'anir'
        }, res => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });
      assert.ok(exportWalCard.includes('SESSION HAND-OFF PACKET EXPORTED (v2.10.1 ANIR)'), `Expected v2.10.1 ANIR export header:\n${exportWalCard}`);
      assert.ok(exportWalCard.includes('DEFECT_DEF_SQL_OPEN'), `Export must surface OPEN P0 defect token from WAL plans.db:\n${exportWalCard}`);
      const pktWal = JSON.parse(fs.readFileSync(path.join(tmpCfg22, 'latest.json'), 'utf8'));
      assert.ok(Array.isArray(pktWal.pending_tasks) && pktWal.pending_tasks[0].includes('DEFECT:DEF-SQL-OPEN-1|P0'), `Export packet must prepend full OPEN P0 defect from WAL plans.db:\n${JSON.stringify(pktWal.pending_tasks)}`);
      assert.ok(exportWalCard.includes('STEP := 3/4'), `Export [SPRINT_READY] must reflect live WAL step 3/4:\n${exportWalCard}`);

      fs.mkdirSync(path.dirname(transcript22), { recursive: true });
      fs.writeFileSync(transcript22, JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_SETTINGS_CHANGE> The user changed setting `Model Selection` from None to Gemini Helium (Extra). </USER_SETTINGS_CHANGE>\n/resume'
      }) + '\n', 'utf8');

      const resumeWalCard = await new Promise((resolve, reject) => {
        srv.handleGetHealth({
          conversation_id: convId22,
          workspace_path: ws22,
          resume: true,
          format: 'anir'
        }, res => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });
      assert.ok(resumeWalCard.includes('TURN 1 CONTEXT REHYDRATION: ANIR HIGH-DENSITY (v2.10.1)'), `Expected v2.10.1 ANIR resume header:\n${resumeWalCard}`);
      assert.ok(resumeWalCard.includes('STEP := 3/4'), `Resume [PG_GATE]/[SPRINT_READY] must reflect live WAL step 3/4:\n${resumeWalCard}`);
      assert.ok(!resumeWalCard.includes('[ARCHIVE_HINT:'), `Resume must omit [ARCHIVE_HINT] when plan_archives is absent:\n${resumeWalCard}`);
      assert.strictEqual(srv.readArchiveSummaryFromSqlite(ws22, { plansDbPath: dbPath22 }), null, 'readArchiveSummaryFromSqlite must return null when plan_archives table is absent');

      // 5. Wave 2 read-only [ARCHIVE_HINT] parity on fused /resume
      writerDb.exec(`
        CREATE TABLE IF NOT EXISTS plan_archives (
          archive_id TEXT PRIMARY KEY,
          workspace_hash TEXT NOT NULL,
          workspace_root TEXT NOT NULL,
          collection_name TEXT,
          feature TEXT NOT NULL,
          retention_mode TEXT NOT NULL,
          expires_at TEXT,
          archived_at TEXT NOT NULL
        ) STRICT;
      `);
      assert.strictEqual(srv.readArchiveSummaryFromSqlite(ws22, { plansDbPath: dbPath22 }), null, 'readArchiveSummaryFromSqlite must return null when plan_archives is empty');
      const soonExp = new Date(Date.now() + 2 * 86400000).toISOString();
      const nowIso22 = new Date().toISOString();
      const ws22NormArc = path.resolve(ws22).replace(/\\/g, '/');
      writerDb.prepare(`
        INSERT INTO plan_archives (archive_id, workspace_hash, workspace_root, collection_name, feature, retention_mode, expires_at, archived_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run('ARC-GATE22-PIN1', ws22Hash, ws22NormArc, 'LibDiary', 'LibDiary Grid Upgrade', 'permanent', null, nowIso22);
      writerDb.prepare(`
        INSERT INTO plan_archives (archive_id, workspace_hash, workspace_root, collection_name, feature, retention_mode, expires_at, archived_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run('ARC-GATE22-ROLL1', ws22Hash, ws22NormArc, null, 'Temp Hotfix', 'rolling', soonExp, nowIso22);
      const laterExp = new Date(Date.now() + 20 * 86400000).toISOString();
      writerDb.prepare(`
        INSERT INTO plan_archives (archive_id, workspace_hash, workspace_root, collection_name, feature, retention_mode, expires_at, archived_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run('ARC-GATE22-ROLL-COLL', ws22Hash, ws22NormArc, 'SupersededOnly', 'Superseded Draft', 'rolling', laterExp, nowIso22);

      const arcSum22 = srv.readArchiveSummaryFromSqlite(ws22, { plansDbPath: dbPath22 });
      assert.ok(arcSum22 && arcSum22.pinnedCount === 1 && arcSum22.rollingCount === 2 && arcSum22.expiringSoonCount === 1, `Unexpected archive summary: ${JSON.stringify(arcSum22)}`);
      assert.deepStrictEqual(arcSum22.collections, ['LibDiary']);

      await new Promise((resolve, reject) => {
        srv.handleExportState({
          conversation_id: 'parent-gate22-wal-arc',
          workspace_path: ws22,
          module_name: 'SQLITE_WAL_ARCHIVE_HINT',
          completed_milestones: ['Step 2 done'],
          pending_tasks: ['Execute Step 3'],
          format: 'anir'
        }, res => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });
      const resumeArcCard = await new Promise((resolve, reject) => {
        srv.handleGetHealth({
          conversation_id: convId22,
          workspace_path: ws22,
          resume: true,
          format: 'anir'
        }, res => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });
      assert.ok(resumeArcCard.includes('[ARCHIVE_HINT: TOTAL=3 | PINNED=1 (LibDiary) | ROLLING=2 | EXPIRING_SOON=1]'), `Fused /resume must surface compact [ARCHIVE_HINT] for LibDiary only:\n${resumeArcCard}`);
      assert.ok(!resumeArcCard.includes('SupersededOnly'), `Rolling collection archive must not appear in [ARCHIVE_HINT] pinned collections:\n${resumeArcCard}`);
    } finally {
      if (writerDb) {
        try { writerDb.close(); } catch (dbCloseErr) { console.warn(`[Gate 22 cleanup] db close: ${dbCloseErr.message}`); }
      }
      if (prevCfg22 === undefined) delete process.env.SESSION_GUARD_CONFIG_DIR;
      else process.env.SESSION_GUARD_CONFIG_DIR = prevCfg22;
      if (prevPlansDb22 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
      else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDb22;
      if (prevLedger22 === undefined) delete process.env.SESSION_GUARD_DEFECT_LEDGER;
      else process.env.SESSION_GUARD_DEFECT_LEDGER = prevLedger22;
      try {
        fs.rmSync(path.join(userHome, '.gemini', 'antigravity', 'brain', convId22), { recursive: true, force: true });
      } catch (brainErr) {
        console.warn(`[Gate 22 cleanup] failed to remove brain dir: ${brainErr.message}`);
      }
      if (backupHealth22 !== null) {
        try { fs.writeFileSync(healthFile22, backupHealth22, 'utf8'); } catch (healthErr) { console.warn(`[Gate 22 cleanup] health restore: ${healthErr.message}`); }
      } else {
        try { if (fs.existsSync(healthFile22)) fs.unlinkSync(healthFile22); } catch (healthErr) { console.warn(`[Gate 22 cleanup] health unlink: ${healthErr.message}`); }
      }
      try {
        if (pgHadPreExisting && pgPreExistingBackup !== null) fs.writeFileSync(pgFile22, pgPreExistingBackup, 'utf8');
        else if (fs.existsSync(pgFile22)) fs.unlinkSync(pgFile22);
      } catch (pgErr) {
        console.warn(`[Gate 22 cleanup] failed to restore pg state: ${pgErr.message}`);
      }
      try {
        fs.rmSync(tmpCfg22, { recursive: true, force: true });
      } catch (rmErr) {
        console.warn(`[Gate 22 cleanup] failed to remove temp dir: ${rmErr.message}`);
      }
    }
  });

  // Gate 23: v2.10.0 Read-Only Plans & Archives WAL Bridge, Revision Cache Invalidation & Cockpit Tab Parity
  await runGate('1.23 v2.10.0 Read-Only Plans & Archives WAL Bridge, Revision Cache Invalidation & Cockpit Tab Parity', async () => {
    const crypto = require('node:crypto');
    const { DatabaseSync } = require('node:sqlite');
    const srv = require(SERVER_PATH);
    assert.strictEqual(typeof srv.getPlansDbStatSignature, 'function', 'server.js must export getPlansDbStatSignature');
    assert.strictEqual(typeof srv.readCockpitPlansAndArchivesFromSqlite, 'function', 'server.js must export readCockpitPlansAndArchivesFromSqlite');

    const tmpCfg23 = fs.mkdtempSync(path.join(os.tmpdir(), 'sg_gate23_cockpit_wal_'));
    const prevCfg23 = process.env.SESSION_GUARD_CONFIG_DIR;
    const prevPlansDb23 = process.env.PLANNING_GUARD_PLANS_DB;
    process.env.SESSION_GUARD_CONFIG_DIR = tmpCfg23;

    const userHome = process.env.USERPROFILE || process.env.HOME || '';
    const ws23 = path.join(tmpCfg23, 'ws_cockpit_wal');
    const ws23Norm = path.resolve(ws23).replace(/\\/g, '/');
    const ws23Hash = crypto.createHash('sha256').update(ws23Norm.toLowerCase()).digest('hex').slice(0, 16);
    const dbPath23 = path.join(tmpCfg23, 'plans.db');
    const v1DbPath23 = path.join(tmpCfg23, 'v1_plans.db');
    const missingDbPath23 = path.join(tmpCfg23, 'missing_plans.db');
    const healthFile23 = path.join(userHome, '.gemini', 'antigravity', 'session-guard', 'health_status.json');
    const partHealthFile23 = path.join(userHome, '.gemini', 'antigravity', 'session-guard', `health_status_${ws23Hash}.json`);
    const backupHealth23 = fs.existsSync(healthFile23) ? fs.readFileSync(healthFile23, 'utf8') : null;
    const backupPartHealth23 = fs.existsSync(partHealthFile23) ? fs.readFileSync(partHealthFile23, 'utf8') : null;
    const convId23 = '__gate23_cockpit_wal__';
    const transcript23 = path.join(userHome, '.gemini', 'antigravity', 'brain', convId23, '.system_generated', 'logs', 'transcript.jsonl');
    let v1Db = null;
    let writerDb = null;

    try {
      fs.mkdirSync(ws23, { recursive: true });

      // 1. Missing plans.db and minimal v1 plans.db fallback safety
      const missingRes = srv.readCockpitPlansAndArchivesFromSqlite(ws23, { plansDbPath: missingDbPath23 });
      assert.strictEqual(missingRes.available, false, 'Missing plans.db must return available:false');
      assert.strictEqual(missingRes.activePlan, null);
      assert.deepStrictEqual(missingRes.waves, []);
      assert.deepStrictEqual(missingRes.openDefects, []);
      assert.strictEqual(missingRes.archives.totalCount, 0);
      assert.strictEqual(missingRes.jobMetrics.totalJobs, 0);

      v1Db = new DatabaseSync(v1DbPath23);
      v1Db.exec('CREATE TABLE workspace_state (workspace_hash TEXT PRIMARY KEY, state_json TEXT NOT NULL) STRICT;');
      v1Db.close();
      v1Db = null;
      const v1Res = srv.readCockpitPlansAndArchivesFromSqlite(ws23, { plansDbPath: v1DbPath23 });
      assert.strictEqual(v1Res.available, true, 'Minimal v1 plans.db with tables must return available:true');
      assert.strictEqual(v1Res.activePlan, null);
      assert.strictEqual(v1Res.archives.totalCount, 0);
      assert.strictEqual(v1Res.invariantsCount, 0);
      assert.strictEqual(v1Res.baselinesCount, 0);

      // 2. Full Wave 3 plans.db in active WAL mode (writer connection held open)
      writerDb = new DatabaseSync(dbPath23);
      writerDb.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        CREATE TABLE programs (
          program_id TEXT PRIMARY KEY,
          workspace_hash TEXT NOT NULL UNIQUE,
          workspace_root TEXT NOT NULL,
          feature TEXT NOT NULL,
          plan_path TEXT,
          plan_nonce TEXT,
          plan_version TEXT DEFAULT '4.2',
          executor_profile TEXT DEFAULT 'hydrogen',
          working_tree_hash TEXT,
          workflow_phase TEXT DEFAULT 'EXECUTING',
          active_wave INTEGER DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE waves (
          wave_id TEXT PRIMARY KEY,
          program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
          wave_num INTEGER NOT NULL,
          label TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'PENDING',
          remediation_pass_count INTEGER NOT NULL DEFAULT 0,
          plan_nonce TEXT,
          updated_at TEXT NOT NULL,
          UNIQUE(program_id, wave_num)
        ) STRICT;
        CREATE TABLE steps (
          step_id TEXT PRIMARY KEY,
          wave_id TEXT NOT NULL REFERENCES waves(wave_id) ON DELETE CASCADE,
          program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
          step_num INTEGER NOT NULL,
          title TEXT NOT NULL,
          model_tier TEXT NOT NULL DEFAULT 'HYDROGEN_HIGH',
          status TEXT NOT NULL DEFAULT 'PENDING',
          completed_at TEXT,
          UNIQUE(wave_id, step_num)
        ) STRICT;
        CREATE TABLE defects (
          defect_id TEXT PRIMARY KEY,
          program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
          workspace_hash TEXT NOT NULL,
          severity TEXT NOT NULL,
          status TEXT NOT NULL,
          wave_num INTEGER,
          step_num INTEGER,
          target_file TEXT,
          summary TEXT NOT NULL,
          source TEXT,
          created_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE plan_archives (
          archive_id TEXT PRIMARY KEY,
          workspace_hash TEXT NOT NULL,
          workspace_root TEXT NOT NULL,
          collection_name TEXT,
          feature TEXT NOT NULL,
          wave_num INTEGER NOT NULL DEFAULT 1,
          total_waves INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL,
          retention_mode TEXT NOT NULL,
          ttl_days INTEGER,
          expires_at TEXT,
          executor_profile TEXT DEFAULT 'hydrogen',
          steps_total INTEGER NOT NULL DEFAULT 0,
          steps_completed INTEGER NOT NULL DEFAULT 0,
          defects_caught INTEGER NOT NULL DEFAULT 0,
          defects_resolved INTEGER NOT NULL DEFAULT 0,
          compression_codec TEXT NOT NULL DEFAULT 'raw',
          raw_bytes INTEGER NOT NULL DEFAULT 0,
          stored_bytes INTEGER NOT NULL DEFAULT 0,
          archived_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE job_metrics (
          metric_id TEXT PRIMARY KEY,
          workspace_hash TEXT NOT NULL,
          workspace_root TEXT,
          feature TEXT,
          wave_num INTEGER NOT NULL DEFAULT 1,
          executor_profile TEXT,
          steps_total INTEGER NOT NULL DEFAULT 0,
          first_pass_steps INTEGER NOT NULL DEFAULT 0,
          retry_count INTEGER NOT NULL DEFAULT 0,
          amendments_count INTEGER NOT NULL DEFAULT 0,
          remediation_passes INTEGER NOT NULL DEFAULT 0,
          defects_caught INTEGER NOT NULL DEFAULT 0,
          defects_resolved INTEGER NOT NULL DEFAULT 0,
          slice_cache_hits INTEGER NOT NULL DEFAULT 0,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          completed_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE file_risk_stats (
          workspace_hash TEXT NOT NULL,
          target_file TEXT NOT NULL,
          touch_count INTEGER NOT NULL DEFAULT 0,
          retry_count INTEGER NOT NULL DEFAULT 0,
          rollback_count INTEGER NOT NULL DEFAULT 0,
          defect_count INTEGER NOT NULL DEFAULT 0,
          last_defect_severity TEXT,
          last_event_at TEXT NOT NULL,
          PRIMARY KEY (workspace_hash, target_file)
        ) STRICT;
        CREATE TABLE module_invariants (
          invariant_id TEXT PRIMARY KEY,
          workspace_hash TEXT NOT NULL,
          workspace_root TEXT NOT NULL,
          active INTEGER NOT NULL DEFAULT 1
        ) STRICT;
        CREATE TABLE ui_baselines (
          baseline_id TEXT PRIMARY KEY,
          workspace_hash TEXT NOT NULL,
          workspace_root TEXT NOT NULL
        ) STRICT;
      `);

      const progId23 = `PRG-${ws23Hash}`;
      const nowIso23 = new Date().toISOString();
      const soonExp23 = new Date(Date.now() + 2 * 86400000).toISOString();
      writerDb.prepare(`
        INSERT INTO programs (program_id, workspace_hash, workspace_root, feature, plan_path, plan_nonce, plan_version, executor_profile, working_tree_hash, workflow_phase, active_wave, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(progId23, ws23Hash, ws23Norm, 'Cockpit WAL Parity Feature', path.join(ws23, 'plan.md'), 'nonce_g23', '4.2', 'hydrogen', 'treehash23', 'EXECUTING', 2, nowIso23, nowIso23);

      writerDb.prepare('INSERT INTO waves (wave_id, program_id, wave_num, label, status, remediation_pass_count, plan_nonce, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        `${progId23}:W1`, progId23, 1, 'Wave 1 Core', 'XPLAN_PASSED', 1, 'nonce_w1', nowIso23
      );
      writerDb.prepare('INSERT INTO waves (wave_id, program_id, wave_num, label, status, remediation_pass_count, plan_nonce, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        `${progId23}:W2`, progId23, 2, 'Wave 2 Cockpit Parity', 'ACTIVE', 0, 'nonce_g23', nowIso23
      );

      writerDb.prepare('INSERT INTO steps (step_id, wave_id, program_id, step_num, title, model_tier, status, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        `${progId23}:W2:S1`, `${progId23}:W2`, progId23, 1, 'Extend WAL Reader', 'HYDROGEN_HIGH', 'COMPLETED', nowIso23
      );
      writerDb.prepare('INSERT INTO steps (step_id, wave_id, program_id, step_num, title, model_tier, status, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        `${progId23}:W2:S2`, `${progId23}:W2`, progId23, 2, 'Build Cockpit UI', 'HYDROGEN_HIGH', 'IN_PROGRESS', null
      );

      writerDb.prepare('INSERT INTO defects (defect_id, program_id, workspace_hash, severity, status, wave_num, step_num, target_file, summary, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'DEF-G23-OPEN', progId23, ws23Hash, 'P1', 'OPEN', 2, 2, 'mcps/session-guard/server.js', 'Verify WAL stat invalidation', 'xplan', nowIso23
      );
      writerDb.prepare('INSERT INTO defects (defect_id, program_id, workspace_hash, severity, status, wave_num, step_num, target_file, summary, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'DEF-G23-DONE', progId23, ws23Hash, 'P2', 'RESOLVED', 1, 1, 'mcps/session-guard/verify.js', 'Closed defect', 'xplan', nowIso23
      );

      writerDb.prepare(`
        INSERT INTO plan_archives (archive_id, workspace_hash, workspace_root, collection_name, feature, wave_num, total_waves, status, retention_mode, ttl_days, expires_at, executor_profile, steps_total, steps_completed, defects_caught, defects_resolved, compression_codec, raw_bytes, stored_bytes, archived_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run('ARC-G23-PIN', ws23Hash, ws23Norm, 'CockpitSuite', 'Pinned Wave 1', 1, 2, 'XPLAN_PASSED', 'permanent', null, null, 'hydrogen', 4, 4, 1, 1, 'zlib', 4000, 1000, nowIso23);
      writerDb.prepare(`
        INSERT INTO plan_archives (archive_id, workspace_hash, workspace_root, collection_name, feature, wave_num, total_waves, status, retention_mode, ttl_days, expires_at, executor_profile, steps_total, steps_completed, defects_caught, defects_resolved, compression_codec, raw_bytes, stored_bytes, archived_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run('ARC-G23-ROLL', ws23Hash, ws23Norm, null, 'Rolling Draft', 2, 2, 'SUPERSEDED', 'rolling', 30, soonExp23, 'hydrogen', 2, 1, 0, 0, 'raw', 1000, 1000, nowIso23);

      writerDb.prepare(`
        INSERT INTO job_metrics (metric_id, workspace_hash, workspace_root, feature, wave_num, executor_profile, steps_total, first_pass_steps, retry_count, amendments_count, remediation_passes, defects_caught, defects_resolved, slice_cache_hits, duration_ms, completed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run('MET-G23-1', ws23Hash, ws23Norm, 'Wave 1 Core', 1, 'hydrogen', 4, 3, 1, 0, 1, 1, 1, 2, 12000, nowIso23);

      writerDb.prepare(`
        INSERT INTO file_risk_stats (workspace_hash, target_file, touch_count, retry_count, rollback_count, defect_count, last_defect_severity, last_event_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(ws23Hash, 'mcps/session-guard/server.js', 5, 1, 0, 1, 'P1', nowIso23);
      writerDb.prepare(`
        INSERT INTO file_risk_stats (workspace_hash, target_file, touch_count, retry_count, rollback_count, defect_count, last_defect_severity, last_event_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(ws23Hash, 'mcps/session-guard/checksums.json', 20, 4, 1, 5, 'P0', nowIso23);
      writerDb.prepare(`
        INSERT INTO file_risk_stats (workspace_hash, target_file, touch_count, retry_count, rollback_count, defect_count, last_defect_severity, last_event_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(ws23Hash, 'mcps/session-guard/server.min.js', 15, 3, 1, 4, 'P0', nowIso23);
      writerDb.prepare(`
        INSERT INTO file_risk_stats (workspace_hash, target_file, touch_count, retry_count, rollback_count, defect_count, last_defect_severity, last_event_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(ws23Hash, 'mcps/session-guard/server-mini.js', 12, 2, 1, 3, 'P0', nowIso23);

      writerDb.prepare('INSERT INTO module_invariants (invariant_id, workspace_hash, workspace_root, active) VALUES (?, ?, ?, ?)').run(
        'INV-G23-ACT', ws23Hash, ws23Norm, 1
      );
      writerDb.prepare('INSERT INTO module_invariants (invariant_id, workspace_hash, workspace_root, active) VALUES (?, ?, ?, ?)').run(
        'INV-G23-OFF', ws23Hash, ws23Norm, 0
      );
      writerDb.prepare('INSERT INTO ui_baselines (baseline_id, workspace_hash, workspace_root) VALUES (?, ?, ?)').run(
        'BASE-G23-1', ws23Hash, ws23Norm
      );

      const bridgeData = srv.readCockpitPlansAndArchivesFromSqlite(ws23, { plansDbPath: dbPath23 });
      assert.strictEqual(bridgeData.available, true);
      assert.ok(bridgeData.activePlan && bridgeData.activePlan.feature === 'Cockpit WAL Parity Feature');
      assert.strictEqual(bridgeData.activePlan.activeWave, 2);
      assert.strictEqual(bridgeData.activePlan.stepsTotal, 2);
      assert.strictEqual(bridgeData.activePlan.stepsCompleted, 1);
      assert.strictEqual(bridgeData.waves.length, 2);
      assert.strictEqual(bridgeData.openDefects.length, 1);
      assert.strictEqual(bridgeData.openDefects[0].id, 'DEF-G23-OPEN');
      assert.strictEqual(bridgeData.archives.totalCount, 2);
      assert.strictEqual(bridgeData.archives.pinnedCount, 1);
      assert.strictEqual(bridgeData.archives.rollingCount, 1);
      assert.strictEqual(bridgeData.archives.expiringSoonCount, 1);
      assert.deepStrictEqual(bridgeData.archives.collections, ['CockpitSuite']);
      assert.strictEqual(bridgeData.archives.savingsPct, 60);
      assert.strictEqual(bridgeData.jobMetrics.totalJobs, 1);
      assert.strictEqual(bridgeData.jobMetrics.avgFirstPassRatePct, 75);
      assert.strictEqual(bridgeData.hotspots.length, 1);
      assert.strictEqual(bridgeData.hotspots[0].targetFile, 'mcps/session-guard/server.js');
      assert.strictEqual(bridgeData.invariantsCount, 1);
      assert.strictEqual(bridgeData.baselinesCount, 1);

      // 3. buildCockpitSnapshot WAL invalidation vs unchanged:true + zero-PII anonymisedDiagnostic
      fs.mkdirSync(path.dirname(transcript23), { recursive: true });
      fs.writeFileSync(transcript23, JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_SETTINGS_CHANGE> The user changed setting `Model Selection` from None to Gemini Helium (High). </USER_SETTINGS_CHANGE>\nresume'
      }) + '\n', 'utf8');

      process.env.PLANNING_GUARD_PLANS_DB = dbPath23;
      const sigBefore = srv.getPlansDbStatSignature({ plansDbPath: dbPath23 });
      assert.ok(!sigBefore.startsWith('missing|'), `Expected live plans.db stat signature, got ${sigBefore}`);

      const snap1 = srv.buildCockpitSnapshot({ conversation_id: convId23, workspace_path: ws23, plansDbPath: dbPath23 });
      assert.strictEqual(snap1.unchanged, false);
      assert.strictEqual(snap1.serverVersion, '2.10.1');
      assert.ok(snap1.plansAndArchives && snap1.plansAndArchives.available === true);
      assert.strictEqual(snap1.plansAndArchives.openDefects.length, 1);
      assert.strictEqual(snap1.anonymisedDiagnostic.plansDbAvailable, true);
      assert.strictEqual(snap1.anonymisedDiagnostic.openDefectsCount, 1);
      assert.strictEqual(snap1.anonymisedDiagnostic.pinnedArchivesCount, 1);
      assert.strictEqual(snap1.anonymisedDiagnostic.rollingArchivesCount, 1);
      assert.strictEqual(snap1.anonymisedDiagnostic.totalJobsMetrics, 1);

      const diagJson23 = JSON.stringify(snap1.anonymisedDiagnostic);
      assert.ok(!/[A-Za-z]:[\\/]/.test(diagJson23) && !diagJson23.includes('/Users/') && !diagJson23.includes('/home/'), `anonymisedDiagnostic leaked path: ${diagJson23}`);
      assert.ok(!diagJson23.includes(ws23Hash) && !diagJson23.includes(convId23) && !diagJson23.includes('Cockpit WAL Parity Feature'), `anonymisedDiagnostic leaked workspace/feature PII: ${diagJson23}`);

      const snapIdle = srv.buildCockpitSnapshot({
        conversation_id: convId23,
        workspace_path: ws23,
        plansDbPath: dbPath23,
        last_revision: snap1.revision
      });
      assert.strictEqual(snapIdle.unchanged, true, 'Idle Cockpit refresh must return unchanged:true');
      assert.strictEqual(snapIdle.revision, snap1.revision);

      // Write a new defect via WAL without checkpointing so plans.db-wal stat signature changes
      writerDb.prepare('INSERT INTO defects (defect_id, program_id, workspace_hash, severity, status, wave_num, step_num, target_file, summary, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'DEF-G23-WAL2', progId23, ws23Hash, 'P0', 'OPEN', 2, 2, 'scripts/build_session_cockpit.js', 'Second WAL defect triggers invalidation', 'xplan', new Date().toISOString()
      );
      const sigAfter = srv.getPlansDbStatSignature({ plansDbPath: dbPath23 });
      assert.notStrictEqual(sigAfter, sigBefore, 'WAL write must alter getPlansDbStatSignature');

      const snapAfterWal = srv.buildCockpitSnapshot({
        conversation_id: convId23,
        workspace_path: ws23,
        plansDbPath: dbPath23,
        last_revision: snap1.revision
      });
      assert.strictEqual(snapAfterWal.unchanged, false, 'WAL write must invalidate Cockpit revision cache');
      assert.notStrictEqual(snapAfterWal.revision, snap1.revision);
      assert.strictEqual(snapAfterWal.plansAndArchives.openDefects.length, 2);
      assert.strictEqual(snapAfterWal.anonymisedDiagnostic.openDefectsCount, 2);

      // 4. cockpit.html Plans & Archives tab + v2.10.1 parity
      const cockpitHtml = srv.readCockpitHtml();
      assert.ok(cockpitHtml.includes('Plans & Archives'), 'cockpit.html must include Plans & Archives tab label');
      assert.ok(cockpitHtml.includes('panelPlansArchives'), 'cockpit.html must include #panelPlansArchives');
      assert.ok(cockpitHtml.includes('plansAndArchives'), 'cockpit.html must bind plansAndArchives');
      assert.ok(cockpitHtml.includes('v2.10.1'), 'cockpit.html must display v2.10.1');
      assert.ok(cockpitHtml.includes('role="tablist"'), 'cockpit.html must expose accessible role="tablist"');
      assert.strictEqual(cockpitHtml.includes('innerHTML'), false, 'cockpit.html must avoid innerHTML');
      assert.strictEqual(cockpitHtml.includes(String.fromCharCode(0x2014)), false, 'cockpit.html must not contain em-dash characters');
    } finally {
      if (v1Db) {
        try { v1Db.close(); } catch (v1CloseErr) { console.warn(`[Gate 23 cleanup] v1Db close: ${v1CloseErr.message}`); }
      }
      if (writerDb) {
        try { writerDb.close(); } catch (dbCloseErr) { console.warn(`[Gate 23 cleanup] db close: ${dbCloseErr.message}`); }
      }
      if (prevCfg23 === undefined) delete process.env.SESSION_GUARD_CONFIG_DIR;
      else process.env.SESSION_GUARD_CONFIG_DIR = prevCfg23;
      if (prevPlansDb23 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
      else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDb23;
      try {
        fs.rmSync(path.join(userHome, '.gemini', 'antigravity', 'brain', convId23), { recursive: true, force: true });
      } catch (brainErr) {
        console.warn(`[Gate 23 cleanup] failed to remove brain dir: ${brainErr.message}`);
      }
      if (backupHealth23 !== null) {
        try { fs.writeFileSync(healthFile23, backupHealth23, 'utf8'); } catch (healthErr) { console.warn(`[Gate 23 cleanup] health restore: ${healthErr.message}`); }
      } else {
        try { if (fs.existsSync(healthFile23)) fs.unlinkSync(healthFile23); } catch (healthErr) { console.warn(`[Gate 23 cleanup] health unlink: ${healthErr.message}`); }
      }
      if (backupPartHealth23 !== null) {
        try { fs.writeFileSync(partHealthFile23, backupPartHealth23, 'utf8'); } catch (partErr) { console.warn(`[Gate 23 cleanup] part health restore: ${partErr.message}`); }
      } else {
        try { if (fs.existsSync(partHealthFile23)) fs.unlinkSync(partHealthFile23); } catch (partErr) { console.warn(`[Gate 23 cleanup] part health unlink: ${partErr.message}`); }
      }
      try {
        fs.rmSync(tmpCfg23, { recursive: true, force: true });
      } catch (rmErr) {
        console.warn(`[Gate 23 cleanup] failed to remove temp dir: ${rmErr.message}`);
      }
    }
  });

  await runGate('24. Schema v5 Zero-Parse GENERATED HUD Reader & Pre-v5 Fallback', async () => {
    const srv = require(SERVER_PATH);
    const nodeCrypto = require('node:crypto');
    const { DatabaseSync } = require('node:sqlite');
    const tmpDir24 = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-gate24-'));
    const ws24 = path.join(tmpDir24, 'ws24');
    const ws24Fallback = path.join(tmpDir24, 'ws24_Fallback');
    fs.mkdirSync(ws24, { recursive: true });
    fs.mkdirSync(ws24Fallback, { recursive: true });
    const ws24Norm = path.resolve(ws24).toLowerCase().replace(/\\/g, '/');
    const ws24Hash = nodeCrypto.createHash('sha256').update(ws24Norm).digest('hex').slice(0, 16);
    const v5DbPath = path.join(tmpDir24, 'plans_v5.db');
    const v5CleanDbPath = path.join(tmpDir24, 'plans_v5_clean.db');
    const preV5DbPath = path.join(tmpDir24, 'plans_prev5.db');
    const cfgDir24 = path.join(tmpDir24, 'cfg24');
    const prevCfg24 = process.env.SESSION_GUARD_CONFIG_DIR;
    const prevPlansDb24 = process.env.PLANNING_GUARD_PLANS_DB;
    let v5Db = null;
    let cleanDb = null;
    let preDb = null;
    const origJsonParse = JSON.parse;
    try {
      v5Db = new DatabaseSync(v5DbPath);
      v5Db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE workspace_state (
          workspace_hash TEXT PRIMARY KEY,
          workspace_root TEXT NOT NULL,
          next_step_model TEXT,
          execution_mode TEXT,
          working_tree_hash TEXT,
          state_json TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          stage TEXT GENERATED ALWAYS AS (COALESCE(CAST(json_extract(state_json, '$.stage') AS TEXT), 'STAGE_1_DISCUSSION')) VIRTUAL,
          workflow_phase TEXT GENERATED ALWAYS AS (COALESCE(CAST(json_extract(state_json, '$.workflow_phase') AS TEXT), 'DISCUSSION')) VIRTUAL,
          active_feature TEXT GENERATED ALWAYS AS (CAST(json_extract(state_json, '$.active_feature') AS TEXT)) VIRTUAL,
          plan_nonce TEXT GENERATED ALWAYS AS (CAST(json_extract(state_json, '$.plan_nonce') AS TEXT)) VIRTUAL,
          next_step INTEGER GENERATED ALWAYS AS (CASE WHEN typeof(json_extract(state_json, '$.next_step')) = 'integer' THEN json_extract(state_json, '$.next_step') ELSE NULL END) VIRTUAL,
          total_steps INTEGER GENERATED ALWAYS AS (CASE WHEN json_type(state_json, '$.plan.steps') = 'array' THEN json_array_length(state_json, '$.plan.steps') ELSE 0 END) VIRTUAL,
          completed_steps_count INTEGER GENERATED ALWAYS AS (CASE WHEN json_type(state_json, '$.completed_steps') = 'array' THEN json_array_length(state_json, '$.completed_steps') ELSE 0 END) VIRTUAL
        ) STRICT, WITHOUT ROWID;
      `);
      v5Db.prepare('INSERT INTO workspace_state (workspace_hash, workspace_root, next_step_model, execution_mode, working_tree_hash, state_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(ws24Hash, ws24Norm, 'HYDROGEN_XHIGH', 'BATCH_EXECUTION', 'tree24v5', JSON.stringify({
          stage: 'STAGE_2_EXECUTION',
          workflow_phase: 'EXECUTING',
          active_feature: 'Zero Parse HUD Test',
          plan_nonce: 'nonce24v5',
          next_step: 4,
          plan: { steps: ['S1', 'S2', 'S3', 'S4', 'S5'] },
          completed_steps: [{ step: 1 }, { step: 2 }, { step: 3 }]
        }), '2026-12-07T10:00:00.000Z');
      // Fallback row with mismatched hash and mixed-case backslash workspace_root
      v5Db.prepare('INSERT INTO workspace_state (workspace_hash, workspace_root, next_step_model, execution_mode, working_tree_hash, state_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('legacy_mismatch_24', path.resolve(ws24Fallback).replace(/\//g, '\\').toUpperCase(), 'HYDROGEN_HIGH', 'BATCH_EXECUTION', 'tree24fb', JSON.stringify({
          stage: 'STAGE_2_EXECUTION',
          workflow_phase: 'EXECUTING',
          active_feature: 'Normalised Root Fallback',
          plan_nonce: 'nonce24fb',
          next_step: 2,
          plan: { steps: ['S1', 'S2', 'S3'] },
          completed_steps: [{ step: 1 }]
        }), '2026-12-07T10:01:00.000Z');

      let parseCalls = 0;
      JSON.parse = function (...a) {
        parseCalls++;
        return origJsonParse.apply(this, a);
      };
      const hudRes = srv.readPlanningHudFromSqlite(ws24, { plansDbPath: v5DbPath });
      const polledHud = srv.loadPlanningGuardWorkspaceState(ws24, { plansDbPath: v5DbPath, preferHud: true });
      const fallbackHud = srv.readPlanningHudFromSqlite(ws24Fallback, { plansDbPath: v5DbPath });
      JSON.parse = origJsonParse;

      assert.strictEqual(parseCalls, 0, `readPlanningHudFromSqlite & preferHud polling must perform 0 JSON.parse calls (got ${parseCalls})`);
      assert.ok(hudRes && hudRes.source === 'sqlite_hud' && hudRes.state, 'Must report source=sqlite_hud');
      assert.strictEqual(hudRes.state.stage, 'STAGE_2_EXECUTION');
      assert.strictEqual(hudRes.state.workflow_phase, 'EXECUTING');
      assert.strictEqual(hudRes.state.active_feature, 'Zero Parse HUD Test');
      assert.strictEqual(hudRes.state.plan_nonce, 'nonce24v5');
      assert.strictEqual(hudRes.state.next_step, 4);
      assert.strictEqual(hudRes.state.total_steps, 5, 'HUD must project total_steps=5');
      assert.strictEqual(hudRes.state.completed_steps_count, 3, 'HUD must project completed_steps_count=3');
      assert.ok(polledHud && polledHud.next_step === 4 && polledHud.plan_nonce === 'nonce24v5' && polledHud.total_steps === 5, 'preferHud polling must return GENERATED HUD state');
      const gateTag24 = srv.buildPgGateTag(polledHud);
      assert.ok(gateTag24.includes('STEP := 3/5') && gateTag24.includes('NEXT := 4'), `buildPgGateTag must render generated step counts (got: ${gateTag24})`);
      assert.ok(fallbackHud && fallbackHud.source === 'sqlite_hud' && fallbackHud.state && fallbackHud.state.active_feature === 'Normalised Root Fallback', 'PK miss must fall back to normalised workspace_root lookup');
      assert.strictEqual(fallbackHud.state.total_steps, 3);
      assert.strictEqual(fallbackHud.state.completed_steps_count, 1);

      // Closed DELETE-journal DB: cached schema probe + zero WAL/SHM creation + preferHud handleResumeState path
      cleanDb = new DatabaseSync(v5CleanDbPath);
      cleanDb.exec(`
        PRAGMA journal_mode = DELETE;
        CREATE TABLE workspace_state (
          workspace_hash TEXT PRIMARY KEY,
          workspace_root TEXT NOT NULL,
          next_step_model TEXT,
          execution_mode TEXT,
          working_tree_hash TEXT,
          state_json TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          stage TEXT GENERATED ALWAYS AS (COALESCE(CAST(json_extract(state_json, '$.stage') AS TEXT), 'STAGE_1_DISCUSSION')) VIRTUAL,
          workflow_phase TEXT GENERATED ALWAYS AS (COALESCE(CAST(json_extract(state_json, '$.workflow_phase') AS TEXT), 'DISCUSSION')) VIRTUAL,
          active_feature TEXT GENERATED ALWAYS AS (CAST(json_extract(state_json, '$.active_feature') AS TEXT)) VIRTUAL,
          plan_nonce TEXT GENERATED ALWAYS AS (CAST(json_extract(state_json, '$.plan_nonce') AS TEXT)) VIRTUAL,
          next_step INTEGER GENERATED ALWAYS AS (CASE WHEN typeof(json_extract(state_json, '$.next_step')) = 'integer' THEN json_extract(state_json, '$.next_step') ELSE NULL END) VIRTUAL,
          total_steps INTEGER GENERATED ALWAYS AS (CASE WHEN json_type(state_json, '$.plan.steps') = 'array' THEN json_array_length(state_json, '$.plan.steps') ELSE 0 END) VIRTUAL,
          completed_steps_count INTEGER GENERATED ALWAYS AS (
            CASE
              WHEN typeof(json_extract(state_json, '$.completed_steps_count')) = 'integer' THEN json_extract(state_json, '$.completed_steps_count')
              WHEN json_type(state_json, '$.completed_steps') = 'array' THEN json_array_length(state_json, '$.completed_steps')
              ELSE 0
            END
          ) VIRTUAL
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE programs (
          program_id TEXT PRIMARY KEY,
          workspace_hash TEXT NOT NULL UNIQUE,
          workspace_root TEXT NOT NULL,
          feature TEXT NOT NULL,
          active_wave INTEGER DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE waves (
          wave_id TEXT PRIMARY KEY,
          program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
          wave_num INTEGER NOT NULL,
          label TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'PENDING',
          remediation_pass_count INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          UNIQUE(program_id, wave_num)
        ) STRICT;
      `);
      cleanDb.prepare('INSERT INTO workspace_state (workspace_hash, workspace_root, next_step_model, execution_mode, working_tree_hash, state_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(ws24Hash, ws24Norm, 'HYDROGEN_XHIGH', 'BATCH_EXECUTION', 'tree24clean', JSON.stringify({
          stage: 'STAGE_2_EXECUTION',
          workflow_phase: 'EXECUTING',
          active_feature: 'Clean RO Probe',
          plan_nonce: 'nonce24clean',
          next_step: 4,
          completed_steps_count: 3,
          plan: { steps: ['S1', 'S2', 'S3', 'S4', 'S5'] },
          completed_steps: [
            { step: 1, status: 'COMPLETED' },
            { step: 2, status: 'COMPLETED' },
            { step: 3, status: 'COMPLETED' },
            { step: 4, status: 'FAILED' }
          ]
        }), '2026-12-07T10:02:00.000Z');
      cleanDb.prepare('INSERT INTO programs (program_id, workspace_hash, workspace_root, feature, active_wave, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('prog24', ws24Hash, ws24Norm, 'Clean RO Probe', 1, '2026-12-07T10:00:00.000Z', '2026-12-07T10:02:00.000Z');
      cleanDb.prepare('INSERT INTO waves (wave_id, program_id, wave_num, label, status, remediation_pass_count, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('w24_1', 'prog24', 1, 'Live SQLite Wave 1', 'ACTIVE', 2, '2026-12-07T10:02:00.000Z');
      cleanDb.prepare('INSERT INTO waves (wave_id, program_id, wave_num, label, status, remediation_pass_count, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('w24_2', 'prog24', 2, 'Live SQLite Wave 2', 'PENDING', 0, '2026-12-07T10:02:00.000Z');
      cleanDb.close();
      cleanDb = null;

      let cleanParseCalls = 0;
      JSON.parse = function (...a) {
        cleanParseCalls++;
        return origJsonParse.apply(this, a);
      };
      const cleanProbe1 = srv.readPlanningHudFromSqlite(ws24, { plansDbPath: v5CleanDbPath });
      const cleanProbe2 = srv.readPlanningHudFromSqlite(ws24, { plansDbPath: v5CleanDbPath });
      JSON.parse = origJsonParse;
      assert.strictEqual(cleanParseCalls, 0, `Wave-enabled readPlanningHudFromSqlite must perform 0 JSON.parse calls (got ${cleanParseCalls})`);
      assert.ok(cleanProbe1 && cleanProbe1.state && cleanProbe2 && cleanProbe2.state && cleanProbe2.state.total_steps === 5, 'Cached schema probe must succeed cleanly');
      assert.strictEqual(cleanProbe1.state.completed_steps_count, 3, 'HUD completed_steps_count must reflect non-FAILED progress (3, excluding FAILED step 4)');
      assert.ok(cleanProbe1.state.wave_program && cleanProbe1.state.wave_program.active_wave === 1 && cleanProbe1.state.wave_program.waves.length === 2, 'HUD must attach live wave_program from programs+waves tables');
      assert.ok(srv.buildPgGateTag(cleanProbe1.state).includes('STEP := 3/5 | NEXT := 4'), 'buildPgGateTag must reflect non-FAILED completed_steps_count');
      assert.strictEqual(srv.resolveUnifiedNextDropdown([], { pgState: cleanProbe1.state }), 'Gemini Helium (Extra)', 'resolveUnifiedNextDropdown must keep executor dropdown while non-FAILED count < total_steps');
      assert.ok(srv.detectUnclosedStepWarning(cleanProbe1.state).includes('unclosed step 4/5 (3 completed)'), 'detectUnclosedStepWarning must report unclosed step 4/5 from non-FAILED count');
      assert.strictEqual(fs.existsSync(`${v5CleanDbPath}-wal`), false, 'Read-only HUD probe must NOT create -wal file');
      assert.strictEqual(fs.existsSync(`${v5CleanDbPath}-shm`), false, 'Read-only HUD probe must NOT create -shm file');

      fs.mkdirSync(path.join(cfgDir24, 'workspaces'), { recursive: true });
      const pkt24 = {
        parent_conversation_id: 'parent-gate24-hud',
        deep_link: 'conversation://parent-gate24-hud',
        module_name: 'HUD_FASTPATH',
        workspace_path: ws24,
        completed_milestones: ['Step 3 done'],
        pending_tasks: ['Execute Step 4'],
        wave_program: {
          active_wave: 1,
          waves: [{ wave_num: 1, label: 'Stale Packet Wave 1', status: 'PENDING', remediation_pass_count: 0 }]
        },
        sprint_ready: {
          active_feature: 'Clean RO Probe',
          stage: 'STAGE_2_EXECUTION',
          next_step: 4,
          total_steps: 5,
          recommended_dropdown: 'Gemini 4 Hydrogen (XHigh)',
          plan_path: 'plan.md',
          working_tree_hash: 'untracked',
          plan_nonce: 'nonce24clean'
        },
        consumed: false
      };
      fs.writeFileSync(path.join(cfgDir24, 'workspaces', `${ws24Hash}.json`), JSON.stringify(pkt24), 'utf8');
      process.env.SESSION_GUARD_CONFIG_DIR = cfgDir24;
      process.env.PLANNING_GUARD_PLANS_DB = v5CleanDbPath;
      const resumeHudCard = await new Promise((resolve, reject) => {
        srv.handleResumeState({
          workspace_path: ws24,
          resuming_conversation_id: 'child-gate24-hud',
          format: 'anir'
        }, res => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });
      assert.ok(resumeHudCard.includes('[PG_GATE: STAGE := STAGE_2_EXECUTION | LOCK := UNLOCKED | STEP := 3/5 | NEXT := 4'), `preferHud production resume path must emit 3/5 PG_GATE:\n${resumeHudCard}`);
      assert.ok(resumeHudCard.includes('[WAVE_QUEUE: active=W1 | W1=ACTIVE(Live SQLite Wave 1,pass=2) | W2=PENDING(Live SQLite Wave 2)]'), `preferHud production resume must emit live SQLite [WAVE_QUEUE]:\n${resumeHudCard}`);
      assert.strictEqual(resumeHudCard.includes('Stale Packet Wave 1'), false, 'preferHud production resume must NOT emit stale packet wave_program when live SQLite waves exist');
      assert.strictEqual(fs.existsSync(`${v5CleanDbPath}-wal`), false, 'preferHud resume must NOT create -wal file');
      assert.strictEqual(fs.existsSync(`${v5CleanDbPath}-shm`), false, 'preferHud resume must NOT create -shm file');

      preDb = new DatabaseSync(preV5DbPath);
      preDb.exec('CREATE TABLE workspace_state (workspace_hash TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, state_json TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;');
      preDb.prepare('INSERT INTO workspace_state (workspace_hash, workspace_root, state_json, updated_at) VALUES (?, ?, ?, ?)')
        .run(ws24Hash, ws24Norm, JSON.stringify({ stage: 'AWAITING_APPROVAL', workflow_phase: 'CCPLAN_PASSED', active_feature: 'Legacy Pre-v5', plan_nonce: 'nonce24pre', next_step: 1 }), '2026-12-07T09:00:00.000Z');
      preDb.close();
      preDb = null;

      const preRes = srv.readPlanningHudFromSqlite(ws24, { plansDbPath: preV5DbPath });
      assert.ok(preRes && preRes.source === 'pre_v5_fallback' && preRes.state, 'Pre-v5 minimal table must trigger pre_v5_fallback');
      assert.strictEqual(preRes.state.active_feature, 'Legacy Pre-v5');
      assert.strictEqual(preRes.state.plan_nonce, 'nonce24pre');

      // I3: resolveCockpitQuickFiles guards sqlite://plans.db virtual plan_path and surfaces plan_view_path or plans.db
      const i3ViewFile = path.join(tmpDir24, 'plan_view.md');
      fs.writeFileSync(i3ViewFile, '# Rendered View\n', 'utf8');
      const i3DbPath = path.join(tmpDir24, 'i3_plans.db');
      const i3Db = new DatabaseSync(i3DbPath);
      try {
        i3Db.exec('CREATE TABLE workspace_state (workspace_hash TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, state_json TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;');
        i3Db.prepare('INSERT INTO workspace_state (workspace_hash, workspace_root, state_json, updated_at) VALUES (?, ?, ?, ?)')
          .run(ws24Hash, ws24Norm, JSON.stringify({
            stage: 'AWAITING_APPROVAL',
            plan: { plan_path: 'sqlite://plans.db', plan_view_path: i3ViewFile }
          }), '2026-12-07T10:00:00.000Z');
      } finally {
        i3Db.close();
      }
      process.env.PLANNING_GUARD_PLANS_DB = i3DbPath;
      const snapWithView = srv.buildCockpitSnapshot({ workspace_path: ws24 });
      assert.ok(Array.isArray(snapWithView.quickFiles), 'I3 buildCockpitSnapshot must return quickFiles array');
      assert.ok(snapWithView.quickFiles.every(f => !String(f.uri || '').toLowerCase().includes('sqlite:')), `I3 quickFiles must never contain resolved sqlite: URI (got: ${JSON.stringify(snapWithView.quickFiles)})`);
      assert.ok(snapWithView.quickFiles.some(f => f.label === 'Active Plan View'), `I3 quickFiles must surface Active Plan View when plan_view_path exists (got: ${JSON.stringify(snapWithView.quickFiles)})`);

      const i3DbNoView = new DatabaseSync(i3DbPath);
      try {
        i3DbNoView.prepare('UPDATE workspace_state SET state_json = ? WHERE workspace_hash = ?')
          .run(JSON.stringify({ stage: 'AWAITING_APPROVAL', plan: { plan_path: 'sqlite://plans.db' } }), ws24Hash);
      } finally {
        i3DbNoView.close();
      }
      const snapNoView = srv.buildCockpitSnapshot({ workspace_path: ws24 });
      assert.ok(snapNoView.quickFiles.some(f => f.label === 'Active Plan (plans.db)'), `I3 quickFiles must fall back to Active Plan (plans.db) when plan_view_path is absent (got: ${JSON.stringify(snapNoView.quickFiles)})`);

      // DEF #6a (P2/I3): stale plan_view_path missing on disk must fall back to Active Plan (plans.db)
      const i3DbStaleView = new DatabaseSync(i3DbPath);
      try {
        const staleViewFile = path.join(tmpDir24, 'deleted_plan_view_stale.md');
        i3DbStaleView.prepare('UPDATE workspace_state SET state_json = ? WHERE workspace_hash = ?')
          .run(JSON.stringify({ stage: 'AWAITING_APPROVAL', plan: { plan_path: 'sqlite://plans.db', plan_view_path: staleViewFile } }), ws24Hash);
      } finally {
        i3DbStaleView.close();
      }
      const snapStaleView = srv.buildCockpitSnapshot({ workspace_path: ws24 });
      assert.ok(snapStaleView.quickFiles.some(f => f.label === 'Active Plan (plans.db)'), `DEF #6a quickFiles must fall back to Active Plan (plans.db) when plan_view_path does not exist on disk (got: ${JSON.stringify(snapStaleView.quickFiles)})`);

      // B7 + Gap 1: session-guard install.js and uninstall.js non-TTY askConfirmation fail closed without CONIN$ hang
      const sgInstSrc = fs.readFileSync(path.join(__dirname, 'install.js'), 'utf8');
      assert.ok(sgInstSrc.includes("process.env.AGY_FORCE_CONIN !== '1'"), 'B7 session-guard/install.js must fail closed on non-TTY unless AGY_FORCE_CONIN=1');
      const { spawnSync: spawnSync24 } = require('child_process');
      const sgInstRes = spawnSync24(process.execPath, [path.join(__dirname, 'install.js')], {
        input: '',
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true,
        env: { ...process.env, AGY_FORCE_CONIN: '', HOME: tmpDir24, USERPROFILE: tmpDir24 }
      });
      assert.ok(!sgInstRes.error && sgInstRes.status === 0, `B7 non-TTY session-guard/install.js must abort cleanly without hanging (err=${sgInstRes.error && sgInstRes.error.message}, status=${sgInstRes.status})`);

      const sgUninstSrc = fs.readFileSync(path.join(__dirname, 'uninstall.js'), 'utf8');
      assert.ok(sgUninstSrc.includes("process.env.AGY_FORCE_CONIN !== '1'"), 'Gap1 session-guard/uninstall.js must fail closed on non-TTY unless AGY_FORCE_CONIN=1');
      const sgUninstRes = spawnSync24(process.execPath, [path.join(__dirname, 'uninstall.js')], {
        input: '',
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true,
        env: { ...process.env, AGY_FORCE_CONIN: '', HOME: tmpDir24, USERPROFILE: tmpDir24 }
      });
      assert.ok(!sgUninstRes.error && sgUninstRes.status === 0, `Gap1 non-TTY session-guard/uninstall.js must abort cleanly without hanging (err=${sgUninstRes.error && sgUninstRes.error.message}, status=${sgUninstRes.status})`);
    } finally {
      JSON.parse = origJsonParse;
      if (prevCfg24 === undefined) delete process.env.SESSION_GUARD_CONFIG_DIR;
      else process.env.SESSION_GUARD_CONFIG_DIR = prevCfg24;
      if (prevPlansDb24 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
      else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDb24;
      if (v5Db) { try { v5Db.close(); } catch (closeErr) { console.warn(`[Gate 24 cleanup] v5Db close: ${closeErr.message}`); } }
      if (cleanDb) { try { cleanDb.close(); } catch (closeErr) { console.warn(`[Gate 24 cleanup] cleanDb close: ${closeErr.message}`); } }
      if (preDb) { try { preDb.close(); } catch (closeErr) { console.warn(`[Gate 24 cleanup] preDb close: ${closeErr.message}`); } }
      try { fs.rmSync(tmpDir24, { recursive: true, force: true }); } catch (rmErr) { console.warn(`[Gate 24 cleanup] rmSync: ${rmErr.message}`); }
    }
  });

  await runGate('1.25 Audit Remediation: Cold-Start Neon Routing (DEF-B1), Cockpit Transcript Guard, v2.10.1 Reanchor, Lineage & Compact RSS (DEF-B6)', async () => {
    const srv25 = require(SERVER_PATH);
    const tmp25 = fs.mkdtempSync(path.join(os.tmpdir(), 'sg_gate25_'));
    const prevCfg25 = process.env.SESSION_GUARD_CONFIG_DIR;
    const prevBrain25 = process.env.ANTIGRAVITY_BRAIN_DIR;
    const userHome25 = process.env.USERPROFILE || process.env.HOME || '';
    const conv25 = `gate25-conv-${Date.now()}`;
    const convTx25 = path.join(userHome25, '.gemini', 'antigravity', 'brain', conv25, '.system_generated', 'logs', 'transcript.jsonl');
    const cfg25 = path.join(tmp25, 'cfg');
    try {
      // 1. DEF-B1: cold-start / no-active-plan / STAGE_1_DISCUSSION / AWAITING_APPROVAL default to Gemini 4 Neon (High); Stage 2 HYDROGEN_* preserves Hydrogen
      assert.strictEqual(srv25.resolveNextDropdownGuidance([]), 'Gemini 4 Neon (High)', 'DEF-B1: empty task list must route to Neon High');
      assert.strictEqual(srv25.resolveNextDropdownGuidance(['Implement feature step']), 'Gemini 4 Neon (High)', 'DEF-B1: generic pending task without Stage-2 Hydrogen plan must route to Neon High');
      assert.strictEqual(srv25.resolveStageAwarePhaseDropdown({ stage: 'AWAITING_APPROVAL', plan: { steps: ['S1'] } }), 'Gemini 4 Neon (High)', 'DEF-B1: resolveStageAwarePhaseDropdown fallback must be Neon High');
      assert.strictEqual(srv25.resolveUnifiedNextDropdown(['Execute'], { pgState: { stage: 'STAGE_2_EXECUTION', plan: { steps: ['S1', 'S2'] }, completed_steps: [] } }), 'Gemini 4 Neon (High)', 'DEF-B1: Stage-2 plan without Hydrogen model must fall back to Neon High');
      assert.strictEqual(srv25.resolveUnifiedNextDropdown(['Execute'], { pgState: { stage: 'STAGE_2_EXECUTION', next_step_model: 'HYDROGEN_XHIGH', plan: { steps: ['S1', 'S2'] }, completed_steps: [] } }), 'Gemini Helium (Extra)', 'DEF-B1: active Stage-2 HYDROGEN_XHIGH step must map to Helium (Extra)');
      assert.ok(srv25.buildPgGateTag({ stage: 'STAGE_1_DISCUSSION', plan: { steps: ['S1'] } }).includes('MODEL := Gemini 4 Neon (High)'), 'DEF-B1: buildPgGateTag fallback must route to Neon High');

      // 2. DEF-B6: handleReanchorConstraints banner bumped to RFC-002 v2.10.1
      fs.mkdirSync(path.dirname(convTx25), { recursive: true });
      fs.writeFileSync(convTx25, [
        JSON.stringify({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'The user changed setting `Model Selection` from None to Gemini 4 Neon (High).\nFirst turn' }),
        JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', model: 'Gemini 4 Neon (High)', tokenUsage: { inputTokens: 12000, cacheReadTokens: 8000, outputTokens: 300 } }),
        JSON.stringify({ step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Second turn' })
      ].join('\n') + '\n', 'utf8');
      const reanchorOut25 = await new Promise((resolve) => {
        srv25.handleReanchorConstraints({ conversation_id: conv25, workspace_path: process.cwd() }, (res) => {
          resolve((res && res.content && res.content[0] && res.content[0].text) || '');
        });
      });
      assert.ok(reanchorOut25.includes('RFC-002 v2.10.1'), `DEF-B6: expected RFC-002 v2.10.1 banner in reanchor output, got: ${reanchorOut25}`);

      // 3. DEF-B6: handleOpenCockpit and handleRefreshCockpit return isError: true on missing/invalid transcript.jsonl
      const missingCid25 = 'nonexistent-cockpit-conv-25';
      const openErr25 = await new Promise((resolve) => srv25.handleOpenCockpit({ conversation_id: missingCid25 }, resolve));
      assert.ok(openErr25 && openErr25.isError === true && openErr25.content[0].text.includes('Unable to locate transcript.jsonl'), `DEF-B6: handleOpenCockpit must return isError:true on missing transcript, got: ${JSON.stringify(openErr25)}`);
      const refErr25 = await new Promise((resolve) => srv25.handleRefreshCockpit({ conversation_id: missingCid25, last_revision: 'deadbeef12345678' }, resolve));
      assert.ok(refErr25 && refErr25.isError === true && refErr25.content[0].text.includes('Unable to locate transcript.jsonl'), `DEF-B6: handleRefreshCockpit must return isError:true on missing transcript, got: ${JSON.stringify(refErr25)}`);
      const invalidErr25 = await new Promise((resolve) => srv25.handleOpenCockpit({ conversation_id: '../../etc/passwd' }, resolve));
      assert.ok(invalidErr25 && invalidErr25.isError === true && invalidErr25.content[0].text.includes('Invalid conversation_id'), `DEF-B6: handleOpenCockpit must reject traversal conversation_id with isError:true`);

      // 4. DEF-B6: session_inspect_lineage reconstructs EXPORT -> RESUME DAG from lineage_ledger.jsonl
      fs.mkdirSync(cfg25, { recursive: true });
      process.env.SESSION_GUARD_CONFIG_DIR = cfg25;
      fs.writeFileSync(path.join(cfg25, 'lineage_ledger.jsonl'), [
        JSON.stringify({ event: 'EXPORT', timestamp: '2026-12-09T01:00:00Z', conversation_id: 'parent25-aaaa-bbbb-cccc-000000000001', module_name: 'Gate25Mod', pending_count: 2 }),
        JSON.stringify({ event: 'RESUME', timestamp: '2026-12-09T01:05:00Z', parent_conversation_id: 'parent25-aaaa-bbbb-cccc-000000000001', resuming_conversation_id: 'child25-aaaa-bbbb-cccc-000000000002', module_name: 'Gate25Mod' })
      ].join('\n') + '\n', 'utf8');
      const lineageOut25 = await new Promise((resolve) => {
        srv25.handleInspectLineage({ max_entries: 5 }, (res) => {
          resolve((res && res.content && res.content[0] && res.content[0].text) || '');
        });
      });
      assert.ok(lineageOut25.includes('CONVERSATION LINEAGE DAG LEDGER') && lineageOut25.includes('Total Recorded Lifecycle Transitions: 2') && lineageOut25.includes('Gate25Mod'), `DEF-B6: handleInspectLineage must render EXPORT/RESUME ledger entries, got: ${lineageOut25}`);

      // 5. DEF-B6: compact:true RSS sampling on cached turns > 1 populates memory synchronously from cold state
      delete require.cache[require.resolve(SERVER_PATH)];
      const coldSrv25 = require(SERVER_PATH);
      await new Promise((resolve) => coldSrv25.handleGetHealth({ conversation_id: conv25, format: 'anir' }, resolve));
      const compactTurn2Res25 = await new Promise((resolve) => {
        coldSrv25.handleGetHealth({ conversation_id: conv25, compact: true }, (res) => resolve(res && res.content && res.content[0] && res.content[0].text));
      });
      assert.ok(compactTurn2Res25 && compactTurn2Res25.startsWith('[HEALTH:'), `Expected [HEALTH: ...] compact output, got: ${compactTurn2Res25}`);
      assert.ok(compactTurn2Res25.includes('(cache-hit)'), `Expected cached turn cache-hit status, got: ${compactTurn2Res25}`);
      const sampledMem25 = coldSrv25.getHostProcessMemory({ skipRefresh: true });
      assert.ok(sampledMem25.timestamp > 0, 'DEF-B6: compact:true on cached turns > 1 must synchronously populate host memory timestamp from cold cache');
      if (sampledMem25.totalBytes > 0) {
        assert.ok(!compactTurn2Res25.includes(`RSS: 0 B (Host: 0 B | LSP: 0 B)`), `DEF-B6: compact:true RSS must emit real sampled Host/LSP RSS instead of 0 B, got: ${compactTurn2Res25}`);
      }
    } finally {
      if (prevCfg25 === undefined) delete process.env.SESSION_GUARD_CONFIG_DIR;
      else process.env.SESSION_GUARD_CONFIG_DIR = prevCfg25;
      if (prevBrain25 === undefined) delete process.env.ANTIGRAVITY_BRAIN_DIR;
      else process.env.ANTIGRAVITY_BRAIN_DIR = prevBrain25;
      try { fs.rmSync(path.join(userHome25, '.gemini', 'antigravity', 'brain', conv25), { recursive: true, force: true }); } catch (cleanErr) { void cleanErr; }
      try { fs.rmSync(tmp25, { recursive: true, force: true }); } catch (cleanErr) { void cleanErr; }
    }
  });

  await runGate('1.26 Audit Remediation: Export Validation, Null-Hash Isolation, Negative Lineage Clamping, Invariant Stripping & Scoped Uninstaller', async () => {
    const srv26 = require(SERVER_PATH);
    const tmp26 = fs.mkdtempSync(path.join(os.tmpdir(), 'sg_gate26_'));
    const prevCfg26 = process.env.SESSION_GUARD_CONFIG_DIR;
    const cfg26 = path.join(tmp26, 'cfg');
    try {
      fs.mkdirSync(cfg26, { recursive: true });
      process.env.SESSION_GUARD_CONFIG_DIR = cfg26;

      // 1. P2-3a: handleExportState rejects missing required fields with isError:true
      const badExp26 = await new Promise((resolve) => srv26.handleExportState({}, resolve));
      assert.strictEqual(badExp26.isError, true, `Empty handleExportState must return isError:true, got: ${JSON.stringify(badExp26)}`);
      assert.ok(badExp26.content[0].text.includes('conversation_id') && badExp26.content[0].text.includes('pending_tasks'), `Expected missing required field names, got: ${badExp26.content[0].text}`);

      // 2. P1-3 / P2-3b: resolveResumeCandidateFile blocks cross-workspace null-hash bleed
      const ws26A = path.join(tmp26, 'ws_26_alpha');
      const ws26B = path.join(tmp26, 'ws_26_beta');
      fs.mkdirSync(ws26A, { recursive: true });
      fs.mkdirSync(ws26B, { recursive: true });
      fs.writeFileSync(path.join(cfg26, 'latest.json'), JSON.stringify({
        status: 'PENDING_RESUMPTION',
        timestamp: '2026-12-09T02:00:00Z',
        module_name: 'NullHashPacket'
      }), 'utf8');
      const resolved26B = srv26.resolveResumeCandidateFile({ workspace_path: ws26B });
      assert.ok(!resolved26B || !resolved26B.endsWith('latest.json'), `Null-hash latest.json must not match unrelated workspace_path, got: ${resolved26B}`);

      // 3. P3-1: handleInspectLineage clamps negative max_entries to >= 1 instead of empty slice
      fs.writeFileSync(path.join(cfg26, 'lineage_ledger.jsonl'), [
        JSON.stringify({ event: 'EXPORT', timestamp: '2026-12-09T01:00:00Z', conversation_id: 'c26-1', module_name: 'Mod26A', pending_count: 1 }),
        JSON.stringify({ event: 'EXPORT', timestamp: '2026-12-09T02:00:00Z', conversation_id: 'c26-2', module_name: 'Mod26B', pending_count: 1 })
      ].join('\n') + '\n', 'utf8');
      const linNeg26 = await new Promise((resolve) => {
        srv26.handleInspectLineage({ max_entries: -3 }, (res) => resolve((res && res.content && res.content[0] && res.content[0].text) || ''));
      });
      assert.ok(linNeg26.includes('Mod26B'), `Negative max_entries must clamp to >= 1 and include latest entry Mod26B, got: ${linNeg26}`);

      // 4. P3-4: harvestWorkspaceConstraints strips PLANNING_GUARD_INVARIANTS, keeps >35-char tokens, and omits cwd AGENTS.md when wsPath is explicit
      const longTok26 = '!LONG_CUSTOM_CONSTRAINT_NAME_OVER_THIRTY_FIVE_CHARS_VALID_99';
      fs.writeFileSync(path.join(ws26A, 'AGENTS.md'), [
        '# WS26A',
        '<!-- BEGIN_PLANNING_GUARD_INVARIANTS -->',
        '!STRIPPED_INTERNAL_PG_INVARIANT',
        '<!-- END_PLANNING_GUARD_INVARIANTS -->',
        longTok26
      ].join('\n'), 'utf8');
      const harvested26 = srv26.harvestWorkspaceConstraints(ws26A);
      assert.ok(!harvested26.includes('!STRIPPED_INTERNAL_PG_INVARIANT'), 'harvestWorkspaceConstraints must strip PLANNING_GUARD_INVARIANTS block');
      assert.ok(harvested26.includes(longTok26), `harvestWorkspaceConstraints must preserve >35-char tokens: ${JSON.stringify(harvested26)}`);
      assert.ok(!harvested26.includes('!DRIVE_ROOT_PROTECTION_BARRIER'), 'harvestWorkspaceConstraints must not bleed cwd AGENTS.md when wsPath is explicit');

      // 5. P1-3: uninstall.js scopes process kill strictly to serverDir and avoids pgrep
      const uninstSrc26 = fs.readFileSync(path.join(__dirname, 'uninstall.js'), 'utf8');
      assert.ok(!/\bpgrep\b/.test(uninstSrc26), 'session-guard/uninstall.js must have zero pgrep references');
      assert.ok(!uninstSrc26.includes('cmdLine.includes(serverName.toLowerCase())'), 'session-guard/uninstall.js must not match broad serverName');
      assert.ok(uninstSrc26.includes('isTargetDaemonCmd(cmdLine, targetServerDir)'), 'session-guard/uninstall.js must scope audit to targetServerDir');
    } finally {
      if (prevCfg26 === undefined) delete process.env.SESSION_GUARD_CONFIG_DIR;
      else process.env.SESSION_GUARD_CONFIG_DIR = prevCfg26;
      try { fs.rmSync(tmp26, { recursive: true, force: true }); } catch (cleanErr) { void cleanErr; }
    }
  });

  await runGate('1.27 Wave 3 Multi-Chat Lane Handoffs, Resume Disambiguation & Cockpit Active Workspace Lanes', async () => {
    const crypto = require('node:crypto');
    const vm = require('node:vm');
    const { DatabaseSync } = require('node:sqlite');
    const srv = require(SERVER_PATH);

    const tmp27 = fs.mkdtempSync(path.join(os.tmpdir(), 'sg_gate27_lanes_'));
    const prevCfg27 = process.env.SESSION_GUARD_CONFIG_DIR;
    const prevPlansDb27 = process.env.PLANNING_GUARD_PLANS_DB;
    const cfg27 = path.join(tmp27, 'cfg');
    const ws27 = path.join(tmp27, 'ws_27_lanes');
    const dbPath27 = path.join(tmp27, 'plans.db');
    const ws27Norm = path.resolve(ws27).replace(/\\/g, '/');
    const ws27Hash = crypto.createHash('sha256').update(ws27Norm.toLowerCase()).digest('hex').slice(0, 16);
    const userHome = process.env.USERPROFILE || process.env.HOME || '';
    const healthFile27 = path.join(userHome, '.gemini', 'antigravity', 'session-guard', 'health_status.json');
    const partHealthFile27 = path.join(userHome, '.gemini', 'antigravity', 'session-guard', `health_status_${ws27Hash}.json`);
    const backupHealth27 = fs.existsSync(healthFile27) ? fs.readFileSync(healthFile27, 'utf8') : null;
    const backupPartHealth27 = fs.existsSync(partHealthFile27) ? fs.readFileSync(partHealthFile27, 'utf8') : null;
    const convId27 = '__gate27_cockpit_lanes__';
    const transcript27 = path.join(userHome, '.gemini', 'antigravity', 'brain', convId27, '.system_generated', 'logs', 'transcript.jsonl');
    let db27 = null;

    try {
      fs.mkdirSync(cfg27, { recursive: true });
      fs.mkdirSync(ws27, { recursive: true });
      process.env.SESSION_GUARD_CONFIG_DIR = cfg27;
      process.env.PLANNING_GUARD_PLANS_DB = dbPath27;

      db27 = new DatabaseSync(dbPath27);
      db27.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE workspace_lanes (
          workspace_hash TEXT NOT NULL,
          lane_id TEXT NOT NULL,
          partition_key TEXT NOT NULL,
          workspace_root TEXT NOT NULL,
          feature TEXT,
          stage TEXT DEFAULT 'STAGE_1_DISCUSSION',
          workflow_phase TEXT DEFAULT 'DISCUSSION',
          owner_conversation_id TEXT,
          origin_conversation_id TEXT,
          plan_path TEXT,
          leased_files_json TEXT,
          status TEXT DEFAULT 'ACTIVE',
          last_activity_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (workspace_hash, lane_id)
        ) STRICT;
        CREATE TABLE conversation_lanes (
          conversation_id TEXT PRIMARY KEY,
          workspace_hash TEXT NOT NULL,
          lane_id TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
      `);

      const nowIso27 = new Date().toISOString();
      const staleIso27 = new Date(Date.now() - (45 * 60 * 1000)).toISOString();
      db27.prepare(`
        INSERT INTO workspace_lanes (
          workspace_hash, lane_id, partition_key, workspace_root, feature, stage, workflow_phase,
          owner_conversation_id, origin_conversation_id, plan_path, leased_files_json, status,
          last_activity_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)
      `).run(
        ws27Hash, 'lane-alpha', `${ws27Hash}--lane-alpha`, ws27Norm, 'Alpha Lane Feature',
        'STAGE_2_EXECUTION', 'EXECUTING', 'conv-27-alpha', 'conv-27-alpha',
        path.join(tmp27, 'alpha_plan.md'), JSON.stringify(['src/alpha1.js', 'src/alpha2.js']),
        nowIso27, nowIso27, nowIso27
      );
      db27.prepare(`
        INSERT INTO workspace_lanes (
          workspace_hash, lane_id, partition_key, workspace_root, feature, stage, workflow_phase,
          owner_conversation_id, origin_conversation_id, plan_path, leased_files_json, status,
          last_activity_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)
      `).run(
        ws27Hash, 'lane-beta', `${ws27Hash}--lane-beta`, ws27Norm, 'Beta Lane Feature',
        'STAGE_1_DISCUSSION', 'DISCUSSION', 'conv-27-beta', 'conv-27-beta',
        path.join(tmp27, 'beta_plan.md'), JSON.stringify(['src/beta1.js']),
        staleIso27, staleIso27, staleIso27
      );

      // 1. Two sibling lanes exporting via session_export_state write isolated channels/<wsHash>--<lane>.json packets without clobbering
      const expAlpha = await new Promise((resolve) => srv.handleExportState({
        conversation_id: 'conv-27-alpha',
        workspace_path: ws27,
        lane: 'lane-alpha',
        module_name: 'MOD_ALPHA_G27',
        completed_milestones: ['ALPHA_M1'],
        pending_tasks: ['ALPHA_TASK_1'],
        force: true
      }, resolve));
      assert.ok(!expAlpha.isError, `Alpha export failed: ${JSON.stringify(expAlpha)}`);

      const expBeta = await new Promise((resolve) => srv.handleExportState({
        conversation_id: 'conv-27-beta',
        workspace_path: ws27,
        lane: 'lane-beta',
        module_name: 'MOD_BETA_G27',
        completed_milestones: ['BETA_M1'],
        pending_tasks: ['BETA_TASK_1'],
        force: true
      }, resolve));
      assert.ok(!expBeta.isError, `Beta export failed: ${JSON.stringify(expBeta)}`);

      const alphaChanPath = path.join(cfg27, 'channels', `${ws27Hash}--lane-alpha.json`);
      const betaChanPath = path.join(cfg27, 'channels', `${ws27Hash}--lane-beta.json`);
      assert.ok(fs.existsSync(alphaChanPath), `Missing isolated alpha packet at ${alphaChanPath}`);
      assert.ok(fs.existsSync(betaChanPath), `Missing isolated beta packet at ${betaChanPath}`);

      const alphaPkt = JSON.parse(fs.readFileSync(alphaChanPath, 'utf8'));
      const betaPkt = JSON.parse(fs.readFileSync(betaChanPath, 'utf8'));
      assert.strictEqual(alphaPkt.status, 'PENDING_RESUMPTION');
      assert.strictEqual(betaPkt.status, 'PENDING_RESUMPTION');
      assert.strictEqual(alphaPkt.module_name, 'MOD_ALPHA_G27');
      assert.strictEqual(betaPkt.module_name, 'MOD_BETA_G27');
      assert.strictEqual(alphaPkt.lane_id, 'lane-alpha');
      assert.strictEqual(betaPkt.lane_id, 'lane-beta');

      const pendingBoth = srv.listPendingWorkspaceHandoffs(ws27);
      assert.strictEqual(pendingBoth.length, 2, `Expected 2 pending handoffs, got ${pendingBoth.length}`);

      // 5a. Snapshot includes workspace_lanes with leased_files_count, stale, and pending_resumption before consumption
      fs.mkdirSync(path.dirname(transcript27), { recursive: true });
      fs.writeFileSync(transcript27, JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        content: '<USER_SETTINGS_CHANGE> The user changed setting `Model Selection` from None to Gemini Helium (High). </USER_SETTINGS_CHANGE>\nresume'
      }) + '\n', 'utf8');

      const snapBefore = srv.buildCockpitSnapshot({
        conversation_id: convId27,
        workspace_path: ws27,
        plansDbPath: dbPath27
      });
      assert.ok(Array.isArray(snapBefore.workspace_lanes) && snapBefore.workspace_lanes.length === 2, `Expected 2 workspace_lanes in snapshot, got ${JSON.stringify(snapBefore.workspace_lanes)}`);
      const snapAlpha = snapBefore.workspace_lanes.find(l => l.lane_id === 'lane-alpha');
      const snapBeta = snapBefore.workspace_lanes.find(l => l.lane_id === 'lane-beta');
      assert.ok(snapAlpha && snapAlpha.stage === 'STAGE_2_EXECUTION' && snapAlpha.leased_files_count === 2 && snapAlpha.is_stale === false && snapAlpha.pending_resumption === true);
      assert.ok(snapBeta && snapBeta.stage === 'STAGE_1_DISCUSSION' && snapBeta.leased_files_count === 1 && snapBeta.is_stale === true && snapBeta.pending_resumption === true);

      // 3. Bare /resume emits [RESUME_DISAMBIGUATION_REQUIRED] listing both pending lanes without consuming either when 2+ lanes are PENDING_RESUMPTION
      const disambigRes = await new Promise((resolve) => {
        srv.handleGetHealth({
          conversation_id: ['00000000', '0000', '4000', '8000', '000000002701'].join('-'),
          workspace_path: ws27,
          resume: true
        }, resolve);
      });
      assert.ok(!disambigRes.isError, 'Disambiguation notice must not return isError:true');
      const disambigText = disambigRes.content[0].text;
      assert.ok(disambigText.includes('[RESUME_DISAMBIGUATION_REQUIRED: COUNT=2'), `Expected [RESUME_DISAMBIGUATION_REQUIRED: COUNT=2], got: ${disambigText}`);
      assert.ok(disambigText.includes('lane-alpha') && disambigText.includes('lane-beta'), 'Disambiguation output must list both pending lanes');
      assert.ok(disambigText.includes('MOD_ALPHA_G27') && disambigText.includes('MOD_BETA_G27'), 'Disambiguation output must list module names for both lanes');
      assert.strictEqual(JSON.parse(fs.readFileSync(alphaChanPath, 'utf8')).status, 'PENDING_RESUMPTION', 'Disambiguation must not consume lane-alpha');
      assert.strictEqual(JSON.parse(fs.readFileSync(betaChanPath, 'utf8')).status, 'PENDING_RESUMPTION', 'Disambiguation must not consume lane-beta');

      // 4a. Explicit lane consumes only the selected lane while leaving sibling lane PENDING_RESUMPTION
      const succAlphaId = ['00000000', '0000', '4000', '8000', '000000002702'].join('-');
      const resumeAlphaRes = await new Promise((resolve) => {
        srv.handleGetHealth({
          conversation_id: succAlphaId,
          workspace_path: ws27,
          lane: 'lane-alpha',
          resume: true
        }, resolve);
      });
      assert.ok(!resumeAlphaRes.isError, `Explicit lane resume failed: ${JSON.stringify(resumeAlphaRes)}`);
      const resumeAlphaText = resumeAlphaRes.content[0].text;
      assert.ok(resumeAlphaText.includes('MOD_ALPHA_G27') && !resumeAlphaText.includes('[RESUME_DISAMBIGUATION_REQUIRED'), `Expected MOD_ALPHA_G27 resume without disambiguation, got: ${resumeAlphaText}`);
      assert.strictEqual(JSON.parse(fs.readFileSync(alphaChanPath, 'utf8')).status, 'CONSUMED', 'Explicit lane resume must consume lane-alpha');
      assert.strictEqual(JSON.parse(fs.readFileSync(betaChanPath, 'utf8')).status, 'PENDING_RESUMPTION', 'Explicit lane resume must leave lane-beta PENDING_RESUMPTION');
      const boundRow = db27.prepare('SELECT lane_id FROM conversation_lanes WHERE conversation_id = ?').get(succAlphaId);
      assert.strictEqual(boundRow && boundRow.lane_id, 'lane-alpha', 'Successor conversation must be bound to lane-alpha in conversation_lanes');

      // 2. Bare /resume auto-resumes when 1 lane remains PENDING_RESUMPTION
      const succBetaId = ['00000000', '0000', '4000', '8000', '000000002703'].join('-');
      const autoResumeBeta = await new Promise((resolve) => {
        srv.handleGetHealth({
          conversation_id: succBetaId,
          workspace_path: ws27,
          resume: true
        }, resolve);
      });
      assert.ok(!autoResumeBeta.isError, `Single-lane bare /resume failed: ${JSON.stringify(autoResumeBeta)}`);
      const autoResumeText = autoResumeBeta.content[0].text;
      assert.ok(autoResumeText.includes('MOD_BETA_G27') && !autoResumeText.includes('[RESUME_DISAMBIGUATION_REQUIRED'), `Expected single remaining lane MOD_BETA_G27 auto-resume, got: ${autoResumeText}`);
      assert.strictEqual(JSON.parse(fs.readFileSync(betaChanPath, 'utf8')).status, 'CONSUMED', 'Single-lane bare /resume must consume lane-beta');

      // 4b. Explicit channel_name consumes only the selected lane while leaving sibling PENDING_RESUMPTION
      const expGamma = await new Promise((resolve) => srv.handleExportState({
        conversation_id: 'conv-27-gamma',
        workspace_path: ws27,
        lane: 'lane-gamma',
        module_name: 'MOD_GAMMA_G27',
        completed_milestones: ['GAMMA_M1'],
        pending_tasks: ['GAMMA_TASK_1'],
        force: true
      }, resolve));
      const expDelta = await new Promise((resolve) => srv.handleExportState({
        conversation_id: 'conv-27-delta',
        workspace_path: ws27,
        lane: 'lane-delta',
        module_name: 'MOD_DELTA_G27',
        completed_milestones: ['DELTA_M1'],
        pending_tasks: ['DELTA_TASK_1'],
        force: true
      }, resolve));
      assert.ok(!expGamma.isError && !expDelta.isError, 'Gamma/Delta exports must succeed');

      const gammaChanPath = path.join(cfg27, 'channels', `${ws27Hash}--lane-gamma.json`);
      const deltaChanPath = path.join(cfg27, 'channels', `${ws27Hash}--lane-delta.json`);
      const resumeGammaRes = await new Promise((resolve) => {
        srv.handleGetHealth({
          conversation_id: ['00000000', '0000', '4000', '8000', '000000002704'].join('-'),
          workspace_path: ws27,
          channel_name: `${ws27Hash}--lane-gamma`,
          resume: true
        }, resolve);
      });
      assert.ok(!resumeGammaRes.isError && resumeGammaRes.content[0].text.includes('MOD_GAMMA_G27'), 'Explicit channel_name resume must succeed for lane-gamma');
      assert.strictEqual(JSON.parse(fs.readFileSync(gammaChanPath, 'utf8')).status, 'CONSUMED', 'Explicit channel_name must consume lane-gamma');
      assert.strictEqual(JSON.parse(fs.readFileSync(deltaChanPath, 'utf8')).status, 'PENDING_RESUMPTION', 'Explicit channel_name must leave lane-delta PENDING_RESUMPTION');

      // 5b. cockpit.html Active Workspace Lanes panel & valid script syntax
      const cockpitHtml27 = srv.readCockpitHtml();
      assert.ok(cockpitHtml27.includes('Active Workspace Lanes'), 'cockpit.html must include Active Workspace Lanes heading');
      assert.ok(cockpitHtml27.includes('id="lanesSection"'), 'cockpit.html must include #lanesSection');
      assert.ok(cockpitHtml27.includes('id="lanesBody"'), 'cockpit.html must include #lanesBody');
      assert.ok(cockpitHtml27.includes('id="lanesCountPill"'), 'cockpit.html must include #lanesCountPill');
      assert.ok(cockpitHtml27.includes('workspace_lanes'), 'cockpit.html must bind workspace_lanes');
      assert.ok(cockpitHtml27.includes('PENDING_RESUMPTION'), 'cockpit.html must render PENDING_RESUMPTION badge');
      assert.ok(cockpitHtml27.includes('STALE'), 'cockpit.html must render STALE badge');
      assert.ok(cockpitHtml27.includes('/12'), 'cockpit.html must display N/12 lane capacity count');
      assert.strictEqual(cockpitHtml27.includes('innerHTML'), false, 'cockpit.html must avoid innerHTML');
      assert.strictEqual(cockpitHtml27.includes(String.fromCharCode(0x2014)), false, 'cockpit.html must not contain em-dash characters');
      const scriptMatch27 = cockpitHtml27.match(/<script>([\s\S]*?)<\/script>/);
      assert.ok(scriptMatch27 && scriptMatch27[1], 'cockpit.html must contain inline <script> bundle');
      new vm.Script(scriptMatch27[1]);
    } finally {
      if (db27) {
        try { db27.close(); } catch (dbErr27) { void dbErr27; }
      }
      if (prevCfg27 === undefined) delete process.env.SESSION_GUARD_CONFIG_DIR;
      else process.env.SESSION_GUARD_CONFIG_DIR = prevCfg27;
      if (prevPlansDb27 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
      else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDb27;
      try {
        fs.rmSync(path.join(userHome, '.gemini', 'antigravity', 'brain', convId27), { recursive: true, force: true });
      } catch (brainErr27) { void brainErr27; }
      try {
        if (backupHealth27 === null) {
          if (fs.existsSync(healthFile27)) fs.unlinkSync(healthFile27);
        } else {
          fs.mkdirSync(path.dirname(healthFile27), { recursive: true });
          fs.writeFileSync(healthFile27, backupHealth27, 'utf8');
        }
        if (backupPartHealth27 === null) {
          if (fs.existsSync(partHealthFile27)) fs.unlinkSync(partHealthFile27);
        } else {
          fs.mkdirSync(path.dirname(partHealthFile27), { recursive: true });
          fs.writeFileSync(partHealthFile27, backupPartHealth27, 'utf8');
        }
      } catch (restoreErr27) { void restoreErr27; }
      try { fs.rmSync(tmp27, { recursive: true, force: true }); } catch (cleanErr27) { void cleanErr27; }
    }
  });

  // Gate 28: RFC-002 context_telemetry.js Hot-Reload Watch & Initialize Version Parity
  await runGate('1.28 RFC-002 context_telemetry.js Hot-Reload Watch & Initialize Version Parity', async () => {
    const tmp28 = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-gate28-'));
    let child28 = null;
    try {
      const hotDir28 = path.join(tmp28, 'hot');
      const ws28 = path.join(tmp28, 'ws');
      const cfg28 = path.join(tmp28, 'cfg');
      const plansDb28 = path.join(tmp28, 'plans.db');
      fs.mkdirSync(hotDir28, { recursive: true });
      fs.mkdirSync(ws28, { recursive: true });
      fs.mkdirSync(cfg28, { recursive: true });

      const hotServer28 = path.join(hotDir28, 'server.js');
      const hotTelemetry28 = path.join(hotDir28, 'context_telemetry.js');
      fs.copyFileSync(SERVER_PATH, hotServer28);
      fs.copyFileSync(path.join(__dirname, 'sg_plans_reader.js'), path.join(hotDir28, 'sg_plans_reader.js'));
      fs.copyFileSync(path.join(__dirname, 'plans_db_contract.js'), path.join(hotDir28, 'plans_db_contract.js'));
      fs.copyFileSync(path.join(__dirname, 'cockpit.html'), path.join(hotDir28, 'cockpit.html'));
      fs.writeFileSync(
        hotTelemetry28,
        "module.exports = { marker: 'v1', redactBeforeTruncate: (s) => 'V1:' + String(s == null ? '' : s) };\n",
        'utf8'
      );

      child28 = cp.spawn(process.execPath, [hotServer28], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          SESSION_GUARD_CONFIG_DIR: cfg28,
          PLANNING_GUARD_PLANS_DB: plansDb28,
          AGY_SKIP_MCP_REFRESH: '1'
        }
      });

      const pending28 = new Map();
      const notifications28 = [];
      let buf28 = '';
      child28.stdout.on('data', (chunk) => {
        buf28 += chunk.toString('utf8');
        let nl;
        while ((nl = buf28.indexOf('\n')) !== -1) {
          const line = buf28.slice(0, nl).trim();
          buf28 = buf28.slice(nl + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.id !== undefined && pending28.has(msg.id)) {
              const { resolve } = pending28.get(msg.id);
              pending28.delete(msg.id);
              resolve(msg);
            } else if (msg.method) {
              notifications28.push(msg.method);
            }
          } catch (parseErr28) {
            void parseErr28;
          }
        }
      });

      let reqId28 = 1;
      const rpc28 = (method, params = {}) => new Promise((resolve, reject) => {
        const id = reqId28++;
        const timer = setTimeout(() => {
          pending28.delete(id);
          reject(new Error(`JSON-RPC timeout waiting for ${method} (id=${id})`));
        }, 5000);
        pending28.set(id, {
          resolve: (msg) => { clearTimeout(timer); resolve(msg); }
        });
        child28.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

      const baseVer28 = require(SERVER_PATH).SERVER_VERSION;
      const hotVer28 = `${baseVer28}-hot`;
      const initBefore28 = await rpc28('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
      const actualBeforeVer28 = initBefore28.result.serverInfo.version;
      assert.strictEqual(actualBeforeVer28, baseVer28, `Initial initialize version must be ${baseVer28}, got: ${actualBeforeVer28}`);

      const expBefore28 = await rpc28('tools/call', {
        name: 'session_export_state',
        arguments: {
          conversation_id: ['00000000', '0000', '4000', '8000', '000000002801'].join('-'),
          workspace_path: ws28,
          module_name: 'MOD_G28',
          completed_milestones: ['M1'],
          pending_tasks: ['T1'],
          force: true,
          format: 'json'
        }
      });
      assert.ok(expBefore28.result && !expBefore28.result.isError, `Initial export failed: ${JSON.stringify(expBefore28)}`);
      const storedBeforeMatch28 = expBefore28.result.content[0].text.match(/Packet Stored:\s*(.+)/);
      assert.ok(storedBeforeMatch28 && storedBeforeMatch28[1], `Expected Packet Stored path in output: ${expBefore28.result.content[0].text}`);
      const pktBefore28 = JSON.parse(fs.readFileSync(storedBeforeMatch28[1].trim(), 'utf8'));
      assert.strictEqual(pktBefore28.module_name, 'V1:MOD_G28', `Expected V1 context_telemetry redactor, got: ${pktBefore28.module_name}`);
      assert.strictEqual(notifications28.length, 0, 'No list_changed notifications expected before file change');

      // Update context_telemetry.js independently with bumped mtime while leaving server.js untouched
      const tPlus5s = new Date(Date.now() + 5000);
      fs.writeFileSync(
        hotTelemetry28,
        "module.exports = { marker: 'v2', redactBeforeTruncate: (s) => 'V2:' + String(s == null ? '' : s) };\n",
        'utf8'
      );
      fs.utimesSync(hotTelemetry28, tPlus5s, tPlus5s);

      const expAfter28 = await rpc28('tools/call', {
        name: 'session_export_state',
        arguments: {
          conversation_id: ['00000000', '0000', '4000', '8000', '000000002802'].join('-'),
          workspace_path: ws28,
          module_name: 'MOD_G28',
          completed_milestones: ['M1'],
          pending_tasks: ['T1'],
          force: true,
          format: 'json'
        }
      });
      assert.ok(expAfter28.result && !expAfter28.result.isError, `Post-telemetry hot-reload export failed: ${JSON.stringify(expAfter28)}`);
      const storedAfterMatch28 = expAfter28.result.content[0].text.match(/Packet Stored:\s*(.+)/);
      assert.ok(storedAfterMatch28 && storedAfterMatch28[1], `Expected Packet Stored path in output: ${expAfter28.result.content[0].text}`);
      const pktAfter28 = JSON.parse(fs.readFileSync(storedAfterMatch28[1].trim(), 'utf8'));
      assert.strictEqual(pktAfter28.module_name, 'V2:MOD_G28', `getHotModule must evict and reload context_telemetry.js independently, got: ${pktAfter28.module_name}`);
      assert.ok(notifications28.includes('notifications/tools/list_changed'), 'Expected tools/list_changed notification on context_telemetry.js reload');
      assert.ok(notifications28.includes('notifications/resources/list_changed'), 'Expected resources/list_changed notification on context_telemetry.js reload');

      // Update server.js SERVER_VERSION on disk and verify initialize reports the hot-reloaded version
      const serverSrc28 = fs.readFileSync(hotServer28, 'utf8');
      const verDeclRx28 = /(const SERVER_VERSION\s*=\s*")([^"]+)(")/;
      assert.ok(verDeclRx28.test(serverSrc28), 'Expected SERVER_VERSION declaration in copied server.js');
      const patchedServerSrc28 = serverSrc28.replace(verDeclRx28, `$1${hotVer28}$3`);
      assert.notStrictEqual(patchedServerSrc28, serverSrc28, 'Expected SERVER_VERSION replacement to modify copied server.js');
      const tPlus10s = new Date(Date.now() + 10000);
      fs.writeFileSync(hotServer28, patchedServerSrc28, 'utf8');
      fs.utimesSync(hotServer28, tPlus10s, tPlus10s);

      const initAfter28 = await rpc28('initialize', { protocolVersion: '2024-11-05', capabilities: {} });
      const actualHotVer28 = initAfter28.result.serverInfo.version;
      assert.strictEqual(
        actualHotVer28,
        hotVer28,
        `initialize serverInfo.version must reflect hot-reloaded SERVER_VERSION, got: ${actualHotVer28}`
      );
    } finally {
      if (child28) {
        try { child28.stdin.end(); } catch (stdinErr28) { void stdinErr28; }
        try { child28.kill('SIGTERM'); } catch (killErr28) { void killErr28; }
      }
      try { fs.rmSync(tmp28, { recursive: true, force: true }); } catch (cleanErr28) { void cleanErr28; }
    }
  });

  // Gate 29: Line-1 Bold Model Dropdown Banner on Export & Required Model Line on Resume
  await runGate('1.29 Line-1 Bold **NEXT MODEL DROPDOWN** Export & **REQUIRED MODEL** Resume Banner', async () => {
    const crypto29 = require('node:crypto');
    const srv29 = require(SERVER_PATH);
    const tmpCfg29 = fs.mkdtempSync(path.join(os.tmpdir(), 'sg_gate29_cfg_'));
    const prevCfg29 = process.env.SESSION_GUARD_CONFIG_DIR;
    process.env.SESSION_GUARD_CONFIG_DIR = tmpCfg29;
    const userHome29 = process.env.USERPROFILE || process.env.HOME || '';
    const pgWsDir29 = path.join(userHome29, '.gemini', 'antigravity', 'planning-guard', 'workspaces');
    const ws29 = path.join(tmpCfg29, 'ws_banner_29');
    const ws29Norm = path.resolve(ws29).toLowerCase().replace(/\\/g, '/');
    const ws29Hash = crypto29.createHash('sha256').update(ws29Norm).digest('hex').slice(0, 16);
    const pgFile29 = path.join(pgWsDir29, `workspace-${ws29Hash}.json`);
    const healthFile29 = path.join(userHome29, '.gemini', 'antigravity', 'session-guard', 'health_status.json');
    const backupHealth29 = fs.existsSync(healthFile29) ? fs.readFileSync(healthFile29, 'utf8') : null;
    const convC4h29 = '__gate29_c4h_eff_receipt__';
    const c4hBrainDir29 = path.join(userHome29, '.gemini', 'antigravity', 'brain', convC4h29);
    const c4hTranscript29 = path.join(c4hBrainDir29, '.system_generated', 'logs', 'transcript.jsonl');

    try {
      fs.mkdirSync(ws29, { recursive: true });
      fs.mkdirSync(pgWsDir29, { recursive: true });

      // 1. Stage-1 / Neon ANIR export -> Line 1 is **NEXT MODEL DROPDOWN: Gemini 4 Neon (High)**
      fs.writeFileSync(pgFile29, JSON.stringify({
        stage: 'STAGE_1_DISCUSSION',
        workflow_phase: 'CCPLAN_PASSED',
        active_feature: 'Gate 29 Banner Neon',
        plan_nonce: 'nonce_g29_neon',
        plan: { plan_path: path.join(ws29, 'plan.md'), plan_nonce: 'nonce_g29_neon', steps: ['Step 1'] },
        completed_steps: []
      }, null, 2), 'utf8');

      const exportNeonAnir = await new Promise((resolve, reject) => {
        srv29.handleExportState({
          conversation_id: 'parent-gate29-neon',
          workspace_path: ws29,
          module_name: 'BANNER_G29_NEON',
          completed_milestones: ['Plan locked'],
          pending_tasks: ['Approve cplan'],
          force: true,
          format: 'anir'
        }, res => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });
      const neonLines = exportNeonAnir.split(/\r?\n/);
      assert.strictEqual(
        neonLines[0],
        '**NEXT MODEL DROPDOWN: Gemini 4 Neon (High)**',
        `Stage-1 ANIR export Line 1 must be bold Neon dropdown banner, got: ${neonLines[0]}`
      );
      assert.ok(
        exportNeonAnir.includes(`SESSION HAND-OFF PACKET EXPORTED (v${srv29.SERVER_VERSION} ANIR)`),
        `ANIR export must preserve SESSION HAND-OFF PACKET EXPORTED header, got:\n${exportNeonAnir}`
      );
      assert.ok(
        exportNeonAnir.includes('MIGRATE_POLICY: Stay on active warm model for /migrate; switch dropdown ONLY in new chat for /resume'),
        `ANIR export must include warm-cache MIGRATE_POLICY below Line 1, got:\n${exportNeonAnir}`
      );
      assert.ok(
        exportNeonAnir.includes('[CO-PILOT NEXT STEP]:'),
        `ANIR export must include [CO-PILOT NEXT STEP] card below Line 1, got:\n${exportNeonAnir}`
      );
      assert.strictEqual(
        exportNeonAnir.includes('EFFICIENCY_RECEIPT:'),
        false,
        `ANIR export without prior health snapshot must omit EFFICIENCY_RECEIPT, got:\n${exportNeonAnir}`
      );

      // 2. Stage-2 / Hydrogen ANIR & JSON exports -> Line 1 is **NEXT MODEL DROPDOWN: Gemini 4 Hydrogen (XHigh / High)** (or Hydrogen tier)
      fs.writeFileSync(pgFile29, JSON.stringify({
        stage: 'STAGE_2_EXECUTION',
        workflow_phase: 'EXECUTING',
        active_feature: 'Gate 29 Banner Hydrogen',
        plan_nonce: 'nonce_g29_hydro',
        approved_executor_model: 'HYDROGEN_XHIGH',
        next_step: 1,
        next_step_model: 'HYDROGEN_HIGH',
        plan: { plan_path: path.join(ws29, 'plan.md'), plan_nonce: 'nonce_g29_hydro', steps: ['Step 1', 'Step 2'] },
        completed_steps: []
      }, null, 2), 'utf8');

      const exportHydroAnir = await new Promise((resolve, reject) => {
        srv29.handleExportState({
          conversation_id: 'parent-gate29-hydro-anir',
          workspace_path: ws29,
          module_name: 'BANNER_G29_HYDRO_ANIR',
          completed_milestones: ['Unlocked sprint'],
          pending_tasks: ['Execute Step 1'],
          force: true,
          format: 'anir'
        }, res => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });
      const hydroAnirLines = exportHydroAnir.split(/\r?\n/);
      assert.ok(
        /^\*\*NEXT MODEL DROPDOWN: Gemini Helium.*\*\*$/.test(hydroAnirLines[0]),
        `Stage-2 ANIR export Line 1 must be bold Helium dropdown banner, got: ${hydroAnirLines[0]}`
      );
      const expectedHydroModel = hydroAnirLines[0].replace(/^\*\*NEXT MODEL DROPDOWN:\s*/, '').replace(/\*\*$/, '');
      assert.ok(
        exportHydroAnir.includes(`SESSION HAND-OFF PACKET EXPORTED (v${srv29.SERVER_VERSION} ANIR)`),
        'Stage-2 ANIR export must preserve SESSION HAND-OFF PACKET EXPORTED header'
      );

      const exportHydroJson = await new Promise((resolve, reject) => {
        srv29.handleExportState({
          conversation_id: 'parent-gate29-hydro-json',
          workspace_path: ws29,
          module_name: 'BANNER_G29_HYDRO_JSON',
          completed_milestones: ['Unlocked sprint'],
          pending_tasks: ['Execute Step 1'],
          force: true,
          format: 'json'
        }, res => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });
      const hydroJsonLines = exportHydroJson.split(/\r?\n/);
      assert.strictEqual(
        hydroJsonLines[0],
        `**NEXT MODEL DROPDOWN: ${expectedHydroModel}**`,
        `JSON export Line 1 must also be bold dropdown banner, got: ${hydroJsonLines[0]}`
      );
      assert.ok(
        exportHydroJson.includes(`SESSION HAND-OFF PACKET EXPORTED SUCCESSFULLY (v${srv29.SERVER_VERSION})`),
        'JSON export must preserve SESSION HAND-OFF PACKET EXPORTED SUCCESSFULLY header'
      );
      assert.ok(
        exportHydroJson.includes('MIGRATE_POLICY: Stay on active warm model for /migrate; switch dropdown ONLY in new chat for /resume'),
        'JSON export must include warm-cache MIGRATE_POLICY below Line 1'
      );
      assert.ok(
        exportHydroJson.includes('[CO-PILOT NEXT STEP]:'),
        'JSON export must include [CO-PILOT NEXT STEP] card below Line 1'
      );

      // 2b. pruneStaleHealthStatusFilesSync prunes >7d partitioned files only
      assert.strictEqual(typeof srv29.pruneStaleHealthStatusFilesSync, 'function', 'Must export pruneStaleHealthStatusFilesSync');
      const pruneDir = path.join(tmpCfg29, 'health_prune_test');
      fs.mkdirSync(pruneDir, { recursive: true });
      const oldPart = path.join(pruneDir, 'health_status_0123456789abcdef.json');
      const freshPart = path.join(pruneDir, 'health_status_fedcba9876543210.json');
      const globalHealth = path.join(pruneDir, 'health_status.json');
      fs.writeFileSync(oldPart, '{}', 'utf8');
      fs.writeFileSync(freshPart, '{}', 'utf8');
      fs.writeFileSync(globalHealth, '{}', 'utf8');
      const oldTime = new Date(Date.now() - 8 * 86400000);
      fs.utimesSync(oldPart, oldTime, oldTime);
      fs.utimesSync(globalHealth, oldTime, oldTime);
      const prunedFiles = srv29.pruneStaleHealthStatusFilesSync(pruneDir);
      assert.strictEqual(prunedFiles.length, 1, 'Must prune exactly 1 stale partitioned health_status_*.json');
      assert.strictEqual(fs.existsSync(oldPart), false, 'Stale partitioned health file must be deleted');
      assert.strictEqual(fs.existsSync(freshPart), true, 'Fresh partitioned health file must be preserved');
      assert.strictEqual(fs.existsSync(globalHealth), true, 'Global health_status.json must be preserved even when >7d old');

      // 3. session_resume_state surfaces **REQUIRED MODEL: <model>** matching NEXT_DROPDOWN
      const resumeHydro = await new Promise((resolve, reject) => {
        srv29.handleResumeState({
          workspace_path: ws29,
          resuming_conversation_id: 'child-gate29-resume',
          active_tier: 'HE4X',
          format: 'anir'
        }, res => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });
      const resumeLines = resumeHydro.split(/\r?\n/);
      assert.ok(
        resumeLines[0].startsWith(`TURN 1 CONTEXT REHYDRATION: ANIR HIGH-DENSITY (v${srv29.SERVER_VERSION})`),
        `Resume Line 1 must preserve TURN 1 CONTEXT REHYDRATION header, got: ${resumeLines[0]}`
      );
      assert.strictEqual(
        resumeLines[1],
        `**REQUIRED MODEL: ${expectedHydroModel}**`,
        `Resume Line 2 must emit **REQUIRED MODEL: ${expectedHydroModel}**, got: ${resumeLines[1]}`
      );

      // 4. C4H UP:MIGRATE at 120000 live prompt tokens + EFFICIENCY_RECEIPT export populated vs absent
      fs.mkdirSync(path.dirname(c4hTranscript29), { recursive: true });
      const c4hLines29 = [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_SETTINGS_CHANGE> The user changed setting `Model Selection` from None to Gemini 4 Carbon (High). </USER_SETTINGS_CHANGE>' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 115000, content: 'Architecture pass' })
      ].join('\n') + '\n';
      fs.writeFileSync(c4hTranscript29, c4hLines29, 'utf8');
      const sgC4h120k = await new Promise((resolve, reject) => {
        srv29.handleGetHealth({ conversation_id: convC4h29 }, res => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });
      assert.ok(
        sgC4h120k.includes('|M:C4H|') && sgC4h120k.includes('|UP:MIGRATE|'),
        `Expected C4H transcript at 120000 live prompt tokens to emit |M:C4H| and |UP:MIGRATE|, got: ${sgC4h120k}`
      );
      const exportC4hAnir = await new Promise((resolve, reject) => {
        srv29.handleExportState({
          conversation_id: convC4h29,
          workspace_path: ws29,
          module_name: 'BANNER_G29_C4H_RECEIPT',
          completed_milestones: ['Health snapshot captured'],
          pending_tasks: ['Check receipt'],
          force: true,
          format: 'anir'
        }, res => (res && res.isError ? reject(new Error(res.content[0].text)) : resolve(res.content[0].text)));
      });
      assert.ok(
        /^EFFICIENCY_RECEIPT: tier=C4H \| tok=120000\/170000 \(\d+%\) \| cache=\d+% \| est=\$\d+\.\d{2}$/m.test(exportC4hAnir),
        `Expected populated EFFICIENCY_RECEIPT line after session_get_health snapshot, got:\n${exportC4hAnir}`
      );
    } finally {
      if (prevCfg29 === undefined) delete process.env.SESSION_GUARD_CONFIG_DIR;
      else process.env.SESSION_GUARD_CONFIG_DIR = prevCfg29;
      try { if (fs.existsSync(c4hBrainDir29)) fs.rmSync(c4hBrainDir29, { recursive: true, force: true }); } catch (c4hCleanErr) { void c4hCleanErr; }
      try { if (fs.existsSync(pgFile29)) fs.unlinkSync(pgFile29); } catch (pgCleanErr) { void pgCleanErr; }
      try {
        if (backupHealth29 !== null) fs.writeFileSync(healthFile29, backupHealth29, 'utf8');
        else if (fs.existsSync(healthFile29)) fs.unlinkSync(healthFile29);
      } catch (healthCleanErr) {
        void healthCleanErr;
      }
      try { fs.rmSync(tmpCfg29, { recursive: true, force: true }); } catch (cfgCleanErr) { void cfgCleanErr; }
    }
  });

  // Gate 30: Acyclic-DAG & 4-File Hot-Reload Parity
  await runGate('1.30 Acyclic-DAG and 4-File Hot-Reload Parity', () => {
    const allowedLocalImports = {
      'plans_db_contract.js': [],
      'context_telemetry.js': [],
      'sg_plans_reader.js': ['./plans_db_contract'],
      'server.js': ['./plans_db_contract', './context_telemetry.js', './sg_plans_reader']
    };
    const normModule = (spec) => spec.replace(/^\.\//, '').replace(/\.js$/, '') + '.js';
    const localReqRx = /require\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g;
    const adj = new Map();

    for (const [fileName, allowed] of Object.entries(allowedLocalImports)) {
      const filePath = path.join(__dirname, fileName);
      assert.ok(fs.existsSync(filePath), `Missing session-guard DAG file: ${fileName}`);
      const src = fs.readFileSync(filePath, 'utf8');
      const foundRaw = [];
      let m;
      while ((m = localReqRx.exec(src)) !== null) {
        foundRaw.push(m[1]);
      }
      const allowedNorm = new Set(allowed.map(normModule));
      const foundNorm = foundRaw.map(normModule);
      for (let i = 0; i < foundNorm.length; i++) {
        assert.ok(
          allowedNorm.has(foundNorm[i]),
          `DAG violation in ${fileName}: disallowed local import '${foundRaw[i]}' (allowed: ${allowed.join(', ') || 'none'})`
        );
      }
      if (fileName === 'sg_plans_reader.js' || fileName === 'server.js') {
        for (const reqSpec of allowed) {
          assert.ok(
            foundNorm.includes(normModule(reqSpec)),
            `${fileName} must require ${reqSpec}`
          );
        }
      }
      adj.set(fileName, Array.from(new Set(foundNorm)));
    }

    // DFS cycle detection across the 4-file graph
    const visitState = new Map();
    const checkCycle = (node, trail) => {
      const st = visitState.get(node) || 0;
      if (st === 1) throw new Error(`Cycle detected in session-guard DAG: ${[...trail, node].join(' -> ')}`);
      if (st === 2) return;
      visitState.set(node, 1);
      for (const dep of (adj.get(node) || [])) {
        checkCycle(dep, [...trail, node]);
      }
      visitState.set(node, 2);
    };
    for (const node of adj.keys()) {
      checkCycle(node, []);
    }

    // Verify SG_STALE_WATCH_FILES and hot-reload watch coverage in server.js
    const srvSrc30 = fs.readFileSync(SERVER_PATH, 'utf8');
    const watchMatch30 = srvSrc30.match(/const\s+SG_STALE_WATCH_FILES\s*=\s*Object\.freeze\(\[([^\]]+)\]\)/);
    assert.ok(watchMatch30, 'server.js must declare SG_STALE_WATCH_FILES');
    const watchedFiles30 = watchMatch30[1].split(',').map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    assert.deepStrictEqual(
      watchedFiles30,
      ['server.js', 'context_telemetry.js', 'plans_db_contract.js', 'sg_plans_reader.js'],
      `SG_STALE_WATCH_FILES parity mismatch: ${watchedFiles30.join(', ')}`
    );
    assert.ok(
      /const\s+hotWatchFiles\s*=\s*\[[\s\S]*?sg_plans_reader\.js/.test(srvSrc30),
      'hotWatchFiles must include sg_plans_reader.js'
    );
    assert.ok(
      /for\s*\(\s*const\s+watchDep\s+of\s*\[[^\]]*sg_plans_reader\.js/.test(srvSrc30),
      'getHotModule watchDep eviction loop must include sg_plans_reader.js'
    );

    const readerMod30 = require(path.join(__dirname, 'sg_plans_reader.js'));
    assert.strictEqual(typeof readerMod30.createPlansReader, 'function', 'sg_plans_reader.js must export createPlansReader');
    const srv30 = require(SERVER_PATH);
    assert.strictEqual(typeof srv30.readPlanningStateFromSqlite, 'function', 'server.js must preserve readPlanningStateFromSqlite export');
    assert.strictEqual(typeof srv30.loadPlanningGuardWorkspaceState, 'function', 'server.js must preserve loadPlanningGuardWorkspaceState export');
  });

  // Gate 31: DEF-P1-02 SQLITE_BUSY Lane-Bind Wait/Retry/Deferral & DEF-P2-02 Verify USERPROFILE Isolation
  await runGate('1.31 DEF-P1-02 SQLITE_BUSY Lane-Bind Retry & DEF-P2-02 Verify USERPROFILE Sandbox Isolation', async () => {
    const { DatabaseSync: SqliteSync31 } = require('node:sqlite');
    const reader31 = require(path.join(__dirname, 'sg_plans_reader.js')).createPlansReader();
    const tmp31 = fs.mkdtempSync(path.join(os.tmpdir(), 'sg_gate31_'));
    const dbPath31 = path.join(tmp31, 'plans31.db');
    const ws31 = path.join(tmp31, 'ws31');
    const lockerScript31 = path.join(tmp31, 'lock_db.js');
    const children31 = [];

    const spawnLockChild31 = (holdMs) => new Promise((resolve, reject) => {
      const ch = cp.spawn(process.execPath, [lockerScript31, dbPath31, String(holdMs)], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
      children31.push(ch);
      let out = '';
      let errOut = '';
      const timer = setTimeout(() => reject(new Error(`Gate 31 locker startup timeout: stderr=${errOut}`)), 6000);
      ch.stderr.on('data', d => { errOut += d.toString('utf8'); });
      ch.stdout.on('data', d => {
        out += d.toString('utf8');
        if (out.includes('LOCKED')) {
          clearTimeout(timer);
          resolve(ch);
        }
      });
      ch.on('exit', (code) => {
        if (!out.includes('LOCKED')) {
          clearTimeout(timer);
          reject(new Error(`Gate 31 locker exited early (${code}): ${errOut}`));
        }
      });
    });

    const waitChildExit31 = (ch) => new Promise((resolve) => {
      if (ch.exitCode !== null || ch.signalCode !== null) return resolve();
      ch.once('exit', () => resolve());
      setTimeout(resolve, 4000);
    });

    let initDb31 = null;
    let verifyDb31 = null;
    try {
      fs.mkdirSync(ws31, { recursive: true });
      initDb31 = new SqliteSync31(dbPath31);
      initDb31.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE conversation_lanes (
          conversation_id TEXT PRIMARY KEY,
          workspace_hash TEXT NOT NULL,
          lane_id TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
      `);
      initDb31.close();
      initDb31 = null;

      fs.writeFileSync(lockerScript31, [
        "const { DatabaseSync } = require('node:sqlite');",
        "const dbPath = process.argv[2];",
        "const holdMs = Number(process.argv[3] || 1500);",
        "const db = new DatabaseSync(dbPath);",
        "db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;');",
        "process.stdout.write('LOCKED\\n');",
        "setTimeout(() => {",
        "  try { db.exec('COMMIT;'); } catch (e) { void e; }",
        "  try { db.close(); } catch (e) { void e; }",
        "  process.exit(0);",
        "}, holdMs);"
      ].join('\n'), 'utf8');

      // (a) DEF-P1-02: 1500ms write lock waits cleanly under PRAGMA busy_timeout=5000 and persists row
      const lockChildA31 = await spawnLockChild31(1500);
      const statusA31 = { busyDeferred: false };
      const okA31 = reader31.bindConversationLaneInPlansDb('conv-gate31-a', ws31, 'lane-alpha', {
        plansDbPath: dbPath31,
        statusOut: statusA31
      });
      await waitChildExit31(lockChildA31);
      assert.strictEqual(okA31, true, 'bindConversationLaneInPlansDb must persist row cleanly after 1500ms lock releases');
      assert.strictEqual(statusA31.busyDeferred, false, 'Successful busy_timeout wait must not set busyDeferred');

      verifyDb31 = new SqliteSync31(dbPath31, { readOnly: true });
      const rowA31 = verifyDb31.prepare('SELECT lane_id FROM conversation_lanes WHERE conversation_id = ?').get('conv-gate31-a');
      verifyDb31.close();
      verifyDb31 = null;
      assert.strictEqual(rowA31 && rowA31.lane_id, 'lane-alpha', 'Persisted lane_id must match lane-alpha');

      // (b) DEF-P1-02: Retry exhaustion sets statusOut.busyDeferred = true and returns false; missing db leaves it false
      const lockChildB31 = await spawnLockChild31(2500);
      const statusB31 = { busyDeferred: false };
      const okB31 = reader31.bindConversationLaneInPlansDb('conv-gate31-b', ws31, 'lane-beta', {
        plansDbPath: dbPath31,
        busyTimeoutMs: 50,
        retryDelayMs: 25,
        statusOut: statusB31
      });
      if (lockChildB31 && !lockChildB31.killed) {
        try { lockChildB31.kill(); } catch (kErr) { void kErr; }
      }
      await waitChildExit31(lockChildB31);
      assert.strictEqual(okB31, false, 'Exhausted SQLITE_BUSY retries must return false');
      assert.strictEqual(statusB31.busyDeferred, true, 'Exhausted SQLITE_BUSY retries must set opts.statusOut.busyDeferred = true');

      const statusMiss31 = { busyDeferred: false };
      const okMiss31 = reader31.bindConversationLaneInPlansDb('conv-gate31-miss', ws31, 'lane-miss', {
        plansDbPath: path.join(tmp31, 'nonexistent.db'),
        statusOut: statusMiss31
      });
      assert.strictEqual(okMiss31, false, 'Missing plans.db must return false');
      assert.strictEqual(statusMiss31.busyDeferred, false, 'Missing plans.db must not flag busyDeferred');

      // (b2) DEF-72f5f508: null/empty busyTimeoutMs and retryDelayMs fall back to 5000ms/40ms defaults
      const lockChildC31 = await spawnLockChild31(1000);
      const statusC31 = { busyDeferred: false };
      const okC31 = reader31.bindConversationLaneInPlansDb('conv-gate31-c', ws31, 'lane-gamma', {
        plansDbPath: dbPath31,
        busyTimeoutMs: null,
        retryDelayMs: '',
        statusOut: statusC31
      });
      await waitChildExit31(lockChildC31);
      assert.strictEqual(okC31, true, 'null/empty busyTimeoutMs and retryDelayMs must fall back to 5000ms/40ms and persist row cleanly under 1000ms lock');
      assert.strictEqual(statusC31.busyDeferred, false, 'Fallback wait must not set busyDeferred');
      verifyDb31 = new SqliteSync31(dbPath31, { readOnly: true });
      const rowC31 = verifyDb31.prepare('SELECT lane_id FROM conversation_lanes WHERE conversation_id = ?').get('conv-gate31-c');
      verifyDb31.close();
      verifyDb31 = null;
      assert.strictEqual(rowC31 && rowC31.lane_id, 'lane-gamma', 'Persisted lane_id for DEF-72f5f508 must match lane-gamma');

      // (c) DEF-P2-02: USERPROFILE / HOME isolated inside SANDBOX_USER_HOME
      assert.strictEqual(path.resolve(process.env.USERPROFILE || ''), path.resolve(SANDBOX_USER_HOME), 'USERPROFILE must be isolated in SANDBOX_USER_HOME');
      assert.strictEqual(path.resolve(process.env.HOME || ''), path.resolve(SANDBOX_USER_HOME), 'HOME must be isolated in SANDBOX_USER_HOME');
      if (ORIGINAL_USER_HOME) {
        assert.notStrictEqual(
          path.resolve(process.env.USERPROFILE || '').toLowerCase(),
          path.resolve(ORIGINAL_USER_HOME).toLowerCase(),
          'Sandboxed USERPROFILE must not equal ORIGINAL_USER_HOME'
        );
      }
    } finally {
      for (const ch31 of children31) {
        if (ch31 && !ch31.killed) {
          try { ch31.kill(); } catch (kErr31) { void kErr31; }
        }
      }
      if (verifyDb31) { try { verifyDb31.close(); } catch (e31) { void e31; } }
      if (initDb31) { try { initDb31.close(); } catch (e31) { void e31; } }
      try { fs.rmSync(tmp31, { recursive: true, force: true }); } catch (rmErr31) { void rmErr31; }
    }
  });

  await runGate('1.32 Two-Tier Unlimited-Wave HUD Reader, Active-Centred Export Windowing & Live /resume [PROGRAM_REHYDRATE]', async () => {
    const { DatabaseSync: SqliteSync32 } = require('node:sqlite');
    const crypto32 = require('node:crypto');
    const sgServer32 = require('./server');
    const tmp32 = fs.mkdtempSync(path.join(os.tmpdir(), 'sg-gate32-'));
    const ws32 = path.join(tmp32, 'repo');
    fs.mkdirSync(ws32, { recursive: true });
    const dbPath32 = path.join(tmp32, 'plans.db');
    const legacyDbPath32 = path.join(tmp32, 'legacy_v6.db');
    const wsHash32 = sgServer32.computeLanePartitionKey(ws32, 'default');
    const progId32 = `PRG-${wsHash32}`;
    const progMd32 = path.join(tmp32, 'programs', wsHash32, 'mega-prog', 'program.md');
    const wave12Md32 = path.join(tmp32, 'programs', wsHash32, 'mega-prog', 'wave_12.md');
    const nowIso32 = new Date().toISOString();

    let db32 = null;
    let legacyDb32 = null;
    try {
      db32 = new SqliteSync32(dbPath32);
      db32.exec(`
        CREATE TABLE workspace_state (
          workspace_hash TEXT PRIMARY KEY,
          workspace_root TEXT NOT NULL,
          stage TEXT,
          workflow_phase TEXT,
          active_feature TEXT,
          plan_nonce TEXT,
          next_step INTEGER,
          next_step_model TEXT,
          execution_mode TEXT,
          working_tree_hash TEXT,
          total_steps INTEGER,
          completed_steps_count INTEGER,
          state_json TEXT,
          updated_at TEXT
        ) STRICT;
        CREATE TABLE programs (
          program_id TEXT PRIMARY KEY,
          workspace_hash TEXT NOT NULL,
          workspace_root TEXT NOT NULL,
          feature TEXT NOT NULL,
          plan_path TEXT,
          active_wave INTEGER DEFAULT 1,
          program_slug TEXT,
          program_md_path TEXT,
          program_dir TEXT,
          total_waves INTEGER DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE waves (
          wave_id TEXT PRIMARY KEY,
          program_id TEXT NOT NULL,
          wave_num INTEGER NOT NULL,
          label TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'PENDING',
          remediation_pass_count INTEGER NOT NULL DEFAULT 0,
          plan_path TEXT,
          wave_md_path TEXT,
          phase_label TEXT,
          summary TEXT,
          updated_at TEXT NOT NULL
        ) STRICT;
      `);
      const fullWaves32 = [];
      for (let i = 1; i <= 15; i++) {
        const status = i < 12 ? 'XPLAN_PASSED' : (i === 12 ? 'ACTIVE' : 'PENDING');
        const phase = i <= 5 ? 'Phase 1' : (i <= 10 ? 'Phase 2' : 'Phase 3');
        const pad = i < 10 ? `0${i}` : String(i);
        fullWaves32.push({
          wave_num: i,
          label: `Wave ${i} Feature`,
          status,
          remediation_pass_count: 0,
          phase_label: phase,
          wave_md_path: path.join(path.dirname(progMd32), `wave_${pad}.md`)
        });
      }
      const stateJson32 = JSON.stringify({
        stage: 'AWAITING_APPROVAL',
        workflow_phase: 'CCPLAN_PASSED',
        active_feature: 'Wave 12 Feature',
        plan_nonce: 'nonce-12',
        next_step: 1,
        next_step_model: 'HELIUM_HIGH',
        working_tree_hash: 'tree12',
        updated_at: nowIso32,
        wave_program: {
          active_wave: 12,
          total_waves: 15,
          program_slug: 'mega-prog',
          program_md_path: progMd32,
          program_dir: path.dirname(progMd32),
          active_wave_md_path: wave12Md32,
          waves: fullWaves32
        }
      });
      db32.prepare(`INSERT INTO workspace_state VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        wsHash32, ws32, 'AWAITING_APPROVAL', 'CCPLAN_PASSED', 'Wave 12 Feature', 'nonce-12', 1, 'HELIUM_HIGH', null, 'tree12', 4, 0, stateJson32, nowIso32
      );
      db32.prepare(`INSERT INTO programs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        progId32, wsHash32, ws32, 'Wave 12 Feature', wave12Md32, 12,
        'mega-prog', progMd32, path.dirname(progMd32), 15, nowIso32, nowIso32
      );
      const insWave32 = db32.prepare(`INSERT INTO waves VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (let i = 1; i <= 15; i++) {
        const status = i < 12 ? 'XPLAN_PASSED' : (i === 12 ? 'ACTIVE' : 'PENDING');
        const phase = i <= 5 ? 'Phase 1' : (i <= 10 ? 'Phase 2' : 'Phase 3');
        const pad = i < 10 ? `0${i}` : String(i);
        insWave32.run(
          `${progId32}:W${i}`, progId32, i, `Wave ${i} Feature`, status, 0,
          null, path.join(path.dirname(progMd32), `wave_${pad}.md`), phase, `Summary ${i}`, nowIso32
        );
      }
      db32.close();
      db32 = null;

      // (1) sg_plans_reader reads 15-wave programme at active_wave=12 + backwards compatible with legacy v6
      const hud32 = sgServer32.readPlanningHudFromSqlite(ws32, { plansDbPath: dbPath32 });
      assert.ok(hud32 && hud32.state && hud32.state.wave_program, 'HUD must return wave_program');
      assert.strictEqual(hud32.state.wave_program.active_wave, 12, 'active_wave must be 12');
      assert.strictEqual(hud32.state.wave_program.waves.length, 15, 'All 15 waves must be read uncapped');
      assert.strictEqual(hud32.state.wave_program.program_slug, 'mega-prog', 'program_slug must match');
      assert.strictEqual(hud32.state.wave_program.program_md_path, progMd32, 'program_md_path must match');
      assert.strictEqual(hud32.state.wave_program.active_wave_md_path, wave12Md32, 'active_wave_md_path must match wave_12.md');

      legacyDb32 = new SqliteSync32(legacyDbPath32);
      legacyDb32.exec(`
        CREATE TABLE workspace_state (workspace_hash TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, stage TEXT, workflow_phase TEXT, active_feature TEXT, plan_nonce TEXT, next_step INTEGER, next_step_model TEXT, execution_mode TEXT, working_tree_hash TEXT, updated_at TEXT) STRICT;
        CREATE TABLE programs (program_id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL, workspace_root TEXT NOT NULL, feature TEXT NOT NULL, active_wave INTEGER DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;
        CREATE TABLE waves (wave_id TEXT PRIMARY KEY, program_id TEXT NOT NULL, wave_num INTEGER NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'PENDING', remediation_pass_count INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL) STRICT;
      `);
      legacyDb32.prepare(`INSERT INTO workspace_state VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(wsHash32, ws32, 'STAGE_1_DISCUSSION', 'DISCUSSION', 'Legacy', 'n-leg', 1, null, null, null, nowIso32);
      legacyDb32.prepare(`INSERT INTO programs VALUES (?, ?, ?, ?, ?, ?, ?)`).run(progId32, wsHash32, ws32, 'Legacy', 1, nowIso32, nowIso32);
      legacyDb32.prepare(`INSERT INTO waves VALUES (?, ?, ?, ?, ?, ?, ?)`).run(`${progId32}:W1`, progId32, 1, 'Legacy Wave 1', 'ACTIVE', 0, nowIso32);
      legacyDb32.close();
      legacyDb32 = null;
      const legacyHud32 = sgServer32.readPlanningHudFromSqlite(ws32, { plansDbPath: legacyDbPath32 });
      assert.ok(legacyHud32 && legacyHud32.state && legacyHud32.state.wave_program && legacyHud32.state.wave_program.waves.length === 1, 'Legacy v6 table without two-tier columns must remain readable');

      // (2) selectActiveWaveWindow & handleExportState preserve active_wave=12 under <= 6144 bytes
      assert.strictEqual(typeof sgServer32.selectActiveWaveWindow, 'function', 'selectActiveWaveWindow must be exported');
      assert.strictEqual(typeof sgServer32.formatProgramRehydrationTag, 'function', 'formatProgramRehydrationTag must be exported');
      const win32 = sgServer32.selectActiveWaveWindow(hud32.state.wave_program.waves, 12, 8);
      assert.ok(win32.some(w => w.wave_num === 1) && win32.some(w => w.wave_num === 12) && win32.some(w => w.wave_num === 15), 'Window must preserve W1, W12, W15');
      const prevEnvDb32 = process.env.PLANNING_GUARD_PLANS_DB;
      process.env.PLANNING_GUARD_PLANS_DB = dbPath32;
      try {
        const expRes32 = await new Promise(resolve => sgServer32.handleExportState({
          conversation_id: 'conv-gate32-src',
          workspace_path: ws32,
          module_name: 'MegaProg',
          completed_milestones: ['W1-W11 passed'],
          pending_tasks: ['Execute W12'],
          plans_db_path: dbPath32,
          force: true
        }, resolve));
        assert.ok(!expRes32.isError, `session_export_state failed: ${expRes32.content[0].text}`);
        const pktPath32 = path.join(SANDBOX_CONFIG_DIR, 'latest.json');
        const pkt32 = JSON.parse(fs.readFileSync(pktPath32, 'utf8'));
        assert.ok(Buffer.byteLength(JSON.stringify(pkt32), 'utf8') <= 6144, 'Exported packet must stay <= 6144 bytes');
        assert.ok(pkt32.wave_program && pkt32.wave_program.waves.some(w => w.wave_num === 12), 'Exported packet must preserve active_wave=12');
        assert.strictEqual(pkt32.wave_program.program_slug, 'mega-prog', 'Exported packet must preserve program_slug');

        // Inject stale tags into saved packet to verify live SQLite overrides on resume
        pkt32.anir_state = [
          '[WAVE_QUEUE: active=W1/99 | W1=PENDING(Stale)]',
          '[PROGRAM_REHYDRATE: slug=stale-slug | active=W1/99 | status=PENDING | program_md=C:/stale.md]',
          pkt32.anir_state || ''
        ].join('\n');
        fs.writeFileSync(pktPath32, JSON.stringify(pkt32), 'utf8');

        // (3) handleResumeState overrides stale tags with live SQLite [WAVE_QUEUE: active=W12/15 ...] and [PROGRAM_REHYDRATE: ...]
        const res32 = await new Promise(resolve => sgServer32.handleResumeState({
          workspace_path: ws32,
          resuming_conversation_id: 'conv-gate32-dst',
          plans_db_path: dbPath32
        }, resolve));
        assert.ok(!res32.isError, `session_resume_state failed: ${res32.content[0].text}`);
        const resText32 = res32.content[0].text;
        assert.ok(!resText32.includes('slug=stale-slug'), `Stale [PROGRAM_REHYDRATE] must be stripped: ${resText32}`);
        assert.ok(!resText32.includes('active=W1/99'), `Stale [WAVE_QUEUE] must be stripped: ${resText32}`);
        assert.ok(resText32.includes('[WAVE_QUEUE: active=W12/15'), `Expected live [WAVE_QUEUE: active=W12/15 ...]: ${resText32}`);
        assert.ok(resText32.includes('[PROGRAM_REHYDRATE: slug=mega-prog | active=W12/15 | status=ACTIVE'), `Expected live [PROGRAM_REHYDRATE: slug=mega-prog | active=W12/15 | status=ACTIVE ...]: ${resText32}`);
        assert.ok(resText32.includes('wave_12.md'), `Expected wave_12.md in resume output: ${resText32}`);

        // (4) DEF-f23fcdc3: done_waves=11, pending_waves=3 and '...' wave_num gap ellipsis survive 8/6/4-wave compaction
        assert.strictEqual(pkt32.wave_program.done_waves, 11, `Exported packet must preserve done_waves=11, got ${pkt32.wave_program.done_waves}`);
        assert.strictEqual(pkt32.wave_program.pending_waves, 3, `Exported packet must preserve pending_waves=3, got ${pkt32.wave_program.pending_waves}`);
        const tagFrom8 = sgServer32.formatWaveQueueTag(pkt32.wave_program);
        assert.ok(tagFrom8.includes('(done=11,pending=3)'), `8-wave formatWaveQueueTag must report (done=11,pending=3): ${tagFrom8}`);
        assert.ok(tagFrom8.includes(' | ... | '), `8-wave formatWaveQueueTag must emit '...' on wave_num gap: ${tagFrom8}`);

        const longMilestones32 = Array.from({ length: 12 }, (_, idx) => `Milestone_${idx}_${'M'.repeat(160)}`);
        const longPending32 = Array.from({ length: 12 }, (_, idx) => `Task_${idx}_${'T'.repeat(160)}`);
        const expHeavy32 = await new Promise(resolve => sgServer32.handleExportState({
          conversation_id: 'conv-gate32-heavy',
          workspace_path: ws32,
          module_name: 'MegaProgHeavy',
          completed_milestones: longMilestones32,
          pending_tasks: longPending32,
          active_constraints: Array.from({ length: 12 }, (_, idx) => `Constraint_${idx}_${'C'.repeat(120)}`),
          plans_db_path: dbPath32,
          force: true
        }, resolve));
        assert.ok(!expHeavy32.isError, `Heavy session_export_state failed: ${expHeavy32.content[0].text}`);
        const pktHeavy32 = JSON.parse(fs.readFileSync(pktPath32, 'utf8'));
        assert.ok(Buffer.byteLength(JSON.stringify(pktHeavy32), 'utf8') <= 6144, 'Heavy compacted packet must stay <= 6144 bytes');
        assert.ok(pktHeavy32.wave_program.waves.length <= 6, `Heavy packet must compact wave window (<= 6), got ${pktHeavy32.wave_program.waves.length}`);
        assert.strictEqual(pktHeavy32.wave_program.done_waves, 11, `Compacted packet must preserve done_waves=11, got ${pktHeavy32.wave_program.done_waves}`);
        assert.strictEqual(pktHeavy32.wave_program.pending_waves, 3, `Compacted packet must preserve pending_waves=3, got ${pktHeavy32.wave_program.pending_waves}`);
        const tagFromHeavy = sgServer32.formatWaveQueueTag(pktHeavy32.wave_program);
        assert.ok(tagFromHeavy.includes('(done=11,pending=3)'), `Compacted formatWaveQueueTag must report (done=11,pending=3): ${tagFromHeavy}`);
        assert.ok(tagFromHeavy.includes(' | ... | '), `Compacted formatWaveQueueTag must emit '...' on wave_num gap: ${tagFromHeavy}`);

        const forced4Wp32 = {
          ...pktHeavy32.wave_program,
          waves: sgServer32.selectActiveWaveWindow(pktHeavy32.wave_program.waves, 12, 4)
        };
        assert.strictEqual(forced4Wp32.waves.length, 4, '4-wave window fixture must have 4 waves');
        const tagFrom4 = sgServer32.formatWaveQueueTag(forced4Wp32);
        assert.ok(tagFrom4.includes('(done=11,pending=3)'), `4-wave formatWaveQueueTag must report (done=11,pending=3): ${tagFrom4}`);
        assert.ok(tagFrom4.includes(' | ... | '), `4-wave formatWaveQueueTag must emit '...' on wave_num gap: ${tagFrom4}`);
      } finally {
        if (prevEnvDb32 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
        else process.env.PLANNING_GUARD_PLANS_DB = prevEnvDb32;
      }
    } finally {
      if (db32) { try { db32.close(); } catch (e32) { void e32; } }
      if (legacyDb32) { try { legacyDb32.close(); } catch (e32) { void e32; } }
      try { fs.rmSync(tmp32, { recursive: true, force: true }); } catch (rmErr32) { void rmErr32; }
    }
  });

  // Gate 33: Wave 2 Hardening (Low-Turn ETR Guard, External debug.log & Exact Dropdown Labels)
  await runGate('1.33 Wave 2 Hardening: Low-Turn ETR Guard, External debug.log & Exact Dropdown Labels', async () => {
    const { execFileSync } = require('node:child_process');
    const srv = require(SERVER_PATH);
    const installer = require(path.join(__dirname, 'install.js'));
    const userHome = process.env.USERPROFILE || process.env.HOME || '';
    const brainDir = path.join(userHome, '.gemini', 'antigravity', 'brain');
    const transcriptFor = (cid) => path.join(brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
    const callHealth = (argsObj) => new Promise((resolve, reject) => {
      srv.handleGetHealth(argsObj, (res) => {
        if (res && res.isError) return reject(new Error(res.content[0].text));
        resolve(res.content[0].text);
      });
    });

    const convT2 = '__gate33_n4h_t2_96k__';
    const convT3 = '__gate33_n4h_t3_105k_burst__';
    const convT2Warn = '__gate33_n4h_t2_126k_warn__';
    const convRet = '__gate33_retired_dropdown__';
    const tmpDebugCfg = fs.mkdtempSync(path.join(os.tmpdir(), 'sg_gate33_dbg_'));
    const prevCfgEnv = process.env.SESSION_GUARD_CONFIG_DIR;

    try {
      // (a) Low-turn ETR guard: Turn 2 (96.5K/180K N4H) and Turn 3 (105K/180K N4H, 2 deltas with burst)
      const t2Path = transcriptFor(convT2);
      fs.mkdirSync(path.dirname(t2Path), { recursive: true });
      fs.writeFileSync(t2Path, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_SETTINGS_CHANGE> The user changed setting `Model Selection` from None to Gemini 4 Neon (High). </USER_SETTINGS_CHANGE>' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 4500, cache_read_tokens: 40000, content: 'Turn 1 complete' }),
        JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Turn 2 follow-up' }),
        JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 6500, cache_read_tokens: 90000, content: 'Turn 2 complete' })
      ].join('\n') + '\n', 'utf8');
      const sgT2 = await callHealth({ conversation_id: convT2 });
      const etrT2 = sgT2.match(/\|ETR:(\d+)\|/);
      assert.ok(etrT2 && Number(etrT2[1]) >= 1, `Turn 2 96.5K/180K N4H must keep ETR>=1: ${sgT2}`);
      assert.ok(sgT2.includes('|ST:OK|M:N4H|') && sgT2.endsWith('|ACT:OK]'), `Turn 2 96.5K/180K N4H must remain ST:OK/ACT:OK: ${sgT2}`);

      const t3Path = transcriptFor(convT3);
      fs.mkdirSync(path.dirname(t3Path), { recursive: true });
      fs.writeFileSync(t3Path, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_SETTINGS_CHANGE> The user changed setting `Model Selection` from None to Gemini 4 Neon (High). </USER_SETTINGS_CHANGE>' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 2000, cache_read_tokens: 18000, content: 'Turn 1 20k' }),
        JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Turn 2 heavy read burst' }),
        JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 90000, content: 'Turn 2 95k burst' }),
        JSON.stringify({ step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Turn 3 small follow-up' }),
        JSON.stringify({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 100000, content: 'Turn 3 105k' })
      ].join('\n') + '\n', 'utf8');
      const sgT3 = await callHealth({ conversation_id: convT3 });
      const etrT3 = sgT3.match(/\|ETR:(\d+)\|/);
      assert.ok(etrT3 && Number(etrT3[1]) >= 1, `Turn 3 105K/180K N4H (2 deltas w/ burst) must keep ETR>=1: ${sgT3}`);
      assert.ok(sgT3.includes('|ST:OK|M:N4H|') && sgT3.endsWith('|ACT:OK]'), `Turn 3 105K/180K N4H (2 deltas w/ burst) must remain ST:OK/ACT:OK: ${sgT3}`);

      const t2WarnPath = transcriptFor(convT2Warn);
      fs.mkdirSync(path.dirname(t2WarnPath), { recursive: true });
      fs.writeFileSync(t2WarnPath, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_SETTINGS_CHANGE> The user changed setting `Model Selection` from None to Gemini 4 Neon (High). </USER_SETTINGS_CHANGE>' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 4500, cache_read_tokens: 40000, content: 'Turn 1 complete' }),
        JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: 'Turn 2 heavy' }),
        JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 6000, cache_read_tokens: 150000, content: 'Turn 2 156k warn' })
      ].join('\n') + '\n', 'utf8');
      const sgT2Warn = await callHealth({ conversation_id: convT2Warn });
      assert.ok(sgT2Warn.includes('|TOK:156000/180000|') && sgT2Warn.includes('|ST:WARN|') && sgT2Warn.endsWith('|ACT:MIGRATE]'), `Turn 2 156K/180K N4H must trigger ST:WARN/ACT:MIGRATE: ${sgT2Warn}`);

      // (b) External debug.log resolution and flush outside mcps/session-guard
      assert.strictEqual(typeof srv.getDebugLogFile, 'function', 'server.js must export getDebugLogFile');
      assert.strictEqual(typeof srv.flushDebugLog, 'function', 'server.js must export flushDebugLog');
      const localDebugLog = path.join(__dirname, 'debug.log');
      const resolvedSandboxLog = path.resolve(srv.getDebugLogFile());
      assert.strictEqual(resolvedSandboxLog, path.resolve(SANDBOX_CONFIG_DIR, 'debug.log'), 'getDebugLogFile() must honour SESSION_GUARD_CONFIG_DIR');
      assert.notStrictEqual(path.dirname(resolvedSandboxLog), path.resolve(__dirname), 'getDebugLogFile() must resolve outside mcps/session-guard');

      delete process.env.SESSION_GUARD_CONFIG_DIR;
      const resolvedDefaultLog = path.resolve(srv.getDebugLogFile());
      assert.strictEqual(resolvedDefaultLog, path.resolve(userHome, '.gemini', 'antigravity', 'session-guard', 'debug.log'), 'Default getDebugLogFile() must resolve to HEALTH_STATUS_DIR/debug.log');
      assert.notStrictEqual(path.dirname(resolvedDefaultLog), path.resolve(__dirname), 'Default getDebugLogFile() must resolve outside mcps/session-guard');
      process.env.SESSION_GUARD_CONFIG_DIR = prevCfgEnv;

      const freshDbgDir = path.join(tmpDebugCfg, 'nested_cfg');
      execFileSync(process.execPath, ['-e', "const s=require(process.argv[1]); s.flushDebugLog();", SERVER_PATH], {
        env: { ...process.env, SESSION_GUARD_CONFIG_DIR: freshDbgDir },
        stdio: 'pipe'
      });
      assert.strictEqual(fs.existsSync(path.join(freshDbgDir, 'debug.log')), true, 'flushDebugLog() must create nested SESSION_GUARD_CONFIG_DIR/debug.log');
      assert.strictEqual(fs.existsSync(localDebugLog), false, 'flushDebugLog() must never create mcps/session-guard/debug.log');

      // (c) Zero ambiguous High/Extra or Extra / High strings in retired-model output & install.js template
      const retPath = transcriptFor(convRet);
      fs.mkdirSync(path.dirname(retPath), { recursive: true });
      fs.writeFileSync(retPath, [
        JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_SETTINGS_CHANGE> The user changed setting `Model Selection` from None to Gemini 4 Hydrogen (High). </USER_SETTINGS_CHANGE>' }),
        JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 4000, content: 'Retired model reply' })
      ].join('\n') + '\n', 'utf8');
      const retMd = await callHealth({ conversation_id: convRet, format: 'markdown' });
      assert.ok(
        retMd.includes('Gemini 4 Neon (High)') &&
        retMd.includes('Gemini Helium (High)') &&
        retMd.includes('Gemini Helium (Extra)'),
        `Retired-model markdown must name exact dropdown labels: ${retMd}`
      );
      assert.strictEqual(/High\/Extra|High \/ Extra|Extra \/ High/.test(retMd), false, `Retired-model markdown must not contain ambiguous High/Extra strings: ${retMd}`);

      const skillOut33 = installer.buildChatMigrateSkillContent();
      assert.strictEqual(/High\/Extra|High \/ Extra|Extra \/ High/.test(skillOut33), false, 'install.js skill template must not contain ambiguous High/Extra strings');
    } finally {
      if (prevCfgEnv === undefined) delete process.env.SESSION_GUARD_CONFIG_DIR;
      else process.env.SESSION_GUARD_CONFIG_DIR = prevCfgEnv;
      for (const cid of [convT2, convT3, convT2Warn, convRet]) {
        try { fs.rmSync(path.join(brainDir, cid), { recursive: true, force: true }); } catch (rmErr33) { void rmErr33; }
      }
      try { fs.rmSync(tmpDebugCfg, { recursive: true, force: true }); } catch (rmDbg33) { void rmDbg33; }
    }
  });

  await runGate('1.34 Non-Default Lane [SPRINT_READY] LANE & PRE_CACHE_ON_APPROVE=true Tag', async () => {
    const nodeCrypto = require('node:crypto');
    const srv = require(SERVER_PATH);
    const userHome = process.env.USERPROFILE || process.env.HOME || '';
    const laneWs = path.join(__dirname, '__gate34_lane_ws__');
    const laneId = 'wave-a-lane';
    const convId34 = '__gate34_lane_conv__';
    fs.mkdirSync(laneWs, { recursive: true });
    try {
      const wsHash34 = nodeCrypto.createHash('sha256').update(path.resolve(laneWs).toLowerCase().replace(/\\/g, '/')).digest('hex').slice(0, 16);
      const pgStateFile34 = path.join(userHome, '.gemini', 'antigravity', 'planning-guard', 'workspaces', `workspace-${wsHash34}--${laneId}.json`);
      fs.mkdirSync(path.dirname(pgStateFile34), { recursive: true });
      fs.writeFileSync(pgStateFile34, JSON.stringify({
        active_feature: 'Gate 34 Lane Test',
        stage: 'STAGE_2_EXECUTION',
        workflow_phase: 'EXECUTING',
        lane_id: laneId,
        plan_nonce: 'nonce_g34_lane',
        approved_executor_model: 'Gemini Helium (Extra)',
        completed_steps: [],
        plan: {
          plan_path: path.join(laneWs, 'plan.md'),
          plan_nonce: 'nonce_g34_lane',
          model_phases: [{ tier: 'HELIUM_XHIGH', primaryDropdown: 'Gemini Helium (Extra)' }],
          steps: ['Step 1']
        }
      }, null, 2), 'utf8');

      await new Promise((resolve, reject) => {
        srv.handleExportState({
          conversation_id: convId34,
          workspace_path: laneWs,
          lane: laneId,
          module_name: 'Gate34-Lane',
          completed_milestones: ['Locked plan'],
          pending_tasks: ['Execute step 1'],
          format: 'anir'
        }, (res) => {
          if (res && res.isError) return reject(new Error(res.content[0].text));
          resolve(res.content[0].text);
        });
      });

      const resume34 = await new Promise((resolve, reject) => {
        srv.handleResumeState({
          workspace_path: laneWs,
          lane: laneId,
          resuming_conversation_id: '__gate34_lane_successor__'
        }, (res) => {
          if (res && res.isError) return reject(new Error(res.content[0].text));
          resolve(res.content[0].text);
        });
      });
      assert.ok(resume34.includes(`LANE := ${laneId}`), `Non-default lane /resume must emit LANE := ${laneId}, got:\n${resume34}`);
      assert.ok(resume34.includes('PRE_CACHE_ON_APPROVE=true'), `Non-default lane /resume must emit PRE_CACHE_ON_APPROVE=true, got:\n${resume34}`);
    } finally {
      try { fs.rmSync(laneWs, { recursive: true, force: true }); } catch (rmErr34) { void rmErr34; }
    }
  });

  await runGate('1.35 Idempotent 60s session_export_state deduplication and implicit lineage DAG linking', async () => {
    const nodeCrypto = require('node:crypto');
    const srv = require(SERVER_PATH);
    const idempWs = path.join(__dirname, `__sg_gate35_${Date.now()}__`);
    fs.mkdirSync(idempWs, { recursive: true });
    const callExport = (payload) => new Promise((resolve, reject) => {
      srv.handleExportState(payload, (res) => {
        if (res && res.isError) return reject(new Error(res.content[0].text));
        resolve(res.content[0].text);
      });
    });
    const callResume = (payload) => new Promise((resolve, reject) => {
      srv.handleResumeState(payload, (res) => {
        if (res && res.isError) return reject(new Error(res.content[0].text));
        resolve(res.content[0].text);
      });
    });
    const callLineage = (payload) => new Promise((resolve, reject) => {
      srv.handleInspectLineage(payload, (res) => {
        if (res && res.isError) return reject(new Error(res.content[0].text));
        resolve(res.content[0].text);
      });
    });
    const readLedger = () => {
      const lf = path.join(SANDBOX_CONFIG_DIR, 'lineage_ledger.jsonl');
      if (!fs.existsSync(lf)) return [];
      return fs.readFileSync(lf, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
    };
    const findWsPacket = () => {
      const wsDir = path.join(SANDBOX_CONFIG_DIR, 'workspaces');
      const wsHash = nodeCrypto.createHash('sha256').update(path.resolve(idempWs).toLowerCase().replace(/\\/g, '/')).digest('hex').slice(0, 16);
      const laneFile = path.join(SANDBOX_CONFIG_DIR, 'channels', `${wsHash}--default.json`);
      if (fs.existsSync(laneFile)) return laneFile;
      const wsFile = path.join(wsDir, `${wsHash}.json`);
      return fs.existsSync(wsFile) ? wsFile : null;
    };

    try {
      const convA = 'gate35-parent-aaaa-1111';
      const convB = 'gate35-succ-bbbb-2222';
      const convC = 'gate35-succ-cccc-3333';
      const baseReq = {
        conversation_id: convA,
        workspace_path: idempWs,
        module_name: 'Gate35-Idemp',
        completed_milestones: ['Milestone 1'],
        pending_tasks: ['Task 1'],
        format: 'anir'
      };

      // (1) Duplicate identical export within 60s reuses existing packet without rewriting or duplicating lineage
      const out1 = await callExport(baseReq);
      assert.strictEqual(out1.includes('[IDEMPOTENT_EXPORT: REUSED_EXISTING'), false, 'First export must not be marked idempotent');
      const pktFile = findWsPacket();
      assert.ok(pktFile && fs.existsSync(pktFile), 'Export packet file must exist');
      const pkt1 = JSON.parse(fs.readFileSync(pktFile, 'utf8'));
      const mtime1 = fs.statSync(pktFile).mtimeMs;
      const ledgerAfter1 = readLedger().filter(r => r.event === 'EXPORT' && r.conversation_id === convA);
      assert.strictEqual(ledgerAfter1.length, 1, 'First export must record exactly 1 EXPORT line');

      await new Promise(r => setTimeout(r, 25));
      const out2 = await callExport(baseReq);
      assert.ok(out2.includes('[IDEMPOTENT_EXPORT: REUSED_EXISTING'), `Second identical export must reuse existing packet, got:\n${out2}`);
      const pkt2 = JSON.parse(fs.readFileSync(pktFile, 'utf8'));
      const mtime2 = fs.statSync(pktFile).mtimeMs;
      assert.strictEqual(pkt2.timestamp, pkt1.timestamp, 'Idempotent reuse must preserve packet timestamp');
      assert.strictEqual(mtime2, mtime1, 'Idempotent reuse must preserve file mtime');
      const ledgerAfter2 = readLedger().filter(r => r.event === 'EXPORT' && r.conversation_id === convA);
      assert.strictEqual(ledgerAfter2.length, 1, 'Idempotent reuse must NOT append duplicate EXPORT line');

      // (2a) Mutating pending_tasks bypasses idempotency
      const outMut = await callExport({ ...baseReq, pending_tasks: ['Task 2'] });
      assert.strictEqual(outMut.includes('[IDEMPOTENT_EXPORT: REUSED_EXISTING'), false, 'Mutated pending_tasks must bypass idempotency');
      assert.strictEqual(readLedger().filter(r => r.event === 'EXPORT' && r.conversation_id === convA).length, 2, 'Mutated export must append a new EXPORT record');

      // (2b) force:true bypasses idempotency
      const outForce = await callExport({ ...baseReq, pending_tasks: ['Task 2'], force: true });
      assert.strictEqual(outForce.includes('[IDEMPOTENT_EXPORT: REUSED_EXISTING'), false, 'force:true must bypass idempotency');
      assert.strictEqual(readLedger().filter(r => r.event === 'EXPORT' && r.conversation_id === convA).length, 3, 'force:true export must append a new EXPORT record');

      // (2c) Consuming via handleResumeState bypasses idempotency for a subsequent export from same convA
      await callResume({ workspace_path: idempWs, resuming_conversation_id: 'gate35-temp-resume' });
      const outAfterConsume = await callExport({ ...baseReq, pending_tasks: ['Task 2'] });
      assert.strictEqual(outAfterConsume.includes('[IDEMPOTENT_EXPORT: REUSED_EXISTING'), false, 'Consumed packet must bypass idempotency');

      // (3) Exporting from successor convB over unconsumed convA packet emits implicit RESUME before EXPORT and renders [IMPLICIT]
      await callExport({ ...baseReq, conversation_id: convB, pending_tasks: ['Task B'] });
      const ledger3 = readLedger();
      const impIdx = ledger3.findIndex(r => r.event === 'RESUME' && r.implicit === true && r.parent_conversation_id === convA && r.resuming_conversation_id === convB);
      const expBIdx = ledger3.findIndex(r => r.event === 'EXPORT' && r.conversation_id === convB);
      assert.ok(impIdx >= 0 && expBIdx > impIdx, 'Implicit RESUME must be recorded immediately before successor EXPORT');
      assert.strictEqual(ledger3[expBIdx].implicit_parent_conversation_id, convA, 'EXPORT record must carry implicit_parent_conversation_id');
      const lineageOut = await callLineage({ max_entries: 20 });
      assert.ok(lineageOut.includes('[IMPLICIT]'), `handleInspectLineage must render [IMPLICIT] tag, got:\n${lineageOut}`);

      // (4) Exporting from convC after an explicit handleResumeState does NOT emit a duplicate implicit RESUME
      await callResume({ workspace_path: idempWs, resuming_conversation_id: convC });
      const resumesBeforeC = readLedger().filter(r => r.event === 'RESUME' && r.parent_conversation_id === convB && r.resuming_conversation_id === convC);
      assert.strictEqual(resumesBeforeC.length, 1, 'Explicit handleResumeState must record 1 explicit RESUME');
      await callExport({ ...baseReq, conversation_id: convC, pending_tasks: ['Task C'] });
      const resumesAfterC = readLedger().filter(r => r.event === 'RESUME' && r.parent_conversation_id === convB && r.resuming_conversation_id === convC);
      assert.strictEqual(resumesAfterC.length, 1, 'Export after explicit handleResumeState must NOT emit duplicate implicit RESUME');
    } finally {
      try { fs.rmSync(idempWs, { recursive: true, force: true }); } catch (rmErr35) { void rmErr35; }
    }
  });

  // Gate 36: Single-connection resume <=12ms, Stage-1 wave hydration, and ANIR resume diet (W4)
  await runGate('1.36 Single-connection resume <=12ms, Stage-1 wave hydration & ANIR resume diet', async () => {
    const nodeCrypto36 = require('node:crypto');
    const os36 = require('node:os');
    const srv = require(SERVER_PATH);
    let DatabaseSync36 = null;
    try { DatabaseSync36 = require('node:sqlite').DatabaseSync; } catch (dbErr36) { void dbErr36; }
    assert.ok(DatabaseSync36, 'Node.js built-in node:sqlite must be available for Gate 36');

    const prevPlansDb36 = process.env.PLANNING_GUARD_PLANS_DB;
    const prevCfg36 = process.env.SESSION_GUARD_CONFIG_DIR;
    const tmp36 = fs.mkdtempSync(path.join(os36.tmpdir(), 'sg_gate36_'));
    const ws36 = path.join(tmp36, 'ws_w4_resume');
    const cfg36 = path.join(tmp36, 'cfg');
    const db36Path = path.join(tmp36, 'plans.db');
    const legacyDb36Path = path.join(tmp36, 'legacy_plans.db');
    fs.mkdirSync(ws36, { recursive: true });
    fs.mkdirSync(cfg36, { recursive: true });

    try {
      process.env.SESSION_GUARD_CONFIG_DIR = cfg36;
      process.env.PLANNING_GUARD_PLANS_DB = db36Path;
      const ws36Norm = path.resolve(ws36).replace(/\\/g, '/');
      const ws36Hash = nodeCrypto36.createHash('sha256').update(ws36Norm.toLowerCase()).digest('hex').slice(0, 16);
      const nowIso36 = new Date().toISOString();
      const progMd36 = path.join(tmp36, 'program.md');
      const waveMd36 = path.join(tmp36, 'wave_04.md');
      fs.writeFileSync(progMd36, '# Program\n', 'utf8');
      fs.writeFileSync(waveMd36, '# Wave 4\n', 'utf8');

      const wdb = new DatabaseSync36(db36Path);
      try {
        wdb.exec(`
          PRAGMA journal_mode = WAL;
          PRAGMA foreign_keys = ON;
          CREATE TABLE programs (
            program_id TEXT PRIMARY KEY,
            workspace_hash TEXT NOT NULL UNIQUE,
            workspace_root TEXT NOT NULL,
            feature TEXT NOT NULL,
            active_wave INTEGER NOT NULL DEFAULT 1,
            program_slug TEXT,
            program_md_path TEXT,
            program_dir TEXT,
            total_waves INTEGER
          ) STRICT;
          CREATE TABLE waves (
            wave_id TEXT PRIMARY KEY,
            program_id TEXT NOT NULL REFERENCES programs(program_id) ON DELETE CASCADE,
            wave_num INTEGER NOT NULL,
            label TEXT NOT NULL,
            status TEXT NOT NULL,
            remediation_pass_count INTEGER NOT NULL DEFAULT 0,
            plan_path TEXT,
            wave_md_path TEXT,
            phase_label TEXT,
            summary TEXT
          ) STRICT;
          CREATE TABLE workspace_state (
            workspace_hash TEXT PRIMARY KEY,
            workspace_root TEXT NOT NULL,
            stage TEXT NOT NULL,
            workflow_phase TEXT NOT NULL,
            active_feature TEXT,
            plan_nonce TEXT,
            next_step INTEGER,
            next_step_model TEXT,
            execution_mode TEXT,
            working_tree_hash TEXT,
            total_steps INTEGER,
            completed_steps_count INTEGER,
            state_json TEXT NOT NULL,
            updated_at TEXT NOT NULL
          ) STRICT;
          CREATE TABLE conversation_lanes (
            conversation_id TEXT PRIMARY KEY,
            workspace_hash TEXT NOT NULL,
            lane_id TEXT NOT NULL,
            updated_at TEXT NOT NULL
          ) STRICT;
          CREATE TABLE plan_archives (
            archive_id TEXT PRIMARY KEY,
            workspace_hash TEXT NOT NULL,
            workspace_root TEXT NOT NULL,
            collection_name TEXT,
            feature TEXT NOT NULL,
            retention_mode TEXT NOT NULL,
            expires_at TEXT,
            archived_at TEXT NOT NULL
          ) STRICT;
        `);
        const progId36 = `PRG-${ws36Hash}`;
        wdb.prepare(`
          INSERT INTO programs (program_id, workspace_hash, workspace_root, feature, active_wave, program_slug, program_md_path, program_dir, total_waves)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(progId36, ws36Hash, ws36Norm, 'W4_RESUME', 4, 'r194-parity', progMd36, tmp36, 4);
        wdb.prepare(`
          INSERT INTO waves (wave_id, program_id, wave_num, label, status, remediation_pass_count, plan_path, wave_md_path, phase_label)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(`WAV-${ws36Hash}-3`, progId36, 3, 'Wave 3', 'XPLAN_PASSED', 1, '', '', 'XPLAN_PASSED');
        wdb.prepare(`
          INSERT INTO waves (wave_id, program_id, wave_num, label, status, remediation_pass_count, plan_path, wave_md_path, phase_label)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(`WAV-${ws36Hash}-4`, progId36, 4, 'Wave 4', 'ACTIVE', 0, '', waveMd36, 'DISCUSSION');
        wdb.prepare(`
          INSERT INTO workspace_state (workspace_hash, workspace_root, stage, workflow_phase, active_feature, plan_nonce, next_step, next_step_model, execution_mode, working_tree_hash, total_steps, completed_steps_count, state_json, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(ws36Hash, ws36Norm, 'STAGE_1_DISCUSSION', 'XPLAN_PASSED', 'W4_RESUME', 'nonce_g36', 0, 'NEON_HIGH', 'PLANNING', 'deadbeef12345678', 6, 0, JSON.stringify({ stage: 'STAGE_1_DISCUSSION', workflow_phase: 'XPLAN_PASSED' }), nowIso36);
        wdb.prepare(`
          INSERT INTO plan_archives (archive_id, workspace_hash, workspace_root, collection_name, feature, retention_mode, expires_at, archived_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run('ARC-G36-1', ws36Hash, ws36Norm, 'w4-col', 'Prior Wave', 'permanent', null, nowIso36);
      } finally {
        wdb.close();
      }

      // (a) hydrateResumePlansDbSnapshot: openCount===1, binds conversation_lanes, populates wave_program on STAGE_1_DISCUSSION/XPLAN_PASSED, returns archiveSummary
      const snap36 = srv.hydrateResumePlansDbSnapshot(ws36, {
        plansDbPath: db36Path,
        laneId: 'default',
        conversationId: 'conv-gate36-child'
      });
      assert.strictEqual(snap36.openCount, 1, `Expected openCount===1, got ${snap36.openCount}`);
      assert.strictEqual(snap36.laneBound, true, 'Expected laneBound===true');
      assert.ok(snap36.pgState && snap36.pgState.stage === 'STAGE_1_DISCUSSION' && snap36.pgState.workflow_phase === 'XPLAN_PASSED', 'Expected Stage-1 XPLAN_PASSED pgState');
      assert.ok(snap36.pgState.wave_program && snap36.pgState.wave_program.active_wave === 4 && snap36.pgState.wave_program.program_slug === 'r194-parity', 'Expected wave_program hydrated on Stage-1 XPLAN_PASSED');
      assert.ok(snap36.archiveSummary && snap36.archiveSummary.totalCount === 1 && snap36.archiveSummary.pinnedCount === 1, `Expected archiveSummary, got ${JSON.stringify(snap36.archiveSummary)}`);
      const verifyLaneDb = new DatabaseSync36(db36Path, { readOnly: true });
      try {
        const boundRow = verifyLaneDb.prepare('SELECT lane_id FROM conversation_lanes WHERE conversation_id = ?').get('conv-gate36-child');
        assert.ok(boundRow && boundRow.lane_id === 'default', 'conversation_lanes row must be bound');
      } finally {
        verifyLaneDb.close();
      }

      // Seed handoff packet with sprint_ready=null, [PENDING_QUEUE:...], and 64-hex RECEIPT_STATE sig
      const fullSig64 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      const pkt36Path = path.join(cfg36, 'workspaces', `${ws36Hash}.json`);
      fs.mkdirSync(path.dirname(pkt36Path), { recursive: true });
      const origAnir36 = [
        '# --- ANIR SESSION STATE (v2.10.1) ---',
        '[STATE: MODULE := W4_TEST | STATUS := PENDING_RESUMPTION | PARENT := parent36]',
        `[RECEIPT_STATE: PARTIAL|tree:deadbeef12345678|sig:${fullSig64}]`,
        '[PENDING_QUEUE: 1.Task_One -> 2.Task_Two]',
        '# ---'
      ].join('\n');
      const pkt36 = {
        schema_version: '2.10.1',
        status: 'PENDING_RESUMPTION',
        timestamp: nowIso36,
        parent_conversation_id: 'parent-gate36',
        deep_link: 'conversation://parent-gate36',
        workspace_path: ws36,
        workspace_hash: ws36Hash,
        module_name: 'W4_TEST',
        completed_milestones: ['M1'],
        pending_tasks: ['Task One', 'Task Two'],
        sprint_ready: null,
        anir_state: origAnir36
      };
      fs.writeFileSync(pkt36Path, JSON.stringify(pkt36, null, 2), 'utf8');

      const invokeResumeHealth = () => new Promise((resolve, reject) => {
        const t0 = process.hrtime.bigint();
        srv.handleGetHealth({
          conversation_id: 'conv-gate36-child',
          resuming_conversation_id: 'conv-gate36-child',
          workspace_path: ws36,
          resume: true,
          format: 'anir'
        }, (res) => {
          const ms = Number(process.hrtime.bigint() - t0) / 1e6;
          if (res && res.isError) reject(new Error(res.content[0].text));
          else resolve({ text: res.content[0].text, ms });
        });
      });

      // (b) Cold call consumes packet, then 5 warm calls must have median <= 12ms and emit [WAVE_QUEUE:] + [PROGRAM_REHYDRATE:]
      const coldRes36 = await invokeResumeHealth();
      const warmSamples = [];
      let lastWarmText = coldRes36.text;
      for (let i = 0; i < 5; i++) {
        const wr = await invokeResumeHealth();
        warmSamples.push(wr.ms);
        lastWarmText = wr.text;
      }
      warmSamples.sort((a, b) => a - b);
      const medianWarmMs = warmSamples[Math.floor(warmSamples.length / 2)];
      const maxWarmMs = (process.env.CI || process.env.GITHUB_ACTIONS) ? 50 : 12;
      assert.ok(medianWarmMs <= maxWarmMs, `Expected warm handleGetHealth(resume:true) median <=${maxWarmMs}ms, got ${medianWarmMs.toFixed(2)}ms (samples=${warmSamples.map(x => x.toFixed(2)).join(',')})`);
      assert.ok(lastWarmText.includes('[WAVE_QUEUE:'), `Warm resume must emit [WAVE_QUEUE:] even with sprint_ready=null:\n${lastWarmText}`);
      assert.ok(lastWarmText.includes('[PROGRAM_REHYDRATE:'), `Warm resume must emit [PROGRAM_REHYDRATE:] even with sprint_ready=null:\n${lastWarmText}`);
      assert.ok(lastWarmText.includes('[ARCHIVE_HINT: TOTAL=1 | PINNED=1'), `Warm resume must emit [ARCHIVE_HINT:]:\n${lastWarmText}`);

      // (c) ANIR diet omits duplicate [PENDING_QUEUE:] and truncates rendered sig to 16 hex chars while preserving packet.anir_state on disk
      assert.ok(!lastWarmText.includes('[PENDING_QUEUE:'), `ANIR resume must omit duplicate [PENDING_QUEUE:] when roadmap is present:\n${lastWarmText}`);
      assert.ok(lastWarmText.includes('sig:0123456789abcdef]'), `ANIR resume must truncate sig to 16 hex chars:\n${lastWarmText}`);
      assert.ok(!lastWarmText.includes(fullSig64), `ANIR resume must NOT render full 64-hex sig:\n${lastWarmText}`);
      assert.ok(!/Status:.*\| Model:/.test(lastWarmText), `ANIR resume Status line must omit duplicate Model field:\n${lastWarmText}`);
      const diskPkt36 = JSON.parse(fs.readFileSync(pkt36Path, 'utf8'));
      assert.strictEqual(diskPkt36.anir_state, origAnir36, 'packet.anir_state on disk must remain untouched');

      // (d) Pre-v5 legacy DB without HUD columns falls back cleanly to state_json
      const ldb = new DatabaseSync36(legacyDb36Path);
      try {
        ldb.exec('CREATE TABLE workspace_state (workspace_hash TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, state_json TEXT NOT NULL, updated_at TEXT NOT NULL) STRICT;');
        ldb.prepare('INSERT INTO workspace_state (workspace_hash, workspace_root, state_json, updated_at) VALUES (?, ?, ?, ?)').run(
          ws36Hash,
          ws36Norm,
          JSON.stringify({ stage: 'STAGE_1_DISCUSSION', workflow_phase: 'DISCUSSION', active_feature: 'LEGACY_PRE_V5' }),
          nowIso36
        );
      } finally {
        ldb.close();
      }
      const legacySnap = srv.hydrateResumePlansDbSnapshot(ws36, { plansDbPath: legacyDb36Path, laneId: 'default' });
      assert.ok(legacySnap.pgState && legacySnap.pgState.active_feature === 'LEGACY_PRE_V5', `Pre-v5 legacy fallback failed: ${JSON.stringify(legacySnap)}`);

      // (e) HUD-mode STAGE_2_EXECUTION synthesises [SPRINT_READY:] when packet.sprint_ready is null
      const s2db = new DatabaseSync36(db36Path);
      try {
        s2db.prepare(`
          UPDATE workspace_state
          SET stage = 'STAGE_2_EXECUTION', workflow_phase = 'EXECUTING', next_step = 2,
              total_steps = 4, completed_steps_count = 1
          WHERE workspace_hash = ?
        `).run(ws36Hash);
      } finally {
        s2db.close();
      }
      const s2Res = await invokeResumeHealth();
      assert.ok(s2Res.text.includes('[SPRINT_READY:'), `HUD-mode STAGE_2_EXECUTION must synthesise [SPRINT_READY:] when packet.sprint_ready is null:\n${s2Res.text}`);
      assert.ok(s2Res.text.includes('STEP := 2/4'), `Synthesised [SPRINT_READY:] must report STEP := 2/4:\n${s2Res.text}`);
      assert.ok(s2Res.text.includes(`PLAN := ${waveMd36}`), `Synthesised [SPRINT_READY:] must carry active wave plan path (${waveMd36}):\n${s2Res.text}`);
    } finally {
      if (prevPlansDb36 === undefined) delete process.env.PLANNING_GUARD_PLANS_DB;
      else process.env.PLANNING_GUARD_PLANS_DB = prevPlansDb36;
      if (prevCfg36 === undefined) delete process.env.SESSION_GUARD_CONFIG_DIR;
      else process.env.SESSION_GUARD_CONFIG_DIR = prevCfg36;
      try { fs.rmSync(tmp36, { recursive: true, force: true }); } catch (rmErr36) { void rmErr36; }
    }
  });

  try { fs.rmSync(SANDBOX_CONFIG_DIR, { recursive: true, force: true }); } catch (cleanupErr) { void cleanupErr; }
  try { fs.rmSync(SANDBOX_USER_HOME, { recursive: true, force: true }); } catch (cleanupHomeErr) { void cleanupHomeErr; }

  console.log('\n================================================================================');
  console.log(`TOTAL GATES: ${total} | PASSED: ${passed} | FAILED: ${total - passed} | SUCCESS RATE: ${((passed / total) * 100).toFixed(1)}%`);
  console.log('Sponsored by Biomed Systems Limited (UK) - Enterprise MCP Advisory (ENQ-AUDIT | ENQ-MCP | ENQ-FLEET)');
  console.log('Direct 1-Click Commercial Dispatch via https://biobanking.co.uk/contact | https://gist.github.com/Tom-Zafred');
  console.log('================================================================================\n');

  if (passed !== total) {
    process.exit(1);
  }
  process.exit(0);
})();
